/**
 * Host-Configured Accommodation Fees & Financial Privacy Helpers
 *
 * Rules:
 * 1. Hosts exclusively control optional accommodation fees (Cleaning & Hospitality Fee,
 *    Partner Service Fee, Bed & Breakfast Charge).
 * 2. Never invent or apply hardcoded default fees (such as 1,200 MZN or 850 MZN) when
 *    a host has not configured them.
 * 3. Customer-facing breakdowns and public listing payloads must NEVER include internal
 *    MozBookings commission (15%) or partner earnings (85%) fields.
 */

import { evaluatePromotion, PromotionalOfferInput } from './pricingEngine';

export type BedAndBreakfastGuestBasis = 'adults_only' | 'adults_and_children';

export const DEFAULT_BED_AND_BREAKFAST_GUEST_BASIS: BedAndBreakfastGuestBasis = 'adults_only';

export type PartnerServiceFeeBasis =
  | 'per_person'
  | 'per_group'
  | 'per_booking'
  | 'per_vehicle'
  | 'per_day'
  | 'per_trip';

export const ACTIVITY_TRIP_SERVICE_FEE_BASES: readonly PartnerServiceFeeBasis[] = [
  'per_person',
  'per_group',
  'per_booking',
] as const;

export const TRANSPORT_SERVICE_FEE_BASES: readonly PartnerServiceFeeBasis[] = [
  'per_vehicle',
  'per_person',
  'per_day',
  'per_trip',
  'per_booking',
] as const;

export const DMC_PACKAGE_SERVICE_FEE_BASES: readonly PartnerServiceFeeBasis[] = [
  'per_person',
  'per_group',
  'per_booking',
] as const;

export const ALL_PARTNER_SERVICE_FEE_BASES: readonly PartnerServiceFeeBasis[] = [
  'per_person',
  'per_group',
  'per_booking',
  'per_vehicle',
  'per_day',
  'per_trip',
] as const;

export const PARTNER_SERVICE_FEE_BASIS_LABELS: Record<PartnerServiceFeeBasis, string> = {
  per_person: 'Per person',
  per_group: 'Per group',
  per_booking: 'Per booking',
  per_vehicle: 'Per vehicle',
  per_day: 'Per day',
  per_trip: 'Per trip',
};

export interface ListingFeeSource {
  cleaningFee?: number | null;
  serviceFee?: number | null;
  bedAndBreakfastFee?: number | null;
  bedAndBreakfastGuestBasis?: BedAndBreakfastGuestBasis | null;
}

export interface CustomerStayPriceBreakdown {
  nightlyRate: number;
  nights: number;
  nightlySubtotal: number;
  cleaningFee: number;
  serviceFee: number;
  bedAndBreakfastPerNight: number;
  bedAndBreakfastGuestBasis: BedAndBreakfastGuestBasis;
  bedAndBreakfastEligibleGuests: number;
  bedAndBreakfastFee: number;
  totalExtraFees: number;
  totalPayable: number;
}

/**
 * Normalizes Bed & Breakfast guest applicability.
 * CRITICAL: Never assumes children are included unless the host's configuration
 * explicitly specifies 'adults_and_children'.
 */
export function normalizeBedAndBreakfastGuestBasis(value: unknown): BedAndBreakfastGuestBasis {
  if (value === 'adults_and_children') {
    return 'adults_and_children';
  }
  return 'adults_only';
}

/**
 * Validates optional Bed & Breakfast guest basis for API endpoints.
 */
export function validateBedAndBreakfastGuestBasis(
  value: unknown
): { ok: true; value: BedAndBreakfastGuestBasis | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (value === 'adults_only' || value === 'adults_and_children') {
    return { ok: true, value };
  }
  return {
    ok: false,
    error: "Bed & Breakfast guest basis must be 'adults_only' or 'adults_and_children'.",
  };
}

/**
 * Computes eligible guests for Bed & Breakfast strictly according to host configuration.
 * Never includes children unless bedAndBreakfastGuestBasis is 'adults_and_children'.
 */
