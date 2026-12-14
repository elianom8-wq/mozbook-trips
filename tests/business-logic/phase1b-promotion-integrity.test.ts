import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  deactivatePromotionForBasePriceChange,
  evaluatePromotion,
  formatPromotionBadgeLabel,
  PromotionalOfferInput,
  validatePromotionDraft,
} from '../../src/utils/pricingEngine';
import {
  calculateCustomerExperiencePriceBreakdown,
  calculateCustomerStayPriceBreakdown,
} from '../../src/utils/listingFees';
import {
  InventoryError,
  resolveAuthoritativeStayPricing,
} from '../../src/server/inventoryService';
import {
  handleActivityTripCreate,
  handleActivityTripPatch,
  handleHostListingPatch,
  handleSaveListingSpecialOffer,
} from '../../src/server/listingAuthorization';
import { confirmSeasonalOffer } from '../../src/services/seasonalRecurrenceService';
import * as listingService from '../../src/services/listingService';

function createInMemoryAdminDb(seed?: {
  listings?: Record<string, any>;
  activities_trips?: Record<string, any>;
  special_offers?: Record<string, any>;
  users?: Record<string, any>;
}) {
  const stores: Record<string, Record<string, any>> = {
    listings: { ...(seed?.listings || {}) },
    activities_trips: { ...(seed?.activities_trips || {}) },
    special_offers: { ...(seed?.special_offers || {}) },
    users: { ...(seed?.users || {}) },
  };
  let seq = 1;

  return {
    stores,
    collection(collName: string) {
      if (!stores[collName]) stores[collName] = {};
      return {
        doc(docId?: string) {
          const id = docId || `doc_${seq++}`;
          return {
            id,
            async get() {
              const data = stores[collName][id];
              return {
                exists: Boolean(data),
                id,
                data: () => (data ? { ...data } : undefined),
              };
            },
            async set(payload: Record<string, any>, options?: { merge?: boolean }) {
              if (options?.merge && stores[collName][id]) {
                stores[collName][id] = { ...stores[collName][id], ...payload };
              } else {
                stores[collName][id] = { ...payload };
              }
            },
            async update(payload: Record<string, any>) {
              if (!stores[collName][id]) {
                throw new Error(`Document ${collName}/${id} does not exist`);
              }
              stores[collName][id] = { ...stores[collName][id], ...payload };
            },
          };
        },
      };
    },
  };
}

