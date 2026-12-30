import crypto from 'crypto';
import { assertNoInlineBase64Images } from '../services/imageOptimizationService';
import {
  isCanonicalAccommodationTypeId,
  isValidCanonicalCategoryTypePair,
} from '../data/canonicalAccommodationTaxonomy';
import { isShowcaseListingId } from '../data/mockListings';
import {
  getConfiguredMinNights,
  isStrictlyIsoDate,
  getTodayInMaputoIso,
} from '../utils/minimumStay';
import { ADMIN_PERMISSIONS } from '../types/adminPermissions';
import { authorizeAdminRequest, AuthenticatedAdminIdentity } from './adminAuth';
import {
  validateHostFeeInput,
  validateBedAndBreakfastGuestBasis,
  validatePartnerServiceFeeBasis,
  ACTIVITY_TRIP_SERVICE_FEE_BASES,
  DMC_PACKAGE_SERVICE_FEE_BASES,
  TRANSPORT_SERVICE_FEE_BASES,
  stripInternalFinancialFields,
} from '../utils/listingFees';
import {
  deactivatePromotionForBasePriceChange,
  validatePromotionDraft,
} from '../utils/pricingEngine';

export interface RouteActionResult {
  statusCode: number;
  body: Record<string, any>;
}

const VALID_LISTING_STATUSES = new Set([
  'published',
  'pending',
  'pending_approval',
  'pending_verification',
  'draft',
  'suspended',
  'archived',
  'paused',
  'rejected',
]);

export function validateAvailabilityWindowUpdate(
  rawUpdates: Record<string, any>,
  currentListing: Record<string, any>,
  options?: { requireFutureStart?: boolean }
): { ok: true; fields: Record<string, any> } | { ok: false; error: string } {
  const hasFrom = Object.prototype.hasOwnProperty.call(rawUpdates, 'availableFrom');
  const hasTo = Object.prototype.hasOwnProperty.call(rawUpdates, 'availableTo');
  if (!hasFrom && !hasTo) {
    return { ok: true, fields: {} };
  }

  const nextFromRaw = hasFrom ? rawUpdates.availableFrom : currentListing.availableFrom;
  const nextToRaw = hasTo ? rawUpdates.availableTo : currentListing.availableTo;

  const nextFrom = typeof nextFromRaw === 'string' ? nextFromRaw.trim() : '';
  const nextTo = typeof nextToRaw === 'string' ? nextToRaw.trim() : '';

  // Clearing booking window cleanly
  if (!nextFrom && !nextTo) {
    return {
      ok: true,
      fields: {
        availableFrom: null,
        availableTo: null,
        dates: null,
        hasConfiguredBookingWindow: false,
      },
    };
  }

  if (!nextFrom || !nextTo) {
    return {
      ok: false,
      error: 'Both availableFrom and availableTo must be provided together when configuring a booking window.',
    };
  }

  if (!isStrictlyIsoDate(nextFrom) || !isStrictlyIsoDate(nextTo)) {
    return {
      ok: false,
      error: 'Availability window dates must be valid YYYY-MM-DD calendar dates.',
    };
  }

  const todayMaputo = getTodayInMaputoIso();
  if (options?.requireFutureStart && nextFrom < todayMaputo) {
    return {
      ok: false,
      error: `Availability start date (${nextFrom}) cannot be in the past (${todayMaputo} Africa/Maputo).`,
    };
  }

  if (nextTo <= nextFrom) {
    return {
      ok: false,
      error: 'Availability end date (availableTo) must be strictly after availableFrom.',
    };
  }

  if (nextTo < todayMaputo) {
    return {
      ok: false,
      error: `Availability end date (${nextTo}) cannot be in the past (${todayMaputo} Africa/Maputo).`,
    };
  }

  return {
    ok: true,
    fields: {
      availableFrom: nextFrom,
      availableTo: nextTo,
      hasConfiguredBookingWindow: true,
    },
  };
}

export async function syncStandaloneSpecialOfferForListing(params: {
  adminDb: any;
  listingId: string;
  hostId: string;
  specialOffer: Record<string, any> | null;
  serverNow: string;
}): Promise<void> {
  const { adminDb, listingId, hostId, specialOffer, serverNow } = params;
  if (!adminDb || typeof adminDb.collection !== 'function') return;
  const offersColl = adminDb.collection('special_offers');
  if (!offersColl || typeof offersColl.doc !== 'function') return;
  const offerDocRef = offersColl.doc(`offer_${listingId}`);
  if (!offerDocRef || typeof offerDocRef.get !== 'function') return;

  const existingOfferSnap = await offerDocRef.get();
  if (!specialOffer) {
    if (existingOfferSnap?.exists && typeof offerDocRef.set === 'function') {
      await offerDocRef.set({ enabled: false, updatedAt: serverNow }, { merge: true });
    }
    return;
  }

  if ((existingOfferSnap?.exists || specialOffer.enabled === true) && typeof offerDocRef.set === 'function') {
    await offerDocRef.set(
      {
        ...specialOffer,
        listingId,
        hostId,
        updatedAt: serverNow,
        createdAt: specialOffer.createdAt || serverNow,
      },
      { merge: true }
    );
  }
}

/** Statuses in which re-submitting the same form may still replace the stored content. */
const RESUBMITTABLE_STATUSES = new Set(['draft', 'pending', 'pending_approval', 'pending_verification']);

/**
 * Resolves the document a create request should write to.
 *
 * With an idempotency key, the document ID is derived from the owner and the key, so submitting the same
 * form again (double click, lost response, or saving twice) targets the same record instead of a duplicate.
 */
export async function resolveCreateTarget(params: {
  adminDb: any;
  collection: 'listings' | 'activities_trips';
  ownerId: string;
  idempotencyKey: unknown;
}): Promise<{ docRef: any; existing: Record<string, any> | null; canReplace: boolean }> {
  const { adminDb, collection, ownerId, idempotencyKey } = params;
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (key.length < 8 || key.length > 200) {
    return { docRef: adminDb.collection(collection).doc(), existing: null, canReplace: true };
  }

  const id = crypto.createHash('sha256').update(`${collection}:${ownerId}:${key}`).digest('hex').slice(0, 28);
  const docRef = adminDb.collection(collection).doc(id);
  const snap = await docRef.get();
  const existing = snap.exists ? { ...snap.data(), id } : null;
  return { docRef, existing, canReplace: !existing || RESUBMITTABLE_STATUSES.has(String(existing.status || '')) };
}

