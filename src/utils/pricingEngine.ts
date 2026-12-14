/**
 * Canonical MozBookings Promotion Engine & Validation (Phase 1)
 *
 * Single source of truth for evaluating, calculating, and validating promotional
 * discounts across listings, multi-unit accommodations, experiences, checkout
 * breakdowns, and authoritative server-side reservations.
 *
 * INVARIANTS:
 * - Supports percentage (%), fixed amount (MZN), and special/seasonal direct price.
 * - Date eligibility is evaluated strictly in Africa/Maputo (CAT) timezone.
 * - Start and end dates are inclusive; missing, malformed, or inverted dates are rejected.
 * - Regular price and resulting promotional price must be > 0, and promotional price
 *   must be strictly lower than regular price (discountAmount > 0). Never clamp to 1 to
 *   hide a zero discount.
 * - Stored offer.originalPrice must agree with current regularPrice; stale/mismatched
 *   offers are rejected rather than silently repaired during price calculation.
 */

import { getTodayInMaputoIso, isStrictlyIsoDate } from './minimumStay';

export type PromotionType = 'percentage' | 'fixed' | 'seasonal';

export type PromotionStatus =
  | 'inactive'
  | 'scheduled'
  | 'active'
  | 'expired'
  | 'invalid';

export type PromotionValidationCode =
  | 'OK'
  | 'NO_OFFER'
  | 'OFFER_DISABLED'
  | 'INVALID_REGULAR_PRICE'
  | 'MISSING_DATES'
  | 'INVALID_DATE_FORMAT'
  | 'INVERTED_DATE_RANGE'
  | 'MISSING_ORIGINAL_PRICE'
  | 'ORIGINAL_PRICE_MISMATCH'
  | 'INVALID_PROMOTION_TYPE'
  | 'INVALID_DISCOUNT_PERCENT'
  | 'INVALID_DISCOUNT_AMOUNT'
  | 'NON_POSITIVE_SPECIAL_PRICE'
  | 'NO_EFFECTIVE_DISCOUNT'
  | 'SPECIAL_PRICE_MISMATCH'
  | 'SCHEDULED'
  | 'EXPIRED';

export interface PromotionalOfferInput {
  id?: string;
  listingId?: string;
  hostId?: string;
  enabled?: boolean;
  offerType?: PromotionType | string | null;
  discountPercent?: number | null;
  discountAmount?: number | null;
  specialPrice?: number | null;
  originalPrice?: number | null;
  offerName?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  isSeasonal?: boolean | null;
  seasonalTag?: string | null;
  customSeasonName?: string | null;
  deactivatedReason?: string | null;
  deactivatedAt?: string | null;
  deactivatedFromPrice?: number | null;
  deactivatedToPrice?: number | null;
}

export interface PromotionEvaluationOptions {
  now?: Date;
  referenceTodayIso?: string;
}

export interface PromotionMathResult {
  valid: boolean;
  promotionType: PromotionType;
  regularPrice: number;
  effectivePrice: number;
  discountAmount: number;
  discountPercent: number;
  reasonCode: PromotionValidationCode;
  reason: string;
}

export interface PromotionEvaluationResult {
  isActive: boolean;
  isValid: boolean;
  status: PromotionStatus;
  promotionType: PromotionType | null;
  regularPrice: number;
  effectivePrice: number;
  discountAmount: number;
  discountPercent: number;
  offerName?: string;
  seasonalTag?: string;
  startDate?: string;
  endDate?: string;
  reasonCode: PromotionValidationCode;
  reason: string;
  requiresBasePriceReview: boolean;
}

export interface PromotionDraftValidationResult {
  valid: boolean;
  reasonCode: PromotionValidationCode;
  error?: string;
  requiresBasePriceReview: boolean;
  evaluation: PromotionEvaluationResult;
}

function resolveTodayIso(options?: PromotionEvaluationOptions): string {
  if (options?.referenceTodayIso && isStrictlyIsoDate(options.referenceTodayIso)) {
    return options.referenceTodayIso.trim();
  }
  return getTodayInMaputoIso(options?.now ?? new Date());
}

/**
 * Evaluates date window status in Africa/Maputo timezone (inclusive startDate..endDate).
 */