export function computeBedAndBreakfastEligibleGuests(params: {
  adults?: number;
  children?: number;
  guestBasis?: unknown;
}): number {
  const safeAdults =
    params.adults !== undefined
      ? Math.max(0, Math.floor(Number(params.adults) || 0))
      : 1;
  const safeChildren =
    params.children !== undefined
      ? Math.max(0, Math.floor(Number(params.children) || 0))
      : 0;
  const basis = normalizeBedAndBreakfastGuestBasis(params.guestBasis);
  return basis === 'adults_and_children' ? safeAdults + safeChildren : safeAdults;
}

/**
 * Normalizes a finite non-negative fee amount.
 * Blank, null, undefined, or <= 0 resolves to null (not configured).
 */
export function normalizeOptionalHostFee(value: unknown): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  const rounded = Math.round(parsed);
  return rounded > 0 ? rounded : null;
}

/**
 * Validates an optional host fee input for API endpoints.
 * Allows null, undefined, '', or any finite non-negative number.
 */
export function validateHostFeeInput(
  value: unknown,
  fieldLabel: string
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return {
      ok: false,
      error: `${fieldLabel} must be blank (not set) or a non-negative number.`,
    };
  }
  const rounded = Math.round(parsed);
  return { ok: true, value: rounded > 0 ? rounded : null };
}

/**
 * Validates an optional Partner Service Fee charging basis.
 */
export function validatePartnerServiceFeeBasis(
  value: unknown,
  allowedBases: readonly PartnerServiceFeeBasis[] = ALL_PARTNER_SERVICE_FEE_BASES
): { ok: true; value: PartnerServiceFeeBasis | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value === 'string' && (allowedBases as readonly string[]).includes(value)) {
    return { ok: true, value: value as PartnerServiceFeeBasis };
  }
  return {
    ok: false,
    error: `Partner Service Fee charging basis must be one of: ${allowedBases.join(', ')}.`,
  };
}

export function resolveDefaultPartnerServiceFeeBasis(
  pricingType?: string | null
): PartnerServiceFeeBasis {
  if (
    pricingType === 'per_person' ||
    pricingType === 'per_group' ||
    pricingType === 'per_booking' ||
    pricingType === 'per_vehicle' ||
    pricingType === 'per_day' ||
    pricingType === 'per_trip'
  ) {
    return pricingType;
  }
  return 'per_booking';
}

/**
 * Reads only the fees explicitly configured on a stay listing.
 * - Cleaning & Hospitality Fee: once per stay
 * - Additional Accommodation Service Fee: once per stay
 * - Bed & Breakfast: rate × eligibleGuests × nights (adults_only unless configured otherwise)
 * Never falls back to hardcoded platform defaults.
 */
export function extractListingConfiguredFees(
  listing: ListingFeeSource | null | undefined,
  nights = 0,
  adults?: number,
  children?: number
): {
  cleaningFee: number;
  serviceFee: number;
  bedAndBreakfastPerNight: number;
  bedAndBreakfastGuestBasis: BedAndBreakfastGuestBasis;
  bedAndBreakfastEligibleGuests: number;
  bedAndBreakfastFee: number;
  totalExtraFees: number;
} {
  const safeNights = Math.max(0, Math.floor(Number(nights) || 0));
  const cleaningFee = normalizeOptionalHostFee(listing?.cleaningFee) ?? 0;
  const serviceFee = normalizeOptionalHostFee(listing?.serviceFee) ?? 0;
  const bedAndBreakfastPerNight = normalizeOptionalHostFee(listing?.bedAndBreakfastFee) ?? 0;
  const bedAndBreakfastGuestBasis = normalizeBedAndBreakfastGuestBasis(
    listing?.bedAndBreakfastGuestBasis
  );
  const eligibleGuests = computeBedAndBreakfastEligibleGuests({
    adults,
    children,
    guestBasis: bedAndBreakfastGuestBasis,
  });
  const bedAndBreakfastEligibleGuests =
    bedAndBreakfastPerNight > 0 && safeNights > 0 ? eligibleGuests : 0;
  const bedAndBreakfastFee =
    safeNights > 0 && bedAndBreakfastPerNight > 0
      ? bedAndBreakfastPerNight * eligibleGuests * safeNights
      : 0;

  return {
    cleaningFee,
    serviceFee,
    bedAndBreakfastPerNight,
    bedAndBreakfastGuestBasis,
    bedAndBreakfastEligibleGuests,
    bedAndBreakfastFee,
    totalExtraFees: cleaningFee + serviceFee + bedAndBreakfastFee,
  };
}