/** Photos belong in Storage: embedding them makes a single record cost thousands of billed reads. */
export function rejectInlineImages(payload: Record<string, any>): RouteActionResult | null {
  if (assertNoInlineBase64Images(payload).valid) return null;
  return {
    statusCode: 400,
    body: { success: false, error: 'Photos must be uploaded before saving. Please refresh the page and add them again.' },
  };
}

/**
 * Authoritative handler for host-only property edits (PATCH /api/listings/:id).
 * Enforces strict ownership: hostId === user.uid.
 * Platform administrators are explicitly denied here and directed to the dedicated
 * Admin Operations Console endpoint (/api/admin/listings/:id).
 */
export async function handleHostListingPatch(params: {
  listingId: string;
  updates: Record<string, any>;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { listingId, updates: rawUpdates, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  if (isShowcaseListingId(listingId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase properties cannot be modified.' },
    };
  }

  const listingRef = adminDb.collection('listings').doc(listingId);
  const snap = await listingRef.get();

  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Listing not found.' } };
  }

  const current = snap.data() || {};
  const isOwner = Boolean(current.hostId && current.hostId === user.uid);

  if (!isOwner) {
    return {
      statusCode: 403,
      body: {
        success: false,
        error:
          'Forbidden: Host listing management is strictly restricted to the property owner. Administrators must manage listings via /admin/properties (PATCH /api/admin/listings/:id).',
      },
    };
  }

  const updates: Record<string, any> = stripInternalFinancialFields({ ...(rawUpdates || {}) });
  const inlineImages = rejectInlineImages(updates);
  if (inlineImages) return inlineImages;
  // Never allow client tampering with immutable ownership or verification flags
  delete updates.id;
  delete updates.hostId;
  delete updates.isHostVerified;
  delete updates.createdAt;
  delete updates.updatedByAdmin;

  // Validate optional host-configured listing fees (null when blank/cleared, finite integer >= 0)
  for (const [feeKey, feeLabel] of [
    ['cleaningFee', 'Cleaning & Hospitality Fee'],
    ['serviceFee', 'Additional Accommodation Service Fee'],
    ['bedAndBreakfastFee', 'Bed & Breakfast Charge'],
  ] as const) {
    if (Object.prototype.hasOwnProperty.call(updates, feeKey)) {
      const check = validateHostFeeInput(updates[feeKey], feeLabel);
      if (check.ok === false) {
        return { statusCode: 400, body: { success: false, error: check.error } };
      }
      updates[feeKey] = check.value;
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'bedAndBreakfastGuestBasis')) {
    const basisCheck = validateBedAndBreakfastGuestBasis(updates.bedAndBreakfastGuestBasis);
    if (basisCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: basisCheck.error } };
    }
    updates.bedAndBreakfastGuestBasis = basisCheck.value;
  }

  const hasPriceUpdate = Object.prototype.hasOwnProperty.call(updates, 'price');
  let nextRegularPrice = Number(current.price);
  if (hasPriceUpdate) {
    const parsedPrice = Number(updates.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return {
        statusCode: 400,
        body: { success: false, error: 'Regular price must be greater than zero.' },
      };
    }
    updates.price = parsedPrice;
    nextRegularPrice = parsedPrice;
  }

  const basePriceChanged = hasPriceUpdate && Number(current.price) !== nextRegularPrice;

  if (Object.prototype.hasOwnProperty.call(updates, 'specialOffer')) {
    if (updates.specialOffer?.enabled) {
      const promoCheck = validatePromotionDraft({
        regularPrice: nextRegularPrice,
        offer: updates.specialOffer,
      });
      if (!promoCheck.valid) {
        return {
          statusCode: 400,
          body: {
            success: false,
            error: promoCheck.error || 'Invalid promotional offer configuration.',
          },
        };
      }
    }
  } else if (basePriceChanged && current.specialOffer?.enabled) {
    // Host-controlled promotion rule: changing regular base price without a valid re-activated
    // offer automatically deactivates the existing enabled promotion while preserving its config.
    updates.specialOffer = deactivatePromotionForBasePriceChange(
      current.specialOffer,
      Number(current.price),
      nextRegularPrice
    );
  }

  if (Array.isArray(updates.accommodations)) {
    const currentUnitsById = new Map<string, any>(
      (Array.isArray(current.accommodations) ? current.accommodations : [])
        .filter((u: any) => u && u.id)
        .map((u: any) => [u.id, u])
    );

    updates.accommodations = updates.accommodations.map((unit: any) => {
      if (!unit || !unit.specialOffer) return unit;
      const prevUnit = unit.id ? currentUnitsById.get(unit.id) : undefined;
      const unitPrice = Number(unit.price);
      if (
        prevUnit &&
        Number(prevUnit.price) !== unitPrice &&
        unit.specialOffer.enabled &&
        prevUnit.specialOffer?.enabled &&
        Number(unit.specialOffer.originalPrice) === Number(prevUnit.price)
      ) {
        return {
          ...unit,
          specialOffer: deactivatePromotionForBasePriceChange(
            unit.specialOffer,
            Number(prevUnit.price),
            unitPrice
          ),
        };
      }
      return unit;
    });

    for (const unit of updates.accommodations) {
      if (unit?.specialOffer?.enabled) {
        const unitPromoCheck = validatePromotionDraft({
          regularPrice: Number(unit.price),
          offer: unit.specialOffer,
        });
        if (!unitPromoCheck.valid) {
          return {
            statusCode: 400,
            body: {
              success: false,
              error:
                unitPromoCheck.error ||
                `Invalid special offer for unit "${unit.name || unit.id || 'Accommodation'}".`,
            },
          };
        }
      }
    }
  }

  // Backward-compatible canonical taxonomy validation on update
  if (updates.canonicalType) {
    if (!isCanonicalAccommodationTypeId(updates.canonicalType)) {
      return {
        statusCode: 400,
        body: {
          success: false,
          error: `Invalid canonicalType: "${updates.canonicalType}". Must be a valid MozBook canonical accommodation type.`,
        },
      };
    }

    const canonicalCategory = updates.canonicalCategory || updates.parentCategory;
    if (canonicalCategory && !isValidCanonicalCategoryTypePair(canonicalCategory, updates.canonicalType)) {
      return {
        statusCode: 400,
        body: {
          success: false,
          error: `Invalid taxonomy combination: canonicalType "${updates.canonicalType}" does not belong to category "${canonicalCategory}".`,
        },
      };
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'minNights')) {
    if (updates.minNights === null || updates.minNights === '') {
      updates.minNights = null;
    } else {
      const normalized = getConfiguredMinNights(Number(updates.minNights));
      if (normalized === null) {
        return {
          statusCode: 400,
          body: { success: false, error: 'Minimum stay must be null or a positive integer (>= 1 night).' },
        };
      }
      updates.minNights = normalized;
    }
  }

  const availabilityCheck = validateAvailabilityWindowUpdate(updates, current);
  if (availabilityCheck.ok === false) {
    return { statusCode: 400, body: { success: false, error: availabilityCheck.error } };
  }
  Object.assign(updates, availabilityCheck.fields);

  // If updating status to published, verify host is approved
  if (updates.status === 'published') {
    const userDoc = await adminDb.collection('users').doc(user.uid).get();
    const udata = userDoc.exists ? userDoc.data() : {};
    const isVerified = udata?.verificationStatus === 'verified' || udata?.isHostVerified === true;
    if (!isVerified) {
      updates.status = 'pending';
    }
  }

  const serverNow = new Date().toISOString();
  updates.updatedAt = serverNow;
  await listingRef.update(updates);

  if (Object.prototype.hasOwnProperty.call(updates, 'specialOffer')) {
    await syncStandaloneSpecialOfferForListing({
      adminDb,
      listingId,
      hostId: current.hostId || user.uid,
      specialOffer: updates.specialOffer ?? null,
      serverNow,
    });
  }

  return {
    statusCode: 200,
    body: { success: true, id: listingId, status: updates.status || current.status },
  };
}