export function getPromotionStatusInMaputo(
  startDate?: string | null,
  endDate?: string | null,
  options?: PromotionEvaluationOptions
): {
  status: 'active' | 'scheduled' | 'expired' | 'invalid';
  reasonCode: PromotionValidationCode;
  reason: string;
  startDate?: string;
  endDate?: string;
} {
  const start = typeof startDate === 'string' ? startDate.trim() : '';
  const end = typeof endDate === 'string' ? endDate.trim() : '';

  if (!start || !end) {
    return {
      status: 'invalid',
      reasonCode: 'MISSING_DATES',
      reason: 'Promotion start date and end date are both required.',
    };
  }

  if (!isStrictlyIsoDate(start) || !isStrictlyIsoDate(end)) {
    return {
      status: 'invalid',
      reasonCode: 'INVALID_DATE_FORMAT',
      reason: 'Promotion dates must be valid YYYY-MM-DD calendar dates.',
    };
  }

  if (start > end) {
    return {
      status: 'invalid',
      reasonCode: 'INVERTED_DATE_RANGE',
      reason: 'Promotion start date cannot be after end date.',
    };
  }

  const todayIso = resolveTodayIso(options);
  if (todayIso < start) {
    return {
      status: 'scheduled',
      reasonCode: 'SCHEDULED',
      reason: `Promotion is scheduled to start on ${start} (Africa/Maputo).`,
      startDate: start,
      endDate: end,
    };
  }

  if (todayIso > end) {
    return {
      status: 'expired',
      reasonCode: 'EXPIRED',
      reason: `Promotion expired after ${end} (Africa/Maputo).`,
      startDate: start,
      endDate: end,
    };
  }

  return {
    status: 'active',
    reasonCode: 'OK',
    reason: 'Promotion dates are currently active.',
    startDate: start,
    endDate: end,
  };
}

/**
 * Type A: Percentage discount calculation.
 * Exact formula: Math.round(regularPrice * (1 - discountPercent / 100)).
 */
export function calculatePercentagePromotionalPrice(
  regularPrice: number,
  discountPercent: number
): PromotionMathResult {
  if (typeof regularPrice !== 'number' || !Number.isFinite(regularPrice) || regularPrice <= 0) {
    return {
      valid: false,
      promotionType: 'percentage',
      regularPrice: 0,
      effectivePrice: 0,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'INVALID_REGULAR_PRICE',
      reason: 'Regular price must be greater than zero.',
    };
  }

  if (
    typeof discountPercent !== 'number' ||
    !Number.isFinite(discountPercent) ||
    discountPercent <= 0 ||
    discountPercent >= 100
  ) {
    return {
      valid: false,
      promotionType: 'percentage',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'INVALID_DISCOUNT_PERCENT',
      reason: 'Percentage discount must be greater than 0% and less than 100%.',
    };
  }

  const computedPrice = Math.round(regularPrice * (1 - discountPercent / 100));
  if (!Number.isFinite(computedPrice) || computedPrice <= 0) {
    return {
      valid: false,
      promotionType: 'percentage',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NON_POSITIVE_SPECIAL_PRICE',
      reason: 'Resulting promotional price must be greater than zero.',
    };
  }

  const discountAmount = regularPrice - computedPrice;
  if (computedPrice >= regularPrice || discountAmount <= 0) {
    return {
      valid: false,
      promotionType: 'percentage',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NO_EFFECTIVE_DISCOUNT',
      reason: 'Promotional discount produces zero price reduction below the regular rate.',
    };
  }

  return {
    valid: true,
    promotionType: 'percentage',
    regularPrice,
    effectivePrice: computedPrice,
    discountAmount,
    discountPercent,
    reasonCode: 'OK',
    reason: 'Valid percentage discount.',
  };
}

/**
 * Type B: Fixed amount discount calculation.
 * Exact formula: regularPrice - discountAmount.
 */
