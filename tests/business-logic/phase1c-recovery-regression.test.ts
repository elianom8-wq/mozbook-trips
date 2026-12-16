import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

// -----------------------------------------------------------------------------
// In-memory Admin DB & Transaction Spy for Inventory + Authorization Tests
// -----------------------------------------------------------------------------
let store: Record<string, Record<string, any>> = {
  activity_bookings: {},
  activities_trips: {},
  inventory_experience_slots: {},
  listings: {},
  special_offers: {},
  users: {},
  verifications: {},
  admin_audit_logs: {},
};

let txOpsLog: string[] = [];

function resetStore() {
  store = {
    activity_bookings: {},
    activities_trips: {},
    inventory_experience_slots: {},
    listings: {},
    special_offers: {},
    users: {},
    verifications: {},
    admin_audit_logs: {},
  };
  txOpsLog = [];
}

function createFakeAdminDb() {
  return {
    collection: (collName: string) => ({
      doc: (docId?: string) => {
        const id = docId || `auto_${Math.random().toString(36).slice(2, 9)}`;
        return {
          _coll: collName,
          id,
          get: async () => {
            const data = store[collName]?.[id];
            return { exists: Boolean(data), id, data: () => data };
          },
          set: async (data: any, opts?: { merge?: boolean }) => {
            if (!store[collName]) store[collName] = {};
            store[collName][id] = opts?.merge
              ? { ...(store[collName][id] || {}), ...data, id }
              : { ...data, id };
          },
          update: async (updates: any) => {
            if (!store[collName]?.[id]) throw new Error(`Missing doc ${collName}/${id}`);
            store[collName][id] = { ...store[collName][id], ...updates };
          },
          delete: async () => {
            if (store[collName]) delete store[collName][id];
          },
        };
      },
      where: (field: string, _op: string, value: any) => ({
        get: async () => {
          const docs = Object.entries(store[collName] || {})
            .filter(([, item]) => item?.[field] === value)
            .map(([id, item]) => ({ id, data: () => item }));
          return { empty: docs.length === 0, size: docs.length, docs };
        },
      }),
    }),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        update: (ref: any, updates: any) => {
          ops.push(() => {
            store[ref._coll][ref.id] = { ...store[ref._coll][ref.id], ...updates };
          });
        },
        set: (ref: any, data: any) => {
          ops.push(() => {
            store[ref._coll][ref.id] = { ...(store[ref._coll][ref.id] || {}), ...data, id: ref.id };
          });
        },
        commit: async () => ops.forEach((fn) => fn()),
      };
    },
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      let sawWrite = false;
      const tx = {
        get: async (ref: any) => {
          txOpsLog.push(`GET:${ref._coll}/${ref.id}`);
          if (sawWrite) {
            throw new Error('Firestore transaction invariant violated: read after write!');
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          sawWrite = true;
          txOpsLog.push(`SET:${ref._coll}/${ref.id}`);
          if (!store[ref._coll]) store[ref._coll] = {};
          store[ref._coll][ref.id] = opts?.merge
            ? { ...(store[ref._coll][ref.id] || {}), ...data, id: ref.id }
            : { ...data, id: ref.id };
        },
        update: (ref: any, updates: any) => {
          sawWrite = true;
          txOpsLog.push(`UPDATE:${ref._coll}/${ref.id}`);
          store[ref._coll][ref.id] = { ...store[ref._coll][ref.id], ...updates };
        },
      };
      return cb(tx);
    },
  };
}

vi.mock('../../src/server/paymentService', () => ({
  getPrivilegedFirestore: vi.fn(() => createFakeAdminDb()),
  isUserAdmin: vi.fn((u: any) => u?.email === 'mozbookinfo@gmail.com'),
}));

let mockAuthUser: any = {
  uid: 'host_1',
  email: 'host1@mozbook.mz',
  getIdToken: vi.fn(async () => 'token_123'),
};

const { clientWriteSpy } = vi.hoisted(() => ({
  clientWriteSpy: vi.fn(async () => {
    throw new Error('Unsafe direct client Firestore write must never be called!');
  }),
}));