/**
 * Authoritative handler for dedicated Admin Console property updates (PATCH /api/admin/listings/:id).
 * Enforces verified admin credentials + HOSTS_MANAGE permission and writes audit logs.
 */
export async function handleAdminListingPatch(params: {
  listingId: string;
  updates: Record<string, any>;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
  ipAddress?: string;
}): Promise<RouteActionResult> {
  const { listingId, updates: rawUpdates, user, adminDb, ipAddress } = params;

  const authResult = await authorizeAdminRequest(user, ADMIN_PERMISSIONS.HOSTS_MANAGE);
  if (!authResult.authorized || !authResult.context) {
    return {
      statusCode: authResult.statusCode,
      body: {
        success: false,
        error: authResult.error || 'Forbidden: Administrator privileges with hosts:manage permission required.',
      },
    };
  }

  if (isShowcaseListingId(listingId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase properties cannot be modified.' },
    };
  }

  const listingRef = adminDb.collection('listings').doc(listingId);
  const snap = await listingRef.get();
  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Listing not found.' } };
  }

  const current = snap.data() || {};
  const input = rawUpdates || {};
  const sanitizedUpdates: Record<string, any> = {};

  if (Object.prototype.hasOwnProperty.call(input, 'title')) {
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 150) {
      return {
        statusCode: 400,
        body: { success: false, error: 'Title must be a non-empty string up to 150 characters.' },
      };
    }
    sanitizedUpdates.title = input.title.trim();
  }

  if (Object.prototype.hasOwnProperty.call(input, 'description')) {
    if (typeof input.description !== 'string') {
      return { statusCode: 400, body: { success: false, error: 'Description must be a string.' } };
    }
    sanitizedUpdates.description = input.description;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'price')) {
    const parsedPrice = Number(input.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return { statusCode: 400, body: { success: false, error: 'Price must be greater than 0.' } };
    }
    const roundedPrice = Math.round(parsedPrice);
    sanitizedUpdates.price = roundedPrice;
    if (roundedPrice !== Number(current.price) && current.specialOffer?.enabled) {
      sanitizedUpdates.specialOffer = deactivatePromotionForBasePriceChange(
        current.specialOffer,
        Number(current.price),
        roundedPrice
      );
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'minNights')) {
    if (input.minNights === null || input.minNights === '') {
      sanitizedUpdates.minNights = null;
    } else {
      const normalized = getConfiguredMinNights(Number(input.minNights));
      if (normalized === null) {
        return {
          statusCode: 400,
          body: { success: false, error: 'Minimum stay must be null or a positive integer (>= 1 night).' },
        };
      }
      sanitizedUpdates.minNights = normalized;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'status')) {
    const nextStatus = String(input.status || '').trim().toLowerCase();
    if (!VALID_LISTING_STATUSES.has(nextStatus)) {
      return { statusCode: 400, body: { success: false, error: `Invalid listing status '${input.status}'.` } };
    }
    sanitizedUpdates.status = nextStatus;
  }

  for (const strField of ['city', 'province', 'location'] as const) {
    if (Object.prototype.hasOwnProperty.call(input, strField) && typeof input[strField] === 'string') {
      sanitizedUpdates[strField] = input[strField].trim();
    }
  }

  for (const numField of ['maxGuests', 'bedrooms', 'beds', 'bathrooms'] as const) {
    if (Object.prototype.hasOwnProperty.call(input, numField) && input[numField] !== undefined) {
      const val = Number(input[numField]);
      if (!Number.isFinite(val) || val < 0) {
        return { statusCode: 400, body: { success: false, error: `${numField} must be a non-negative number.` } };
      }
      sanitizedUpdates[numField] = Math.floor(val);
    }
  }

  for (const [feeKey, feeLabel] of [
    ['cleaningFee', 'Cleaning & Hospitality Fee'],
    ['serviceFee', 'Additional Accommodation Service Fee'],
    ['bedAndBreakfastFee', 'Bed & Breakfast Charge'],
  ] as const) {
    if (Object.prototype.hasOwnProperty.call(input, feeKey)) {
      const check = validateHostFeeInput(input[feeKey], feeLabel);
      if (check.ok === false) {
        return { statusCode: 400, body: { success: false, error: check.error } };
      }
      sanitizedUpdates[feeKey] = check.value;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'bedAndBreakfastGuestBasis')) {
    const basisCheck = validateBedAndBreakfastGuestBasis(input.bedAndBreakfastGuestBasis);
    if (basisCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: basisCheck.error } };
    }
    sanitizedUpdates.bedAndBreakfastGuestBasis = basisCheck.value;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'isHostVerified')) {
    sanitizedUpdates.isHostVerified = Boolean(input.isHostVerified);
  }

  const availabilityCheck = validateAvailabilityWindowUpdate(input, current);
  if (availabilityCheck.ok === false) {
    return { statusCode: 400, body: { success: false, error: availabilityCheck.error } };
  }
  Object.assign(sanitizedUpdates, availabilityCheck.fields);

  if (Object.keys(sanitizedUpdates).length === 0) {
    return { statusCode: 400, body: { success: false, error: 'No permitted fields provided for update.' } };
  }

  const serverNow = new Date().toISOString();
  sanitizedUpdates.updatedAt = serverNow;
  sanitizedUpdates.updatedByAdmin = {
    uid: authResult.context.uid,
    email: authResult.context.email || 'admin@mozbook.mz',
    timestamp: serverNow,
  };

  await listingRef.update(sanitizedUpdates);

  if (Object.prototype.hasOwnProperty.call(sanitizedUpdates, 'specialOffer')) {
    await syncStandaloneSpecialOfferForListing({
      adminDb,
      listingId,
      hostId: current.hostId || '',
      specialOffer: sanitizedUpdates.specialOffer ?? null,
      serverNow,
    });
  }

  const auditRef = adminDb.collection('admin_audit_logs').doc();
  await auditRef.set({
    id: auditRef.id,
    adminUserId: authResult.context.uid,
    adminEmail: authResult.context.email || 'admin@mozbook.mz',
    adminRole: authResult.context.isMaster ? 'master' : 'sub_admin',
    action: 'ADMIN_UPDATE_LISTING',
    module: 'PROPERTIES',
    targetType: 'Listing',
    targetId: listingId,
    metadata: {
      hostId: current.hostId || '',
      updatedFields: Object.keys(sanitizedUpdates).filter((k) => k !== 'updatedAt' && k !== 'updatedByAdmin'),
      previousStatus: current.status || null,
      newStatus: sanitizedUpdates.status || current.status || null,
    },
    timestamp: serverNow,
    createdAt: new Date(),
    ipAddress: ipAddress || 'internal',
  });

  return {
    statusCode: 200,
    body: {
      success: true,
      id: listingId,
      listing: {
        id: listingId,
        ...current,
        ...sanitizedUpdates,
      },
    },
  };
}