/**
 * Computes the customer-facing and authoritative stay total strictly from
 * the host's nightly rate and host-configured optional fees.
 * Contains ZERO internal commission or partner-earnings fields.
 */
export function calculateCustomerStayPriceBreakdown(params: {
  nightlyRate: number;
  nights: number;
  adults?: number;
  children?: number;
  listing?: ListingFeeSource | null;
}): CustomerStayPriceBreakdown {
  const safeRate = Math.max(0, Math.round(Number(params.nightlyRate) || 0));
  const safeNights = Math.max(0, Math.floor(Number(params.nights) || 0));
  const nightlySubtotal = safeRate * safeNights;
  const fees = extractListingConfiguredFees(
    params.listing,
    safeNights,
    params.adults,
    params.children
  );
  const totalPayable =
    safeNights > 0 ? Math.max(1, nightlySubtotal + fees.totalExtraFees) : 0;

  return {
    nightlyRate: safeRate,
    nights: safeNights,
    nightlySubtotal,
    cleaningFee: fees.cleaningFee,
    serviceFee: fees.serviceFee,
    bedAndBreakfastPerNight: fees.bedAndBreakfastPerNight,
    bedAndBreakfastGuestBasis: fees.bedAndBreakfastGuestBasis,
    bedAndBreakfastEligibleGuests: fees.bedAndBreakfastEligibleGuests,
    bedAndBreakfastFee: fees.bedAndBreakfastFee,
    totalExtraFees: fees.totalExtraFees,
    totalPayable,
  };
}

export interface PartnerServiceFeeSource {
  partnerServiceFee?: number | null;
  partnerServiceFeeBasis?: PartnerServiceFeeBasis | null;
  pricingType?: string | null;
  durationDays?: number | null;
}

/**
 * Computes optional partner-configured service fee for Activities, Trips, Tours, Transport, and DMC packages.
 * Returns 0 when unconfigured (never adds automatic charges).
 */
export function calculatePartnerServiceFee(params: {
  source?: PartnerServiceFeeSource | null;
  adults?: number;
  children?: number;
  totalGuests?: number;
  days?: number;
}): {
  partnerServiceFeeRate: number;
  partnerServiceFeeBasis: PartnerServiceFeeBasis | null;
  partnerServiceFeeTotal: number;
  multiplier: number;
} {
  const rate = normalizeOptionalHostFee(params.source?.partnerServiceFee) ?? 0;
  if (rate <= 0) {
    return {
      partnerServiceFeeRate: 0,
      partnerServiceFeeBasis: null,
      partnerServiceFeeTotal: 0,
      multiplier: 0,
    };
  }

  const basisCheck = validatePartnerServiceFeeBasis(params.source?.partnerServiceFeeBasis);
  const basis: PartnerServiceFeeBasis =
    (basisCheck.ok && basisCheck.value) ||
    resolveDefaultPartnerServiceFeeBasis(params.source?.pricingType);

  let multiplier = 1;
  if (basis === 'per_person') {
    const guestCount =
      params.totalGuests !== undefined
        ? Math.max(0, Math.floor(Number(params.totalGuests) || 0))
        : Math.max(0, Math.floor(Number(params.adults ?? 1) || 0)) +
          Math.max(0, Math.floor(Number(params.children ?? 0) || 0));
    multiplier = Math.max(1, guestCount);
  } else if (basis === 'per_day') {
    multiplier = Math.max(
      1,
      Math.floor(Number(params.days ?? params.source?.durationDays ?? 1) || 1)
    );
  } else {
    multiplier = 1;
  }

  return {
    partnerServiceFeeRate: rate,
    partnerServiceFeeBasis: basis,
    partnerServiceFeeTotal: rate * multiplier,
    multiplier,
  };
}

export interface CustomerExperiencePriceBreakdown {
  pricingType: string;
  effectiveAdultPrice: number;
  effectiveChildPrice: number;
  baseTotal: number;
  pickupFee: number;
  singleSupplementFee: number;
  partnerServiceFeeRate: number;
  partnerServiceFeeBasis: PartnerServiceFeeBasis | null;
  partnerServiceFee: number;
  totalPayable: number;
}