vi.mock('../../src/firebase', () => ({
  db: { _mockClientDb: true },
  auth: {
    get currentUser() {
      return mockAuthUser;
    },
  },
}));

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, name) => ({ name })),
  doc: vi.fn((_db, name, id) => ({ name, id })),
  getDocs: vi.fn(async () => ({ empty: true, docs: [], forEach: () => {} })),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => null })),
  addDoc: clientWriteSpy,
  setDoc: clientWriteSpy,
  updateDoc: clientWriteSpy,
  deleteDoc: clientWriteSpy,
  writeBatch: vi.fn(() => ({ update: clientWriteSpy, commit: clientWriteSpy })),
  query: vi.fn(() => ({})),
  where: vi.fn(() => ({})),
  orderBy: vi.fn(() => ({})),
  serverTimestamp: vi.fn(() => ({ _methodName: 'serverTimestamp' })),
  onSnapshot: vi.fn(),
}));

function createMemoryStorage() {
  const map: Record<string, string> = {};
  return {
    getItem: (k: string) => (k in map ? map[k] : null),
    setItem: (k: string, v: string) => {
      map[k] = String(v);
    },
    removeItem: (k: string) => {
      delete map[k];
    },
    clear: () => {
      for (const k of Object.keys(map)) delete map[k];
    },
    key: (i: number) => Object.keys(map)[i] || null,
    get length() {
      return Object.keys(map).length;
    },
  };
}

// @ts-ignore
globalThis.localStorage = createMemoryStorage();

import { rescheduleExperienceBooking, InventoryError } from '../../src/server/inventoryService';
import {
  handleListingDelete,
  handleActivityTripDelete,
} from '../../src/server/listingAuthorization';
import {
  createActivityTrip,
  updateActivityTrip,
  deleteActivityTrip,
} from '../../src/services/activityTripService';
import { deleteTransportService } from '../../src/services/transportService';
import { deleteTravelPackage } from '../../src/services/dmcService';
import {
  deleteListing,
  syncHostListingsVerification,
  updateVerificationStatus,
} from '../../src/services/listingService';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';
import {
  evaluateCancellationSettlement,
  formatTimestampInMaputoCat,
} from '../../src/types/cancellationPolicy';