describe('Phase 1B: Promotion Integrity, Validation & Pricing Consistency', () => {
  const DEC_11_2026 = '2026-12-11';

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Host-Controlled Promotion Activation & Base Price Changes', () => {
    it('deactivatePromotionForBasePriceChange disables offer while preserving original configuration', () => {
      const activeOffer: PromotionalOfferInput = {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 5000,
        discountPercent: 20,
        specialPrice: 4000,
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        offerName: 'Summer Sale',
      };

      const deactivated = deactivatePromotionForBasePriceChange(activeOffer, 5000, 6000);
      expect(deactivated).not.toBeNull();
      expect(deactivated!.enabled).toBe(false);
      expect(deactivated!.originalPrice).toBe(5000);
      expect(deactivated!.discountPercent).toBe(20);
      expect(deactivated!.specialPrice).toBe(4000);
      expect(deactivated!.startDate).toBe('2026-12-01');
      expect(deactivated!.endDate).toBe('2026-12-31');
      expect(deactivated!.offerName).toBe('Summer Sale');
      expect(deactivated!.deactivatedReason).toBe('base_price_changed');
      expect(deactivated!.deactivatedFromPrice).toBe(5000);
      expect(deactivated!.deactivatedToPrice).toBe(6000);
    });

    it('handleHostListingPatch deactivates active promotion on price change and never auto-reactivates when original price is restored', async () => {
      const db = createInMemoryAdminDb({
        listings: {
          listing_1: {
            hostId: 'host_1',
            price: 4000,
            status: 'published',
            specialOffer: {
              enabled: true,
              offerType: 'fixed',
              originalPrice: 4000,
              discountAmount: 500,
              specialPrice: 3500,
              startDate: '2026-12-01',
              endDate: '2026-12-31',
              offerName: 'Weekend Deal',
            },
          },
        },
        users: {
          host_1: { verificationStatus: 'verified', isHostVerified: true },
        },
      });

      // Step 1: Host changes regular base price from 4000 to 4500
      const changeRes = await handleHostListingPatch({
        listingId: 'listing_1',
        updates: { price: 4500 },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      expect(changeRes.statusCode).toBe(200);
      expect(db.stores.listings.listing_1.price).toBe(4500);
      expect(db.stores.listings.listing_1.specialOffer.enabled).toBe(false);
      expect(db.stores.listings.listing_1.specialOffer.originalPrice).toBe(4000);
      expect(db.stores.listings.listing_1.specialOffer.discountAmount).toBe(500);
      expect(db.stores.listings.listing_1.specialOffer.deactivatedReason).toBe('base_price_changed');

      // Step 2: Host restores original base price back to 4000 without explicitly activating offer
      const restoreRes = await handleHostListingPatch({
        listingId: 'listing_1',
        updates: { price: 4000 },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(db.stores.listings.listing_1.price).toBe(4000);
      expect(db.stores.listings.listing_1.specialOffer.enabled).toBe(false);

      // Step 3: Attempting to activate while originalPrice does not match current price is rejected
      await handleHostListingPatch({
        listingId: 'listing_1',
        updates: { price: 4800 },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      const mismatchReactivate = await handleHostListingPatch({
        listingId: 'listing_1',
        updates: {
          specialOffer: {
            enabled: true,
            offerType: 'fixed',
            originalPrice: 4000,
            discountAmount: 500,
            specialPrice: 3500,
            startDate: '2026-12-01',
            endDate: '2026-12-31',
          },
        },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      expect(mismatchReactivate.statusCode).toBe(400);
    });

    it('handleActivityTripPatch deactivates experience promotion on base rate change and keeps it inactive on rate restore', async () => {
      const db = createInMemoryAdminDb({
        activities_trips: {
          act_1: {
            hostId: 'host_1',
            type: 'activity',
            pricingType: 'per_person',
            priceAdult: 3000,
            status: 'published',
            specialOffer: {
              enabled: true,
              offerType: 'percentage',
              originalPrice: 3000,
              discountPercent: 20,
              specialPrice: 2400,
              startDate: '2026-12-01',
              endDate: '2026-12-31',
            },
          },
        },
        users: {
          host_1: { verificationStatus: 'verified', isHostVerified: true },
        },
      });

      const raiseRes = await handleActivityTripPatch({
        activityId: 'act_1',
        updates: { priceAdult: 3500 },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      expect(raiseRes.statusCode).toBe(200);
      expect(db.stores.activities_trips.act_1.specialOffer.enabled).toBe(false);
      expect(db.stores.activities_trips.act_1.specialOffer.originalPrice).toBe(3000);
      expect(db.stores.activities_trips.act_1.specialOffer.deactivatedReason).toBe('base_price_changed');

      const restoreRes = await handleActivityTripPatch({
        activityId: 'act_1',
        updates: { priceAdult: 3000 },
        user: { uid: 'host_1', email: 'host@moz.mz' },
        adminDb: db,
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(db.stores.activities_trips.act_1.specialOffer.enabled).toBe(false);
    });
  });

  describe('2. Server-Side & Seasonal Promotion Bypass Closures', () => {
    it('handleSaveListingSpecialOffer validates ownership and promotion integrity', async () => {
      const db = createInMemoryAdminDb({
        listings: {
          l_1: { hostId: 'owner_1', price: 2500, status: 'published' },
        },
      });

      // Non-owner blocked
      const forbidden = await handleSaveListingSpecialOffer({
        listingId: 'l_1',
        offer: {
          enabled: true,
          offerType: 'percentage',
          originalPrice: 2500,
          discountPercent: 10,
          specialPrice: 2250,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        user: { uid: 'other_user' },
        adminDb: db,
      });
      expect(forbidden.statusCode).toBe(403);

      // Mismatched originalPrice blocked
      const invalidOffer = await handleSaveListingSpecialOffer({
        listingId: 'l_1',
        offer: {
          enabled: true,
          offerType: 'percentage',
          originalPrice: 2000,
          discountPercent: 10,
          specialPrice: 1800,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        user: { uid: 'owner_1' },
        adminDb: db,
      });
      expect(invalidOffer.statusCode).toBe(400);

      // Valid offer persisted to both listings and special_offers
      const validOffer = await handleSaveListingSpecialOffer({
        listingId: 'l_1',
        offer: {
          enabled: true,
          offerType: 'fixed',
          originalPrice: 2500,
          discountAmount: 400,
          specialPrice: 2100,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
          offerName: 'December Fix',
        },
        user: { uid: 'owner_1' },
        adminDb: db,
      });
      expect(validOffer.statusCode).toBe(200);
      expect(db.stores.listings.l_1.specialOffer.specialPrice).toBe(2100);
      expect(db.stores.special_offers.offer_l_1.enabled).toBe(true);
    });

    it('handleActivityTripCreate rejects invalid promotions and invalid partnerServiceFee', async () => {
      const db = createInMemoryAdminDb({
        users: {
          host_1: { verificationStatus: 'verified', isHostVerified: true },
        },
      });

      const badPromo = await handleActivityTripCreate({
        data: {
          type: 'activity',
          pricingType: 'per_person',
          priceAdult: 2000,
          specialOffer: {
            enabled: true,
            offerType: 'percentage',
            originalPrice: 1500, // mismatched
            discountPercent: 20,
            specialPrice: 1200,
            startDate: '2026-12-01',
            endDate: '2026-12-20',
          },
        },
        user: { uid: 'host_1' },
        adminDb: db,
      });
      expect(badPromo.statusCode).toBe(400);

      const badBasis = await handleActivityTripCreate({
        data: {
          type: 'activity',
          pricingType: 'per_person',
          priceAdult: 2000,
          partnerServiceFee: 150,
          partnerServiceFeeBasis: 'per_vehicle', // invalid for activity
        },
        user: { uid: 'host_1' },
        adminDb: db,
      });
      expect(badBasis.statusCode).toBe(400);

      const okCreate = await handleActivityTripCreate({
        data: {
          type: 'activity',
          pricingType: 'per_person',
          priceAdult: 2000,
          partnerServiceFee: 150,
          partnerServiceFeeBasis: 'per_person',
          specialOffer: {
            enabled: true,
            offerType: 'percentage',
            originalPrice: 2000,
            discountPercent: 25,
            specialPrice: 1500,
            startDate: '2026-12-01',
            endDate: '2026-12-20',
          },
        },
        user: { uid: 'host_1' },
        adminDb: db,
      });
      expect(okCreate.statusCode).toBe(201);
      expect(okCreate.body.activity.specialOffer.specialPrice).toBe(1500);
    });

    it('confirmSeasonalOffer forbids silent price mutation on percentage/fixed offers and forbids silent reactivation', async () => {
      const saveSpy = vi
        .spyOn(listingService, 'saveListingSpecialOffer')
        .mockResolvedValue(true);

      const pctOffer = {
        enabled: true,
        offerType: 'percentage' as const,
        originalPrice: 4000,
        discountPercent: 20,
        specialPrice: 3200,
        startDate: '2025-12-15',
        endDate: '2026-01-05',
        isSeasonal: true,
        seasonalTag: 'Festive',
      };

      // Rejects arbitrary price override on a percentage offer
      await expect(
        confirmSeasonalOffer(
          'listing_seasonal',
          pctOffer,
          2026,
          '2026-12-15',
          '2027-01-05',
          2900,
          { listingBasePrice: 4000, explicitActivate: true }
        )
      ).rejects.toThrow(/percentage offer/i);

      // Inactive offer stays inactive unless explicitActivate is true
      const disabledOffer = { ...pctOffer, enabled: false };
      await confirmSeasonalOffer(
        'listing_seasonal',
        disabledOffer,
        2026,
        '2026-12-15',
        '2027-01-05',
        undefined,
        { listingBasePrice: 4000 }
      );
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy.mock.calls[0][1]!.enabled).toBe(false);

      // Mismatched listingBasePrice rejects activation
      await expect(
        confirmSeasonalOffer(
          'listing_seasonal',
          disabledOffer,
          2026,
          '2026-12-15',
          '2027-01-05',
          undefined,
          { listingBasePrice: 5000, explicitActivate: true }
        )
      ).rejects.toThrow(/does not match/i);
    });
  });

  describe('3. Customer-Facing Display, Badge Formatting & Experience/Stay Parity', () => {
    it('formatPromotionBadgeLabel formats percentage, fixed, seasonal, and inactive offers accurately', () => {
      const pctEval = evaluatePromotion({
        regularPrice: 2000,
        offer: {
          enabled: true,
          offerType: 'percentage',
          originalPrice: 2000,
          discountPercent: 20,
          specialPrice: 1600,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        referenceTodayIso: DEC_11_2026,
      });
      expect(formatPromotionBadgeLabel(pctEval)).toBe('20% OFF');

      const fixedEval = evaluatePromotion({
        regularPrice: 2000,
        offer: {
          enabled: true,
          offerType: 'fixed',
          originalPrice: 2000,
          discountAmount: 500,
          specialPrice: 1500,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        referenceTodayIso: DEC_11_2026,
      });
      expect(formatPromotionBadgeLabel(fixedEval)).toBe('MZN 500 OFF');
      expect(formatPromotionBadgeLabel(fixedEval)).not.toContain('% OFF');

      const seasonalEval = evaluatePromotion({
        regularPrice: 2000,
        offer: {
          enabled: true,
          offerType: 'seasonal',
          originalPrice: 2000,
          specialPrice: 1400,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
          isSeasonal: true,
          seasonalTag: 'Festive Season',
        },
        referenceTodayIso: DEC_11_2026,
      });
      expect(formatPromotionBadgeLabel(seasonalEval)).toBe('Festive Season');
      expect(formatPromotionBadgeLabel(seasonalEval)).not.toContain('% OFF');

      const untaggedSeasonal = evaluatePromotion({
        regularPrice: 2000,
        offer: {
          enabled: true,
          offerType: 'seasonal',
          originalPrice: 2000,
          specialPrice: 1400,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        referenceTodayIso: DEC_11_2026,
      });
      expect(formatPromotionBadgeLabel(untaggedSeasonal)).toBe('SPECIAL RATE');

      const inactiveEval = evaluatePromotion({
        regularPrice: 2000,
        offer: null,
        referenceTodayIso: DEC_11_2026,
      });
      expect(formatPromotionBadgeLabel(inactiveEval)).toBeNull();
    });

    it('Stay B&B breakdown includes adults_only vs adults_and_children accurately when adults & children are passed', () => {
      const adultsOnlyListing = {
        bedAndBreakfastFee: 500,
        bedAndBreakfastGuestBasis: 'adults_only' as const,
      };
      const resAdultsOnly = calculateCustomerStayPriceBreakdown({
        nightlyRate: 3000,
        nights: 3,
        adults: 2,
        children: 2,
        listing: adultsOnlyListing,
      });
      expect(resAdultsOnly.bedAndBreakfastEligibleGuests).toBe(2);
      expect(resAdultsOnly.bedAndBreakfastFee).toBe(3000); // 500 * 2 * 3
      expect(resAdultsOnly.totalPayable).toBe(12000);

      const allGuestsListing = {
        bedAndBreakfastFee: 500,
        bedAndBreakfastGuestBasis: 'adults_and_children' as const,
      };
      const resAllGuests = calculateCustomerStayPriceBreakdown({
        nightlyRate: 3000,
        nights: 3,
        adults: 2,
        children: 2,
        listing: allGuestsListing,
      });
      expect(resAllGuests.bedAndBreakfastEligibleGuests).toBe(4);
      expect(resAllGuests.bedAndBreakfastFee).toBe(6000); // 500 * 4 * 3
      expect(resAllGuests.totalPayable).toBe(15000);
    });

    it('Experience breakdown includes partnerServiceFee with basis alongside active promotions and pickup fees', () => {
      const offering = {
        type: 'activity',
        pricingType: 'per_person',
        priceAdult: 2000,
        priceChild: 1000,
        partnerServiceFee: 100,
        partnerServiceFeeBasis: 'per_person' as const,
        pickup: { offered: true, fee: 400 },
        specialOffer: {
          enabled: true,
          offerType: 'fixed' as const,
          originalPrice: 2000,
          discountAmount: 500,
          specialPrice: 1500,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
      };

      const breakdown = calculateCustomerExperiencePriceBreakdown({
        offering,
        adults: 2,
        children: 1,
        pickupRequested: true,
        referenceTodayIso: DEC_11_2026,
      });

      // Base: 2 * 1500 + 1 * 1000 = 4000; Pickup: 400; Service fee: 100 * 3 guests = 300
      expect(breakdown.baseTotal).toBe(4000);
      expect(breakdown.pickupFee).toBe(400);
      expect(breakdown.partnerServiceFee).toBe(300);
      expect(breakdown.partnerServiceFeeBasis).toBe('per_person');
      expect(breakdown.totalPayable).toBe(4700);
    });
  });

  describe('4. Multi-Unit Accommodation Pricing & Validation', () => {
    const multiUnitListing = {
      id: 'lodge_1',
      price: 2500, // property fallback / starting rate
      cleaningFee: 600,
      serviceFee: 200,
      bedAndBreakfastFee: 400,
      bedAndBreakfastGuestBasis: 'adults_only' as const,
      accommodations: [
        {
          id: 'unit_chalet',
          name: 'Oceanfront Chalet',
          price: 6000,
          active: true,
          specialOffer: {
            enabled: true,
            offerType: 'percentage' as const,
            originalPrice: 6000,
            discountPercent: 25,
            specialPrice: 4500,
            startDate: '2026-12-01',
            endDate: '2026-12-31',
          },
        },
        {
          id: 'unit_suite',
          name: 'Garden Suite',
          price: 4000,
          active: true,
          specialOffer: {
            enabled: true,
            offerType: 'fixed' as const,
            originalPrice: 4000,
            discountAmount: 500,
            specialPrice: 3500,
            startDate: '2026-11-01',
            endDate: '2026-11-30', // expired on Dec 11
          },
        },
        {
          id: 'unit_inactive',
          name: 'Renovating Villa',
          price: 9000,
          active: false,
        },
      ],
    };

    it('resolves active promotional unit price and stay fees for selected accommodationId', () => {
      const res = resolveAuthoritativeStayPricing({
        listing: multiUnitListing,
        nights: 2,
        adults: 2,
        children: 1,
        accommodationId: 'unit_chalet',
        referenceTodayIso: DEC_11_2026,
      });

      expect(res.selectedAccommodation?.name).toBe('Oceanfront Chalet');
      expect(res.effectiveNightlyRate).toBe(4500);
      expect(res.promotionEvaluation.isActive).toBe(true);
      // Nightly: 9000 + Cleaning: 600 + Service: 200 + B&B (400 * 2 adults * 2 nights): 1600 = 11400
      expect(res.stayBreakdown.nightlySubtotal).toBe(9000);
      expect(res.stayBreakdown.bedAndBreakfastFee).toBe(1600);
      expect(res.stayBreakdown.totalPayable).toBe(11400);
    });

    it('falls back to unit regular rate when unit promotion is expired', () => {
      const res = resolveAuthoritativeStayPricing({
        listing: multiUnitListing,
        nights: 2,
        adults: 2,
        children: 0,
        accommodationId: 'unit_suite',
        referenceTodayIso: DEC_11_2026,
      });

      expect(res.promotionEvaluation.isActive).toBe(false);
      expect(res.promotionEvaluation.status).toBe('expired');
      expect(res.effectiveNightlyRate).toBe(4000);
    });

    it('rejects unknown or inactive accommodationId with InventoryError(400)', () => {
      expect(() =>
        resolveAuthoritativeStayPricing({
          listing: multiUnitListing,
          nights: 2,
          accommodationId: 'unit_missing',
          referenceTodayIso: DEC_11_2026,
        })
      ).toThrowError(InventoryError);

      try {
        resolveAuthoritativeStayPricing({
          listing: multiUnitListing,
          nights: 2,
          accommodationId: 'unit_inactive',
          referenceTodayIso: DEC_11_2026,
        });
        expect.fail('Expected InventoryError for inactive unit');
      } catch (err: any) {
        expect(err).toBeInstanceOf(InventoryError);
        expect(err.statusCode).toBe(400);
      }
    });

    it('validatePromotionDraft rejects invalid unit offer dates or zero discounts', () => {
      const invalidDraft = validatePromotionDraft({
        regularPrice: 3000,
        offer: {
          enabled: true,
          offerType: 'seasonal',
          originalPrice: 3000,
          specialPrice: 3000,
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
        referenceTodayIso: DEC_11_2026,
      });
      expect(invalidDraft.valid).toBe(false);
      expect(invalidDraft.reasonCode).toBe('NO_EFFECTIVE_DISCOUNT');
    });
  });
});