/**
 * Computes customer-facing and server-authoritative pricing for Activities, Trips,
 * Transport offerings, and DMC Travel Packages without hardcoded default fees.
 */
export function calculateCustomerExperiencePriceBreakdown(params: {
  offering: {
    type?: string;
    pricingType?: string | null;
    price?: number | null;
    priceAdult?: number | null;
    priceChild?: number | null;
    priceGroup?: number | null;
    pricePerBooking?: number | null;
    pricePerPersonMzn?: number | null;
    childPriceMzn?: number | null;
    singleSupplementMzn?: number | null;
    durationDays?: number | null;
    specialOffer?: PromotionalOfferInput | null;
    pickup?: { offered?: boolean; fee?: number | null } | null;
    partnerServiceFee?: number | null;
    partnerServiceFeeBasis?: PartnerServiceFeeBasis | null;
  };
  adults?: number;
  children?: number;
  totalGuests?: number;
  pickupRequested?: boolean;
  includeSingleSupplement?: boolean;
  days?: number;
  now?: Date;
  referenceTodayIso?: string;
}): CustomerExperiencePriceBreakdown {
  const { offering } = params;
  const adultsCount = Math.max(
    0,
    Math.floor(Number(params.adults !== undefined ? params.adults : params.totalGuests ?? 1) || 0)
  );
  const childrenCount = Math.max(0, Math.floor(Number(params.children ?? 0) || 0));
  const totalGuests =
    params.totalGuests !== undefined
      ? Math.max(0, Math.floor(Number(params.totalGuests) || 0))
      : adultsCount + childrenCount;

  const pricingType = offering.pricingType || 'per_person';
  const regularAdultPrice = Number(offering.priceAdult ?? offering.pricePerPersonMzn ?? offering.price ?? 0);
  const adultPromoEval = evaluatePromotion({
    regularPrice: regularAdultPrice,
    offer: offering.specialOffer,
    now: params.now,
    referenceTodayIso: params.referenceTodayIso,
  });
  const effectiveAdultPrice = adultPromoEval.effectivePrice;

  // Explicit child pricing policy: if host configured priceChild/childPriceMzn, charge that fixed host rate;
  // otherwise derive child rate at 60% of the effective (promotional or regular) adult rate.
  const configuredChildPrice =
    offering.priceChild !== undefined && offering.priceChild !== null
      ? offering.priceChild
      : offering.childPriceMzn;
  const effectiveChildPrice =
    configuredChildPrice !== undefined && configuredChildPrice !== null
      ? Math.max(0, Number(configuredChildPrice))
      : Math.round(effectiveAdultPrice * 0.6);

  let baseTotal = 0;

  if (pricingType === 'per_person') {
    baseTotal = effectiveAdultPrice * adultsCount + effectiveChildPrice * childrenCount;
  } else if (pricingType === 'per_group') {
    const regularGroupPrice = Number(offering.priceGroup || offering.price || regularAdultPrice);
    baseTotal = evaluatePromotion({
      regularPrice: regularGroupPrice,
      offer: offering.specialOffer,
      now: params.now,
      referenceTodayIso: params.referenceTodayIso,
    }).effectivePrice;
  } else if (pricingType === 'per_day') {
    const safeDays = Math.max(1, Math.floor(Number(params.days ?? 1) || 1));
    const regularDayPrice = Number(offering.pricePerBooking || offering.price || regularAdultPrice);
    const effectiveDayPrice = evaluatePromotion({
      regularPrice: regularDayPrice,
      offer: offering.specialOffer,
      now: params.now,
      referenceTodayIso: params.referenceTodayIso,
    }).effectivePrice;
    baseTotal = effectiveDayPrice * safeDays;
  } else {
    const regularBookingPrice = Number(offering.pricePerBooking || offering.price || regularAdultPrice);
    baseTotal = evaluatePromotion({
      regularPrice: regularBookingPrice,
      offer: offering.specialOffer,
      now: params.now,
      referenceTodayIso: params.referenceTodayIso,
    }).effectivePrice;
  }

  const pickupFee =
    params.pickupRequested && offering.pickup?.offered && offering.pickup?.fee
      ? Math.max(0, Math.round(Number(offering.pickup.fee) || 0))
      : 0;

  const singleSupplementFee =
    params.includeSingleSupplement &&
    offering.singleSupplementMzn &&
    Number(offering.singleSupplementMzn) > 0
      ? Math.max(0, Math.round(Number(offering.singleSupplementMzn) || 0))
      : 0;

  const partnerFee = calculatePartnerServiceFee({
    source: offering,
    adults: adultsCount,
    children: childrenCount,
    totalGuests,
    days: params.days,
  });

  const roundedBase = Math.max(0, Math.round(baseTotal));
  const totalPayable = Math.max(
    1,
    Math.round(roundedBase + pickupFee + singleSupplementFee + partnerFee.partnerServiceFeeTotal)
  );

  return {
    pricingType,
    effectiveAdultPrice,
    effectiveChildPrice,
    baseTotal: roundedBase,
    pickupFee,
    singleSupplementFee,
    partnerServiceFeeRate: partnerFee.partnerServiceFeeRate,
    partnerServiceFeeBasis: partnerFee.partnerServiceFeeBasis,
    partnerServiceFee: partnerFee.partnerServiceFeeTotal,
    totalPayable,
  };
}