export function calculateFixedPromotionalPrice(
  regularPrice: number,
  discountAmount: number
): PromotionMathResult {
  if (typeof regularPrice !== 'number' || !Number.isFinite(regularPrice) || regularPrice <= 0) {
    return {
      valid: false,
      promotionType: 'fixed',
      regularPrice: 0,
      effectivePrice: 0,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'INVALID_REGULAR_PRICE',
      reason: 'Regular price must be greater than zero.',
    };
  }

  if (
    typeof discountAmount !== 'number' ||
    !Number.isFinite(discountAmount) ||
    discountAmount <= 0
  ) {
    return {
      valid: false,
      promotionType: 'fixed',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'INVALID_DISCOUNT_AMOUNT',
      reason: 'Fixed discount amount must be greater than zero.',
    };
  }

  const computedPrice = Math.round((regularPrice - discountAmount) * 100) / 100;
  if (!Number.isFinite(computedPrice) || computedPrice <= 0) {
    return {
      valid: false,
      promotionType: 'fixed',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NON_POSITIVE_SPECIAL_PRICE',
      reason: 'Discount amount cannot reduce promotional price to zero or below.',
    };
  }

  const actualSavings = regularPrice - computedPrice;
  if (computedPrice >= regularPrice || actualSavings <= 0) {
    return {
      valid: false,
      promotionType: 'fixed',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NO_EFFECTIVE_DISCOUNT',
      reason: 'Fixed discount must result in a promotional price strictly lower than regular price.',
    };
  }

  const equivalentPercent = Math.round((actualSavings / regularPrice) * 100);

  return {
    valid: true,
    promotionType: 'fixed',
    regularPrice,
    effectivePrice: computedPrice,
    discountAmount: actualSavings,
    discountPercent: equivalentPercent,
    reasonCode: 'OK',
    reason: 'Valid fixed amount discount.',
  };
}

/**
 * Type C: Direct special / seasonal promotional price validation.
 */
export function calculateSeasonalDirectPromotionalPrice(
  regularPrice: number,
  specialPrice: number
): PromotionMathResult {
  if (typeof regularPrice !== 'number' || !Number.isFinite(regularPrice) || regularPrice <= 0) {
    return {
      valid: false,
      promotionType: 'seasonal',
      regularPrice: 0,
      effectivePrice: 0,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'INVALID_REGULAR_PRICE',
      reason: 'Regular price must be greater than zero.',
    };
  }

  if (typeof specialPrice !== 'number' || !Number.isFinite(specialPrice) || specialPrice <= 0) {
    return {
      valid: false,
      promotionType: 'seasonal',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NON_POSITIVE_SPECIAL_PRICE',
      reason: 'Promotional price must be greater than zero.',
    };
  }

  if (specialPrice >= regularPrice) {
    return {
      valid: false,
      promotionType: 'seasonal',
      regularPrice,
      effectivePrice: regularPrice,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NO_EFFECTIVE_DISCOUNT',
      reason: 'Promotional price must be strictly lower than the regular price.',
    };
  }

  const discountAmount = regularPrice - specialPrice;
  const equivalentPercent = Math.round((discountAmount / regularPrice) * 100);

  return {
    valid: true,
    promotionType: 'seasonal',
    regularPrice,
    effectivePrice: specialPrice,
    discountAmount,
    discountPercent: equivalentPercent,
    reasonCode: 'OK',
    reason: 'Valid direct special/seasonal price.',
  };
}

function resolvePromotionType(offer: PromotionalOfferInput): PromotionType | null {
  if (offer.offerType === 'percentage' || offer.offerType === 'fixed' || offer.offerType === 'seasonal') {
    return offer.offerType;
  }
  if (offer.offerType && typeof offer.offerType === 'string') {
    return null;
  }
  // Infer when offerType was omitted on legacy / experience configs
  if (
    typeof offer.discountAmount === 'number' &&
    Number.isFinite(offer.discountAmount) &&
    offer.discountAmount > 0 &&
    !offer.discountPercent
  ) {
    return 'fixed';
  }
  if (
    typeof offer.discountPercent === 'number' &&
    Number.isFinite(offer.discountPercent) &&
    offer.discountPercent > 0
  ) {
    return 'percentage';
  }
  if (typeof offer.specialPrice === 'number' && Number.isFinite(offer.specialPrice)) {
    return 'seasonal';
  }
  return null;
}

