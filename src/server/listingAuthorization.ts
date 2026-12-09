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
  stripInternalFinancialFields,
} from '../utils/listingFees';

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

function validateAvailabilityWindowUpdate(
  rawUpdates: Record<string, any>,
  currentListing: Record<string, any>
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

  if (nextTo <= nextFrom) {
    return {
      ok: false,
      error: 'Availability end date (availableTo) must be strictly after availableFrom.',
    };
  }

  const todayMaputo = getTodayInMaputoIso();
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

  updates.updatedAt = new Date().toISOString();
  await listingRef.update(updates);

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
    sanitizedUpdates.price = Math.round(parsedPrice);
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
