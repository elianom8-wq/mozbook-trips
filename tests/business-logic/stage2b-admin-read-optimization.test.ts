import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  getCountFromServer,
  getDocs,
  getDoc,
  orderBy,
  startAfter,
  limit,
  documentId,
} from 'firebase/firestore';
import { adminService } from '../../src/services/adminService';
import {
  DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS,
  getOrComputeAdminFinancialOverview,
  getCachedAdminFinancialOverview,
  invalidateAdminFinancialOverviewCache,
  getAdminFinancialOverviewCacheStats,
  resetAdminFinancialOverviewCacheStatsForTests,
} from '../../src/server/adminFinancialsCache';

function makeSnap(docs: Array<{ id: string; data: Record<string, any> }>) {
  const mapped = docs.map((d) => ({
    id: d.id,
    data: () => d.data,
    exists: () => true,
  }));
  return {
    empty: mapped.length === 0,
    size: mapped.length,
    docs: mapped,
    forEach: (cb: (doc: any) => void) => mapped.forEach(cb),
  };
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('Stage 2B — Admin Firestore Read Optimisation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminService.clearCache();
    resetAdminFinancialOverviewCacheStatsForTests();
  });

  describe('1. Count aggregation (getPlatformKPIs & getUserActivitySummary)', () => {
    it('uses getCountFromServer() for all KPI counts and preserves exact definitions', async () => {
      const countsByCollection: Record<string, number> = {
        users: 120,
        'users:host': 18,
        listings: 45,
        activities_trips: 32,
        bookings: 210,
        activity_bookings: 90,
        verifications: 7,
      };

      vi.mocked(getCountFromServer).mockImplementation(async (target: any) => {
        const refPath = target?.ref?.path || target?.path || '';
        const constraints = target?.constraints || [];
        const hasHostWhere = constraints.some((c: any) => c.field === 'role' && c.value === 'host');
        if (refPath === 'users' && hasHostWhere) {
          return { data: () => ({ count: countsByCollection['users:host'] }) } as any;
        }
        return { data: () => ({ count: countsByCollection[refPath] ?? 0 }) } as any;
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          summary: {
            pipeline: {},
            collections: {},
            refunds: {},
            platformRevenue: { commissionRate: 0.15, commissionPercent: 15, grossPlatformCommission: 15000, commissionReversals: 0, netPlatformRevenue: 15000 },
            partnerSettlement: { partnerShareRate: 0.85, partnerSharePercent: 85 },
            reconciliation: { isDataAvailable: true },
          },
          transactions: [],
        }),
      } as any);

      const kpis = await adminService.getPlatformKPIs();

      expect(kpis.totalUsers).toBe(120);
      expect(kpis.activeUsers).toBe(120);
      expect(kpis.totalHosts).toBe(18);
      expect(kpis.totalProperties).toBe(45);
      expect(kpis.totalActivitiesTrips).toBe(32);
      expect(kpis.totalBookings).toBe(300); // 210 + 90
      expect(kpis.pendingVerifications).toBe(7);
      expect(kpis.platformRevenue).toBe(15000);

      expect(getCountFromServer).toHaveBeenCalledTimes(7);
      expect(getDocs).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('uses getCountFromServer() for all 4 user activity summary queries', async () => {
      vi.mocked(getCountFromServer).mockImplementation(async (target: any) => {
        const refPath = target?.ref?.path || target?.path || '';
        const map: Record<string, number> = {
          listings: 3,
          activities_trips: 2,
          bookings: 5,
          activity_bookings: 4,
        };
        return { data: () => ({ count: map[refPath] ?? 0 }) } as any;
      });

      const summary = await adminService.getUserActivitySummary('user_abc');

      expect(summary).toEqual({
        propertiesCount: 3,
        activitiesCount: 2,
        bookingsCount: 9, // 5 + 4
      });
      // Travel Companion trips are private, so admins do not query them
      expect(getCountFromServer).toHaveBeenCalledTimes(4);
      expect(getDocs).not.toHaveBeenCalled();
    });
  });

  describe('2. Deterministic cursor pagination & zero truncation', () => {
    it('paginates properties with documentId(), startAfter(), and limit(pageSize + 1) across ALL statuses including legacy docs without createdAt', async () => {
      const allListings = [
        { id: 'l_1', data: { title: 'Spanish Villa', status: 'published', hostId: 'h_1', price: 1000 } },
        { id: 'l_2', data: { title: 'Draft Cottage', status: 'draft', hostId: 'h_1', price: 800 } },
        { id: 'l_3', data: { title: 'Pending Lodge', status: 'pending', hostId: 'h_2', price: 2000 } },
        { id: 'l_4', data: { title: 'Paused Retreat', status: 'paused', hostId: 'h_2', price: 1500 } },
        { id: 'l_5', data: { title: 'Unpublished Legacy', published: false, hostId: 'h_3', price: 900 } },
      ];

      vi.mocked(getDocs).mockImplementation(async (q: any) => {
        const refPath = q?.ref?.path || '';
        if (refPath === 'listings') {
          const constraints = q?.constraints || [];
          const cursorObj = constraints.find((c: any) => c.startAfter);
          const limitObj = constraints.find((c: any) => c.limit);
          const startIdx = cursorObj
            ? allListings.findIndex((item) => item.id === cursorObj.startAfter[0]) + 1
            : 0;
          const sliced = allListings.slice(startIdx, startIdx + (limitObj?.limit ?? 50));
          return makeSnap(sliced) as any;
        }
        return makeSnap([]) as any;
      });
      vi.mocked(getDoc).mockResolvedValue({ exists: () => false, data: () => undefined } as any);

      // Walk pages with pageSize = 2
      const collected: string[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const page = await adminService.getPropertiesPage({ pageSize: 2, cursor });
        collected.push(...page.items.map((p) => p.id));
        cursor = page.nextCursor;
        pages += 1;
        if (!page.hasMore) break;
      } while (pages < 10);

      expect(pages).toBe(3);
      expect(collected).toEqual(['l_1', 'l_2', 'l_3', 'l_4', 'l_5']);
      expect(orderBy).toHaveBeenCalledWith(documentId());
      expect(startAfter).toHaveBeenCalledWith('l_2');
      expect(startAfter).toHaveBeenCalledWith('l_4');
      expect(limit).toHaveBeenCalledWith(3); // pageSize + 1
    });

    it('preserves draft, pending, paused, and inactive properties in AdminProperties without status truncation', () => {
      const serviceSrc = readSrc('src/services/adminService.ts');
      const propsPageSrc = readSrc('src/pages/admin/AdminProperties.tsx');

      expect(serviceSrc).toContain("if (options?.status && options.status !== 'all')");
      expect(propsPageSrc).toContain('adminService.getPropertiesPage({ pageSize: 50, forceRefresh })');
      expect(propsPageSrc).toContain('Load More Properties');
    });

    it('paginates bookings independently for stays and activity_bookings with targeted doc hydration', async () => {
      const stayDocs = [
        { id: 'b_1', data: { listingId: 'l_1', hostId: 'h_1', userId: 'u_1', totalAmount: 5000, status: 'confirmed', paymentStatus: 'paid', createdAt: '2026-12-01T10:00:00Z' } },
        { id: 'b_2', data: { listingId: 'l_1', hostId: 'h_1', userId: 'u_1', totalAmount: 6000, status: 'pending', paymentStatus: 'unpaid', createdAt: '2026-12-02T10:00:00Z' } },
        { id: 'b_3', data: { listingId: 'l_2', hostId: 'h_2', userId: 'u_2', totalAmount: 7000, status: 'completed', paymentStatus: 'paid', createdAt: '2026-12-03T10:00:00Z' } },
      ];
      const actDocs = [
        { id: 'ab_1', data: { activityId: 'a_1', hostId: 'h_1', userId: 'u_1', totalMzn: 2500, status: 'confirmed', paymentStatus: 'paid', createdAt: '2026-12-04T10:00:00Z' } },
      ];

      vi.mocked(getDocs).mockImplementation(async (q: any) => {
        const refPath = q?.ref?.path || '';
        const constraints = q?.constraints || [];
        const cursorObj = constraints.find((c: any) => c.startAfter);
        const limitObj = constraints.find((c: any) => c.limit);
        const source = refPath === 'bookings' ? stayDocs : refPath === 'activity_bookings' ? actDocs : [];
        const startIdx = cursorObj
          ? source.findIndex((item) => item.id === cursorObj.startAfter[0]) + 1
          : 0;
        return makeSnap(source.slice(startIdx, startIdx + (limitObj?.limit ?? 50))) as any;
      });
      vi.mocked(getDoc).mockResolvedValue({ exists: () => false, data: () => undefined } as any);

      const page1 = await adminService.getBookingsPage({ pageSize: 2 });
      expect(page1.hasMoreStays).toBe(true);
      expect(page1.hasMoreActivities).toBe(false);
      expect(page1.hasMore).toBe(true);
      expect(page1.stayCursor).toBe('b_2');
      expect(page1.items.map((b) => b.id).sort()).toEqual(['ab_1', 'b_1', 'b_2']);

      const page2 = await adminService.getBookingsPage({
        pageSize: 2,
        stayCursor: page1.stayCursor,
        includeStays: page1.hasMoreStays,
        includeActivities: page1.hasMoreActivities,
      });
      expect(page2.hasMore).toBe(false);
      expect(page2.items.map((b) => b.id)).toEqual(['b_3']);
    });

    it('bounds audit log reads with orderBy(timestamp, desc) and limit(), never scanning the entire collection', async () => {
      vi.mocked(getDocs).mockResolvedValueOnce(
        makeSnap([
          { id: 'log_1', data: { action: 'LOGIN', module: 'auth', adminUserId: 'a1', adminEmail: 'mozbookinfo@gmail.com', timestamp: '2026-12-20T10:00:00Z' } },
        ]) as any
      );

      const logs = await adminService.getRecentAuditLogs(15);
      expect(logs.length).toBeGreaterThanOrEqual(1);
      expect(orderBy).toHaveBeenCalledWith('timestamp', 'desc');
      expect(limit).toHaveBeenCalledWith(15);
    });
  });

  describe('3. Short-lived server-side financial overview cache', () => {
    const samplePayload = (rev: number, isDataAvailable = true) => ({
      summary: {
        platformRevenue: { commissionRate: 0.15, commissionPercent: 15, netPlatformRevenue: rev },
        partnerSettlement: { partnerShareRate: 0.85, partnerSharePercent: 85 },
        reconciliation: { isDataAvailable },
      },
      transactions: [{ id: 'tx_1', amount: rev }],
    });

    it('caches read-only summaries within TTL, expires after TTL, and supports forceRefresh', async () => {
      const compute = vi.fn(async () => samplePayload(1500));

      const first = await getOrComputeAdminFinancialOverview(compute, { nowMs: 1_000, ttlMs: 60_000 });
      expect(first.fromCache).toBe(false);
      expect(compute).toHaveBeenCalledTimes(1);

      const hit = await getOrComputeAdminFinancialOverview(compute, { nowMs: 30_000, ttlMs: 60_000 });
      expect(hit.fromCache).toBe(true);
      expect(compute).toHaveBeenCalledTimes(1);

      const expired = await getOrComputeAdminFinancialOverview(compute, { nowMs: 61_000, ttlMs: 60_000 });
      expect(expired.fromCache).toBe(false);
      expect(compute).toHaveBeenCalledTimes(2);

      const forced = await getOrComputeAdminFinancialOverview(compute, { nowMs: 62_000, ttlMs: 60_000, forceRefresh: true });
      expect(forced.fromCache).toBe(false);
      expect(compute).toHaveBeenCalledTimes(3);

      expect(DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS).toBe(60_000);
    });

    it('coalesces concurrent in-flight requests and clears cache on invalidation', async () => {
      let resolveCompute!: (val: any) => void;
      const compute = vi.fn(() => new Promise<any>((res) => { resolveCompute = res; }));

      const p1 = getOrComputeAdminFinancialOverview(compute, { nowMs: 1_000 });
      const p2 = getOrComputeAdminFinancialOverview(compute, { nowMs: 1_001 });
      resolveCompute(samplePayload(4500));

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(compute).toHaveBeenCalledTimes(1);
      expect(r1.payload.summary.platformRevenue.netPlatformRevenue).toBe(4500);
      expect(r2.payload.summary.platformRevenue.netPlatformRevenue).toBe(4500);

      invalidateAdminFinancialOverviewCache('paysuite_webhook');
      expect(getCachedAdminFinancialOverview(2_000)).toBeNull();
      const stats = getAdminFinancialOverviewCacheStats(2_000);
      expect(stats.invalidations).toBe(1);
      expect(stats.lastInvalidatedReason).toBe('paysuite_webhook');
    });

    it('never caches unavailable financial summaries (isDataAvailable: false)', async () => {
      const compute = vi.fn(async () => samplePayload(0, false));
      await getOrComputeAdminFinancialOverview(compute, { nowMs: 1_000 });
      expect(getCachedAdminFinancialOverview(2_000)).toBeNull();
    });
  });

  describe('4. Administrator authorization & cache invalidation safety', () => {
    it('enforces REPORTS_VIEW authorization BEFORE reading the financial overview cache in server.ts', () => {
      const serverSrc = readSrc('server.ts');
      const handlerStart = serverSrc.indexOf('app.get("/api/admin/financials/overview"');
      const handlerBody = serverSrc.slice(handlerStart, handlerStart + 1200);

      const authIdx = handlerBody.indexOf('authorizeAdminRequest(user, ADMIN_PERMISSIONS.REPORTS_VIEW)');
      const cacheIdx = handlerBody.indexOf('getOrComputeAdminFinancialOverview(');

      expect(authIdx).toBeGreaterThan(-1);
      expect(cacheIdx).toBeGreaterThan(authIdx);
      expect(serverSrc).toContain("invalidateAdminFinancialOverviewCache('paysuite_webhook')");
      expect(serverSrc).toContain("invalidateAdminFinancialOverviewCache('booking_cancelled')");
      expect(serverSrc).toContain("invalidateAdminFinancialOverviewCache('refund_created')");
      expect(serverSrc).toContain("invalidateAdminFinancialOverviewCache('refund_synced')");
    });

    it('preserves 15% commission and 85% partner share model across server and adminService', () => {
      const serverSrc = readSrc('server.ts');
      const serviceSrc = readSrc('src/services/adminService.ts');

      expect(serverSrc).toContain('commissionRate: 0.15');
      expect(serverSrc).toContain('partnerShareRate: 0.85');
      expect(serviceSrc).toContain('commissionRate: 0.15');
      expect(serviceSrc).toContain('partnerShareRate: 0.85');
    });

    it('client adminService.getFinancialSummary caches valid responses and bypasses on forceRefresh', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          summary: {
            platformRevenue: { commissionRate: 0.15, commissionPercent: 15, grossPlatformCommission: 3000, commissionReversals: 0, netPlatformRevenue: 3000 },
            partnerSettlement: { partnerShareRate: 0.85, partnerSharePercent: 85 },
            reconciliation: { isDataAvailable: true },
          },
          transactions: [],
        }),
      } as any);

      await adminService.getFinancialSummary();
      await adminService.getFinancialSummary();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await adminService.getFinancialSummary({ forceRefresh: true });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1][0]).toBe('/api/admin/financials/overview?refresh=true');

      fetchSpy.mockRestore();
    });
  });
});