/**
 * Authoritative handler for saving or updating a listing's promotional offer (PUT /api/listings/:id/special-offer).
 * Enforces strict host ownership, validates active promotions against the listing's persisted regular price,
 * and keeps both listings/{id}.specialOffer and special_offers/offer_{id} synchronized.
 */
export async function handleSaveListingSpecialOffer(params: {
  listingId: string;
  offer: Record<string, any> | null;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { listingId, offer: rawOffer, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  if (isShowcaseListingId(listingId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase properties cannot be modified.' },
    };
  }

  const listingRef = adminDb.collection('listings').doc(listingId);
  const snap = await listingRef.get();
  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Listing not found.' } };
  }

  const current = snap.data() || {};
  if (!current.hostId || current.hostId !== user.uid) {
    return {
      statusCode: 403,
      body: { success: false, error: 'Forbidden: Only the listing owner can manage special offers.' },
    };
  }

  const serverNow = new Date().toISOString();
  const offerDocRef = adminDb.collection('special_offers').doc(`offer_${listingId}`);

  if (!rawOffer) {
    await listingRef.update({ specialOffer: null, updatedAt: serverNow });
    const existingOfferSnap = await offerDocRef.get();
    if (existingOfferSnap.exists) {
      await offerDocRef.set({ enabled: false, updatedAt: serverNow }, { merge: true });
    }
    return { statusCode: 200, body: { success: true, id: listingId, specialOffer: null } };
  }

  const cleanOffer = stripInternalFinancialFields({ ...rawOffer });
  delete cleanOffer.hostId;
  delete cleanOffer.listingId;

  if (cleanOffer.enabled === true) {
    const promoCheck = validatePromotionDraft({
      regularPrice: Number(current.price),
      offer: cleanOffer,
    });
    if (!promoCheck.valid) {
      return {
        statusCode: 400,
        body: {
          success: false,
          error: promoCheck.error || 'Invalid promotional offer configuration.',
        },
      };
    }
  }

  const persistedOffer = {
    ...cleanOffer,
    listingId,
    hostId: user.uid,
    updatedAt: serverNow,
    createdAt: cleanOffer.createdAt || serverNow,
  };

  await offerDocRef.set(persistedOffer, { merge: true });
  await listingRef.update({
    specialOffer: {
      ...cleanOffer,
      listingId,
    },
    updatedAt: serverNow,
  });

  return {
    statusCode: 200,
    body: { success: true, id: listingId, specialOffer: persistedOffer },
  };
}

function getAllowedServiceFeeBasesForActivityType(activityType?: string) {
  if (activityType === 'transport') return TRANSPORT_SERVICE_FEE_BASES;
  if (activityType === 'dmc_package') return DMC_PACKAGE_SERVICE_FEE_BASES;
  return ACTIVITY_TRIP_SERVICE_FEE_BASES;
}

export function resolveActivityEffectiveBasePrice(data: Record<string, any>): number {
  if (data.pricingType === 'per_group') {
    return Number(data.priceGroup || data.price || data.priceAdult || 0);
  }
  if (
    data.pricingType === 'per_booking' ||
    data.pricingType === 'per_day' ||
    data.pricingType === 'per_vehicle' ||
    data.pricingType === 'per_trip'
  ) {
    return Number(data.pricePerBooking || data.price || data.priceAdult || 0);
  }
  return Number(data.priceAdult || data.pricePerPersonMzn || data.price || 0);
}

function validateScheduledDateList(
  dates: unknown,
  fieldLabel: string,
  options?: { allowExistingPastDates?: string[]; allowPast?: boolean }
): { ok: true; dates: string[] } | { ok: false; error: string } {
  if (!Array.isArray(dates)) {
    return { ok: false, error: `${fieldLabel} must be an array of YYYY-MM-DD dates.` };
  }
  const todayMaputo = getTodayInMaputoIso();
  const existingSet = new Set(
    Array.isArray(options?.allowExistingPastDates)
      ? options!.allowExistingPastDates.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean)
      : []
  );
  const normalized: string[] = [];
  for (const raw of dates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!isStrictlyIsoDate(trimmed)) {
      return { ok: false, error: `${fieldLabel} contains an invalid calendar date (${String(raw)}).` };
    }
    if (!options?.allowPast && trimmed < todayMaputo && !existingSet.has(trimmed)) {
      return {
        ok: false,
        error: `${fieldLabel} date (${trimmed}) cannot be in the past (${todayMaputo} Africa/Maputo).`,
      };
    }
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return { ok: true, dates: normalized.sort() };
}