describe('Phase 1C Remediation Recovery Regression Suite', () => {
  beforeEach(() => {
    resetStore();
    clientWriteSpy.mockClear();
    localStorage.clear();
    mockAuthUser = {
      uid: 'host_1',
      email: 'host1@mozbook.mz',
      getIdToken: vi.fn(async () => 'token_123'),
    };
  });

  // =========================================================================
  // A. Rescheduled Unpaid Holds in inventoryService.ts
  // =========================================================================
  describe('A. rescheduleExperienceBooking unpaid hold preservation & transaction ordering', () => {
    it('reads both newSlotRef and oldSlotRef before any writes, preserves unpaid holdExpiresAt/paymentInFlight/inFlightUntil, and does not inflate confirmedSeats', async () => {
      const today = getTodayInMaputoIso();
      const oldDate = addDaysToIsoDate(today, 3);
      const newDate = addDaysToIsoDate(today, 5);
      const holdExpiresAt = new Date(Date.now() + 25 * 60 * 1000).toISOString();
      const inFlightUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();

      store.activities_trips['act_1'] = {
        id: 'act_1',
        hostId: 'host_1',
        type: 'activity',
        scheduleType: 'recurring',
        maxGuests: 10,
        mozbookAllocatedCapacity: 10,
      };
      store.activity_bookings['bk_hold_1'] = {
        id: 'bk_hold_1',
        activityId: 'act_1',
        userId: 'guest_1',
        hostId: 'host_1',
        date: oldDate,
        totalGuests: 3,
        status: 'pending',
        paymentStatus: 'unpaid',
        holdExpiresAt,
        paymentInFlight: true,
        paymentInFlightUntil: inFlightUntil,
      };
      store.inventory_experience_slots[`act_1_${oldDate}`] = {
        activityId: 'act_1',
        date: oldDate,
        confirmedSeats: 0,
        holds: [
          {
            bookingId: 'bk_hold_1',
            customerUserId: 'guest_1',
            seats: 3,
            status: 'hold',
            holdExpiresAt,
            paymentInFlight: true,
            inFlightUntil,
            createdAt: '2026-12-01T09:00:00.000Z',
          },
        ],
      };
      // Pre-populate newDate with 2 confirmed seats + 2 active unpaid holds
      store.inventory_experience_slots[`act_1_${newDate}`] = {
        activityId: 'act_1',
        date: newDate,
        confirmedSeats: 2,
        holds: [
          {
            bookingId: 'bk_confirmed_other',
            seats: 2,
            status: 'confirmed',
          },
          {
            bookingId: 'bk_hold_other',
            seats: 2,
            status: 'hold',
            holdExpiresAt: new Date(Date.now() + 600000).toISOString(),
          },
        ],
      };

      const res = await rescheduleExperienceBooking({
        bookingId: 'bk_hold_1',
        newDate,
        user: { uid: 'guest_1', email: 'guest@mozbook.mz' },
        initiatedBy: 'customer',
      });

      expect(res.success).toBe(true);
      expect(res.newDate).toBe(newDate);

      // Verify all GET operations preceded all SET/UPDATE operations
      const firstWriteIdx = txOpsLog.findIndex((op) => op.startsWith('SET:') || op.startsWith('UPDATE:'));
      const lastReadIdx = Math.max(
        ...txOpsLog.map((op, i) => (op.startsWith('GET:') ? i : -1))
      );
      expect(firstWriteIdx).toBeGreaterThan(-1);
      expect(lastReadIdx).toBeLessThan(firstWriteIdx);

      // Verify target slot preserved unpaid hold metadata and did NOT count unpaid holds as confirmedSeats
      const movedSlot = store.inventory_experience_slots[`act_1_${newDate}`];
      expect(movedSlot.confirmedSeats).toBe(2);
      const movedEntry = movedSlot.holds.find((h: any) => h.bookingId === 'bk_hold_1');
      expect(movedEntry).toBeDefined();
      expect(movedEntry.status).toBe('hold');
      expect(movedEntry.holdExpiresAt).toBe(holdExpiresAt);
      expect(movedEntry.paymentInFlight).toBe(true);
      expect(movedEntry.inFlightUntil).toBe(inFlightUntil);
      expect(movedEntry.createdAt).toBe('2026-12-01T09:00:00.000Z');

      // Verify old slot released the hold
      const oldSlot = store.inventory_experience_slots[`act_1_${oldDate}`];
      expect(oldSlot.holds).toHaveLength(0);
      expect(oldSlot.confirmedSeats).toBe(0);
    });

    it('rejects rescheduling an expired unpaid hold with 409 InventoryError', async () => {
      const today = getTodayInMaputoIso();
      const oldDate = addDaysToIsoDate(today, 2);
      const newDate = addDaysToIsoDate(today, 6);
      const expiredIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();

      store.activities_trips['act_1'] = {
        id: 'act_1',
        hostId: 'host_1',
        type: 'activity',
        scheduleType: 'recurring',
        maxGuests: 10,
      };
      store.activity_bookings['bk_expired'] = {
        id: 'bk_expired',
        activityId: 'act_1',
        userId: 'guest_1',
        hostId: 'host_1',
        date: oldDate,
        totalGuests: 2,
        status: 'pending',
        paymentStatus: 'unpaid',
        holdExpiresAt: expiredIso,
      };
      store.inventory_experience_slots[`act_1_${oldDate}`] = {
        activityId: 'act_1',
        date: oldDate,
        confirmedSeats: 0,
        holds: [
          {
            bookingId: 'bk_expired',
            seats: 2,
            status: 'hold',
            holdExpiresAt: expiredIso,
          },
        ],
      };

      await expect(
        rescheduleExperienceBooking({
          bookingId: 'bk_expired',
          newDate,
          user: { uid: 'guest_1' },
          initiatedBy: 'customer',
        })
      ).rejects.toThrow(InventoryError);
    });

    it('permits rescheduling when holdExpiresAt passed but paymentInFlight grace inFlightUntil is still active', async () => {
      const today = getTodayInMaputoIso();
      const oldDate = addDaysToIsoDate(today, 2);
      const newDate = addDaysToIsoDate(today, 4);
      const expiredHoldIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      const activeGraceIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      store.activities_trips['act_1'] = {
        id: 'act_1',
        hostId: 'host_1',
        type: 'activity',
        scheduleType: 'recurring',
        maxGuests: 8,
      };
      store.activity_bookings['bk_inflight'] = {
        id: 'bk_inflight',
        activityId: 'act_1',
        userId: 'guest_1',
        hostId: 'host_1',
        date: oldDate,
        totalGuests: 2,
        status: 'pending',
        paymentStatus: 'unpaid',
        holdExpiresAt: expiredHoldIso,
        paymentInFlight: true,
        paymentInFlightUntil: activeGraceIso,
      };
      store.inventory_experience_slots[`act_1_${oldDate}`] = {
        activityId: 'act_1',
        date: oldDate,
        confirmedSeats: 0,
        holds: [
          {
            bookingId: 'bk_inflight',
            seats: 2,
            status: 'hold',
            holdExpiresAt: expiredHoldIso,
            paymentInFlight: true,
            inFlightUntil: activeGraceIso,
          },
        ],
      };

      const res = await rescheduleExperienceBooking({
        bookingId: 'bk_inflight',
        newDate,
        user: { uid: 'guest_1' },
        initiatedBy: 'customer',
      });
      expect(res.success).toBe(true);
      const moved = store.inventory_experience_slots[`act_1_${newDate}`].holds[0];
      expect(moved.paymentInFlight).toBe(true);
      expect(moved.inFlightUntil).toBe(activeGraceIso);
    });
  });

  // =========================================================================
  // B. Authoritative Backend Delete Handlers & Fallback Removal
  // =========================================================================
  describe('B. Authenticated deletes and zero client Firestore write fallbacks', () => {
    it('enforces auth, showcase check, and ownership on handleListingDelete & handleActivityTripDelete', async () => {
      const adminDb = createFakeAdminDb();
      store.listings['prop_1'] = { id: 'prop_1', hostId: 'host_owner' };
      store.special_offers['offer_prop_1'] = { id: 'offer_prop_1', listingId: 'prop_1', enabled: true };
      store.activities_trips['act_real_1'] = { id: 'act_real_1', hostId: 'host_owner' };

      expect((await handleListingDelete({ listingId: 'prop_1', user: null, adminDb })).statusCode).toBe(401);
      expect((await handleListingDelete({ listingId: 'mock-1', user: { uid: 'host_owner' }, adminDb })).statusCode).toBe(400);
      expect((await handleListingDelete({ listingId: 'prop_1', user: { uid: 'stranger' }, adminDb })).statusCode).toBe(403);

      const okListing = await handleListingDelete({
        listingId: 'prop_1',
        user: { uid: 'host_owner', email: 'owner@mozbook.mz' },
        adminDb,
      });
      expect(okListing.statusCode).toBe(200);
      expect(store.listings['prop_1']).toBeUndefined();
      expect(store.special_offers['offer_prop_1']).toBeUndefined();

      expect((await handleActivityTripDelete({ activityId: 'act_real_1', user: null, adminDb })).statusCode).toBe(401);
      expect((await handleActivityTripDelete({ activityId: 'mock-2', user: { uid: 'host_owner' }, adminDb })).statusCode).toBe(400);
      expect((await handleActivityTripDelete({ activityId: 'act_real_1', user: { uid: 'stranger' }, adminDb })).statusCode).toBe(403);

      const okAct = await handleActivityTripDelete({
        activityId: 'act_real_1',
        user: { uid: 'host_owner', email: 'owner@mozbook.mz' },
        adminDb,
      });
      expect(okAct.statusCode).toBe(200);
      expect(store.activities_trips['act_real_1']).toBeUndefined();
    });

    it('rejects client service mutations when backend API is unavailable or returns 4xx/5xx instead of falling back to Firestore SDK', async () => {
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({ success: false, error: 'Backend unavailable' }),
      })) as any;

      await expect(
        createActivityTrip({
          hostId: 'host_1',
          hostName: 'Host',
          title: 'Dhow Cruise',
          category: 'Sailing',
          city: 'Vilankulo',
          duration: '3 hours',
          priceAdult: 3500,
          currency: 'MZN',
          type: 'activity',
          status: 'published',
        } as any)
      ).rejects.toThrow(/Backend unavailable/i);

      await expect(updateActivityTrip('real_act_1', { title: 'Updated' })).rejects.toThrow(/Backend unavailable/i);
      await expect(deleteActivityTrip('real_act_1')).rejects.toThrow(/Backend unavailable/i);
      await expect(deleteTransportService('real_tr_1')).rejects.toThrow(/Backend unavailable/i);
      await expect(deleteTravelPackage('real_pkg_1')).rejects.toThrow(/Backend unavailable/i);
      await expect(deleteListing('real_listing_1')).rejects.toThrow(/Backend unavailable/i);

      const syncRes = await syncHostListingsVerification('host_1', true);
      expect(syncRes.success).toBe(false);
      expect(syncRes.error).toContain('Backend unavailable');

      const verifyRes = await updateVerificationStatus('verif_1', 'host_1', 'verified');
      expect(verifyRes.success).toBe(false);
      expect(verifyRes.error).toContain('Backend unavailable');

      // Ensure zero client Firestore fallback writes occurred
      expect(clientWriteSpy).not.toHaveBeenCalled();
    });

    it('validates promotions in createActivityTrip for per_day, per_vehicle, per_trip, pricePerPersonMzn, and price models', async () => {
      const today = getTodayInMaputoIso();
      const nextWeek = addDaysToIsoDate(today, 7);
      const fetchMock = vi.fn(async (_url: any, opts: any) => ({
        ok: true,
        status: 201,
        json: async () => ({ success: true, activity: { id: 'srv_1', ...JSON.parse(opts.body) } }),
      }));
      globalThis.fetch = fetchMock as any;

      // Mismatched originalPrice against per_vehicle base rate (8000 vs 5000) must throw locally
      await expect(
        createActivityTrip({
          hostId: 'host_1',
          hostName: 'Fleet',
          title: '4x4 Transfer',
          category: 'Airport Transfer',
          city: 'Maputo',
          duration: '2 hours',
          pricingType: 'per_vehicle',
          pricePerBooking: 5000,
          priceAdult: 0,
          currency: 'MZN',
          type: 'transport',
          specialOffer: {
            enabled: true,
            offerType: 'fixed',
            originalPrice: 8000,
            specialPrice: 6000,
            discountAmount: 2000,
            discountPercent: 25,
            startDate: today,
            endDate: nextWeek,
          },
        } as any)
      ).rejects.toThrow(/does not match|originalPrice|regular price/i);

      // Valid offer on per_day model succeeds through /api/activities
      const created = await createActivityTrip({
        hostId: 'host_1',
        hostName: 'Fleet',
        title: 'Daily 4x4 Rental',
        category: 'Self Drive',
        city: 'Vilankulo',
        duration: '1 day',
        pricingType: 'per_day',
        price: 6000,
        priceAdult: 0,
        currency: 'MZN',
        type: 'transport',
        specialOffer: {
          enabled: true,
          offerType: 'fixed',
          originalPrice: 6000,
          specialPrice: 4800,
          discountAmount: 1200,
          discountPercent: 20,
          startDate: today,
          endDate: nextWeek,
        },
      } as any);
      expect(created.id).toBe('srv_1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('mounts DELETE /api/listings/:id and DELETE /api/activities/:id in server.ts', () => {
      const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
      expect(serverSrc).toContain('app.delete("/api/listings/:id"');
      expect(serverSrc).toContain('app.delete("/api/activities/:id"');
      expect(serverSrc).toContain('handleAdminSyncHostListings');
      expect(serverSrc).toContain('handleAdminVerifyHost');
    });
  });

  // =========================================================================
  // C. Hardened Local firestore.rules
  // =========================================================================
  describe('C. Hardened firestore.rules lockdowns & travel_groups rules', () => {
    it('blocks direct client writes on listings, special_offers, and activities_trips and hardens travel_groups & ISO regex', () => {
      const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

      expect(rulesSrc).toContain("d.matches('^\\\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\\\d|3[01])$')");

      for (const [startMarker, endMarker] of [
        ['match /listings/{listingId}', 'match /special_offers/{offerId}'],
        ['match /special_offers/{offerId}', 'match /community_places/{placeId}'],
        ['match /activities_trips/{activityId}', 'match /activity_bookings/{bookingId}'],
      ]) {
        const section = rulesSrc.slice(rulesSrc.indexOf(startMarker), rulesSrc.indexOf(endMarker));
        expect(section).toContain('allow read:');
        expect(section).toContain('allow create: if false;');
        expect(section).toContain('allow update: if false;');
        expect(section).toContain('allow delete: if false;');
      }

      const tgSection = rulesSrc.slice(
        rulesSrc.indexOf('match /travel_groups/{groupId}'),
        rulesSrc.indexOf('match /group_members/{memberId}')
      );
      expect(tgSection).toContain('!isShowcaseListingId(groupId)');
      expect(tgSection).toContain('request.resource.data.membersCount == 1');
      expect(tgSection).toContain('request.resource.data.createdAt == resource.data.createdAt');
      expect(tgSection).toContain('resource.data.membersCount - 1');
      expect(tgSection).toContain('resource.data.membersCount + 1');
    });
  });

  // =========================================================================
  // D. Calendar & Africa/Maputo Timezone Formatting
  // =========================================================================
  describe('D. SpecialOffersSection date bounds and Africa/Maputo CAT formatting', () => {
    it('formats cancellation deadline timestamps in Africa/Maputo CAT instead of raw UTC ISO strings', () => {
      // 2027-06-15T22:30:00.000Z is 16 Jun 2027 00:30 in CAT (UTC+2)
      const deadlineIso = '2027-06-15T22:30:00.000Z';
      const formatted = formatTimestampInMaputoCat(deadlineIso);
      expect(formatted).toContain('16 Jun 2027');
      expect(formatted).toContain('00:30 CAT');
      expect(formatted).not.toContain('Z CAT');

      const settlement = evaluateCancellationSettlement({
        bookingId: 'bk_cancel_1',
        totalBookingAmountMzn: 10000,
        initiator: 'customer',
        reason: 'customer_request_before_deadline',
        cancelledAt: '2027-06-15T20:00:00.000Z',
        snapshot: {
          policyId: 'cancellation_refund_policy_v1',
          policyVersion: '1.0.0',
          tierId: 'flexible',
          tierName: 'Flexible',
          cutoffHours: 24,
          deadlineIso,
          timezone: 'Africa/Maputo',
          refundPercentBeforeDeadline: 100,
          refundPercentAfterDeadline: 0,
          reschedulingAllowed: true,
          summaryTerms: 'Flexible',
          acceptedAt: '2027-06-01T10:00:00.000Z',
          isNonRefundable: false,
          isWeatherDependent: false,
        },
      });
      expect(settlement.explanation).toContain('16 Jun 2027 at 00:30 CAT');
      expect(settlement.explanation).not.toContain('2027-06-15T22:30:00.000Z CAT');
    });

    it('verifies SpecialOffersSection min bounds and secondary display timeZone: Africa/Maputo', () => {
      const offersSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/SpecialOffersSection.tsx'),
        'utf8'
      );
      expect(offersSrc).toContain('const todayMaputoIso = getTodayInMaputoIso()');
      expect(offersSrc).toContain('min={offerStartDateMin}');
      expect(offersSrc).toContain('min={offerEndDateMin}');

      for (const relPath of [
        'src/pages/Messages.tsx',
        'src/pages/admin/AdminProperties.tsx',
        'src/pages/CreateListing.tsx',
      ]) {
        const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
        expect(src).toContain("timeZone: 'Africa/Maputo'");
      }
    });
  });
});
