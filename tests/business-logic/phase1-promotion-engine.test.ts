import { describe, it, expect } from 'vitest';
import {
  calculateFixedPromotionalPrice,
  calculatePercentagePromotionalPrice,
  calculateSeasonalDirectPromotionalPrice,
  evaluatePromotion,
  getEffectiveListingOfferPrice,
  getPromotionStatusInMaputo,
  validatePromotionDraft,
} from '../../src/utils/pricingEngine';
import { getEffectivePrice, getOfferStatus, isOfferActive } from '../../src/services/listingService';
import {
  getEffectiveActivityOfferPrice,
  isActivityOfferActive,
} from '../../src/services/activityTripService';
import {
  calculateCustomerExperiencePriceBreakdown,
  calculateCustomerStayPriceBreakdown,
} from '../../src/utils/listingFees';
import { resolveAuthoritativeStayPricing } from '../../src/server/inventoryService';
import { handleHostListingPatch } from '../../src/server/listingAuthorization';

function createMockAdminDb(listingDoc: Record<string, any>) {
  const updatesCaptured: Record<string, any>[] = [];
  return {
    updatesCaptured,
    collection(name: string) {
      if (name === 'listings') {
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data: () => listingDoc,
                };
              },
              async update(payload: Record<string, any>) {
                updatesCaptured.push(payload);
              },
            };
          },
        };
      }
      if (name === 'users') {
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data: () => ({ verificationStatus: 'verified', isHostVerified: true }),
                };
              },
            };
          },
        };
      }
      return {
        doc() {
          return {
            async get() {
              return { exists: false, data: () => ({}) };
            },
          };
        },
      };
    },
  };
}