/**
 * Authoritative handler for creating experiences / transport / DMC packages (POST /api/activities).
 */
export async function handleActivityTripCreate(params: {
  data: Record<string, any>;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { data: rawData, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  const data = stripInternalFinancialFields({ ...(rawData || {}) });
  delete data.id;
  delete data.hostId;
  delete data.isHostVerified;
  delete data.createdAt;
  delete data.updatedAt;

  if (data.type === 'dmc_package') {
    if (data.pricePerPersonMzn !== undefined && data.priceAdult === undefined) {
      data.priceAdult = Number(data.pricePerPersonMzn);
    } else if (data.priceAdult !== undefined && data.pricePerPersonMzn === undefined) {
      data.pricePerPersonMzn = Number(data.priceAdult);
    }
    if (data.maxGroupSize !== undefined && data.maxGuests === undefined) {
      data.maxGuests = Number(data.maxGroupSize);
    }
    if (data.minGroupSize !== undefined && data.minGuests === undefined) {
      data.minGuests = Number(data.minGroupSize);
    }
    if (!data.city) {
      data.city = data.primaryDestination || (Array.isArray(data.destinations) && data.destinations[0]) || 'Mozambique';
    }
    if (!data.duration && data.durationDays !== undefined && data.durationNights !== undefined) {
      data.duration = `${data.durationDays} Days / ${data.durationNights} Nights`;
    }
    const rawDates = data.departureDates ?? data.specificDates;
    if (rawDates !== undefined) {
      const dateCheck = validateScheduledDateList(rawDates, 'Departure dates', {
        allowPast: data.status === 'draft',
      });
      if (dateCheck.ok === false) {
        return { statusCode: 400, body: { success: false, error: dateCheck.error } };
      }
      data.departureDates = dateCheck.dates;
      data.specificDates = dateCheck.dates;
    }
  } else if (data.specificDates !== undefined) {
    const dateCheck = validateScheduledDateList(data.specificDates, 'Operating dates', {
      allowPast: data.status === 'draft',
    });
    if (dateCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: dateCheck.error } };
    }
    data.specificDates = dateCheck.dates;
  }

  if (Object.prototype.hasOwnProperty.call(data, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput(data.partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: feeCheck.error } };
    }
    data.partnerServiceFee = feeCheck.value;
  }

  if (Object.prototype.hasOwnProperty.call(data, 'partnerServiceFeeBasis')) {
    const basisCheck = validatePartnerServiceFeeBasis(
      data.partnerServiceFeeBasis,
      getAllowedServiceFeeBasesForActivityType(data.type)
    );
    if (basisCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: basisCheck.error } };
    }
    data.partnerServiceFeeBasis = basisCheck.value;
  }

  const baseRate = resolveActivityEffectiveBasePrice(data);
  if (data.status !== 'draft' && (!Number.isFinite(baseRate) || baseRate <= 0)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Base price must be greater than zero.' },
    };
  }

  if (data.specialOffer?.enabled) {
    const promoCheck = validatePromotionDraft({
      regularPrice: baseRate,
      offer: data.specialOffer,
    });
    if (!promoCheck.valid) {
      return {
        statusCode: 400,
        body: {
          success: false,
          error: promoCheck.error || 'Invalid promotional offer configuration.',
        },
      };
    }
  }

  const userDoc = await adminDb.collection('users').doc(user.uid).get();
  const udata = userDoc.exists ? userDoc.data() : {};
  const isSuspended =
    udata?.accountStatus === 'suspended' ||
    udata?.verificationStatus === 'suspended' ||
    udata?.isSuspended === true;

  if (isSuspended) {
    return {
      statusCode: 403,
      body: { success: false, error: 'Host account is suspended. Cannot create or publish experiences.' },
    };
  }

  const isVerified = udata?.verificationStatus === 'verified' || udata?.isHostVerified === true;
  let targetStatus = data.status || 'published';
  if (targetStatus !== 'draft') {
    targetStatus = isVerified ? (data.status || 'published') : 'pending';
  }

  const inlineImages = rejectInlineImages(data);
  if (inlineImages) return inlineImages;

  const { docRef, existing, canReplace } = await resolveCreateTarget({
    adminDb,
    collection: 'activities_trips',
    ownerId: user.uid,
    idempotencyKey: data.idempotencyKey,
  });
  if (existing && !canReplace) {
    return { statusCode: 200, body: { success: true, id: docRef.id, activity: existing } };
  }

  const serverNow = new Date().toISOString();
  const record = {
    ...data,
    id: docRef.id,
    hostId: user.uid,
    isHostVerified: isVerified,
    status: targetStatus,
    createdAt: existing?.createdAt || serverNow,
    updatedAt: serverNow,
  };

  await docRef.set(record);
  return {
    statusCode: 201,
    body: { success: true, id: docRef.id, activity: record },
  };
}

/**
 * Authoritative handler for updating experiences / transport / DMC packages (PATCH /api/activities/:id).
 */