function buildInvalidEvaluation(params: {
  regularPrice: number;
  promotionType?: PromotionType | null;
  reasonCode: PromotionValidationCode;
  reason: string;
  requiresBasePriceReview?: boolean;
  offer?: PromotionalOfferInput | null;
}): PromotionEvaluationResult {
  const safeRegular =
    typeof params.regularPrice === 'number' && Number.isFinite(params.regularPrice) && params.regularPrice > 0
      ? params.regularPrice
      : 0;
  return {
    isActive: false,
    isValid: false,
    status: 'invalid',
    promotionType: params.promotionType ?? null,
    regularPrice: safeRegular,
    effectivePrice: safeRegular,
    discountAmount: 0,
    discountPercent: 0,
    offerName: params.offer?.offerName?.trim() || undefined,
    seasonalTag: params.offer?.isSeasonal
      ? (params.offer.customSeasonName?.trim() || params.offer.seasonalTag?.trim() || undefined)
      : params.offer?.seasonalTag?.trim() || undefined,
    startDate: typeof params.offer?.startDate === 'string' ? params.offer.startDate.trim() || undefined : undefined,
    endDate: typeof params.offer?.endDate === 'string' ? params.offer.endDate.trim() || undefined : undefined,
    reasonCode: params.reasonCode,
    reason: params.reason,
    requiresBasePriceReview: Boolean(params.requiresBasePriceReview),
  };
}

/**
 * Canonical promotion evaluator.
 * Evaluates mathematical integrity, base-price alignment, and Maputo date validity.
 * Never repairs invalid promotions silently — always returns regularPrice when invalid/inactive.
 */