describe('Phase 1: Canonical Promotion Engine & Validation', () => {
  const DEC_11_2026 = '2026-12-11';

  it('Scenario 1: Missing or disabled offer returns regular price with inactive status', () => {
    const missing = evaluatePromotion({
      regularPrice: 2500,
      offer: null,
      referenceTodayIso: DEC_11_2026,
    });
    expect(missing.isActive).toBe(false);
    expect(missing.status).toBe('inactive');
    expect(missing.effectivePrice).toBe(2500);
    expect(missing.reasonCode).toBe('NO_OFFER');

    const disabled = evaluatePromotion({
      regularPrice: 2500,
      offer: {
        enabled: false,
        offerType: 'percentage',
        originalPrice: 2500,
        discountPercent: 20,
        specialPrice: 2000,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(disabled.isActive).toBe(false);
    expect(disabled.status).toBe('inactive');
    expect(disabled.effectivePrice).toBe(2500);
    expect(disabled.reasonCode).toBe('OFFER_DISABLED');
  });

  it('Scenario 2: Percentage discount applies exact Math.round(regular * (1 - pct / 100))', () => {
    const math = calculatePercentagePromotionalPrice(3333, 15);
    expect(math.valid).toBe(true);
    expect(math.effectivePrice).toBe(2833); // Math.round(3333 * 0.85) = 2833.05 -> 2833
    expect(math.discountAmount).toBe(500);
    expect(math.discountPercent).toBe(15);

    const evalRes = evaluatePromotion({
      regularPrice: 3333,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 3333,
        discountPercent: 15,
        specialPrice: 2833,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(evalRes.isActive).toBe(true);
    expect(evalRes.status).toBe('active');
    expect(evalRes.effectivePrice).toBe(2833);
    expect(evalRes.discountAmount).toBe(500);
    expect(evalRes.discountPercent).toBe(15);
  });

  it('Scenario 3: Fixed amount discount applies exact regularPrice - discountAmount', () => {
    const math = calculateFixedPromotionalPrice(4000, 650);
    expect(math.valid).toBe(true);
    expect(math.effectivePrice).toBe(3350);
    expect(math.discountAmount).toBe(650);
    expect(math.discountPercent).toBe(16);

    const evalRes = evaluatePromotion({
      regularPrice: 4000,
      offer: {
        enabled: true,
        offerType: 'fixed',
        originalPrice: 4000,
        discountAmount: 650,
        specialPrice: 3350,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(evalRes.isActive).toBe(true);
    expect(evalRes.effectivePrice).toBe(3350);
    expect(evalRes.discountAmount).toBe(650);
    expect(evalRes.discountPercent).toBe(16);
  });

  it('Scenario 4: Direct seasonal/special price validates strictly below regular price and computes savings', () => {
    const math = calculateSeasonalDirectPromotionalPrice(5000, 3500);
    expect(math.valid).toBe(true);
    expect(math.effectivePrice).toBe(3500);
    expect(math.discountAmount).toBe(1500);
    expect(math.discountPercent).toBe(30);

    const evalRes = evaluatePromotion({
      regularPrice: 5000,
      offer: {
        enabled: true,
        offerType: 'seasonal',
        originalPrice: 5000,
        specialPrice: 3500,
        startDate: '2026-12-10',
        endDate: '2026-12-31',
        isSeasonal: true,
        seasonalTag: 'Holiday Season',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(evalRes.isActive).toBe(true);
    expect(evalRes.effectivePrice).toBe(3500);
    expect(evalRes.discountPercent).toBe(30);
    expect(evalRes.seasonalTag).toBe('Holiday Season');
  });

  it('Scenario 5: Expired promotion returns regular price and expired status', () => {
    const evalRes = evaluatePromotion({
      regularPrice: 2000,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 2000,
        discountPercent: 25,
        specialPrice: 1500,
        startDate: '2026-11-01',
        endDate: '2026-12-10',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(evalRes.isActive).toBe(false);
    expect(evalRes.isValid).toBe(true);
    expect(evalRes.status).toBe('expired');
    expect(evalRes.effectivePrice).toBe(2000);
    expect(evalRes.discountAmount).toBe(0);
  });

  it('Scenario 6: Future / scheduled promotion returns regular price until start date', () => {
    const offer = {
      enabled: true as const,
      offerType: 'percentage' as const,
      originalPrice: 2000,
      discountPercent: 25,
      specialPrice: 1500,
      startDate: '2026-12-15',
      endDate: '2026-12-30',
    };
    const evalRes = evaluatePromotion({
      regularPrice: 2000,
      offer,
      referenceTodayIso: DEC_11_2026,
    });
    expect(evalRes.isActive).toBe(false);
    expect(evalRes.isValid).toBe(true);
    expect(evalRes.status).toBe('scheduled');
    expect(evalRes.effectivePrice).toBe(2000);

    // Scheduled offers are valid to save as drafts ahead of their start date
    const draftCheck = validatePromotionDraft({
      regularPrice: 2000,
      offer,
      referenceTodayIso: DEC_11_2026,
    });
    expect(draftCheck.valid).toBe(true);
  });

  it('Scenario 7: Inclusive Africa/Maputo date boundaries and UTC+2 midnight rollover', () => {
    const offer = {
      enabled: true as const,
      offerType: 'fixed' as const,
      originalPrice: 1000,
      discountAmount: 200,
      specialPrice: 800,
      startDate: '2026-12-11',
      endDate: '2026-12-12',
    };

    // 2026-12-10T21:59:59Z is 23:59:59 in Maputo (Dec 10 -> scheduled)
    const beforeMaputoMidnight = new Date('2026-12-10T21:59:59.000Z');
    expect(
      evaluatePromotion({ regularPrice: 1000, offer, now: beforeMaputoMidnight }).status
    ).toBe('scheduled');

    // 2026-12-10T22:00:00Z is 00:00:00 in Maputo (Dec 11 -> inclusive startDate active!)
    const atMaputoMidnightStart = new Date('2026-12-10T22:00:00.000Z');
    const startEval = evaluatePromotion({ regularPrice: 1000, offer, now: atMaputoMidnightStart });
    expect(startEval.status).toBe('active');
    expect(startEval.effectivePrice).toBe(800);

    // Inclusive endDate in Maputo (2026-12-12T21:59:59Z = 2026-12-12 23:59:59 Maputo)
    const beforeEndMidnight = new Date('2026-12-12T21:59:59.000Z');
    expect(
      evaluatePromotion({ regularPrice: 1000, offer, now: beforeEndMidnight }).isActive
    ).toBe(true);

    // 2026-12-12T22:00:00Z = 2026-12-13 00:00:00 Maputo -> expired
    const afterEndMidnight = new Date('2026-12-12T22:00:00.000Z');
    expect(
      evaluatePromotion({ regularPrice: 1000, offer, now: afterEndMidnight }).status
    ).toBe('expired');
  });

  it('Scenario 8: Missing, malformed calendar, or inverted dates are rejected', () => {
    const missingDates = validatePromotionDraft({
      regularPrice: 1000,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 1000,
        discountPercent: 10,
        specialPrice: 900,
        startDate: '',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(missingDates.valid).toBe(false);
    expect(missingDates.reasonCode).toBe('MISSING_DATES');
    expect(missingDates.evaluation.effectivePrice).toBe(1000);

    const malformedCalendar = getPromotionStatusInMaputo('2026-02-30', '2026-03-05', {
      referenceTodayIso: '2026-03-01',
    });
    expect(malformedCalendar.status).toBe('invalid');
    expect(malformedCalendar.reasonCode).toBe('INVALID_DATE_FORMAT');

    const inverted = validatePromotionDraft({
      regularPrice: 1000,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 1000,
        discountPercent: 10,
        specialPrice: 900,
        startDate: '2026-12-25',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(inverted.valid).toBe(false);
    expect(inverted.reasonCode).toBe('INVERTED_DATE_RANGE');
  });

  it('Scenario 9: Stale or missing originalPrice !== regularPrice triggers requiresBasePriceReview and returns regular price', () => {
    const staleRes = evaluatePromotion({
      regularPrice: 3000,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 2000,
        discountPercent: 20,
        specialPrice: 1600,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(staleRes.isActive).toBe(false);
    expect(staleRes.status).toBe('invalid');
    expect(staleRes.reasonCode).toBe('ORIGINAL_PRICE_MISMATCH');
    expect(staleRes.requiresBasePriceReview).toBe(true);
    expect(staleRes.effectivePrice).toBe(3000);

    const missingOrig = evaluatePromotion({
      regularPrice: 3000,
      offer: {
        enabled: true,
        offerType: 'seasonal',
        specialPrice: 1600,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(missingOrig.isActive).toBe(false);
    expect(missingOrig.reasonCode).toBe('MISSING_ORIGINAL_PRICE');
    expect(missingOrig.requiresBasePriceReview).toBe(true);
    expect(missingOrig.effectivePrice).toBe(3000);
  });

  it('Scenario 10: Stored specialPrice mismatch against percentage/fixed calculation is rejected', () => {
    const tamperedPct = evaluatePromotion({
      regularPrice: 2000,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 2000,
        discountPercent: 10, // expects 1800
        specialPrice: 1,     // mismatched/tampered
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(tamperedPct.isActive).toBe(false);
    expect(tamperedPct.status).toBe('invalid');
    expect(tamperedPct.reasonCode).toBe('SPECIAL_PRICE_MISMATCH');
    expect(tamperedPct.effectivePrice).toBe(2000);

    const tamperedFixed = evaluatePromotion({
      regularPrice: 2000,
      offer: {
        enabled: true,
        offerType: 'fixed',
        originalPrice: 2000,
        discountAmount: 200, // expects 1800
        specialPrice: 500,   // mismatched
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(tamperedFixed.isActive).toBe(false);
    expect(tamperedFixed.reasonCode).toBe('SPECIAL_PRICE_MISMATCH');
    expect(tamperedFixed.effectivePrice).toBe(2000);
  });

  it('Scenario 11: Zero or negative regularPrice returns safe non-negative invalid evaluation', () => {
    const zeroReg = evaluatePromotion({
      regularPrice: 0,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 0,
        discountPercent: 20,
        specialPrice: 0,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(zeroReg.isActive).toBe(false);
    expect(zeroReg.status).toBe('invalid');
    expect(zeroReg.reasonCode).toBe('INVALID_REGULAR_PRICE');
    expect(zeroReg.effectivePrice).toBe(0);

    const negativeReg = calculatePercentagePromotionalPrice(-500, 10);
    expect(negativeReg.valid).toBe(false);
    expect(negativeReg.effectivePrice).toBe(0);
  });

  it('Scenario 12: Resulting promotional price <= 0 is rejected cleanly', () => {
    const fixedZero = calculateFixedPromotionalPrice(1000, 1000);
    expect(fixedZero.valid).toBe(false);
    expect(fixedZero.reasonCode).toBe('NON_POSITIVE_SPECIAL_PRICE');
    expect(fixedZero.effectivePrice).toBe(1000);

    const fixedNegative = calculateFixedPromotionalPrice(1000, 1200);
    expect(fixedNegative.valid).toBe(false);
    expect(fixedNegative.reasonCode).toBe('NON_POSITIVE_SPECIAL_PRICE');

    const seasonalZero = calculateSeasonalDirectPromotionalPrice(1000, 0);
    expect(seasonalZero.valid).toBe(false);
    expect(seasonalZero.reasonCode).toBe('NON_POSITIVE_SPECIAL_PRICE');
  });

  it('Scenario 13: Promotional price >= regularPrice or discountPercent <= 0 / >= 100 is rejected', () => {
    expect(calculatePercentagePromotionalPrice(1000, 0).reasonCode).toBe('INVALID_DISCOUNT_PERCENT');
    expect(calculatePercentagePromotionalPrice(1000, 100).reasonCode).toBe('INVALID_DISCOUNT_PERCENT');
    expect(calculateSeasonalDirectPromotionalPrice(1000, 1000).reasonCode).toBe('NO_EFFECTIVE_DISCOUNT');
    expect(calculateSeasonalDirectPromotionalPrice(1000, 1200).reasonCode).toBe('NO_EFFECTIVE_DISCOUNT');
  });

  it('Scenario 14: Zero-discount rounding floor edge case (price=1, 20% off -> Math.round(0.8)=1) rejects instead of clamping', () => {
    const math = calculatePercentagePromotionalPrice(1, 20);
    expect(math.valid).toBe(false);
    expect(math.reasonCode).toBe('NO_EFFECTIVE_DISCOUNT');
    expect(math.effectivePrice).toBe(1);

    const draft = validatePromotionDraft({
      regularPrice: 1,
      offer: {
        enabled: true,
        offerType: 'percentage',
        originalPrice: 1,
        discountPercent: 20,
        specialPrice: 1,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
      referenceTodayIso: DEC_11_2026,
    });
    expect(draft.valid).toBe(false);
    expect(draft.reasonCode).toBe('NO_EFFECTIVE_DISCOUNT');
  });

  it('Scenario 15: Consistent evaluation across listingService, activityTripService, listingFees, inventoryService, and handleHostListingPatch', async () => {
    const activeListingOffer = {
      enabled: true as const,
      offerType: 'percentage' as const,
      originalPrice: 4000,
      discountPercent: 25,
      specialPrice: 3000,
      startDate: '2026-12-01',
      endDate: '2026-12-20',
      offerName: 'December Escape',
    };

    const listingRes = getEffectivePrice(
      { price: 4000, specialOffer: activeListingOffer },
      { referenceTodayIso: DEC_11_2026 }
    );
    const engineRes = getEffectiveListingOfferPrice(
      { price: 4000, specialOffer: activeListingOffer },
      { referenceTodayIso: DEC_11_2026 }
    );
    expect(listingRes.currentPrice).toBe(3000);
    expect(listingRes.currentPrice).toBe(engineRes.currentPrice);
    expect(getOfferStatus('2026-12-01', '2026-12-20', { referenceTodayIso: DEC_11_2026 })).toBe('active');
    expect(isOfferActive(activeListingOffer, 4000, { referenceTodayIso: DEC_11_2026 })).toBe(true);

    // Activities & experience breakdown consistency
    const activity = {
      pricingType: 'per_person' as const,
      priceAdult: 4000,
      priceChild: 2000,
      specialOffer: {
        enabled: true,
        offerType: 'percentage' as const,
        offerName: 'December Escape',
        originalPrice: 4000,
        discountPercent: 25,
        specialPrice: 3000,
        startDate: '2026-12-01',
        endDate: '2026-12-20',
      },
    };
    expect(isActivityOfferActive(activity.specialOffer, 4000, { referenceTodayIso: DEC_11_2026 })).toBe(true);
    expect(getEffectiveActivityOfferPrice(activity, { referenceTodayIso: DEC_11_2026 }).currentPrice).toBe(3000);

    const activeBreakdown = calculateCustomerExperiencePriceBreakdown({
      offering: activity,
      adults: 2,
      children: 0,
      referenceTodayIso: DEC_11_2026,
    });
    expect(activeBreakdown.baseTotal).toBe(6000);

    // Same activity after expiration returns full regular rate (2 * 4000 = 8000)
    const expiredBreakdown = calculateCustomerExperiencePriceBreakdown({
      offering: activity,
      adults: 2,
      children: 0,
      referenceTodayIso: '2026-12-25',
    });
    expect(expiredBreakdown.baseTotal).toBe(8000);

    // Authoritative stay pricing helper consistency
    const stayPricing = resolveAuthoritativeStayPricing({
      listing: { price: 4000, specialOffer: activeListingOffer },
      nights: 2,
      referenceTodayIso: DEC_11_2026,
    });
    expect(stayPricing.effectiveNightlyRate).toBe(3000);
    expect(stayPricing.stayBreakdown.totalPayable).toBe(6000);

    // Server PATCH route enforcement: reject invalid promo, accept valid promo
    const baseDoc = {
      hostId: 'host_1',
      price: 4000,
      status: 'published',
    };
    const rejectDb = createMockAdminDb(baseDoc);
    const badPatch = await handleHostListingPatch({
      listingId: 'listing_1',
      updates: {
        price: 4000,
        specialOffer: {
          enabled: true,
          offerType: 'percentage',
          originalPrice: 2000, // stale mismatch!
          discountPercent: 20,
          specialPrice: 1600,
          startDate: '2026-12-01',
          endDate: '2026-12-20',
        },
      },
      user: { uid: 'host_1', email: 'host@moz.com' },
      adminDb: rejectDb,
    });
    expect(badPatch.statusCode).toBe(400);
    expect(rejectDb.updatesCaptured).toHaveLength(0);

    const acceptDb = createMockAdminDb(baseDoc);
    const goodPatch = await handleHostListingPatch({
      listingId: 'listing_1',
      updates: {
        price: 4000,
        specialOffer: activeListingOffer,
      },
      user: { uid: 'host_1', email: 'host@moz.com' },
      adminDb: acceptDb,
    });
    expect(goodPatch.statusCode).toBe(200);
    expect(acceptDb.updatesCaptured).toHaveLength(1);
  });

  it('Critical Regression — Spanish Villa Belo Horizonte (listings/q3SthSJZpYe50tAi2PFh): legacy/mismatched/expired 1 MZN specialOffer never overrides 20 MZN nightly rate (2 nights = 40 MZN)', () => {
    // Reproduces the exact production bug pattern on listings/q3SthSJZpYe50tAi2PFh:
    // Regular price is 20 MZN/night; a legacy/stale/expired or mismatched specialOffer had specialPrice: 1
    // which previously caused checkout to compute 1 x 2 = 2 MZN instead of 20 x 2 = 40 MZN.
    const spanishVillaLegacyStale = {
      id: 'q3SthSJZpYe50tAi2PFh',
      title: 'Spanish Villa Belo Horizonte',
      price: 20,
      specialOffer: {
        enabled: true,
        offerType: 'seasonal' as const,
        specialPrice: 1,
        // Legacy offer lacking originalPrice alignment or with stale originalPrice / expired dates
        originalPrice: 10,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
      },
    };

    // Also test a variant missing dates & originalPrice (another real legacy Firestore shape)
    const spanishVillaMissingDates = {
      id: 'q3SthSJZpYe50tAi2PFh',
      title: 'Spanish Villa Belo Horizonte',
      price: 20,
      specialOffer: {
        enabled: true,
        specialPrice: 1,
      },
    };

    for (const fixture of [spanishVillaLegacyStale, spanishVillaMissingDates]) {
      const displayPrice = getEffectivePrice(fixture, { referenceTodayIso: DEC_11_2026 });
      expect(displayPrice.hasActiveOffer).toBe(false);
      expect(displayPrice.currentPrice).toBe(20);
      expect(displayPrice.originalPrice).toBe(20);

      const authStayPricing = resolveAuthoritativeStayPricing({
        listing: fixture,
        nights: 2,
        adults: 2,
        children: 0,
        referenceTodayIso: DEC_11_2026,
      });
      expect(authStayPricing.promotionEvaluation.isActive).toBe(false);
      expect(authStayPricing.effectiveNightlyRate).toBe(20);
      expect(authStayPricing.stayBreakdown.nightlySubtotal).toBe(40);
      expect(authStayPricing.stayBreakdown.totalPayable).toBe(40);

      const clientStayBreakdown = calculateCustomerStayPriceBreakdown({
        nightlyRate: displayPrice.currentPrice,
        nights: 2,
        adults: 2,
        children: 0,
        listing: { ...fixture, cleaningFee: null },
      });
      expect(clientStayBreakdown.totalPayable).toBe(40);
    }
  });
});
