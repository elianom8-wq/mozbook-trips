import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDocs,
  getDoc,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  limitToLast,
  documentId,
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { auth } from '../../src/firebase';
import {
  subscribeToListings,
  clearListingsSubscriptionCache,
} from '../../src/services/listingService';
import {
  getActivitiesTrips,
  getPublishedActivitiesTrips,
  clearPublishedActivitiesCache,
} from '../../src/services/activityTripService';
import {
  travelGroupService,
  clearTravelGroupCache,
} from '../../src/services/travelGroupService';
import {
  subscribeToUserConversations,
  subscribeToConversationMessages,
  markConversationAsRead,
  DEFAULT_CONVERSATIONS_LIMIT,
  DEFAULT_MESSAGES_LIMIT,
} from '../../src/services/messagingService';
import { adminService } from '../../src/services/adminService';
import {
  BOOKING_POLL_DELAYS_MS,
  getBookingPollDelayMs,
} from '../../src/pages/BookingStatusPage';

const mockGetDocs = vi.mocked(getDocs);
const mockGetDoc = vi.mocked(getDoc);
const mockOnSnapshot = vi.mocked(onSnapshot);
const mockOnAuthStateChanged = vi.mocked(onAuthStateChanged);
const mockQuery = vi.mocked(query);
const mockWhere = vi.mocked(where);
const mockOrderBy = vi.mocked(orderBy);
const mockLimit = vi.mocked(limit);
const mockLimitToLast = vi.mocked(limitToLast);
const mockDocumentId = vi.mocked(documentId);

const readSrc = (relPath: string) =>
  fs.readFileSync(path.resolve(__dirname, '../..', relPath), 'utf-8');

function makeSnap(items: Array<{ id: string; data: Record<string, any> }>): any {
  const docs = items.map((item) => ({
    id: item.id,
    exists: () => true,
    data: () => item.data,
    ref: { id: item.id, path: `mock/${item.id}` },
  }));
  return {
    empty: docs.length === 0,
    size: docs.length,
    docs,
    forEach: (cb: (d: any) => void) => docs.forEach(cb),
  };
}