export function evaluatePromotion(params: {
  regularPrice: number;
  offer?: PromotionalOfferInput | null;
  now?: Date;
  referenceTodayIso?: string;
}): PromotionEvaluationResult {
  const { offer } = params;
  const rawRegular = Number(params.regularPrice);

  if (!Number.isFinite(rawRegular) || rawRegular <= 0) {
    return buildInvalidEvaluation({
      regularPrice: 0,
      reasonCode: 'INVALID_REGULAR_PRICE',
      reason: 'Regular price must be greater than zero.',
      offer,
    });
  }

  if (!offer) {
    return {
      isActive: false,
      isValid: false,
      status: 'inactive',
      promotionType: null,
      regularPrice: rawRegular,
      effectivePrice: rawRegular,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'NO_OFFER',
      reason: 'No promotion configured.',
      requiresBasePriceReview: false,
    };
  }

  if (offer.enabled !== true) {
    return {
      isActive: false,
      isValid: false,
      status: 'inactive',
      promotionType: resolvePromotionType(offer),
      regularPrice: rawRegular,
      effectivePrice: rawRegular,
      discountAmount: 0,
      discountPercent: 0,
      reasonCode: 'OFFER_DISABLED',
      reason: 'Promotion is disabled.',
      requiresBasePriceReview: false,
    };
  }

  const promotionType = resolvePromotionType(offer);
  if (!promotionType) {
    return buildInvalidEvaluation({
      regularPrice: rawRegular,
      reasonCode: 'INVALID_PROMOTION_TYPE',
      reason: 'Unsupported or missing promotion type.',
      offer,
    });
  }

  // 1. Validate stored originalPrice alignment with current regularPrice
  const storedOriginal = offer.originalPrice !== undefined && offer.originalPrice !== null
    ? Number(offer.originalPrice)
    : NaN;

  if (!Number.isFinite(storedOriginal) || storedOriginal <= 0) {
    return buildInvalidEvaluation({
      regularPrice: rawRegular,
      promotionType,
      reasonCode: 'MISSING_ORIGINAL_PRICE',
      reason: 'Promotion is missing a valid originalPrice matching the current regular price.',
      requiresBasePriceReview: true,
      offer,
    });
  }

  if (storedOriginal !== rawRegular) {
    return buildInvalidEvaluation({
      regularPrice: rawRegular,
      promotionType,
      reasonCode: 'ORIGINAL_PRICE_MISMATCH',
      reason: `Promotion originalPrice (${storedOriginal}) does not match current regularPrice (${rawRegular}).`,
      requiresBasePriceReview: true,
      offer,
    });
  }

  // 2. Validate mathematical discount & resulting price by promotionType
  let mathResult: PromotionMathResult;
  if (promotionType === 'percentage') {
    mathResult = calculatePercentagePromotionalPrice(rawRegular, Number(offer.discountPercent));
    if (!mathResult.valid) {
      return buildInvalidEvaluation({
        regularPrice: rawRegular,
        promotionType,
        reasonCode: mathResult.reasonCode,
        reason: mathResult.reason,
        offer,
      });
    }
    if (offer.specialPrice !== undefined && offer.specialPrice !== null) {
      const storedSpecial = Number(offer.specialPrice);
      if (!Number.isFinite(storedSpecial) || storedSpecial !== mathResult.effectivePrice) {
        return buildInvalidEvaluation({
          regularPrice: rawRegular,
          promotionType,
          reasonCode: 'SPECIAL_PRICE_MISMATCH',
          reason: `Stored promotional price (${offer.specialPrice}) does not match percentage calculation (${mathResult.effectivePrice}).`,
          offer,
        });
      }
    }
  } else if (promotionType === 'fixed') {
    mathResult = calculateFixedPromotionalPrice(rawRegular, Number(offer.discountAmount));
    if (!mathResult.valid) {
      return buildInvalidEvaluation({
        regularPrice: rawRegular,
        promotionType,
        reasonCode: mathResult.reasonCode,
        reason: mathResult.reason,
        offer,
      });
    }
    if (offer.specialPrice !== undefined && offer.specialPrice !== null) {
      const storedSpecial = Number(offer.specialPrice);
      if (!Number.isFinite(storedSpecial) || storedSpecial !== mathResult.effectivePrice) {
        return buildInvalidEvaluation({
          regularPrice: rawRegular,
          promotionType,
          reasonCode: 'SPECIAL_PRICE_MISMATCH',
          reason: `Stored promotional price (${offer.specialPrice}) does not match fixed discount calculation (${mathResult.effectivePrice}).`,
          offer,
        });
      }
    }
  } else {
    mathResult = calculateSeasonalDirectPromotionalPrice(rawRegular, Number(offer.specialPrice));
    if (!mathResult.valid) {
      return buildInvalidEvaluation({
        regularPrice: rawRegular,
        promotionType,
        reasonCode: mathResult.reasonCode,
        reason: mathResult.reason,
        offer,
      });
    }
  }

  // 3. Validate dates in Africa/Maputo timezone
  const dateStatus = getPromotionStatusInMaputo(offer.startDate, offer.endDate, {
    now: params.now,
    referenceTodayIso: params.referenceTodayIso,
  });

  if (dateStatus.status === 'invalid') {
    return buildInvalidEvaluation({
      regularPrice: rawRegular,
      promotionType,
      reasonCode: dateStatus.reasonCode,
      reason: dateStatus.reason,
      offer,
    });
  }

  const offerName = offer.offerName?.trim() || undefined;
  const seasonalTag = offer.isSeasonal
    ? (offer.customSeasonName?.trim() || offer.seasonalTag?.trim() || undefined)
    : (offer.seasonalTag?.trim() || undefined);

  if (dateStatus.status === 'scheduled' || dateStatus.status === 'expired') {
    return {
      isActive: false,
      isValid: true,
      status: dateStatus.status,
      promotionType,
      regularPrice: rawRegular,
      effectivePrice: rawRegular,
      discountAmount: 0,
      discountPercent: 0,
      offerName,
      seasonalTag,
      startDate: dateStatus.startDate,
      endDate: dateStatus.endDate,
      reasonCode: dateStatus.reasonCode,
      reason: dateStatus.reason,
      requiresBasePriceReview: false,
    };
  }

  return {
    isActive: true,
    isValid: true,
    status: 'active',
    promotionType,
    regularPrice: rawRegular,
    effectivePrice: mathResult.effectivePrice,
    discountAmount: mathResult.discountAmount,
    discountPercent: mathResult.discountPercent,
    offerName,
    seasonalTag,
    startDate: dateStatus.startDate,
    endDate: dateStatus.endDate,
    reasonCode: 'OK',
    reason: 'Active promotional offer applied.',
    requiresBasePriceReview: false,
  };
}

/**
 * Validates a promotion draft before saving/publishing.
 * Allows valid future ('scheduled') promotions, while blocking invalid dates,
 * zero/negative discounts, specialPrice >= regularPrice, or stale originalPrice.
 */
