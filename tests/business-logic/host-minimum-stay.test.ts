import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  getConfiguredMinNights,
  parseIsoDateToUtcMs,
  calculateStayNights,
  addDaysToIsoDate,
  getTodayInMaputoIso,
  validateStayMinimumDuration,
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
import * as paymentService from '../../src/server/paymentService';

describe('Host-Controlled Minimum Stay — Global Requirement', () => {
  beforeEach(() => {
    memoryBookings.clear();
    memoryStaySlots.clear();
    memorySuspendedUsers.clear();
    memorySuspendedHosts.clear();
    vi.restoreAllMocks();
  });

  describe('1. Shared Minimum-Stay Helper Invariants (Zero Platform Default)', () => {
    it('returns null when minNights is not configured instead of inventing a platform default', () => {
      expect(getConfiguredMinNights(undefined)).toBeNull();
      expect(getConfiguredMinNights(null)).toBeNull();
      expect(getConfiguredMinNights(0)).toBeNull();
      expect(getConfiguredMinNights(-3)).toBeNull();
      expect(getConfiguredMinNights(NaN)).toBeNull();
    });

    it('preserves distinct host-configured minNights values across properties', () => {
      expect(getConfiguredMinNights(1)).toBe(1);
      expect(getConfiguredMinNights(2)).toBe(2);
      expect(getConfiguredMinNights(4)).toBe(4);
      expect(getConfiguredMinNights(7)).toBe(7);
      expect(getConfiguredMinNights(3.8)).toBe(3);
    });

    it('validates calendar dates cleanly and computes exact night counts in UTC', () => {
      expect(parseIsoDateToUtcMs('2026-02-30')).toBeNull();
      expect(calculateStayNights('2026-11-10', '2026-11-10')).toBe(0);
      expect(calculateStayNights('2026-11-12', '2026-11-10')).toBe(0);
      expect(calculateStayNights('2026-11-10', '2026-11-11')).toBe(1);
      expect(calculateStayNights('2026-11-10', '2026-11-15')).toBe(5);
      expect(addDaysToIsoDate('2026-11-28', 4)).toBe('2026-12-02');
    });

    it('allows any valid >= 1 night stay when property has no host-configured minimum stay', () => {
      const oneNight = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-02',
        minNights: undefined,
      });
      expect(oneNight.valid).toBe(true);
      expect(oneNight.nights).toBe(1);
      expect(oneNight.configuredMinNights).toBeNull();

      const sameDay = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-01',
        minNights: null,
      });
      expect(sameDay.valid).toBe(false);
      expect(sameDay.error).toBe('Stay must be for at least one night.');
    });

    it('enforces different property-specific minimum stays accurately', () => {
      // Property A: 3 nights minimum
      const shortA = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-03',
        minNights: 3,
      });
      expect(shortA.valid).toBe(false);
      expect(shortA.nights).toBe(2);
      expect(shortA.error).toContain('at least 3 nights');

      const exactA = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-04',
        minNights: 3,
      });
      expect(exactA.valid).toBe(true);
      expect(exactA.nights).toBe(3);

      // Property B: 5 nights minimum
      const shortB = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-05',
        minNights: 5,
      });
      expect(shortB.valid).toBe(false);
      expect(shortB.nights).toBe(4);
      expect(shortB.error).toContain('at least 5 nights');

      // Property C: 1 night minimum
      const validC = validateStayMinimumDuration({
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-02',
        minNights: 1,
      });
      expect(validC.valid).toBe(true);
      expect(validC.nights).toBe(1);
    });
  });

  describe('2. Backend Authoritative Stay Reservation Enforcement', () => {
    it('rejects shorter stays in reserveStayInventoryInMemory when property configures minNights', () => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expIso = new Date(now + 15 * 60 * 1000).toISOString();

      const d0 = addDaysToIsoDate(getTodayInMaputoIso(), 2);
      const d1 = addDaysToIsoDate(d0, 1);
      const d2 = addDaysToIsoDate(d0, 2);

      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'prop_min_4',
            listingTitle: 'Bazaruto Villa',
            hostId: 'host_1',
            startDate: d0,
            endDate: d2,
            nights: 2,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'guest_1',
            customerName: 'Guest One',
            customerEmail: 'guest@example.com',
            customerPhone: '+258840000001',
            totalAmount: 10000,
            status: 'published',
            minNights: 4,
          },
          [d0, d1],
          'bk_short_1',
          'MB-STAY-111111',
          now,
          nowIso,
          expIso
        )
      ).toThrowError(InventoryError);

      expect(memoryBookings.size).toBe(0);
    });

    it('allows 1-night stay in reserveStayInventoryInMemory when minNights is not configured', () => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expIso = new Date(now + 15 * 60 * 1000).toISOString();
      const d0 = addDaysToIsoDate(getTodayInMaputoIso(), 2);
      const d1 = addDaysToIsoDate(d0, 1);

      const booking = reserveStayInventoryInMemory(
        {
          listingId: 'prop_no_min',
          listingTitle: 'Maputo City Studio',
          hostId: 'host_2',
          startDate: d0,
          endDate: d1,
          nights: 1,
          adults: 1,
          children: 0,
          totalGuests: 1,
          customerUserId: 'guest_2',
          customerName: 'Guest Two',
          customerEmail: 'guest2@example.com',
          customerPhone: '+258840000002',
          totalAmount: 4500,
          status: 'published',
          minNights: null,
        },
        [d0],
        'bk_one_night',
        'MB-STAY-222222',
        now,
        nowIso,
        expIso
      );

      expect(booking.id).toBe('bk_one_night');
      expect(memoryBookings.size).toBe(1);
    });

    it('reads authoritative listing.minNights from Firestore in reserveStayInventory and ignores client-spoofed minNights', async () => {
      const transactionWrites: any[] = [];

      const createMockFirestore = (listingData: Record<string, any>) => ({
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
              transactionWrites.push({ path: ref.path, data });
            },
          };
          return fn(tx);
        },
      });

      const spy = vi.spyOn(paymentService, 'getPrivilegedFirestore');

      // 1. Property with minNights: 5 must reject a 3-night booking even if client passes minNights: 1
      spy.mockReturnValue(
        createMockFirestore({
          status: 'published',
          hostId: 'host_villa_5',
          minNights: 5,
          price: 8000,
          totalLodgeUnits: 2,
        }) as any
      );

      const d0 = addDaysToIsoDate(getTodayInMaputoIso(), 2);
      const d1 = addDaysToIsoDate(d0, 1);
      const d3 = addDaysToIsoDate(d0, 3);
      const d5 = addDaysToIsoDate(d0, 5);

      await expect(
        reserveStayInventory({
          listingId: 'villa_5_nights',
          listingTitle: 'Tofo Cliff Villa',
          hostId: 'host_villa_5',
          startDate: d0,
          endDate: d3,
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_3',
          customerName: 'Guest Three',
          customerEmail: 'guest3@example.com',
          customerPhone: '+258840000003',
          totalAmount: 26050,
          minNights: 1, // Attempted client bypass must be ignored by Firestore transaction
        })
      ).rejects.toMatchObject({
        name: 'InventoryError',
        statusCode: 400,
      });
      expect(transactionWrites.length).toBe(0);

      // 2. Same property allows a 5-night booking
      const validBooking = await reserveStayInventory({
        listingId: 'villa_5_nights',
        listingTitle: 'Tofo Cliff Villa',
        hostId: 'host_villa_5',
        startDate: d0,
        endDate: d5,
        nights: 5,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'guest_3',
        customerName: 'Guest Three',
        customerEmail: 'guest3@example.com',
        customerPhone: '+258840000003',
        totalAmount: 42050,
      });

      expect('nights' in validBooking && validBooking.nights).toBe(5);
      expect(transactionWrites.some((w) => w.path.startsWith('bookings/'))).toBe(true);

      // 3. Property with NO configured minNights allows a 1-night booking
      transactionWrites.length = 0;
      spy.mockReturnValue(
        createMockFirestore({
          status: 'published',
          hostId: 'host_no_min',
          price: 5000,
          totalLodgeUnits: 2,
        }) as any
      );

      const oneNightBooking = await reserveStayInventory({
        listingId: 'flat_no_min',
        listingTitle: 'Polana Flat',
        hostId: 'host_no_min',
        startDate: d0,
        endDate: d1,
        nights: 1,
        adults: 1,
        children: 0,
        totalGuests: 1,
        customerUserId: 'guest_4',
        customerName: 'Guest Four',
        customerEmail: 'guest4@example.com',
        customerPhone: '+258840000004',
        totalAmount: 7050,
      });

      expect('nights' in oneNightBooking && oneNightBooking.nights).toBe(1);
    });
  });

  describe('3. UI, Listing Creation/Editing & Non-Retroactivity Checks', () => {
    const readSrc = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../src', rel), 'utf-8');

    it('CreateListing.tsx does not hardcode a default minimum stay of 1 or 2 nights', () => {
      const content = readSrc('pages/CreateListing.tsx');
      expect(content).toContain('useState<number | undefined>(undefined)');
      expect(content).not.toContain('setMinNights(2)');
      expect(content).toContain('No host minimum stay set');
      expect(content).toContain('getConfiguredMinNights(minNights) ?? undefined');
    });

    it('EditListing.tsx reads saved minNights faithfully without inventing a default and persists cleared values as null', () => {
      const content = readSrc('pages/EditListing.tsx');
      expect(content).toContain('useState<number | undefined>(undefined)');
      expect(content).toContain('getConfiguredMinNights(listingData.minNights) ?? undefined');
      expect(content).not.toContain('setMinNights(listingData.minNights || 1)');
      expect(content).toContain('minNights: getConfiguredMinNights(minNights) ?? null');
    });

    it('ListingDetails.tsx uses host-configured minNights cleanly and enforces it on the booking UI', () => {
      const content = readSrc('pages/ListingDetails.tsx');
      expect(content).toContain('validateStayMinimumDuration');
      expect(content).toContain('getConfiguredMinNights');
      expect(content).toContain('No minimum stay requirement specified by the host.');
      expect(content).toContain('No host minimum stay');
      expect(content).not.toContain('Math.max(data.minNights || 1, 3)');
      expect(content).not.toContain('Math.max(listing.minNights || 1, 3)');
      expect(content).not.toContain('{listing.minNights || 1}');
      expect(content).toContain('disabled={isSubmitting || !stayValidation.valid}');
    });

    it('AdminProperties.tsx does not fabricate a 1-night minimum when unconfigured', () => {
      const content = readSrc('pages/admin/AdminProperties.tsx');
      expect(content).not.toContain('{selectedProperty.minNights || 1} nights');
      expect(content).toContain("'Not set'");
    });

    it('updating listing minNights in listingService does not retroactively alter existing bookings', () => {
      const listingServiceSrc = readSrc('services/listingService.ts');
      const updateFnMatch = listingServiceSrc.match(/export const updateListing = async[\s\S]*?^};/m);
      expect(updateFnMatch).not.toBeNull();
      expect(updateFnMatch![0]).not.toContain('bookings');

      const paymentServiceSrc = readSrc('server/paymentService.ts');
      expect(paymentServiceSrc).not.toContain('minNights');
    });
  });
});