export async function handleActivityTripPatch(params: {
  activityId: string;
  updates: Record<string, any>;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { activityId, updates: rawUpdates, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  if (isShowcaseListingId(activityId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase properties cannot be modified.' },
    };
  }

  const docRef = adminDb.collection('activities_trips').doc(activityId);
  const snap = await docRef.get();
  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Experience not found.' } };
  }

  const current = snap.data() || {};
  if (!current.hostId || current.hostId !== user.uid) {
    return {
      statusCode: 403,
      body: { success: false, error: 'Forbidden: Only the offering owner can update this experience.' },
    };
  }

  const updates = stripInternalFinancialFields({ ...(rawUpdates || {}) });
  const inlineImages = rejectInlineImages(updates);
  if (inlineImages) return inlineImages;
  delete updates.id;
  delete updates.hostId;
  delete updates.isHostVerified;
  delete updates.createdAt;

  const effectiveType = updates.type || current.type;
  if (effectiveType === 'dmc_package') {
    if (updates.pricePerPersonMzn !== undefined && updates.priceAdult === undefined) {
      updates.priceAdult = Number(updates.pricePerPersonMzn);
    } else if (updates.priceAdult !== undefined && updates.pricePerPersonMzn === undefined) {
      updates.pricePerPersonMzn = Number(updates.priceAdult);
    }
    if (updates.maxGroupSize !== undefined && updates.maxGuests === undefined) {
      updates.maxGuests = Number(updates.maxGroupSize);
    }
    if (updates.minGroupSize !== undefined && updates.minGuests === undefined) {
      updates.minGuests = Number(updates.minGroupSize);
    }
    const rawDates = updates.departureDates !== undefined ? updates.departureDates : updates.specificDates;
    if (rawDates !== undefined) {
      const existingDates = Array.isArray(current.departureDates)
        ? current.departureDates
        : Array.isArray(current.specificDates)
        ? current.specificDates
        : [];
      const dateCheck = validateScheduledDateList(rawDates, 'Departure dates', {
        allowExistingPastDates: existingDates,
        allowPast: (updates.status || current.status) === 'draft',
      });
      if (dateCheck.ok === false) {
        return { statusCode: 400, body: { success: false, error: dateCheck.error } };
      }
      updates.departureDates = dateCheck.dates;
      updates.specificDates = dateCheck.dates;
    }
  } else if (updates.specificDates !== undefined) {
    const existingDates = Array.isArray(current.specificDates) ? current.specificDates : [];
    const dateCheck = validateScheduledDateList(updates.specificDates, 'Operating dates', {
      allowExistingPastDates: existingDates,
      allowPast: (updates.status || current.status) === 'draft',
    });
    if (dateCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: dateCheck.error } };
    }
    updates.specificDates = dateCheck.dates;
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput(updates.partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: feeCheck.error } };
    }
    updates.partnerServiceFee = feeCheck.value;
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'partnerServiceFeeBasis')) {
    const basisCheck = validatePartnerServiceFeeBasis(
      updates.partnerServiceFeeBasis,
      getAllowedServiceFeeBasesForActivityType(effectiveType)
    );
    if (basisCheck.ok === false) {
      return { statusCode: 400, body: { success: false, error: basisCheck.error } };
    }
    updates.partnerServiceFeeBasis = basisCheck.value;
  }

  const previousBaseRate = resolveActivityEffectiveBasePrice(current);
  const mergedForPricing = { ...current, ...updates };
  const nextBaseRate = resolveActivityEffectiveBasePrice(mergedForPricing);
  const baseRateChanged = previousBaseRate !== nextBaseRate;

  if (
    (updates.priceAdult !== undefined ||
      updates.priceGroup !== undefined ||
      updates.pricePerBooking !== undefined ||
      updates.pricePerPersonMzn !== undefined ||
      updates.price !== undefined) &&
    (!Number.isFinite(nextBaseRate) || nextBaseRate <= 0)
  ) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Base price must be greater than zero.' },
    };
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'specialOffer')) {
    if (updates.specialOffer?.enabled) {
      const promoCheck = validatePromotionDraft({
        regularPrice: nextBaseRate,
        offer: updates.specialOffer,
      });
      if (!promoCheck.valid) {
        return {
          statusCode: 400,
          body: {
            success: false,
            error: promoCheck.error || 'Invalid promotional offer configuration.',
          },
        };
      }
    }
  } else if (baseRateChanged && current.specialOffer?.enabled) {
    updates.specialOffer = deactivatePromotionForBasePriceChange(
      current.specialOffer,
      previousBaseRate,
      nextBaseRate
    );
  }

  if (updates.status === 'published') {
    const userDoc = await adminDb.collection('users').doc(user.uid).get();
    const udata = userDoc.exists ? userDoc.data() : {};
    const isVerified = udata?.verificationStatus === 'verified' || udata?.isHostVerified === true;
    if (!isVerified) {
      updates.status = 'pending';
    }
  }

  const serverNow = new Date().toISOString();
  updates.updatedAt = serverNow;
  await docRef.update(updates);

  return {
    statusCode: 200,
    body: {
      success: true,
      id: activityId,
      activity: {
        id: activityId,
        ...current,
        ...updates,
      },
    },
  };
}

/**
 * Authoritative handler for deleting a property listing (DELETE /api/listings/:id).
 * Enforces owner (hostId === user.uid) or authorized administrator (HOSTS_MANAGE) check
 * and disables/cleans up any linked standalone special_offers record.
 */
