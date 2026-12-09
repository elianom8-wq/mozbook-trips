import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  MAPUTO_TIME_ZONE,
  getTodayInMaputoIso,
  addDaysToIsoDate,
  validateBookingDateRange,
  sanitizeSearchDateRange,
  getEffectiveListingAvailabilityWindow,
  getDisplayAvailabilityText,
  calculateStayNights,
} from '../../src/utils/minimumStay';
import {
  reserveStayInventory,
  reserveStayInventoryInMemory,
  InventoryError,
  memoryBookings,
  memoryStaySlots,
  memorySuspendedUsers,
  memorySuspendedHosts,
} from '../../src/server/inventoryService';
import {
  handleHostListingPatch,
  handleAdminListingPatch,
} from '../../src/server/listingAuthorization';
import * as paymentService from '../../src/server/paymentService';

const readSrc = (relPath: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');

function createInMemoryListingDb(initialListings: Record<string, Record<string, any>>) {
  const listings = new Map<string, Record<string, any>>(
    Object.entries(initialListings).map(([k, v]) => [k, { ...v }])
  );
  const users = new Map<string, Record<string, any>>([
    ['host_owner_1', { uid: 'host_owner_1', verificationStatus: 'verified', isHostVerified: true }],
    ['host_other_2', { uid: 'host_other_2', verificationStatus: 'verified', isHostVerified: true }],
  ]);
  const auditLogs: Array<{ id: string; data: Record<string, any> }> = [];
  const adminProfiles = new Map<string, Record<string, any>>();

  const db = {
    collection: (name: string) => ({
      doc: (docId?: string) => {
        if (name === 'listings' && docId) {
          return {
            id: docId,
            get: async () => ({
              exists: listings.has(docId),
              data: () => (listings.has(docId) ? { ...listings.get(docId)! } : undefined),
            }),
            update: async (patch: Record<string, any>) => {
              if (!listings.has(docId)) throw new Error('Not found');
              listings.set(docId, { ...listings.get(docId)!, ...patch });
            },
          };
        }
        if (name === 'users' && docId) {
          return {
            id: docId,
            get: async () => ({
              exists: users.has(docId),
              data: () => (users.has(docId) ? { ...users.get(docId)! } : undefined),
            }),
          };
        }
        if (name === 'admin_profiles' && docId) {
          return {
            id: docId,
            get: async () => ({
              exists: adminProfiles.has(docId),
              data: () => (adminProfiles.has(docId) ? { ...adminProfiles.get(docId)! } : undefined),
            }),
            set: async (data: Record<string, any>) => {
              adminProfiles.set(docId, data);
            },
          };
        }
        if (name === 'admin_audit_logs') {
          const generatedId = docId || `audit_${auditLogs.length + 1}`;
          return {
            id: generatedId,
            set: async (data: Record<string, any>) => {
              auditLogs.push({ id: generatedId, data });
            },
          };
        }
        return {
          id: docId || 'doc_1',
          get: async () => ({ exists: false, data: () => undefined }),
          set: async () => {},
          update: async () => {},
        };
      },
    }),
  };

  return { db, listings, auditLogs };
}

describe('MozBookings — Critical Date Logic and Admin Authorization Audit & Fix', () => {
  beforeEach(() => {
    memoryBookings.clear();
    memoryStaySlots.clear();
    memorySuspendedUsers.clear();
    memorySuspendedHosts.clear();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 9 ACCOMMODATION DATE BEHAVIOUR TESTS
  // =========================================================================
  describe('Issue 1 — Accommodation Booking Date Behaviour (9 Tests)', () => {
    it('Date Test 1: Direct property open initializes check-in and check-out blank without prefilling from availability or storage', () => {
      const sanitized = sanitizeSearchDateRange({ checkIn: null, checkOut: null });
      expect(sanitized).toEqual({ checkIn: '', checkOut: '', isExplicitValid: false });

      const listingDetailsSrc = readSrc('src/pages/ListingDetails.tsx');
      expect(listingDetailsSrc).toContain("const [checkInDate, setCheckInDate] = useState<string>('');");
      expect(listingDetailsSrc).toContain("const [checkOutDate, setCheckOutDate] = useState<string>('');");
      expect(listingDetailsSrc).not.toContain('setCheckInDate(data.availableFrom');
      expect(listingDetailsSrc).not.toContain('setCheckOutDate(data.availableTo');

      const createListingSrc = readSrc('src/pages/CreateListing.tsx');
      expect(createListingSrc).toContain("const [availableFrom, setAvailableFrom] = useState('');");
      expect(createListingSrc).toContain("const [availableTo, setAvailableTo] = useState('');");
    });

    it('Date Test 2: Reload or stale storage never persists or restores visitor booking dates', () => {
      const listingDetailsSrc = readSrc('src/pages/ListingDetails.tsx');
      const searchContextSrc = readSrc('src/context/SearchContext.tsx');
      const searchModalSrc = readSrc('src/components/SearchModal.tsx');

      expect(listingDetailsSrc).not.toMatch(/localStorage\.(get|set)Item.*check(In|Out)/i);
      expect(listingDetailsSrc).not.toMatch(/sessionStorage\.(get|set)Item.*check(In|Out)/i);
      expect(searchContextSrc).not.toMatch(/localStorage\.(get|set)Item/);
      expect(searchContextSrc).not.toMatch(/sessionStorage\.(get|set)Item/);
      expect(searchModalSrc).not.toMatch(/localStorage\.(get|set)Item/);
      expect(searchModalSrc).not.toMatch(/sessionStorage\.(get|set)Item/);

      // Reloading a listing URL with stale partial/invalid params resets to blank
      expect(sanitizeSearchDateRange({ checkIn: '2026-10-16', checkOut: '' })).toEqual({
        checkIn: '',
        checkOut: '',
        isExplicitValid: false,
      });
    });

    it('Date Test 3: Search with explicit valid dates carries over; starting a new search without dates clears previous dates', () => {
      const today = getTodayInMaputoIso();
      const checkIn = addDaysToIsoDate(today, 5);
      const checkOut = addDaysToIsoDate(checkIn, 3);

      const carried = sanitizeSearchDateRange({ checkIn, checkOut });
      expect(carried).toEqual({ checkIn, checkOut, isExplicitValid: true });

      // New search without dates clears everything back to blank
      const cleared = sanitizeSearchDateRange({ checkIn: undefined, checkOut: undefined });
      expect(cleared).toEqual({ checkIn: '', checkOut: '', isExplicitValid: false });

      const searchContextSrc = readSrc('src/context/SearchContext.tsx');
      const listingCardSrc = readSrc('src/components/ListingCard.tsx');
      const discoverSrc = readSrc('src/pages/Discover.tsx');

      expect(searchContextSrc).toContain("if (location.pathname !== '/')");
      expect(searchContextSrc).toContain('sanitizeSearchDateRange');
      expect(listingCardSrc).toContain('carriedDates.isExplicitValid');
      expect(discoverSrc).toContain("checkIn: ''");
      expect(discoverSrc).toContain("checkOut: ''");
    });

    it('Date Test 4: Responsive desktop and mobile flows use unified date validation and blank initial defaults', () => {
      const searchModalSrc = readSrc('src/components/SearchModal.tsx');
      const listingCardSrc = readSrc('src/components/ListingCard.tsx');
      const listingDetailsSrc = readSrc('src/pages/ListingDetails.tsx');

      expect(searchModalSrc).toContain('getTodayInMaputoIso');
      expect(searchModalSrc).toContain('minCheckOutStr');
      expect(listingCardSrc).toContain('sanitizeSearchDateRange');
      expect(listingDetailsSrc).toContain('validateBookingDateRange');
    });

    it('Date Test 5: Africa/Maputo timezone rejects past dates (including UTC midnight boundary) on frontend and authoritative backend', async () => {
      expect(MAPUTO_TIME_ZONE).toBe('Africa/Maputo');
      // 2026-12-02 22:30 UTC is already 2026-12-03 00:30 CAT in Africa/Maputo (UTC+2)
      const boundaryUtc = new Date('2026-12-02T22:30:00.000Z');
      expect(getTodayInMaputoIso(boundaryUtc)).toBe('2026-12-03');

      const pastCheck = validateBookingDateRange({
        checkInDate: '2026-12-02',
        checkOutDate: '2026-12-04',
        minNights: null,
        now: boundaryUtc,
      });
      expect(pastCheck.valid).toBe(false);
      expect(pastCheck.error).toContain('cannot be in the past');

      const todayCheck = validateBookingDateRange({
        checkInDate: '2026-12-03',
        checkOutDate: '2026-12-04',
        minNights: null,
        now: boundaryUtc,
      });
      expect(todayCheck.valid).toBe(true);

      const yesterdayMaputo = addDaysToIsoDate(getTodayInMaputoIso(), -1);
      const tomorrowMaputo = addDaysToIsoDate(getTodayInMaputoIso(), 1);
      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'prop_maputo_past',
            listingTitle: 'Past Booking Test',
            hostId: 'host_1',
            startDate: yesterdayMaputo,
            endDate: tomorrowMaputo,
            nights: 2,
            adults: 1,
            children: 0,
            totalGuests: 1,
            customerUserId: 'guest_1',
            customerName: 'Guest',
            customerEmail: 'guest@test.mz',
            customerPhone: '+258840000001',
            totalAmount: 5000,
            status: 'published',
          },
          [yesterdayMaputo, getTodayInMaputoIso()],
          'bk_past_mem',
          'MB-STAY-999001',
          Date.now(),
          new Date().toISOString(),
          new Date(Date.now() + 900000).toISOString()
        )
      ).toThrowError(InventoryError);

      await expect(
        reserveStayInventory({
          listingId: 'prop_maputo_past_db',
          listingTitle: 'Past Booking DB Test',
          hostId: 'host_1',
          startDate: yesterdayMaputo,
          endDate: tomorrowMaputo,
          nights: 2,
          adults: 1,
          children: 0,
          totalGuests: 1,
          customerUserId: 'guest_1',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000001',
          totalAmount: 5000,
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('Date Test 6: Same-day and checkout-before-checkin selections are rejected across frontend and backend', async () => {
      const futureIn = addDaysToIsoDate(getTodayInMaputoIso(), 7);
      const sameDay = validateBookingDateRange({
        checkInDate: futureIn,
        checkOutDate: futureIn,
        minNights: null,
      });
      expect(sameDay.valid).toBe(false);
      expect(sameDay.error).toContain('at least one night');

      const inverted = validateBookingDateRange({
        checkInDate: futureIn,
        checkOutDate: addDaysToIsoDate(futureIn, -2),
        minNights: null,
      });
      expect(inverted.valid).toBe(false);

      await expect(
        reserveStayInventory({
          listingId: 'prop_inverted',
          listingTitle: 'Inverted Stay',
          hostId: 'host_1',
          startDate: futureIn,
          endDate: futureIn,
          nights: 0,
          adults: 1,
          children: 0,
          totalGuests: 1,
          customerUserId: 'guest_1',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000001',
          totalAmount: 5000,
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('Date Test 7: Host-configured minimum stays remain faithfully enforced on frontend and backend across distinct properties', () => {
      const checkIn = addDaysToIsoDate(getTodayInMaputoIso(), 10);

      // Property with 4-night minimum rejects 2 nights
      const tooShort = validateBookingDateRange({
        checkInDate: checkIn,
        checkOutDate: addDaysToIsoDate(checkIn, 2),
        minNights: 4,
      });
      expect(tooShort.valid).toBe(false);
      expect(tooShort.error).toContain('at least 4 nights');

      // Property without configured minNights allows 1 night (zero platform default)
      const flexibleOneNight = validateBookingDateRange({
        checkInDate: checkIn,
        checkOutDate: addDaysToIsoDate(checkIn, 1),
        minNights: null,
      });
      expect(flexibleOneNight.valid).toBe(true);
      expect(flexibleOneNight.nights).toBe(1);
    });

    it('Date Test 8: Stale unconfigured 90-day creation window (2026-10-16 to 2027-01-14) is suppressed while active host-configured windows display cleanly', () => {
      // Simulate legacy property with unconfigured auto-populated 90-day creation range
      expect(calculateStayNights('2026-10-16', '2027-01-14')).toBe(90);

      const legacyListing = {
        availableFrom: '2026-10-16',
        availableTo: '2027-01-14',
        dates: '2026-10-16 – 2027-01-14',
      };
      expect(getEffectiveListingAvailabilityWindow(legacyListing)).toBeNull();
      expect(getDisplayAvailabilityText(legacyListing)).toBe('Flexible dates available');

      // Active host-configured future booking window still displays as informational metadata
      const futureStart = addDaysToIsoDate(getTodayInMaputoIso(), 12);
      const futureEnd = addDaysToIsoDate(futureStart, 20);
      const activeListing = {
        availableFrom: futureStart,
        availableTo: futureEnd,
        hasConfiguredBookingWindow: true,
      };
      expect(getEffectiveListingAvailabilityWindow(activeListing)).toEqual({
        start: futureStart,
        end: futureEnd,
      });
      expect(getDisplayAvailabilityText(activeListing)).toBe(`${futureStart} – ${futureEnd}`);
    });

    it('Date Test 9: Logged-in vs logged-out and multi-host browse/detail flows share identical blank initial date state', () => {
      const homeSrc = readSrc('src/pages/Home.tsx');
      const discoverSrc = readSrc('src/pages/Discover.tsx');
      const listingDetailsSrc = readSrc('src/pages/ListingDetails.tsx');

      expect(homeSrc).toContain('getDisplayAvailabilityText(listing)');
      expect(discoverSrc).toContain('getDisplayAvailabilityText(listing)');
      expect(listingDetailsSrc).toContain('getEffectiveListingAvailabilityWindow(listing)');
      // Check-in/check-out state never branches on auth user or hostId
      expect(listingDetailsSrc).not.toMatch(/if\s*\(\s*isAdmin[^}]*setCheckInDate/);
    });
  });

  // =========================================================================
  // 5 ADMIN / HOST AUTHORIZATION SEPARATION TESTS
  // =========================================================================
  describe('Issue 3 — Strict Admin / Host Authorization Separation (5 Tests)', () => {
    it('Authorization Test 1: Non-owner admin is blocked from host EditListing page and ListingDetails hides host edit links from non-owner admin', () => {
      const editListingSrc = readSrc('src/pages/EditListing.tsx');
      const listingDetailsSrc = readSrc('src/pages/ListingDetails.tsx');

      expect(editListingSrc).toContain('const isOwner = Boolean(user && listingData.hostId && user.uid === listingData.hostId);');
      expect(editListingSrc).not.toContain('if (!isOwner && !isAdmin)');
      expect(editListingSrc).toContain('Host Management Interface');
      expect(editListingSrc).toContain('/admin/properties');

      expect(listingDetailsSrc).toContain('const isListingOwner = Boolean(');
      expect(listingDetailsSrc).toContain('user && listing.hostId && user.uid === listing.hostId');
      expect(listingDetailsSrc).toContain('{isListingOwner ? (');
      expect(listingDetailsSrc).toContain(') : isAdmin ? (');
      expect(listingDetailsSrc).toContain('/admin/properties');
      expect(listingDetailsSrc).toContain('{isListingOwner && (');
    });

    it('Authorization Test 2: Backend PATCH /api/listings/:id rejects non-owner admin with 403 while permitting listing owner', async () => {
      const { db, listings } = createInMemoryListingDb({
        prop_host_1: {
          id: 'prop_host_1',
          hostId: 'host_owner_1',
          title: 'Spanish Villa Belo Horizonte',
          price: 9500,
          status: 'published',
        },
      });

      // Master admin attempting to edit foreign listing via host endpoint MUST receive 403
      const adminRes = await handleHostListingPatch({
        listingId: 'prop_host_1',
        updates: { title: 'Hijacked via Host API', price: 100 },
        user: {
          uid: 'master_admin_uid',
          email: 'mozbookinfo@gmail.com',
          emailVerified: true,
        },
        adminDb: db,
      });
      expect(adminRes.statusCode).toBe(403);
      expect(adminRes.body.success).toBe(false);
      expect(adminRes.body.error).toContain('/admin/properties');
      expect(listings.get('prop_host_1')?.title).toBe('Spanish Villa Belo Horizonte');

      // Legitimate owner succeeds and cannot spoof hostId/isHostVerified
      const ownerRes = await handleHostListingPatch({
        listingId: 'prop_host_1',
        updates: {
          title: 'Spanish Villa Belo Horizonte Renovated',
          minNights: 3,
          hostId: 'host_other_2',
          isHostVerified: false,
        },
        user: {
          uid: 'host_owner_1',
          email: 'owner@moz.mz',
          emailVerified: true,
        },
        adminDb: db,
      });
      expect(ownerRes.statusCode).toBe(200);
      expect(listings.get('prop_host_1')?.title).toBe('Spanish Villa Belo Horizonte Renovated');
      expect(listings.get('prop_host_1')?.minNights).toBe(3);
      expect(listings.get('prop_host_1')?.hostId).toBe('host_owner_1');
    });

    it('Authorization Test 3: firestore.rules denies client-side listing and special_offer mutations by non-owner admins', () => {
      const rulesSrc = readSrc('firestore.rules');

      const listingsBlock = rulesSrc.match(/match \/listings\/\{listingId\}\s*\{[\s\S]*?\n    \}/)?.[0] || '';
      expect(listingsBlock).toContain('allow read:');
      expect(listingsBlock).toContain('resource.data.hostId == request.auth.uid');
      // Ensure write rules in /listings do not contain || isAdmin()
      const listingsWritePortion = listingsBlock.slice(listingsBlock.indexOf('allow create:'));
      expect(listingsWritePortion).not.toContain('isAdmin()');

      const offersBlock = rulesSrc.match(/match \/special_offers\/\{offerId\}\s*\{[\s\S]*?\n    \}/)?.[0] || '';
      const offersWritePortion = offersBlock.slice(offersBlock.indexOf('allow create:'));
      expect(offersWritePortion).not.toContain('isAdmin()');
    });

    it('Authorization Test 4: Dedicated backend PATCH /api/admin/listings/:id allows authorized admin with audit log and blocks hosts/guests', async () => {
      const { db, listings, auditLogs } = createInMemoryListingDb({
        prop_host_1: {
          id: 'prop_host_1',
          hostId: 'host_owner_1',
          title: 'Spanish Villa Belo Horizonte',
          price: 9500,
          minNights: null,
          status: 'published',
        },
      });

      // Unauthenticated -> 401
      const unauth = await handleAdminListingPatch({
        listingId: 'prop_host_1',
        updates: { status: 'suspended' },
        user: null,
        adminDb: db,
      });
      expect(unauth.statusCode).toBe(401);

      // Property owner (non-admin) cannot call admin endpoint -> 403
      const nonAdminHost = await handleAdminListingPatch({
        listingId: 'prop_host_1',
        updates: { price: 15000 },
        user: { uid: 'host_owner_1', email: 'owner@moz.mz', emailVerified: true },
        adminDb: db,
      });
      expect(nonAdminHost.statusCode).toBe(403);

      // Verified master admin succeeds inside Admin Console endpoint and logs audit trail
      const adminOk = await handleAdminListingPatch({
        listingId: 'prop_host_1',
        updates: {
          title: 'Spanish Villa Belo Horizonte — Admin Verified',
          price: 11200,
          minNights: 2,
          status: 'published',
        },
        user: {
          uid: 'master_admin_uid',
          email: 'mozbookinfo@gmail.com',
          emailVerified: true,
        },
        adminDb: db,
      });

      expect(adminOk.statusCode).toBe(200);
      expect(adminOk.body.success).toBe(true);
      expect(listings.get('prop_host_1')?.price).toBe(11200);
      expect(listings.get('prop_host_1')?.minNights).toBe(2);
      expect(listings.get('prop_host_1')?.updatedByAdmin?.email).toBe('mozbookinfo@gmail.com');
      expect(auditLogs.length).toBe(1);
      expect(auditLogs[0].data.action).toBe('ADMIN_UPDATE_LISTING');
      expect(auditLogs[0].data.targetId).toBe('prop_host_1');
    });

    it('Authorization Test 5: Admin Operations Console (/admin/properties) edits strictly via /api/admin/listings/:id instead of host client writes', () => {
      const adminServiceSrc = readSrc('src/services/adminService.ts');
      const adminPropsSrc = readSrc('src/pages/admin/AdminProperties.tsx');
      const listingServiceSrc = readSrc('src/services/listingService.ts');

      expect(adminServiceSrc).toContain('async updateListingAsAdmin(');
      expect(adminServiceSrc).toContain('/api/admin/listings/${listingId}');
      expect(adminPropsSrc).toContain('adminService.updateListingAsAdmin');
      expect(adminPropsSrc).not.toContain('updateListing(');
      expect(listingServiceSrc).toContain('fetch(`/api/listings/${id}`');
    });
  });

  // =========================================================================
  // 6 CONFIGURED AVAILABILITY WINDOW ENFORCEMENT TESTS
  // =========================================================================
  describe('Configured Availability Window Enforcement — Frontend & Authoritative Backend', () => {
    const createMockFirestoreForListing = (listingData: Record<string, any>) => {
      const writes: Array<{ path: string; data: any }> = [];
      const db = {
        collection: (collName: string) => ({
          doc: (docId: string) => ({
            id: docId,
            path: `${collName}/${docId}`,
            get: async () => {
              if (collName === 'inventory_stay_slots') {
                return { exists: true, data: () => ({ confirmedUnits: 0, holds: [] }) };
              }
              return { exists: false, data: () => undefined };
            },
          }),
          where: () => ({
            get: async () => ({ empty: true, forEach: () => {} }),
          }),
        }),
        runTransaction: async (fn: (tx: any) => Promise<any>) => {
          const tx = {
            get: async (ref: any) => {
              if (ref.path.startsWith('listings/')) {
                return { exists: true, data: () => listingData };
              }
              if (ref.path.startsWith('users/')) {
                return { exists: false, data: () => undefined };
              }
              if (ref.path.startsWith('inventory_stay_slots/')) {
                return { exists: true, data: () => ({ confirmedUnits: 0, holds: [] }) };
              }
              return { exists: false, data: () => undefined };
            },
            set: (ref: any, data: any) => {
              writes.push({ path: ref.path, data });
            },
          };
          return fn(tx);
        },
      };
      return { db, writes };
    };

    const buildNightsList = (start: string, end: string): string[] => {
      const startMs = Date.parse(`${start}T00:00:00.000Z`);
      const endMs = Date.parse(`${end}T00:00:00.000Z`);
      const nights: string[] = [];
      for (let ms = startMs; ms < endMs; ms += 86400000) {
        nights.push(new Date(ms).toISOString().split('T')[0]);
      }
      return nights;
    };

    it('Window Test 1: rejects check-in earlier than configured availableFrom in both reservation paths', async () => {
      const today = getTodayInMaputoIso();
      const availableFrom = addDaysToIsoDate(today, 10);
      const availableTo = addDaysToIsoDate(today, 25);
      const earlyCheckIn = addDaysToIsoDate(today, 8);
      const checkOut = addDaysToIsoDate(today, 13);

      const frontendCheck = validateBookingDateRange({
        checkInDate: earlyCheckIn,
        checkOutDate: checkOut,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
      });
      expect(frontendCheck.valid).toBe(false);
      expect(frontendCheck.error).toContain('cannot be earlier than');

      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'prop_window_1',
            listingTitle: 'Configured Window Villa',
            hostId: 'host_1',
            startDate: earlyCheckIn,
            endDate: checkOut,
            nights: 5,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'guest_w1',
            customerName: 'Guest',
            customerEmail: 'guest@test.mz',
            customerPhone: '+258840000001',
            totalAmount: 25000,
            status: 'published',
            availableFrom,
            availableTo,
            hasConfiguredBookingWindow: true,
          },
          buildNightsList(earlyCheckIn, checkOut),
          'bk_win_early',
          'MB-STAY-100001',
          Date.now(),
          new Date().toISOString(),
          new Date(Date.now() + 900000).toISOString()
        )
      ).toThrowError(InventoryError);

      const { db, writes } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 5000,
        totalLodgeUnits: 2,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      await expect(
        reserveStayInventory({
          listingId: 'prop_window_1',
          listingTitle: 'Configured Window Villa',
          hostId: 'host_1',
          startDate: earlyCheckIn,
          endDate: checkOut,
          nights: 5,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w1',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000001',
          totalAmount: 25000,
          hasConfiguredBookingWindow: false, // Spoofed client flag must be ignored by Firestore transaction
        })
      ).rejects.toMatchObject({ name: 'InventoryError', statusCode: 400 });
      expect(writes).toHaveLength(0);
    });

    it('Window Test 2: rejects checkout later than configured availableTo in both reservation paths', async () => {
      const today = getTodayInMaputoIso();
      const availableFrom = addDaysToIsoDate(today, 10);
      const availableTo = addDaysToIsoDate(today, 20);
      const checkIn = addDaysToIsoDate(today, 18);
      const lateCheckOut = addDaysToIsoDate(today, 22);

      const frontendCheck = validateBookingDateRange({
        checkInDate: checkIn,
        checkOutDate: lateCheckOut,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
      });
      expect(frontendCheck.valid).toBe(false);
      expect(frontendCheck.error).toContain('cannot be later than');

      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'prop_window_2',
            listingTitle: 'Configured Window Villa',
            hostId: 'host_1',
            startDate: checkIn,
            endDate: lateCheckOut,
            nights: 4,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'guest_w2',
            customerName: 'Guest',
            customerEmail: 'guest@test.mz',
            customerPhone: '+258840000002',
            totalAmount: 20000,
            status: 'published',
            availableFrom,
            availableTo,
            hasConfiguredBookingWindow: true,
          },
          buildNightsList(checkIn, lateCheckOut),
          'bk_win_late',
          'MB-STAY-100002',
          Date.now(),
          new Date().toISOString(),
          new Date(Date.now() + 900000).toISOString()
        )
      ).toThrowError(InventoryError);

      const { db, writes } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 5000,
        totalLodgeUnits: 2,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      await expect(
        reserveStayInventory({
          listingId: 'prop_window_2',
          listingTitle: 'Configured Window Villa',
          hostId: 'host_1',
          startDate: checkIn,
          endDate: lateCheckOut,
          nights: 4,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w2',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000002',
          totalAmount: 20000,
        })
      ).rejects.toMatchObject({ name: 'InventoryError', statusCode: 400 });
      expect(writes).toHaveLength(0);
    });

    it('Window Test 3: accepts stays falling entirely inside configured booking window (including boundary dates)', async () => {
      const today = getTodayInMaputoIso();
      const availableFrom = addDaysToIsoDate(today, 10);
      const availableTo = addDaysToIsoDate(today, 14);

      const memBooking = reserveStayInventoryInMemory(
        {
          listingId: 'prop_window_3',
          listingTitle: 'Boundary Stay Villa',
          hostId: 'host_1',
          startDate: availableFrom,
          endDate: availableTo,
          nights: 4,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w3_mem',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000003',
          totalAmount: 20000,
          status: 'published',
          minNights: 2,
          availableFrom,
          availableTo,
          hasConfiguredBookingWindow: true,
        },
        buildNightsList(availableFrom, availableTo),
        'bk_win_exact_mem',
        'MB-STAY-100003',
        Date.now(),
        new Date().toISOString(),
        new Date(Date.now() + 900000).toISOString()
      );
      expect(memBooking.id).toBe('bk_win_exact_mem');

      const { db, writes } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 5000,
        totalLodgeUnits: 2,
        minNights: 2,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      const dbBooking = await reserveStayInventory({
        listingId: 'prop_window_3',
        listingTitle: 'Boundary Stay Villa',
        hostId: 'host_1',
        startDate: availableFrom,
        endDate: availableTo,
        nights: 4,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'guest_w3_db',
        customerName: 'Guest',
        customerEmail: 'guest@test.mz',
        customerPhone: '+258840000003',
        totalAmount: 20000,
      });

      expect('nights' in dbBooking && dbBooking.nights).toBe(4);
      expect(writes.some((w) => w.path.startsWith('bookings/'))).toBe(true);
    });

    it('Window Test 4: accepts reservations when no booking window is configured and other rules pass', async () => {
      const today = getTodayInMaputoIso();
      const checkIn = addDaysToIsoDate(today, 30);
      const checkOut = addDaysToIsoDate(today, 33);

      const memBooking = reserveStayInventoryInMemory(
        {
          listingId: 'prop_no_window',
          listingTitle: 'Flexible Open Listing',
          hostId: 'host_1',
          startDate: checkIn,
          endDate: checkOut,
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w4_mem',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000004',
          totalAmount: 15000,
          status: 'published',
          minNights: 2,
          hasConfiguredBookingWindow: false,
        },
        buildNightsList(checkIn, checkOut),
        'bk_nowin_mem',
        'MB-STAY-100004',
        Date.now(),
        new Date().toISOString(),
        new Date(Date.now() + 900000).toISOString()
      );
      expect(memBooking.id).toBe('bk_nowin_mem');

      const { db } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 5000,
        totalLodgeUnits: 2,
        minNights: 2,
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      const dbBooking = await reserveStayInventory({
        listingId: 'prop_no_window',
        listingTitle: 'Flexible Open Listing',
        hostId: 'host_1',
        startDate: checkIn,
        endDate: checkOut,
        nights: 3,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'guest_w4_db',
        customerName: 'Guest',
        customerEmail: 'guest@test.mz',
        customerPhone: '+258840000004',
        totalAmount: 15000,
      });
      expect('nights' in dbBooking && dbBooking.nights).toBe(3);
    });

    it('Window Test 5: legacy synthetic 90-day values without hasConfiguredBookingWindow do not block valid future stays', async () => {
      const today = getTodayInMaputoIso();
      const syntheticStart = '2026-10-16';
      const syntheticEnd = '2027-01-14';
      const checkIn = addDaysToIsoDate(today, 180);
      const checkOut = addDaysToIsoDate(today, 183);

      // Even though checkIn/checkOut are outside the legacy synthetic 90-day dates,
      // hasConfiguredBookingWindow is not true so reservations succeed.
      const memBooking = reserveStayInventoryInMemory(
        {
          listingId: 'prop_legacy_90',
          listingTitle: 'Legacy Synthetic Window Property',
          hostId: 'host_1',
          startDate: checkIn,
          endDate: checkOut,
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w5_mem',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000005',
          totalAmount: 18000,
          status: 'published',
          availableFrom: syntheticStart,
          availableTo: syntheticEnd,
          hasConfiguredBookingWindow: false,
        },
        buildNightsList(checkIn, checkOut),
        'bk_legacy_mem',
        'MB-STAY-100005',
        Date.now(),
        new Date().toISOString(),
        new Date(Date.now() + 900000).toISOString()
      );
      expect(memBooking.id).toBe('bk_legacy_mem');

      const { db } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 6000,
        totalLodgeUnits: 2,
        availableFrom: syntheticStart,
        availableTo: syntheticEnd,
        // legacy documents have no hasConfiguredBookingWindow: true
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      const dbBooking = await reserveStayInventory({
        listingId: 'prop_legacy_90',
        listingTitle: 'Legacy Synthetic Window Property',
        hostId: 'host_1',
        startDate: checkIn,
        endDate: checkOut,
        nights: 3,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'guest_w5_db',
        customerName: 'Guest',
        customerEmail: 'guest@test.mz',
        customerPhone: '+258840000005',
        totalAmount: 18000,
      });
      expect('nights' in dbBooking && dbBooking.nights).toBe(3);
    });

    it('Window Test 6: reserveStayInventory and reserveStayInventoryInMemory enforce identical window, minNights, and blockedDate parity', async () => {
      const today = getTodayInMaputoIso();
      const availableFrom = addDaysToIsoDate(today, 5);
      const availableTo = addDaysToIsoDate(today, 15);
      const blockedNight = addDaysToIsoDate(today, 9);

      // Inside configured window & minNights satisfied, but hits blockedDates on Firestore path
      const validIn = addDaysToIsoDate(today, 8);
      const validOut = addDaysToIsoDate(today, 11);

      const { db } = createMockFirestoreForListing({
        status: 'published',
        hostId: 'host_1',
        price: 5000,
        totalLodgeUnits: 2,
        minNights: 2,
        availableFrom,
        availableTo,
        hasConfiguredBookingWindow: true,
        blockedDates: [blockedNight],
      });
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

      await expect(
        reserveStayInventory({
          listingId: 'prop_parity',
          listingTitle: 'Parity Property',
          hostId: 'host_1',
          startDate: validIn,
          endDate: validOut,
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w6',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000006',
          totalAmount: 15000,
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      // In-memory and Firestore both reject minNights failure inside configured window
      const shortOut = addDaysToIsoDate(today, 6);
      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'prop_parity',
            listingTitle: 'Parity Property',
            hostId: 'host_1',
            startDate: availableFrom,
            endDate: shortOut,
            nights: 1,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'guest_w6',
            customerName: 'Guest',
            customerEmail: 'guest@test.mz',
            customerPhone: '+258840000006',
            totalAmount: 5000,
            status: 'published',
            minNights: 2,
            availableFrom,
            availableTo,
            hasConfiguredBookingWindow: true,
          },
          buildNightsList(availableFrom, shortOut),
          'bk_parity_short',
          'MB-STAY-100006',
          Date.now(),
          new Date().toISOString(),
          new Date(Date.now() + 900000).toISOString()
        )
      ).toThrowError(/at least 2 nights/);

      await expect(
        reserveStayInventory({
          listingId: 'prop_parity',
          listingTitle: 'Parity Property',
          hostId: 'host_1',
          startDate: availableFrom,
          endDate: shortOut,
          nights: 1,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_w6',
          customerName: 'Guest',
          customerEmail: 'guest@test.mz',
          customerPhone: '+258840000006',
          totalAmount: 5000,
        })
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('at least 2 nights') });
    });
  });
});
