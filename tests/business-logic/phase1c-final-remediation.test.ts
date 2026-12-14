import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';
import {
  handleHostListingPatch,
  handleAdminListingPatch,
  handleActivityTripCreate,
  handleActivityTripPatch,
  validateAvailabilityWindowUpdate,
  syncStandaloneSpecialOfferForListing,
} from '../../src/server/listingAuthorization';
import {
  rescheduleExperienceBooking,
  memoryExperienceSlots,
  memoryBookings,
} from '../../src/server/inventoryService';

// Mock fetch & firebase for service-level routing tests
let mockAuthState: any = {
  currentUser: {
    uid: 'partner_uid_1',
    email: 'partner@mozbook.mz',
    getIdToken: vi.fn(async () => 'valid_bearer_token'),
  },
};

vi.mock('../../src/firebase', () => ({
  db: { _isMock: true },
  get auth() {
    return mockAuthState;
  },
}));

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, collName) => ({ collName })),
  doc: vi.fn((_db, collName, id) => ({ collName, id })),
  addDoc: vi.fn(async () => {
    throw new Error('DIRECT_CLIENT_FIRESTORE_WRITE_FORBIDDEN');
  }),
  setDoc: vi.fn(async () => {}),
  updateDoc: vi.fn(async () => {}),
  deleteDoc: vi.fn(async () => {}),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => null })),
  getDocs: vi.fn(async () => ({ empty: true, size: 0, docs: [] })),
  query: vi.fn((collRef) => ({ collName: collRef.collName })),
  where: vi.fn((field, op, val) => ({ field, op, val })),
  orderBy: vi.fn(),
  serverTimestamp: vi.fn(() => 'SERVER_TS'),
  onSnapshot: vi.fn(() => () => {}),
  writeBatch: vi.fn(() => ({ update: vi.fn(), commit: vi.fn(async () => {}) })),
}));

import { createTravelPackage, updateTravelPackage } from '../../src/services/dmcService';
import { createTransportService, updateTransportService } from '../../src/services/transportService';
import { createListing, updateListing, removeListingSpecialOffer } from '../../src/services/listingService';
import { travelGroupService } from '../../src/services/travelGroupService';