describe('Stage 2C: Remaining Firestore Read Optimisations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearListingsSubscriptionCache();
    clearPublishedActivitiesCache();
    clearTravelGroupCache();
    adminService.clearCache();
    (auth as any).currentUser = null;
    if (typeof localStorage !== 'undefined') {
      localStorage.clear();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    (auth as any).currentUser = null;
  });

  describe('1. Home & Discover shared listings subscription & cache', () => {
    it('shares one live onSnapshot listener across concurrent callers and unsubscribes on last detach', () => {
      const unsubSpy = vi.fn();
      let snapshotCb: ((snap: any) => void) | null = null;
      mockOnSnapshot.mockImplementationOnce((_q: any, onNext: any) => {
        snapshotCb = onNext;
        return unsubSpy;
      });

      const receivedA: any[] = [];
      const receivedB: any[] = [];
      const unsubA = subscribeToListings((items) => receivedA.push(items), {
        lightweight: true,
        cacheTtlMs: 60_000,
      });
      const unsubB = subscribeToListings((items) => receivedB.push(items), {
        lightweight: true,
        cacheTtlMs: 60_000,
      });

      expect(mockOnSnapshot).toHaveBeenCalledTimes(1);

      snapshotCb!(
        makeSnap([
          { id: 'pub-1', data: { title: 'Tofo Villa', status: 'published', price: 9000 } },
          { id: 'draft-1', data: { title: 'Hidden Draft', status: 'draft', price: 4000 } },
        ])
      );

      expect(receivedA).toHaveLength(1);
      expect(receivedB).toHaveLength(1);
      expect(receivedA[0].map((l: any) => l.id)).toEqual(['pub-1']);
      expect(receivedB[0].map((l: any) => l.id)).toEqual(['pub-1']);

      unsubA();
      expect(unsubSpy).not.toHaveBeenCalled();

      unsubB();
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    });

    it('reuses cached published snapshot on navigation within TTL and bypasses on forceRefresh', () => {
      const unsubSpy = vi.fn();
      mockOnSnapshot.mockImplementation((_q: any, onNext: any) => {
        onNext(
          makeSnap([
            { id: 'pub-nav', data: { title: 'Bazaruto Lodge', status: 'published', price: 15000 } },
          ])
        );
        return unsubSpy;
      });

      const homeUnsub = subscribeToListings(() => {}, {
        lightweight: true,
        cacheTtlMs: 60_000,
      });
      homeUnsub();
      expect(mockOnSnapshot).toHaveBeenCalledTimes(1);

      const discoverReceived: any[] = [];
      const discoverUnsub = subscribeToListings((items) => discoverReceived.push(...items), {
        lightweight: true,
        cacheTtlMs: 60_000,
      });
      expect(mockOnSnapshot).toHaveBeenCalledTimes(1);
      expect(discoverReceived.map((l) => l.id)).toEqual(['pub-nav']);
      discoverUnsub();

      const retryUnsub = subscribeToListings(() => {}, {
        lightweight: true,
        cacheTtlMs: 60_000,
        forceRefresh: true,
      });
      expect(mockOnSnapshot).toHaveBeenCalledTimes(2);
      retryUnsub();
    });

    it('wires cacheTtlMs and forceRefresh retry in Home.tsx and Discover.tsx', () => {
      const homeSrc = readSrc('src/pages/Home.tsx');
      const discoverSrc = readSrc('src/pages/Discover.tsx');
      expect(homeSrc).toContain('cacheTtlMs: 60_000');
      expect(homeSrc).toContain('forceRefresh: subscriptionNonce > 0');
      expect(discoverSrc).toContain('cacheTtlMs: 60_000');
      expect(discoverSrc).toContain('forceRefresh: listingSubNonce > 0');
    });
  });

  describe('2. Activities catalogue shared caching & bounded retrieval', () => {
    it('bounds public published queries, coalesces concurrent requests, and reuses 60s cache', async () => {
      let resolveDocs!: (snap: any) => void;
      mockGetDocs.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDocs = resolve;
          })
      );

      const p1 = getPublishedActivitiesTrips();
      const p2 = getPublishedActivitiesTrips('Tofo');
      const p3 = getActivitiesTrips({ status: 'published' });

      expect(mockGetDocs).toHaveBeenCalledTimes(1);
      expect(mockWhere).toHaveBeenCalledWith('status', '==', 'published');
      expect(mockLimit).toHaveBeenCalledWith(100);

      resolveDocs(
        makeSnap([
          { id: 'act-1', data: { title: 'Ocean Safari', city: 'Tofo', category: 'Marine', status: 'published', type: 'activity' } },
          { id: 'act-2', data: { title: 'City Walk', city: 'Maputo', category: 'Culture', status: 'published', type: 'trip' } },
          { id: 'act-draft', data: { title: 'Secret Draft', city: 'Tofo', category: 'Marine', status: 'draft', type: 'activity' } },
        ])
      );

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1.map((a) => a.id)).toEqual(['act-1', 'act-2']);
      expect(r2.map((a) => a.id)).toEqual(['act-1']);
      expect(r3.map((a) => a.id)).toEqual(['act-1', 'act-2']);

      // Subsequent read uses cache
      const r4 = await getPublishedActivitiesTrips('Maputo');
      expect(r4.map((a) => a.id)).toEqual(['act-2']);
      expect(mockGetDocs).toHaveBeenCalledTimes(1);

      // forceRefresh bypasses cache
      mockGetDocs.mockResolvedValueOnce(
        makeSnap([{ id: 'act-3', data: { title: 'Dhow Cruise', city: 'Vilankulo', category: 'Boat', status: 'published', type: 'trip' } }])
      );
      const r5 = await getPublishedActivitiesTrips(undefined, undefined, { forceRefresh: true });
      expect(r5.map((a) => a.id)).toEqual(['act-3']);
      expect(mockGetDocs).toHaveBeenCalledTimes(2);
    });

    it('MozBookTrips.tsx reuses shared getPublishedActivitiesTrips helper', () => {
      const tripsSrc = readSrc('src/pages/MozBookTrips.tsx');
      expect(tripsSrc).toContain('getPublishedActivitiesTrips(');
    });
  });

  describe('3. Travel Companion batching, recipient filtering & caching', () => {
    it('batches getUserGroups() with documentId() and groupId in-queries instead of N+1 loops', async () => {
      mockGetDocs
        .mockResolvedValueOnce(
          makeSnap([
            { id: 'm1', data: { groupId: 'g1', userId: 'u1', status: 'active' } },
            { id: 'm2', data: { groupId: 'g2', userId: 'u1', status: 'active' } },
          ])
        )
        .mockResolvedValueOnce(
          makeSnap([
            { id: 'g1', data: { id: 'g1', name: 'Tofo Trip', ownerId: 'u1', startDate: '2027-01-10', endDate: '2027-01-15', membersCount: 1 } },
            { id: 'g2', data: { id: 'g2', name: 'Vilankulo Trip', ownerId: 'u2', startDate: '2027-01-05', endDate: '2027-01-08', membersCount: 1 } },
          ])
        )
        .mockResolvedValueOnce(
          makeSnap([
            { id: 'gm1', data: { groupId: 'g1', userId: 'u1', status: 'active' } },
            { id: 'gm2', data: { groupId: 'g1', userId: 'u3', status: 'active' } },
            { id: 'gm3', data: { groupId: 'g2', userId: 'u1', status: 'active' } },
          ])
        );

      const groups = await travelGroupService.getUserGroups('u1', 'u1@example.com');

      // Exactly 3 queries total (memberships + batched groups + batched members) instead of 1 + 2*N = 5
      expect(mockGetDocs).toHaveBeenCalledTimes(3);
      expect(mockGetDoc).not.toHaveBeenCalled();
      expect(mockDocumentId).toHaveBeenCalled();
      expect(mockWhere).toHaveBeenCalledWith('__name__', 'in', ['g1', 'g2']);
      expect(mockWhere).toHaveBeenCalledWith('groupId', 'in', ['g1', 'g2']);
      expect(groups.map((g) => g.id)).toEqual(['g2', 'g1']);
      expect(groups.find((g) => g.id === 'g1')?.membersCount).toBe(2);
      expect(groups.find((g) => g.id === 'g2')?.membersCount).toBe(1);

      // Reusing cached group & member data triggers zero extra Firestore reads
      const cachedGroup = await travelGroupService.getTravelGroup('g1');
      const cachedMembers = await travelGroupService.getGroupMembers('g1');
      expect(cachedGroup?.id).toBe('g1');
      expect(cachedMembers).toHaveLength(2);
      expect(mockGetDoc).not.toHaveBeenCalled();
      expect(mockGetDocs).toHaveBeenCalledTimes(3);
    });

    it('filters getUserPendingInvitations strictly by authenticated recipient server-side', async () => {
      mockGetDocs.mockResolvedValueOnce(
        makeSnap([
          { id: 'inv-1', data: { id: 'inv-1', status: 'pending', inviteeIdentifier: 'guest@example.com', groupId: 'g1' } },
          { id: 'inv-other', data: { id: 'inv-other', status: 'pending', inviteeIdentifier: 'other@example.com', groupId: 'g2' } },
        ])
      );

      const results = await travelGroupService.getUserPendingInvitations('uid-guest', 'Guest@Example.com');

      expect(mockWhere).toHaveBeenCalledWith('status', '==', 'pending');
      expect(mockWhere).toHaveBeenCalledWith('inviteeIdentifier', 'in', ['Guest@Example.com', 'guest@example.com', 'uid-guest']);
      expect(mockLimit).toHaveBeenCalledWith(50);
      expect(results.map((i) => i.id)).toEqual(['inv-1']);
    });
  });

  describe('4. Messaging limits, shared streams & single auth listener hub', () => {
    it('shares one onAuthStateChanged listener, applies limits, and deduplicates message streams', () => {
      const authUnsub = vi.fn();
      mockOnAuthStateChanged.mockImplementationOnce(() => authUnsub);
      (auth as any).currentUser = { uid: 'u-msg' };

      const convUnsub = vi.fn();
      const msgUnsub = vi.fn();
      mockOnSnapshot
        .mockImplementationOnce(() => convUnsub)
        .mockImplementationOnce(() => msgUnsub);

      const u1 = subscribeToUserConversations('u-msg', 'Guest', () => {});
      const u2 = subscribeToUserConversations('u-msg', 'Guest', () => {});
      const m1 = subscribeToConversationMessages('conv-1', () => {});
      const m2 = subscribeToConversationMessages('conv-1', () => {});

      expect(mockOnAuthStateChanged).toHaveBeenCalledTimes(1);
      expect(mockOnSnapshot).toHaveBeenCalledTimes(2);
      expect(mockLimit).toHaveBeenCalledWith(DEFAULT_CONVERSATIONS_LIMIT);
      expect(mockOrderBy).toHaveBeenCalledWith('timestampMs', 'asc');
      expect(mockLimitToLast).toHaveBeenCalledWith(DEFAULT_MESSAGES_LIMIT);

      u1();
      m1();
      expect(convUnsub).not.toHaveBeenCalled();
      expect(msgUnsub).not.toHaveBeenCalled();
      expect(authUnsub).not.toHaveBeenCalled();

      u2();
      expect(convUnsub).toHaveBeenCalledTimes(1);
      expect(authUnsub).not.toHaveBeenCalled();

      m2();
      expect(msgUnsub).toHaveBeenCalledTimes(1);
      expect(authUnsub).toHaveBeenCalledTimes(1);
    });

    it('bounds markConversationAsRead unread messages query with limit(50)', async () => {
      mockGetDoc.mockResolvedValueOnce({ exists: () => false, id: 'conv-1', data: () => undefined } as any);
      mockGetDocs.mockResolvedValueOnce(makeSnap([]));

      await markConversationAsRead('conv-1', 'u-msg');

      expect(mockQuery).toHaveBeenCalled();
      expect(mockWhere).toHaveBeenCalledWith('read', '==', false);
      expect(mockLimit).toHaveBeenCalledWith(50);
    });
  });

  describe('5. Host notifications server-side ordering & limit', () => {
    it('GET /api/partner/notifications applies server-side orderBy and limit with bounded fallback', () => {
      const serverSrc = readSrc('server.ts');
      const start = serverSrc.indexOf('app.get("/api/partner/notifications"');
      const end = serverSrc.indexOf('app.post("/api/partner/notifications/:notificationId/read"');
      const handlerSrc = serverSrc.slice(start, end);

      expect(handlerSrc).toContain('.where("hostId", "==", targetHostId)');
      expect(handlerSrc).toContain('.orderBy("createdAt", "desc")');
      expect(handlerSrc).toContain('.limit(safeLimit)');
      expect(handlerSrc).not.toContain('.slice(0, 50)');
      expect(handlerSrc).toContain('unreadCount');
    });
  });

  describe('6. Remaining admin reads: getAllHosts() narrows users scan safely', () => {
    it('filters users by role == host while still discovering partners lacking role === host', async () => {
      mockGetDocs
        .mockResolvedValueOnce(
          makeSnap([{ id: 'h-role', data: { role: 'host', displayName: 'Role Host', email: 'role@host.mz' } }])
        )
        .mockResolvedValueOnce(
          makeSnap([{ id: 'v1', data: { userId: 'h-verif', hostName: 'Verif Only Host', status: 'pending' } }])
        )
        .mockResolvedValueOnce(
          makeSnap([{ id: 'l1', data: { hostId: 'h-listing', hostName: 'Listing Only Host', status: 'draft' } }])
        )
        .mockResolvedValueOnce(
          makeSnap([{ id: 'a1', data: { hostId: 'h-act', hostName: 'Activity Only Host', status: 'published' } }])
        )
        .mockResolvedValueOnce(
          makeSnap([{ id: 'b1', data: { listingId: 'l1' } }])
        )
        .mockResolvedValueOnce(
          makeSnap([{ id: 'ab1', data: { hostId: 'h-act' } }])
        );

      const hosts = await adminService.getAllHosts({ forceRefresh: true });

      expect(mockWhere).toHaveBeenCalledWith('role', '==', 'host');
      const hostIds = hosts.map((h) => h.uid).sort();
      expect(hostIds).toEqual(['h-act', 'h-listing', 'h-role', 'h-verif']);
      expect(hosts.find((h) => h.uid === 'h-listing')?.propertyBookingsCount).toBe(1);
      expect(hosts.find((h) => h.uid === 'h-act')?.activityBookingsCount).toBe(1);
    });
  });

  describe('7. BookingStatusPage stepped backoff & visibility-aware polling', () => {
    it('uses stepped backoff capped at 8 automatic polls (60% fewer than 20 fixed 3s polls)', () => {
      expect(BOOKING_POLL_DELAYS_MS).toHaveLength(8);
      expect(getBookingPollDelayMs(0)).toBe(3000);
      expect(getBookingPollDelayMs(1)).toBe(4000);
      expect(getBookingPollDelayMs(2)).toBe(6000);
      expect(getBookingPollDelayMs(3)).toBe(10000);
      expect(getBookingPollDelayMs(7)).toBe(30000);
      expect(getBookingPollDelayMs(8)).toBeNull();
      expect(getBookingPollDelayMs(-1)).toBeNull();
    });

    it('pauses on hidden tabs, prevents overlap, stops on 403/404, and never sets paid client-side', () => {
      const src = readSrc('src/pages/BookingStatusPage.tsx');
      expect(src).toContain('document.hidden');
      expect(src).toContain("visibilitychange");
      expect(src).toContain('inFlightRef');
      expect(src).toContain('errorStatus === 403 || errorStatus === 404');
      expect(src).toContain('fetchAuthoritativeBookingStatus(bookingId)');
      expect(src).not.toContain("paymentStatus: 'paid'");
    });
  });
});