export function validatePromotionDraft(params: {
  regularPrice: number;
  offer?: PromotionalOfferInput | null;
  now?: Date;
  referenceTodayIso?: string;
}): PromotionDraftValidationResult {
  if (!params.offer || params.offer.enabled !== true) {
    const evalRes = evaluatePromotion(params);
    return {
      valid: true,
      reasonCode: 'OFFER_DISABLED',
      requiresBasePriceReview: false,
      evaluation: evalRes,
    };
  }

  const evaluation = evaluatePromotion(params);

  if (evaluation.status === 'invalid') {
    return {
      valid: false,
      reasonCode: evaluation.reasonCode,
      error: evaluation.reason,
      requiresBasePriceReview: evaluation.requiresBasePriceReview,
      evaluation,
    };
  }

  return {
    valid: true,
    reasonCode: evaluation.reasonCode,
    requiresBasePriceReview: false,
    evaluation,
  };
}

/**
 * Convenience resolver for listing cards, listing details, and search results.
 */
export function getEffectiveListingOfferPrice(
  listing: { price: number; specialOffer?: PromotionalOfferInput | null },
  options?: PromotionEvaluationOptions
): {
  currentPrice: number;
  originalPrice: number;
  hasActiveOffer: boolean;
  discountPercent?: number;
  discountAmount?: number;
  offerName?: string;
  seasonalTag?: string;
  evaluation: PromotionEvaluationResult;
} {
  const evaluation = evaluatePromotion({
    regularPrice: listing.price,
    offer: listing.specialOffer,
    now: options?.now,
    referenceTodayIso: options?.referenceTodayIso,
  });

  if (evaluation.isActive) {
    return {
      currentPrice: evaluation.effectivePrice,
      originalPrice: evaluation.regularPrice,
      hasActiveOffer: true,
      discountPercent: evaluation.discountPercent > 0 ? evaluation.discountPercent : undefined,
      discountAmount: evaluation.discountAmount > 0 ? evaluation.discountAmount : undefined,
      offerName: evaluation.offerName,
      seasonalTag: evaluation.seasonalTag,
      evaluation,
    };
  }

  return {
    currentPrice: evaluation.regularPrice,
    originalPrice: evaluation.regularPrice,
    hasActiveOffer: false,
    evaluation,
  };
}

/**
 * Host-controlled lifecycle helper:
 * When a listing/unit/experience base price changes while an enabled promotion exists,
 * deactivate the promotion cleanly without recalculating discounts, mutating originalPrice,
 * or deleting the host's configured offer settings.
 */
export function deactivatePromotionForBasePriceChange<T extends PromotionalOfferInput>(
  offer: T | null | undefined,
  fromPrice: number,
  toPrice: number
): T | null {
  if (!offer) return null;
  if (offer.enabled !== true) {
    return offer;
  }
  return {
    ...offer,
    enabled: false,
    deactivatedReason: 'base_price_changed',
    deactivatedAt: new Date().toISOString(),
    deactivatedFromPrice: Number.isFinite(fromPrice) ? fromPrice : undefined,
    deactivatedToPrice: Number.isFinite(toPrice) ? toPrice : undefined,
  };
}

/**
 * Canonical promotion badge formatter across customer UIs.
 * Never shows "% OFF" for fixed-MZN or direct seasonal rates.
 */
export function formatPromotionBadgeLabel(
  evaluation: Pick<
    PromotionEvaluationResult,
    'isActive' | 'promotionType' | 'discountPercent' | 'discountAmount' | 'seasonalTag'
  >
): string | null {
  if (!evaluation?.isActive) return null;
  if (evaluation.promotionType === 'percentage' && evaluation.discountPercent > 0) {
    return `${evaluation.discountPercent}% OFF`;
  }
  if (evaluation.promotionType === 'fixed' && evaluation.discountAmount > 0) {
    return `MZN ${Number(evaluation.discountAmount).toLocaleString()} OFF`;
  }
  if (evaluation.promotionType === 'seasonal') {
    const tag = evaluation.seasonalTag?.trim();
    return tag || 'SPECIAL RATE';
  }
  if (evaluation.discountAmount > 0) {
    return `MZN ${Number(evaluation.discountAmount).toLocaleString()} OFF`;
  }
  return 'SPECIAL RATE';
}