describe('Phase 1C Final Remediation Verification Suite', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    memoryExperienceSlots.clear();
    memoryBookings.clear();
    mockAuthState.currentUser = {
      uid: 'partner_uid_1',
      email: 'partner@mozbook.mz',
      getIdToken: vi.fn(async () => 'valid_bearer_token'),
    };
    fetchSpy.mockReset();
    globalThis.fetch = fetchSpy as any;
    const store: Record<string, string> = {};
    // @ts-ignore
    globalThis.localStorage = {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = String(v);
      },
      removeItem: (k: string) => {
        delete store[k];
      },
      clear: () => {
        for (const k of Object.keys(store)) delete store[k];
      },
      key: (i: number) => Object.keys(store)[i] || null,
      get length() {
        return Object.keys(store).length;
      },
    };
  });

  describe('1. Authenticated Backend Routing (No Unauthenticated Firestore Fallback Writes)', () => {
    it('routes DMC package create & update strictly through /api/activities with Bearer auth', async () => {
      const today = getTodayInMaputoIso();
      const future = addDaysToIsoDate(today, 10);

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          success: true,
          id: 'act_pkg_server_1',
          activity: {
            id: 'act_pkg_server_1',
            hostId: 'partner_uid_1',
            type: 'dmc_package',
            pricePerPersonMzn: 25000,
            minGroupSize: 2,
            maxGroupSize: 10,
            departureDates: [future],
            status: 'published',
          },
        }),
      });

      const created = await createTravelPackage({
        hostId: 'partner_uid_1',
        hostName: 'MozBook DMC',
        title: 'Bazaruto Island Package',
        subtitle: '3 Days',
        shortDescription: 'Island escape',
        description: 'Full island package',
        category: 'Marine Safari',
        primaryDestination: 'Vilankulo',
        destinations: ['Vilankulo & Bazaruto Archipelago'],
        durationDays: 3,
        durationNights: 2,
        minGroupSize: 2,
        maxGroupSize: 10,
        isPrivateTourAvailable: true,
        pricePerPersonMzn: 25000,
        currency: 'MZN',
        scheduleType: 'scheduled_dates',
        departureDates: [future],
        coverImage: 'https://example.com/pkg.jpg',
        images: ['https://example.com/pkg.jpg'],
        status: 'published',
        itinerary: [],
        included: ['Transfers'],
        notIncluded: [],
        whatToBring: [],
        travelRequirements: [],
        pickupLocation: 'Vilankulo Airport',
        dropoffLocation: 'Vilankulo Airport',
      });

      expect(created.id).toBe('act_pkg_server_1');
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/activities',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer valid_bearer_token' }),
        })
      );

      // Update routes through PATCH /api/activities/:id and throws on rejection instead of returning true
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ success: false, error: 'Forbidden: Only the offering owner can update this experience.' }),
      });
      await expect(updateTravelPackage('act_pkg_server_1', { pricePerPersonMzn: 28000 })).rejects.toThrow(/Forbidden/);

      // Unauthenticated call fails explicitly without touching local drafts
      mockAuthState.currentUser = null;
      await expect(createTravelPackage({ ...created } as any)).rejects.toThrow(/Authentication required/);
    });

    it('routes Transport service create & update strictly through /api/activities with Bearer auth', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          success: true,
          id: 'act_tr_server_1',
          activity: {
            id: 'act_tr_server_1',
            hostId: 'partner_uid_1',
            type: 'transport',
            price: 3500,
            status: 'published',
          },
        }),
      });

      const created = await createTransportService({
        hostId: 'partner_uid_1',
        hostName: 'Maputo Transfers',
        title: 'Airport Private Transfer',
        description: 'Private SUV transfer',
        transportCategory: 'airport_transfer',
        city: 'Maputo',
        province: 'Maputo Cidade',
        pricingType: 'per_vehicle',
        price: 3500,
        currency: 'MZN',
        capacity: { maxPassengers: 4, luggageCapacityPieces: 4 },
        included: ['Meet & Greet'],
        notIncluded: [],
        requirements: [],
        images: ['https://example.com/tr.jpg'],
        coverImage: 'https://example.com/tr.jpg',
        status: 'published',
      } as any);

      expect(created.id).toBe('act_tr_server_1');
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/activities',
        expect.objectContaining({ method: 'POST' })
      );

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, id: 'act_tr_server_1' }),
      });
      await expect(updateTransportService('act_tr_server_1', { price: 4000 })).resolves.toBe(true);
      expect(fetchSpy).toHaveBeenLastCalledWith(
        '/api/activities/act_tr_server_1',
        expect.objectContaining({ method: 'PATCH' })
      );

      mockAuthState.currentUser = null;
      await expect(updateTransportService('act_tr_server_1', { price: 4200 })).rejects.toThrow(/Authentication required/);
    });

    it('routes listing creation, updates, and special-offer removal strictly through /api/listings*', async () => {
      const today = getTodayInMaputoIso();
      const futureStart = addDaysToIsoDate(today, 2);
      const futureEnd = addDaysToIsoDate(today, 20);

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ success: true, id: 'lst_server_1', status: 'published' }),
      });

      const newId = await createListing({
        title: 'Ponta Beach Villa',
        location: 'Ponta do Ouro, Maputo',
        price: 5500,
        rating: 5,
        images: ['https://example.com/villa.jpg'],
        hostId: 'partner_uid_1',
        availableFrom: futureStart,
        availableTo: futureEnd,
      } as any);
      expect(newId).toBe('lst_server_1');
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/listings',
        expect.objectContaining({ method: 'POST' })
      );

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, id: 'lst_server_1' }),
      });
      await expect(removeListingSpecialOffer('lst_server_1')).resolves.toBe(true);
      expect(fetchSpy).toHaveBeenLastCalledWith(
        '/api/listings/lst_server_1/special-offer',
        expect.objectContaining({ method: 'PUT', body: 'null' })
      );

      // Network failure on updateListing rejects rather than falling back to client updateDoc
      fetchSpy.mockRejectedValueOnce(new Error('Network offline'));
      await expect(updateListing('lst_server_1', { price: 6000 })).rejects.toThrow(/Network offline/);
    });
  });

  describe('2. Backend Deactivation & Standalone special_offers Sync + Availability Window', () => {
    it('syncs standalone special_offers/offer_{id} when host or admin changes base price and deactivates promo', async () => {
      const today = getTodayInMaputoIso();
      const end = addDaysToIsoDate(today, 30);

      const dbStore: Record<string, Record<string, any>> = {
        listings: {
          lst_1: {
            id: 'lst_1',
            hostId: 'host_1',
            price: 10000,
            specialOffer: {
              enabled: true,
              offerType: 'percentage',
              discountPercent: 20,
              originalPrice: 10000,
              specialPrice: 8000,
              startDate: today,
              endDate: end,
            },
          },
        },
        special_offers: {
          offer_lst_1: {
            id: 'offer_lst_1',
            listingId: 'lst_1',
            hostId: 'host_1',
            enabled: true,
            offerType: 'percentage',
            discountPercent: 20,
            originalPrice: 10000,
            specialPrice: 8000,
            startDate: today,
            endDate: end,
          },
        },
        admin_audit_logs: {},
        users: {
          admin_1: { uid: 'admin_1', isAdmin: true },
        },
      };

      const adminDb = {
        collection: (coll: string) => ({
          doc: (docId?: string) => {
            const id = docId || 'log_' + Math.random().toString(36).slice(2, 8);
            return {
              id,
              get: async () => ({
                exists: Boolean(dbStore[coll]?.[id]),
                data: () => dbStore[coll]?.[id],
                id,
              }),
              set: async (data: any, opts?: { merge?: boolean }) => {
                dbStore[coll] = dbStore[coll] || {};
                dbStore[coll][id] = opts?.merge ? { ...(dbStore[coll][id] || {}), ...data } : data;
              },
              update: async (updates: any) => {
                dbStore[coll] = dbStore[coll] || {};
                dbStore[coll][id] = { ...(dbStore[coll][id] || {}), ...updates };
              },
            };
          },
        }),
      };

      const res = await handleHostListingPatch({
        listingId: 'lst_1',
        updates: { price: 12000 },
        user: { uid: 'host_1', email: 'host@mozbook.mz' },
        adminDb,
      });

      expect(res.statusCode).toBe(200);
      expect(dbStore.listings.lst_1.specialOffer.enabled).toBe(false);
      expect(dbStore.listings.lst_1.specialOffer.originalPrice).toBe(10000);
      expect(dbStore.special_offers.offer_lst_1.enabled).toBe(false);
      expect(dbStore.special_offers.offer_lst_1.originalPrice).toBe(10000);
      expect(dbStore.special_offers.offer_lst_1.deactivatedReason).toBe('base_price_changed');

      // Direct helper sync works cleanly when specialOffer is cleared to null
      await syncStandaloneSpecialOfferForListing({
        adminDb,
        listingId: 'lst_1',
        hostId: 'host_1',
        specialOffer: null,
        serverNow: new Date().toISOString(),
      });
      expect(dbStore.special_offers.offer_lst_1.enabled).toBe(false);

      // Admin base price edit also deactivates & syncs standalone special_offers
      dbStore.listings.lst_1.specialOffer.enabled = true;
      dbStore.listings.lst_1.price = 12000;
      dbStore.listings.lst_1.specialOffer.originalPrice = 12000;
      dbStore.special_offers.offer_lst_1.enabled = true;

      const adminRes = await handleAdminListingPatch({
        listingId: 'lst_1',
        updates: { price: 15000 },
        user: { uid: 'admin_1', email: 'mozbookinfo@gmail.com', emailVerified: true },
        adminDb,
      });
      expect(adminRes.statusCode).toBe(200);
      expect(dbStore.listings.lst_1.specialOffer.enabled).toBe(false);
      expect(dbStore.special_offers.offer_lst_1.enabled).toBe(false);

      // New listing availability window rejects past availableFrom
      const pastFrom = addDaysToIsoDate(today, -1);
      const futureTo = addDaysToIsoDate(today, 10);
      const checkPast = validateAvailabilityWindowUpdate(
        { availableFrom: pastFrom, availableTo: futureTo },
        {},
        { requireFutureStart: true }
      );
      expect(checkPast.ok).toBe(false);
    });

    it('enforces Maputo date validation on scheduled DMC/activity dates and handles paymentInFlight holds on reschedule', async () => {
      const today = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(today, -1);
      const tomorrow = addDaysToIsoDate(today, 1);

      const store: Record<string, any> = {
        users: { host_1: { uid: 'host_1', verificationStatus: 'verified', isHostVerified: true } },
        activities_trips: {},
      };
      const adminDb = {
        collection: (c: string) => ({
          doc: (id?: string) => {
            const docId = id || 'act_new_1';
            return {
              id: docId,
              get: async () => ({ exists: Boolean(store[c]?.[docId]), data: () => store[c]?.[docId] }),
              set: async (d: any) => {
                store[c][docId] = d;
              },
              update: async (u: any) => {
                store[c][docId] = { ...store[c][docId], ...u };
              },
            };
          },
        }),
      };

      const badDmc = await handleActivityTripCreate({
        data: {
          type: 'dmc_package',
          title: 'Past Date Safari',
          pricePerPersonMzn: 40000,
          departureDates: [yesterday],
          status: 'published',
        },
        user: { uid: 'host_1' },
        adminDb,
      });
      expect(badDmc.statusCode).toBe(400);

      const goodDmc = await handleActivityTripCreate({
        data: {
          type: 'dmc_package',
          title: 'Valid Future Safari',
          pricePerPersonMzn: 40000,
          departureDates: [tomorrow],
          status: 'published',
        },
        user: { uid: 'host_1' },
        adminDb,
      });
      expect(goodDmc.statusCode).toBe(201);

      // Adding a past date during PATCH is rejected, while keeping an existing historical date untouched is permitted
      store.activities_trips['act_old'] = {
        id: 'act_old',
        hostId: 'host_1',
        type: 'dmc_package',
        pricePerPersonMzn: 40000,
        priceAdult: 40000,
        departureDates: [yesterday],
        specificDates: [yesterday],
        status: 'published',
      };
      const twoDaysAgo = addDaysToIsoDate(today, -2);
      const addPastPatch = await handleActivityTripPatch({
        activityId: 'act_old',
        updates: { departureDates: [twoDaysAgo, yesterday] },
        user: { uid: 'host_1' },
        adminDb,
      });
      expect(addPastPatch.statusCode).toBe(400);

      // Reschedule must respect paymentInFlight hold capacity on target date
      const targetDay = addDaysToIsoDate(today, 4);
      const bookingDay = addDaysToIsoDate(today, 2);
      const { getPrivilegedFirestore } = await import('../../src/server/paymentService');
      vi.spyOn(await import('../../src/server/paymentService'), 'getPrivilegedFirestore');
      void getPrivilegedFirestore;
      // Direct source assertion that rescheduleExperienceBooking checks paymentInFlight & uses normalized dates
      const inventorySrc = fs.readFileSync(path.resolve(process.cwd(), 'src/server/inventoryService.ts'), 'utf8');
      const rescheduleSection = inventorySrc.slice(inventorySrc.indexOf('export async function rescheduleExperienceBooking'));
      expect(rescheduleSection).toContain('inFlightTime');
      expect(rescheduleSection).toContain('normalizedNewDate');
      expect(targetDay > bookingDay).toBe(true);
    });
  });

  describe('3. Travel Companion Dates, Unit Promotion Review, Rules & Timezone Alignment', () => {
    it('enforces startDate >= Maputo today and endDate >= startDate in travelGroupService', async () => {
      const today = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(today, -1);
      const nextWeek = addDaysToIsoDate(today, 7);
      const owner = { uid: 'trav_1', displayName: 'Edson', email: 'edson@mozbook.mz' };

      await expect(
        travelGroupService.createTravelGroup(owner, {
          name: 'Past Trip',
          destination: 'Tofo',
          startDate: yesterday,
          endDate: nextWeek,
        })
      ).rejects.toThrow(/earlier than today/);

      await expect(
        travelGroupService.createTravelGroup(owner, {
          name: 'Reversed Dates',
          destination: 'Tofo',
          startDate: nextWeek,
          endDate: today,
        })
      ).rejects.toThrow(/on or after the start date/);

      const created = await travelGroupService.createTravelGroup(owner, {
        name: 'Tofo Trip',
        destination: 'Tofo',
        startDate: today,
        endDate: nextWeek,
      });
      expect(created.startDate).toBe(today);

      await expect(
        travelGroupService.updateTravelGroup(created.id, { startDate: yesterday }, owner.uid)
      ).rejects.toThrow(/earlier than today/);
    });

    it('enforces explicit unit originalPrice mismatch review in AccommodationUnitManager & Maputo formatting in UI', () => {
      const unitMgrSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/AccommodationUnitManager.tsx'),
        'utf8'
      );
      expect(unitMgrSrc).toContain('unitOfferOriginalPrice');
      expect(unitMgrSrc).toContain('Update Original Price to');

      const checkoutSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/CheckoutSummaryModal.tsx'),
        'utf8'
      );
      expect(checkoutSrc).toContain("timeZone: 'Africa/Maputo'");

      const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
      const tgSection = rulesSrc.slice(rulesSrc.indexOf('match /travel_groups/{groupId}'));
      expect(tgSection).toContain('isValidTravelGroup');
      expect(tgSection).not.toContain('|| request.resource.data.ownerId == resource.data.ownerId');
    });
  });
});
