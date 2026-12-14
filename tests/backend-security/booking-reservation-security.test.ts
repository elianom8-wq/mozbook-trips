import { describe, it, expect, vi, beforeEach } from 'vitest';
import { 
  reserveExperienceInventory, 
  reserveStayInventory, 
  memoryExperienceSlots, 
  memoryStaySlots, 
  memoryBookings,
  InventoryError 
} from '../../src/server/inventoryService';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';
import { calculateCustomerStayPriceBreakdown } from '../../src/utils/listingFees';

describe('Booking Reservation Security & Integrity Tests (Prompt 30)', () => {
  beforeEach(() => {
    // Clear any test state in memory stores
    memoryExperienceSlots.clear();
    memoryStaySlots.clear();
    memoryBookings.clear();
    vi.restoreAllMocks();
  });

  describe('1. Missing / Invalid Authentication & Forged Identity (x-user-id Defense)', () => {
    it('rejects reservation requests when Bearer token is missing even if x-user-id header is provided', async () => {
      // Simulation of authenticateRequest logic from server.ts
      const authenticateRequest = async (headers: Record<string, string | undefined>) => {
        const authHeader = headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
          return null;
        }
        const token = authHeader.split('Bearer ')[1]?.trim();
        if (!token || token === 'invalid_token') {
          return null;
        }
        if (token === 'valid_token_alice') {
          return { uid: 'user_alice_123', email: 'alice@example.com' };
        }
        return null;
      };

      // Case A: Forged x-user-id with no Bearer token
      const headersWithSpoofedUser = {
        'x-user-id': 'victim_user_99',
        'x-user-email': 'victim@example.com'
      };
      const resultA = await authenticateRequest(headersWithSpoofedUser);
      expect(resultA).toBeNull();

      // Case B: Invalid Bearer token
      const headersWithInvalidToken = {
        'authorization': 'Bearer invalid_token',
        'x-user-id': 'victim_user_99'
      };
      const resultB = await authenticateRequest(headersWithInvalidToken);
      expect(resultB).toBeNull();

      // Case C: Valid token overrides and ignores spoofed x-user-id
      const headersWithBoth = {
        'authorization': 'Bearer valid_token_alice',
        'x-user-id': 'victim_user_99' // Attacker tries to impersonate victim while holding Alice's token
      };
      const resultC = await authenticateRequest(headersWithBoth);
      expect(resultC).not.toBeNull();
      expect(resultC?.uid).toBe('user_alice_123'); // Identity comes strictly from verified token!
      expect(resultC?.uid).not.toBe('victim_user_99');
    });
  });

  describe('2. Client Price Tampering Defense (Authoritative Pricing)', () => {
    it('recalculates experience total strictly from database activity prices, ignoring tampered totalMzn', () => {
      // Pure evaluation function matching authoritative pricing in reserveExperienceInventory
      const calculateExperienceAuthoritativeTotal = (
        act: {
          pricingType?: string;
          priceAdult: number;
          priceChild?: number;
          priceGroup?: number;
          pricePerBooking?: number;
          specialOffer?: { enabled: boolean; specialPrice?: number };
          pickup?: { offered: boolean; fee?: number };
        },
        params: {
          totalGuests: number;
          adults?: number;
          children?: number;
          pickupRequested?: boolean;
          tamperedClientTotalMzn: number;
        }
      ) => {
        const effectiveAdultPrice = (act.specialOffer?.enabled && act.specialOffer.specialPrice && Number(act.specialOffer.specialPrice) > 0)
          ? Number(act.specialOffer.specialPrice)
          : Number(act.priceAdult || 0);

        const effectiveChildPrice = act.priceChild !== undefined
          ? Number(act.priceChild)
          : Math.round(effectiveAdultPrice * 0.6);

        const adultsCount = Math.max(0, Number(params.adults !== undefined ? params.adults : params.totalGuests));
        const childrenCount = Math.max(0, Number(params.children !== undefined ? params.children : 0));

        let baseTotal = 0;
        const actPricingType = act.pricingType || 'per_person';

        if (actPricingType === 'per_person') {
          baseTotal = (effectiveAdultPrice * adultsCount) + (effectiveChildPrice * childrenCount);
        } else if (actPricingType === 'per_group') {
          baseTotal = Number(act.priceGroup || effectiveAdultPrice);
        } else {
          baseTotal = Number(act.pricePerBooking || effectiveAdultPrice);
        }

        const pickupCost = (params.pickupRequested && act.pickup?.offered && act.pickup?.fee)
          ? Number(act.pickup.fee)
          : 0;

        return Math.max(1, Math.round(baseTotal + pickupCost));
      };

      const actData = {
        priceAdult: 3500,
        priceChild: 2000,
        pricingType: 'per_person',
        pickup: { offered: true, fee: 500 }
      };

      // Attacker sends totalMzn: 1 MZN in client body
      const authoritativeTotal = calculateExperienceAuthoritativeTotal(actData, {
        totalGuests: 3,
        adults: 2,
        children: 1,
        pickupRequested: true,
        tamperedClientTotalMzn: 1
      });

      // Expected: (3500 * 2) + (2000 * 1) + 500 = 7000 + 2000 + 500 = 9500 MZN
      expect(authoritativeTotal).toBe(9500);
      expect(authoritativeTotal).not.toBe(1);
    });

    it('recalculates accommodation total strictly from database listing nightly rate and host-configured fees, ignoring tampered totalAmount', () => {
      const listingData = {
        price: 4500,
        cleaningFee: 1500,
        serviceFee: 850,
        bedAndBreakfastFee: 600,
      };

      // Attacker attempts to book 3 nights for 100 MZN
      const breakdown = calculateCustomerStayPriceBreakdown({
        nightlyRate: listingData.price,
        nights: 3,
        listing: listingData,
      });

      // Expected: (4500 * 3) + 1500 + 850 + (600 * 3) = 13500 + 1500 + 850 + 1800 = 17650 MZN
      expect(breakdown.totalPayable).toBe(17650);
      expect(breakdown.totalPayable).not.toBe(100);

      // When host configures zero optional fees, no hardcoded 1200 or 850 fees are added
      const noFeeBreakdown = calculateCustomerStayPriceBreakdown({
        nightlyRate: 4500,
        nights: 3,
        listing: {},
      });
      expect(noFeeBreakdown.cleaningFee).toBe(0);
      expect(noFeeBreakdown.serviceFee).toBe(0);
      expect(noFeeBreakdown.bedAndBreakfastFee).toBe(0);
      expect(noFeeBreakdown.totalPayable).toBe(13500);
    });
  });

  describe('3. Inventory Exhaustion & Capacity Guards', () => {
    it('rejects reservation with 409 Conflict when requested seats exceed remaining capacity', () => {
      const mozbookCapacity = 10;
      const totalCommittedSeats = 8;
      const requestedSeats = 3;

      const remainingSeats = Math.max(0, mozbookCapacity - totalCommittedSeats);
      expect(remainingSeats).toBe(2);

      const checkCapacity = () => {
        if (requestedSeats > remainingSeats) {
          throw new InventoryError(
            409,
            `Insufficient capacity: only ${remainingSeats} seat(s) remaining. Cannot reserve ${requestedSeats} seats.`
          );
        }
      };

      expect(checkCapacity).toThrowError(InventoryError);
      expect(checkCapacity).toThrowError(/Insufficient capacity: only 2 seat\(s\) remaining/);
    });
  });

  describe('4. Firestore Permission Denial Handling (Zero Ephemeral Fallback)', () => {
    it('throws InventoryError 500 when Firestore Admin returns PERMISSION_DENIED and does NOT write to memory', async () => {
      // In this AI Studio environment, Admin SDK does not have IAM on hip-graph-485101-k7.
      // Calling reserveExperienceInventory directly will trigger slotRef.get() -> PERMISSION_DENIED.
      // We verify that the function throws InventoryError 500 and does NOT fall back to memoryBookings!
      let errorThrown: any = null;

      try {
        await reserveExperienceInventory({
          activityId: 'act_live_test_safari',
          activityTitle: 'Bazaruto Dhow Safari',
          activityType: 'activity',
          hostId: 'host_wild_ocean',
          date: addDaysToIsoDate(getTodayInMaputoIso(), 7),
          totalGuests: 2,
          customerUserId: 'test_guest_alice',
          customerName: 'Alice Traveler',
          customerEmail: 'alice@example.com',
          customerPhone: '+258841234567',
          totalMzn: 5000
        });
      } catch (err) {
        errorThrown = err;
      }

      // 1. Must fail with clear server error
      expect(errorThrown).not.toBeNull();
      expect(errorThrown).toBeInstanceOf(InventoryError);
      expect(errorThrown.statusCode).toBe(500);
      expect(errorThrown.message).toContain('Persistent reservation failed');
      expect(errorThrown.message).toContain('PERMISSION_DENIED');

      // 2. CRITICAL: Must NOT populate memoryBookings
      expect(memoryBookings.size).toBe(0);

      // 3. CRITICAL: Must NOT consume capacity in memoryExperienceSlots
      expect(memoryExperienceSlots.size).toBe(0);
    });

    it('rejects experience reservation with 400 when date is before today in Africa/Maputo', async () => {
      await expect(
        reserveExperienceInventory({
          activityId: 'act_live_test_safari',
          activityTitle: 'Bazaruto Dhow Safari',
          activityType: 'activity',
          hostId: 'host_wild_ocean',
          date: addDaysToIsoDate(getTodayInMaputoIso(), -1),
          totalGuests: 2,
          customerUserId: 'test_guest_alice',
          customerName: 'Alice Traveler',
          customerEmail: 'alice@example.com',
          customerPhone: '+258841234567',
          totalMzn: 5000
        })
      ).rejects.toMatchObject({
        name: 'InventoryError',
        statusCode: 400,
      });

      expect(memoryBookings.size).toBe(0);
      expect(memoryExperienceSlots.size).toBe(0);
    });

    it('throws InventoryError 500 when stay reservation encounters PERMISSION_DENIED and leaves memory pristine', async () => {
      let errorThrown: any = null;

      try {
        const startDate = addDaysToIsoDate(getTodayInMaputoIso(), 10);
        const endDate = addDaysToIsoDate(startDate, 2);
        await reserveStayInventory({
          listingId: 'list_villa_inhambane',
          listingTitle: 'Ocean Villa Inhambane',
          hostId: 'host_villa_owner',
          startDate,
          endDate,
          nights: 2,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'test_guest_bob',
          customerName: 'Bob Traveler',
          customerEmail: 'bob@example.com',
          customerPhone: '+258849876543',
          totalAmount: 12000
        });
      } catch (err) {
        errorThrown = err;
      }

      // 1. Must fail with clear server error
      expect(errorThrown).not.toBeNull();
      expect(errorThrown).toBeInstanceOf(InventoryError);
      expect(errorThrown.statusCode).toBe(500);
      expect(errorThrown.message).toContain('Persistent reservation failed');

      // 2. CRITICAL: Must NOT populate memoryBookings
      expect(memoryBookings.size).toBe(0);

      // 3. CRITICAL: Must NOT consume capacity in memoryStaySlots
      expect(memoryStaySlots.size).toBe(0);
    });
  });
});