export async function handleListingDelete(params: {
  listingId: string;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { listingId, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  if (!listingId || isShowcaseListingId(listingId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase or invalid properties cannot be deleted.' },
    };
  }

  const listingRef = adminDb.collection('listings').doc(listingId);
  const snap = await listingRef.get();
  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Listing not found.' } };
  }

  const current = snap.data() || {};
  const isOwner = Boolean(current.hostId && current.hostId === user.uid);
  let isAuthorizedAdmin = false;
  if (!isOwner) {
    const authResult = await authorizeAdminRequest(user, ADMIN_PERMISSIONS.HOSTS_MANAGE);
    isAuthorizedAdmin = Boolean(authResult.authorized);
  }

  if (!isOwner && !isAuthorizedAdmin) {
    return {
      statusCode: 403,
      body: { success: false, error: 'Forbidden: Only the listing owner or an authorized administrator can delete this listing.' },
    };
  }

  await listingRef.delete();

  const serverNow = new Date().toISOString();
  const offerRef = adminDb.collection('special_offers')?.doc?.(`offer_${listingId}`);
  if (offerRef && typeof offerRef.get === 'function') {
    const offerSnap = await offerRef.get();
    if (offerSnap?.exists) {
      if (typeof offerRef.delete === 'function') {
        await offerRef.delete();
      } else if (typeof offerRef.set === 'function') {
        await offerRef.set({ enabled: false, updatedAt: serverNow }, { merge: true });
      }
    }
  }

  return {
    statusCode: 200,
    body: { success: true, id: listingId, deleted: true },
  };
}

/**
 * Authoritative handler for deleting an activity, trip, transport service, or DMC package
 * (DELETE /api/activities/:id). Enforces owner or authorized admin ownership check.
 */
export async function handleActivityTripDelete(params: {
  activityId: string;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { activityId, user, adminDb } = params;

  if (!user || !user.uid) {
    return { statusCode: 401, body: { success: false, error: 'Unauthorized: Sign-in required.' } };
  }

  if (!activityId || isShowcaseListingId(activityId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Showcase or invalid experiences cannot be deleted.' },
    };
  }

  const docRef = adminDb.collection('activities_trips').doc(activityId);
  const snap = await docRef.get();
  if (!snap.exists) {
    return { statusCode: 404, body: { success: false, error: 'Experience not found.' } };
  }

  const current = snap.data() || {};
  const isOwner = Boolean(current.hostId && current.hostId === user.uid);
  let isAuthorizedAdmin = false;
  if (!isOwner) {
    const authResult = await authorizeAdminRequest(user, ADMIN_PERMISSIONS.HOSTS_MANAGE);
    isAuthorizedAdmin = Boolean(authResult.authorized);
  }

  if (!isOwner && !isAuthorizedAdmin) {
    return {
      statusCode: 403,
      body: { success: false, error: 'Forbidden: Only the offering owner or an authorized administrator can delete this experience.' },
    };
  }

  await docRef.delete();

  return {
    statusCode: 200,
    body: { success: true, id: activityId, deleted: true },
  };
}

/**
 * Authoritative handler for synchronizing host listings & experiences upon verification status changes
 * (POST /api/admin/hosts/sync-listings).
 */
export async function handleAdminSyncHostListings(params: {
  hostId: string;
  isHostVerified: boolean;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
}): Promise<RouteActionResult> {
  const { hostId, isHostVerified, user, adminDb } = params;

  const authResult = await authorizeAdminRequest(user, ADMIN_PERMISSIONS.HOSTS_MANAGE);
  if (!authResult.authorized) {
    return {
      statusCode: authResult.statusCode,
      body: {
        success: false,
        error: authResult.error || 'Forbidden: Administrator privileges required with hosts:manage permission.',
      },
    };
  }

  if (!hostId || typeof hostId !== 'string') {
    return { statusCode: 400, body: { success: false, error: 'hostId is required as a string.' } };
  }

  const verified = Boolean(isHostVerified);
  const listingsSnap = await adminDb.collection('listings').where('hostId', '==', hostId).get();
  const activitiesSnap = await adminDb.collection('activities_trips').where('hostId', '==', hostId).get();

  if (listingsSnap.empty && activitiesSnap.empty) {
    return {
      statusCode: 200,
      body: {
        success: true,
        totalListingsFound: 0,
        eligibleListingsUpdated: 0,
        skippedIneligibleCount: 0,
      },
    };
  }

  let eligibleUpdated = 0;
  let skippedCount = 0;
  const serverNow = new Date().toISOString();
  const batch = adminDb.batch();

  listingsSnap.docs.forEach((docSnap: any) => {
    const data = docSnap.data();
    const docRef = adminDb.collection('listings').doc(docSnap.id);

    if (verified) {
      const hasTitle = Boolean(data.title && String(data.title).trim().length > 0);
      const hasLocation = Boolean(
        (data.location && String(data.location).trim().length > 0) ||
          (data.city && String(data.city).trim().length > 0) ||
          (data.addressDetails?.city && String(data.addressDetails.city).trim().length > 0) ||
          (data.coordinates && (data.coordinates.lat || data.coordinates.lng))
      );
      const hasPrice = typeof data.price === 'number' && data.price > 0;
      const hasPhotos =
        (Array.isArray(data.images) && data.images.length > 0) ||
        (Array.isArray(data.labeledImages) && data.labeledImages.length > 0);

      if (!hasTitle || !hasLocation || !hasPrice) {
        skippedCount++;
        return;
      }

      const isSuspended =
        data.isSuspended === true ||
        data.suspended === true ||
        data.status === 'suspended' ||
        data.accountStatus === 'suspended';
      if (isSuspended || data.status === 'rejected') {
        skippedCount++;
        return;
      }

      const updates: Record<string, any> = {
        isHostVerified: true,
        updatedAt: serverNow,
      };

      const isDraft = data.status === 'draft';
      const currentStatus = data.status;
      if (!isDraft && hasPhotos) {
        if (
          !currentStatus ||
          currentStatus === 'pending' ||
          currentStatus === 'pending_approval' ||
          currentStatus === 'pending_verification'
        ) {
          updates.status = 'published';
        }
      }

      batch.update(docRef, updates);
      eligibleUpdated++;
    } else {
      batch.update(docRef, {
        isHostVerified: false,
        updatedAt: serverNow,
      });
      eligibleUpdated++;
    }
  });

  activitiesSnap.docs.forEach((docSnap: any) => {
    const data = docSnap.data();
    const docRef = adminDb.collection('activities_trips').doc(docSnap.id);

    if (verified) {
      const isSuspended =
        data.isSuspended === true ||
        data.suspended === true ||
        data.status === 'suspended';
      if (isSuspended || data.status === 'rejected') {
        skippedCount++;
        return;
      }

      const updates: Record<string, any> = {
        isHostVerified: true,
        updatedAt: serverNow,
      };

      const isDraft = data.status === 'draft';
      const currentStatus = data.status;
      if (!isDraft) {
        if (
          !currentStatus ||
          currentStatus === 'pending' ||
          currentStatus === 'pending_approval' ||
          currentStatus === 'pending_verification'
        ) {
          updates.status = 'published';
        }
      }

      batch.update(docRef, updates);
      eligibleUpdated++;
    } else {
      batch.update(docRef, {
        isHostVerified: false,
        updatedAt: serverNow,
      });
      eligibleUpdated++;
    }
  });

  if (eligibleUpdated > 0) {
    await batch.commit();
  }

  return {
    statusCode: 200,
    body: {
      success: true,
      totalListingsFound: listingsSnap.size + activitiesSnap.size,
      eligibleListingsUpdated: eligibleUpdated,
      skippedIneligibleCount: skippedCount,
    },
  };
}

/**
 * Authoritative handler for administrator verification approval/rejection of a host
 * (POST /api/admin/hosts/:hostId/verify).
 */
export async function handleAdminVerifyHost(params: {
  hostId: string;
  status?: string;
  adminNotes?: string;
  user: AuthenticatedAdminIdentity | null;
  adminDb: any;
  ipAddress?: string;
}): Promise<RouteActionResult> {
  const { hostId, status = 'verified', adminNotes = '', user, adminDb, ipAddress } = params;

  const authResult = await authorizeAdminRequest(user, ADMIN_PERMISSIONS.HOSTS_MANAGE);
  if (!authResult.authorized) {
    return {
      statusCode: authResult.statusCode,
      body: {
        success: false,
        error: authResult.error || 'Forbidden: Administrator privileges required with hosts:manage permission.',
      },
    };
  }

  if (!hostId || typeof hostId !== 'string') {
    return { statusCode: 400, body: { success: false, error: 'hostId parameter is required.' } };
  }

  const serverNow = new Date().toISOString();

  const userDocRef = adminDb.collection('users').doc(hostId);
  const userDoc = await userDocRef.get();
  if (userDoc.exists) {
    const udata = userDoc.data() || {};
    if (udata.accountStatus === 'suspended' || udata.isSuspended === true) {
      return {
        statusCode: 400,
        body: {
          success: false,
          error: 'Cannot approve verification: Host account is under active administrative suspension.',
        },
      };
    }
  }

  let verifDocId: string | null = null;
  const verifSnap = await adminDb.collection('verifications').where('userId', '==', hostId).get();
  if (!verifSnap.empty) {
    const sorted = verifSnap.docs
      .map((d: any) => ({ id: d.id, ...d.data() }))
      .sort((a: any, b: any) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    verifDocId = sorted[0].id;
  }

  const isApproving = status === 'verified';
  const batch = adminDb.batch();

  if (verifDocId) {
    const vRef = adminDb.collection('verifications').doc(verifDocId);
    batch.update(vRef, {
      status,
      adminNotes: String(adminNotes || ''),
      reviewedAt: serverNow,
      reviewedBy: user?.email || 'mozbookinfo@gmail.com',
    });
  }

  if (userDoc.exists) {
    batch.update(userDocRef, {
      verificationStatus: status,
      isHostVerified: isApproving,
      verifiedAt: isApproving ? serverNow : null,
    });
  } else {
    batch.set(
      userDocRef,
      {
        uid: hostId,
        verificationStatus: status,
        isHostVerified: isApproving,
        verifiedAt: isApproving ? serverNow : null,
        createdAt: serverNow,
      },
      { merge: true }
    );
  }

  const listingsSnap = await adminDb.collection('listings').where('hostId', '==', hostId).get();
  let publishedCount = 0;
  let draftIncompleteCount = 0;

  listingsSnap.docs.forEach((docSnap: any) => {
    const data = docSnap.data();
    const docRef = adminDb.collection('listings').doc(docSnap.id);

    if (isApproving) {
      const hasTitle = Boolean(data.title && String(data.title).trim().length > 0);
      const hasLocation = Boolean(
        (data.location && String(data.location).trim().length > 0) ||
          (data.city && String(data.city).trim().length > 0) ||
          (data.addressDetails?.city && String(data.addressDetails.city).trim().length > 0) ||
          (data.coordinates && (data.coordinates.lat || data.coordinates.lng))
      );
      const hasPrice = typeof data.price === 'number' && data.price > 0;
      const hasPhotos =
        (Array.isArray(data.images) && data.images.length > 0) ||
        (Array.isArray(data.labeledImages) && data.labeledImages.length > 0);
      const isSuspended = data.isSuspended === true || data.status === 'suspended';
      const isDraft = data.status === 'draft';

      if (isSuspended || data.status === 'rejected') {
        return;
      }

      const updates: Record<string, any> = {
        isHostVerified: true,
        updatedAt: serverNow,
      };

      if (hasTitle && hasLocation && hasPrice && hasPhotos && !isDraft) {
        if (
          !data.status ||
          data.status === 'pending' ||
          data.status === 'pending_approval' ||
          data.status === 'pending_verification'
        ) {
          updates.status = 'published';
          publishedCount++;
        }
      } else {
        updates.status = 'draft';
        draftIncompleteCount++;
      }

      batch.update(docRef, updates);
    } else {
      batch.update(docRef, {
        isHostVerified: false,
        updatedAt: serverNow,
      });
    }
  });

  const activitiesSnap = await adminDb.collection('activities_trips').where('hostId', '==', hostId).get();
  activitiesSnap.docs.forEach((docSnap: any) => {
    const data = docSnap.data();
    const docRef = adminDb.collection('activities_trips').doc(docSnap.id);

    if (isApproving) {
      if (data.isSuspended || data.status === 'suspended' || data.status === 'rejected') {
        return;
      }
      const updates: Record<string, any> = {
        isHostVerified: true,
        updatedAt: serverNow,
      };
      if (!data.status || data.status === 'pending' || data.status === 'pending_approval') {
        updates.status = 'published';
        publishedCount++;
      }
      batch.update(docRef, updates);
    } else {
      batch.update(docRef, {
        isHostVerified: false,
        updatedAt: serverNow,
      });
    }
  });

  const auditRef = adminDb.collection('admin_audit_logs').doc();
  batch.set(auditRef, {
    id: auditRef.id,
    adminUid: user?.uid || 'admin',
    adminEmail: user?.email || 'mozbookinfo@gmail.com',
    action: isApproving ? 'HOST_APPROVED' : 'HOST_VERIFICATION_UPDATED',
    category: 'COMPLIANCE',
    targetType: 'HostVerification',
    targetId: hostId,
    metadata: {
      hostId,
      status,
      adminNotes,
      publishedCount,
      totalListings: listingsSnap.size + activitiesSnap.size,
    },
    timestamp: serverNow,
    ipAddress: ipAddress || 'internal',
  });

  await batch.commit();

  return {
    statusCode: 200,
    body: {
      success: true,
      hostId,
      verificationStatus: status,
      totalListingsFound: listingsSnap.size + activitiesSnap.size,
      publishedCount,
      draftIncompleteCount,
    },
  };
}