export const INTERNAL_FINANCIAL_FIELD_KEYS = [
  'commissionRate',
  'commissionPercent',
  'commissionAmount',
  'commissionMzn',
  'commissionAdjustmentMzn',
  'platformCommission',
  'platformCommissionReversedMzn',
  'platformCommissionRetainedMzn',
  'platformFee',
  'platformFeeMzn',
  'hostServiceFee',
  'partnerShare',
  'partnerShareRate',
  'partnerSharePercent',
  'partnerShareMzn',
  'partnerShareAdjustmentMzn',
  'partnerShareReversedMzn',
  'partnerShareRetainedMzn',
  'netHostEarnings',
  'netPartnerEarnings',
  'operatorAccountabilityDebitMzn',
  'inventoryFailureDebitMzn',
  'operatorDebitId',
] as const;

/**
 * Strips internal MozBookings commission, partner share, and settlement keys
 * from any object before persisting to public/customer-readable collections
 * or returning in customer-facing API responses.
 */
export function stripInternalFinancialFields<T extends Record<string, any>>(obj: T): Record<string, any> {
  if (!obj || typeof obj !== 'object') return obj;
  const forbidden = new Set<string>(INTERNAL_FINANCIAL_FIELD_KEYS);
  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (forbidden.has(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype) {
      sanitized[key] = stripInternalFinancialFields(value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Sanitizes a cancellation settlement payload for customer visibility.
 * Retains refund entitlement and policy explanation while removing internal
 * commission reversals, partner share splits, and operator penalty debits.
 */
export function sanitizeCancellationSettlementForCustomer(
  settlement: Record<string, any> | null | undefined
): Record<string, any> | null {
  if (!settlement || typeof settlement !== 'object') return null;
  return {
    bookingId: settlement.bookingId,
    totalBookingAmountMzn: settlement.totalBookingAmountMzn,
    initiator: settlement.initiator,
    reason: settlement.reason,
    snapshotAvailable: Boolean(settlement.snapshotAvailable),
    tierId: settlement.tierId,
    isPastDeadline: Boolean(settlement.isPastDeadline),
    ...(settlement.deadlineIso ? { deadlineIso: settlement.deadlineIso } : {}),
    refundPercent: settlement.refundPercent,
    customerRefundMzn: settlement.customerRefundMzn,
    retainedAmountMzn: settlement.retainedAmountMzn,
    explanation: settlement.explanation,
  };
}

/**
 * Sanitizes a refund record for customer responses by removing internal
 * commissionAdjustmentMzn and partnerShareAdjustmentMzn fields.
 */
export function sanitizeRefundForCustomer(
  refund: Record<string, any> | null | undefined
): Record<string, any> | null {
  if (!refund || typeof refund !== 'object') return null;
  const copy = stripInternalFinancialFields(refund);
  delete copy.gatewayFeeDeductedMzn;
  return copy;
}
