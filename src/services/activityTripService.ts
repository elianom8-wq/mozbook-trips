import {
  collection,
  getDocs,
  getDoc,
  doc,
  setDoc,
  updateDoc,
  query,
  where,
  serverTimestamp,
  orderBy,
  limit
} from 'firebase/firestore';
import { db, auth } from '../firebase';
import {
  ActivityTrip,
  ActivityBooking,
  ActivityTripType,
  ActivityTripStatus
} from '../types/activityTrip';
import { calculateCommission } from '../config/platformCommission';
import { OperatorInventoryDebit } from '../types/payment';
import { sanitizeFirestorePayload } from './listingService';
import { assertNoInlineBase64Images } from './imageOptimizationService';
import {
  stripInternalFinancialFields,
  validateHostFeeInput,
} from '../utils/listingFees';
import {
  validatePromotionDraft,
} from '../utils/pricingEngine';
import {
  evaluatePromotion,
  PromotionEvaluationOptions,
  PromotionEvaluationResult,
} from '../utils/pricingEngine';

const STORAGE_KEY_ACTIVITIES = 'mozbook_activities_trips';
const STORAGE_KEY_BOOKINGS = 'mozbook_activity_bookings';
const STORAGE_KEY_OPERATOR_DEBITS = 'mozbook_operator_inventory_debits';

export function getActivityRegularBasePrice(
  activity: Pick<ActivityTrip, 'pricingType' | 'priceAdult' | 'priceGroup' | 'pricePerBooking'> & { price?: number; pricePerPersonMzn?: number }
): number {
  if (activity.pricingType === 'per_group') {
    return Number(activity.priceGroup || activity.price || activity.priceAdult || 0);
  }
  if (
    activity.pricingType === 'per_booking' ||
    (activity.pricingType as string) === 'per_day' ||
    (activity.pricingType as string) === 'per_vehicle' ||
    (activity.pricingType as string) === 'per_trip'
  ) {
    return Number(activity.pricePerBooking || activity.price || activity.priceAdult || 0);
  }
  return Number(activity.priceAdult || activity.pricePerPersonMzn || activity.price || 0);
}

export function isActivityOfferActive(
  offer?: import('../types/activityTrip').SpecialOfferConfig | null,
  regularPrice?: number,
  options?: PromotionEvaluationOptions
): boolean {
  if (!offer || !offer.enabled) return false;
  const refRegular =
    typeof regularPrice === 'number'
      ? regularPrice
      : Number(offer.originalPrice);
  return evaluatePromotion({
    regularPrice: refRegular,
    offer,
    now: options?.now,
    referenceTodayIso: options?.referenceTodayIso,
  }).isActive;
}

export function getEffectiveActivityOfferPrice(
  activity: Pick<ActivityTrip, 'pricingType' | 'priceAdult' | 'priceGroup' | 'pricePerBooking' | 'specialOffer'>,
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
  const regularPrice = getActivityRegularBasePrice(activity);
  const evaluation = evaluatePromotion({
    regularPrice,
    offer: activity.specialOffer,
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

export function getLocalOperatorDebits(): OperatorInventoryDebit[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_OPERATOR_DEBITS);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveLocalOperatorDebits(debits: OperatorInventoryDebit[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_OPERATOR_DEBITS, JSON.stringify(debits));
  } catch (err) {
    console.warn('Could not cache operator debits in localStorage:', err);
  }
}

const REMOVED_DEMO_ACTIVITY_IDS = new Set([
  'act-dolphin-ponta',
  'trip-dhow-bazaruto',
  'act-whale-shark-tofo',
  'trip-gorongosa-safari',
  'trip-maputo-heritage',
]);

// Helper: load local items (host draft cache only; never seeds demo inventory)
function getLocalActivities(): ActivityTrip[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(STORAGE_KEY_ACTIVITIES);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item: any) => item && typeof item.id === 'string' && !REMOVED_DEMO_ACTIVITY_IDS.has(item.id)
    );
  } catch {
    return [];
  }
}

function saveLocalActivities(items: ActivityTrip[]) {
  try {
    localStorage.setItem(STORAGE_KEY_ACTIVITIES, JSON.stringify(items));
  } catch (e) {
    console.warn('LocalStorage save error:', e);
  }
}

function getLocalBookings(): ActivityBooking[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_BOOKINGS);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveLocalBookings(items: ActivityBooking[]) {
  try {
    localStorage.setItem(STORAGE_KEY_BOOKINGS, JSON.stringify(items));
  } catch (e) {
    console.warn('LocalStorage save error:', e);
  }
}

export interface GetActivitiesTripsOptions {
  type?: ActivityTripType;
  status?: ActivityTripStatus;
  city?: string;
  hostId?: string;
  includeUnpublished?: boolean;
  limitCount?: number;
  forceRefresh?: boolean;
}

const PUBLISHED_ACTIVITIES_CACHE_TTL_MS = 60_000;
const DEFAULT_PUBLIC_ACTIVITIES_LIMIT = 100;
const MAX_PUBLIC_ACTIVITIES_LIMIT = 200;

let publishedActivitiesCache: { value: ActivityTrip[]; expiresAt: number } | null = null;
let inFlightPublishedActivities: Promise<ActivityTrip[]> | null = null;

/**
 * Clears the shared cache of published activities & trips.
 */
export function clearPublishedActivitiesCache(): void {
  publishedActivitiesCache = null;
  inFlightPublishedActivities = null;
}

export interface AuthorizationContext {
  isCallerAuthorizedAdmin?: boolean;
  currentUid?: string;
}

export function isCallerAdmin(user?: { uid?: string; email?: string | null } | null): boolean {
  if (!user) return false;
  const email = user.email?.toLowerCase();
  return email === 'mozbookinfo@gmail.com' || email === 'admin@mozbook.mz';
}

/**
 * Fetch all activities & trips with optional filters.
 *
 * Architecture Invariants:
 * 1. Only genuine Firestore records are returned to public queries; host self-queries
 *    may additionally include the authenticated host's own unsynced local drafts.
 * 2. Public queries (where hostId is not specified or caller is not authorized)
 *    are strictly guarded: only published ('published') items may be returned. Drafts ('draft')
 *    and unapproved submissions ('pending' / 'paused') remain strictly hidden from public-facing views.
 * 3. Scoped host queries enforce authentication: hosts can see their own drafts and submissions,
 *    but a third party or competing host querying another hostId can only see published listings.
 * 4. Admin flag `includeUnpublished: true` is strictly verified against admin email/claims.
 *    Unauthorized or public callers passing includeUnpublished are safely ignored.
 */
export async function getActivitiesTrips(
  options?: GetActivitiesTripsOptions,
  authContext?: AuthorizationContext
): Promise<ActivityTrip[]> {
  const currentUser = auth.currentUser;
  const isAdmin = authContext?.isCallerAuthorizedAdmin ?? isCallerAdmin(currentUser);
  const currentUid = authContext?.currentUid ?? currentUser?.uid;
  const isHostSelfQuery = Boolean(options?.hostId && currentUid && currentUid === options.hostId);
  const includeUnpublished = Boolean(options?.includeUnpublished && isAdmin);
  const isPublicCatalogQuery = !includeUnpublished && !options?.hostId;
  const requestedLimit =
    typeof options?.limitCount === 'number' && Number.isFinite(options.limitCount) && options.limitCount > 0
      ? Math.min(Math.floor(options.limitCount), MAX_PUBLIC_ACTIVITIES_LIMIT)
      : DEFAULT_PUBLIC_ACTIVITIES_LIMIT;
  const canUsePublicCache =
    isPublicCatalogQuery &&
    !options?.forceRefresh &&
    requestedLimit === DEFAULT_PUBLIC_ACTIVITIES_LIMIT;

  if (canUsePublicCache && publishedActivitiesCache && Date.now() < publishedActivitiesCache.expiresAt) {
    return applyFilters(publishedActivitiesCache.value, options, {
      isCallerAuthorizedAdmin: isAdmin,
      currentUid
    });
  }

  const runFetch = async (): Promise<{ items: ActivityTrip[]; fetchedFromFirestore: boolean }> => {
    const itemMap = new Map<string, ActivityTrip>();
    let fetchedFromFirestore = false;

    try {
      const coll = collection(db, 'activities_trips');
      let snapshot;

      if (includeUnpublished) {
        // Authorized administrator query: reads all documents
        snapshot = await getDocs(coll);
      } else if (isHostSelfQuery && options?.hostId) {
        // Authenticated host inspecting their own listings: reads own items including drafts
        const q = query(coll, where('hostId', '==', options.hostId));
        snapshot = await getDocs(q);
      } else if (options?.hostId) {
        // Public / third-party query for a host's offerings: strictly published only
        const q = query(coll, where('hostId', '==', options.hostId), where('status', '==', 'published'));
        snapshot = await getDocs(q);
      } else {
        // General public traveler query: strictly published items only, bounded
        const q = query(coll, where('status', '==', 'published'), limit(requestedLimit));
        snapshot = await getDocs(q);
      }

      fetchedFromFirestore = true;
      if (!snapshot.empty) {
        snapshot.forEach(docSnap => {
          itemMap.set(docSnap.id, { id: docSnap.id, ...docSnap.data() } as ActivityTrip);
        });
      }
    } catch (err) {
      console.warn('Firestore fetch failed, checking local:', err);
    }

    // 2. Merge authorized host local drafts for host self-queries ONLY
    // Authoritative rules:
    // - Firestore documents take absolute precedence over local cache (already in itemMap)
    // - Public queries and third parties NEVER receive local-only cache or demo items.
    if (isHostSelfQuery && options?.hostId) {
      const localItems = getLocalActivities();
      localItems.forEach(item => {
        if (itemMap.has(item.id)) return;
        if (item.hostId === options.hostId) {
          itemMap.set(item.id, {
            ...item,
            status: 'draft',
            isLocalDraft: true
          });
        }
      });
    }

    return { items: Array.from(itemMap.values()), fetchedFromFirestore };
  };

  if (canUsePublicCache) {
    if (inFlightPublishedActivities) {
      const sharedItems = await inFlightPublishedActivities;
      return applyFilters(sharedItems, options, {
        isCallerAuthorizedAdmin: isAdmin,
        currentUid
      });
    }

    const loadTask = (async () => {
      const { items, fetchedFromFirestore } = await runFetch();
      if (fetchedFromFirestore) {
        const publishedOnly = items.filter((i) => i.status === 'published');
        publishedActivitiesCache = {
          value: publishedOnly,
          expiresAt: Date.now() + PUBLISHED_ACTIVITIES_CACHE_TTL_MS,
        };
        return publishedOnly;
      }
      return items;
    })();

    inFlightPublishedActivities = loadTask;
    try {
      const sharedItems = await loadTask;
      return applyFilters(sharedItems, options, {
        isCallerAuthorizedAdmin: isAdmin,
        currentUid
      });
    } finally {
      if (inFlightPublishedActivities === loadTask) {
        inFlightPublishedActivities = null;
      }
    }
  }

  const { items, fetchedFromFirestore } = await runFetch();
  if (isPublicCatalogQuery && fetchedFromFirestore && requestedLimit === DEFAULT_PUBLIC_ACTIVITIES_LIMIT) {
    publishedActivitiesCache = {
      value: items.filter((i) => i.status === 'published'),
      expiresAt: Date.now() + PUBLISHED_ACTIVITIES_CACHE_TTL_MS,
    };
  }
  return applyFilters(items, options, {
    isCallerAuthorizedAdmin: isAdmin,
    currentUid
  });
}

export function applyFilters(
  items: ActivityTrip[],
  options?: GetActivitiesTripsOptions,
  authContext?: AuthorizationContext
): ActivityTrip[] {
  let res = [...items];

  const currentUser = auth.currentUser;
  const isAdmin = authContext?.isCallerAuthorizedAdmin ?? isCallerAdmin(currentUser);
  const currentUid = authContext?.currentUid ?? currentUser?.uid;
  const isSelfHost = Boolean(options?.hostId && currentUid && currentUid === options.hostId);
  const authorizedToSeeUnpublished = Boolean((options?.includeUnpublished && isAdmin) || isSelfHost);

  // Invariant 1: Public queries and unauthorized callers must NEVER receive
  // drafts ('draft') or unapproved submissions ('pending' / 'paused').
  // Passing `includeUnpublished: true` without a verified admin identity is strictly rejected.
  if (!authorizedToSeeUnpublished) {
    res = res.filter(i => i.status === 'published');
  }

  // Invariant 2: Host queries must isolate records to the requested host.
  // If the requester is NOT that host (and not an admin), they only see the host's published offerings.
  if (options?.hostId) {
    res = res.filter(i => i.hostId === options.hostId);
  }

  if (!options) return res;

  if (options.type) {
    res = res.filter(i => i.type === options.type);
  }
  if (options.status) {
    res = res.filter(i => i.status === options.status);
  }
  if (options.city && options.city.toLowerCase() !== 'all') {
    res = res.filter(i => i.city.toLowerCase() === options.city!.toLowerCase());
  }

  return res;
}

/**
 * Get published activities & trips for travelers page
 */
export async function getPublishedActivitiesTrips(
  city?: string,
  category?: string,
  options?: { forceRefresh?: boolean; limitCount?: number }
): Promise<ActivityTrip[]> {
  const all = await getActivitiesTrips({
    status: 'published',
    forceRefresh: options?.forceRefresh,
    limitCount: options?.limitCount,
  });
  return all.filter(item => {
    if (city && city.toLowerCase() !== 'all' && item.city.toLowerCase() !== city.toLowerCase()) {
      return false;
    }
    if (category && category.toLowerCase() !== 'all') {
      const catLower = category.toLowerCase();
      const itemCat = item.category.toLowerCase();
      // Match category loosely
      if (!itemCat.includes(catLower) && !catLower.includes(itemCat)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Get activity or trip by ID
 */
export async function getActivityTripById(id: string): Promise<ActivityTrip | null> {
  if (!id || REMOVED_DEMO_ACTIVITY_IDS.has(id)) {
    return null;
  }

  try {
    const docRef = doc(db, 'activities_trips', id);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      return { id: snap.id, ...snap.data() } as ActivityTrip;
    }
  } catch (err) {
    console.warn('Firestore doc get failed:', err);
  }

  // Only allow the authenticated host owner to preview their own unsynced local draft
  const currentUid = auth.currentUser?.uid;
  if (currentUid) {
    const local = getLocalActivities();
    const match = local.find(i => i.id === id && i.hostId === currentUid);
    if (match) return match;
  }

  return null;
}

function stripActivityJsonTimestamps<T extends Record<string, any>>(obj: T): T {
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && ('_methodName' in value || typeof (value as any).isEqual === 'function')) {
      continue;
    }
    clean[key] = value;
  }
  return clean as T;
}

function resolveActivityBasePriceForPromo(data: Partial<ActivityTrip>): number {
  const anyData = data as Record<string, any>;
  if (anyData.pricingType === 'per_group') {
    return Number(anyData.priceGroup || anyData.price || anyData.priceAdult || 0);
  }
  if (
    anyData.pricingType === 'per_booking' ||
    anyData.pricingType === 'per_day' ||
    anyData.pricingType === 'per_vehicle' ||
    anyData.pricingType === 'per_trip'
  ) {
    return Number(
      anyData.pricePerBooking || anyData.price || anyData.priceAdult || anyData.pricePerPersonMzn || 0
    );
  }
  return Number(
    anyData.priceAdult || anyData.pricePerPersonMzn || anyData.price || anyData.pricePerBooking || 0
  );
}

/**
 * Create a new Activity or Trip via authoritative POST /api/activities endpoint.
 */
export async function createActivityTrip(
  data: Omit<ActivityTrip, 'id' | 'createdAt' | 'updatedAt'>
): Promise<ActivityTrip> {
  const currentUser = auth.currentUser;
  if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
    throw new Error('Authentication required: You must be logged in to create an experience.');
  }

  const idToken = await currentUser.getIdToken();
  if (!idToken) {
    throw new Error('Authentication required: Missing valid session token.');
  }

  if (Object.prototype.hasOwnProperty.call(data, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput(data.partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      throw new Error(feeCheck.error);
    }
  }

  if (data.specialOffer?.enabled) {
    const promoCheck = validatePromotionDraft({
      regularPrice: resolveActivityBasePriceForPromo(data),
      offer: data.specialOffer,
    });
    if (!promoCheck.valid) {
      throw new Error(promoCheck.error || 'Invalid special offer configuration.');
    }
  }

  assertNoInlineBase64Images(
    { images: data.images, coverImage: data.coverImage },
    'Activity media'
  );

  const requestBody = sanitizeFirestorePayload(
    stripActivityJsonTimestamps(
      stripInternalFinancialFields({
        ...data,
        hostId: currentUser.uid,
      })
    )
  );

  const res = await fetch('/api/activities', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(requestBody),
  });

  const resJson = await res.json().catch(() => ({}));
  if (!res.ok || !resJson?.success || !resJson?.activity) {
    throw new Error(resJson?.error || `Experience creation rejected (HTTP ${res.status})`);
  }

  const created = resJson.activity as ActivityTrip;
  const local = getLocalActivities();
  saveLocalActivities([created, ...local.filter(i => i.id !== created.id)]);
  clearPublishedActivitiesCache();
  return created;
}

/**
 * Update an Activity or Trip via authoritative PATCH /api/activities/:id endpoint.
 */
export async function updateActivityTrip(
  id: string,
  updates: Partial<ActivityTrip>
): Promise<ActivityTrip> {
  if (!id) {
    throw new Error('Activity ID is required for update.');
  }
  if (id.startsWith('act_')) {
    throw new Error('Cannot update unsynced local draft in Firestore. Please submit a new listing.');
  }

  const currentUser = auth.currentUser;
  if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
    throw new Error('Authentication required: You must be logged in to update an experience.');
  }

  const idToken = await currentUser.getIdToken();
  if (!idToken) {
    throw new Error('Authentication required: Missing valid session token.');
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput(updates.partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      throw new Error(feeCheck.error);
    }
  }

  const anyUpdates = updates as Record<string, any>;
  const hasBasePriceField =
    anyUpdates.priceAdult !== undefined ||
    anyUpdates.priceGroup !== undefined ||
    anyUpdates.pricePerBooking !== undefined ||
    anyUpdates.pricePerPersonMzn !== undefined ||
    anyUpdates.price !== undefined;

  if (
    updates.specialOffer?.enabled &&
    (hasBasePriceField || updates.specialOffer.originalPrice !== undefined)
  ) {
    const approxBase = hasBasePriceField
      ? resolveActivityBasePriceForPromo(updates)
      : Number(updates.specialOffer.originalPrice);
    const preCheck = validatePromotionDraft({
      regularPrice: approxBase,
      offer: updates.specialOffer,
    });
    if (!preCheck.valid) {
      throw new Error(preCheck.error || 'Invalid special offer configuration.');
    }
  }

  assertNoInlineBase64Images(
    { images: updates.images, coverImage: updates.coverImage },
    'Activity media'
  );

  const requestBody = sanitizeFirestorePayload(
    stripActivityJsonTimestamps(stripInternalFinancialFields({ ...updates }))
  );

  const res = await fetch(`/api/activities/${id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(requestBody),
  });

  const resJson = await res.json().catch(() => ({}));
  if (!res.ok || !resJson?.success || !resJson?.activity) {
    throw new Error(resJson?.error || `Experience update rejected (HTTP ${res.status})`);
  }

  const updatedRecord = resJson.activity as ActivityTrip;
  const local = getLocalActivities();
  saveLocalActivities([updatedRecord, ...local.filter(i => i.id !== id)]);
  clearPublishedActivitiesCache();
  return updatedRecord;
}

/**
 * Delete an Activity or Trip via authoritative DELETE /api/activities/:id endpoint.
 */
export async function deleteActivityTrip(id: string): Promise<boolean> {
  if (!id) return false;

  if (!id.startsWith('act_')) {
    const currentUser = auth.currentUser;
    if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
      throw new Error('Authentication required: You must be logged in to delete an experience.');
    }
    const idToken = await currentUser.getIdToken();
    if (!idToken) {
      throw new Error('Authentication required: Missing valid session token.');
    }

    const res = await fetch(`/api/activities/${id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    const resJson = await res.json().catch(() => ({}));
    if (!res.ok || !resJson?.success) {
      throw new Error(resJson?.error || `Failed to delete experience (HTTP ${res.status}).`);
    }
  }

  const local = getLocalActivities();
  const filtered = local.filter(i => i.id !== id);
  saveLocalActivities(filtered);
  clearPublishedActivitiesCache();
  return true;
}

/**
 * Create a new Activity or Trip Booking by a traveler
 */
export async function createActivityBooking(
  bookingData: Omit<ActivityBooking, 'id' | 'createdAt' | 'bookingRef'>
): Promise<ActivityBooking> {
  // Authoritative Server-Side Concurrency Protected Reservation
  let idToken: string | undefined;
  try {
    const { auth } = await import('../firebase');
    if (auth.currentUser) {
      idToken = await auth.currentUser.getIdToken();
    }
  } catch (authErr) {
    console.warn('ID token fetch note:', authErr);
  }

  const res = await fetch('/api/bookings/reserve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {})
    },
    body: JSON.stringify({
      category: 'experience',
      activityId: bookingData.activityId,
      activityTitle: bookingData.activityTitle,
      activityType: bookingData.activityType,
      hostId: bookingData.hostId,
      date: bookingData.date,
      time: bookingData.time,
      totalGuests: bookingData.totalGuests,
      adults: bookingData.adults,
      children: bookingData.children,
      customerUserId: bookingData.userId,
      customerName: bookingData.customerName,
      customerEmail: bookingData.customerEmail,
      customerPhone: bookingData.customerPhone,
      totalMzn: bookingData.totalMzn,
      pricingType: bookingData.pricingType,
      pickupRequested: (bookingData as any).pickupRequested,
      pickupNotes: (bookingData as any).pickupNotes,
      includeSingleSupplement: (bookingData as any).includeSingleSupplement,
      days: (bookingData as any).days,
      travelGroupId: bookingData.travelGroupId
    })
  });

  const resJson = await res.json().catch(() => null);

  if (!res.ok) {
    const errMsg = resJson?.error || `Failed to reserve experience inventory (HTTP ${res.status})`;
    throw new Error(errMsg);
  }

  const newBooking = resJson.booking as ActivityBooking;

  // Local storage cache
  const local = getLocalBookings();
  saveLocalBookings([newBooking, ...local.filter(b => b.id !== newBooking.id)]);

  return newBooking;
}

/**
 * Get bookings for a host
 */
export async function getHostBookings(hostId?: string): Promise<ActivityBooking[]> {
  try {
    const coll = collection(db, 'activity_bookings');
    let q = query(coll, orderBy('createdAt', 'desc'));
    if (hostId) {
      q = query(coll, where('hostId', '==', hostId));
    }
    const snap = await getDocs(q);
    if (!snap.empty) {
      const items: ActivityBooking[] = [];
      snap.forEach(d => {
        items.push({ id: d.id, ...d.data() } as ActivityBooking);
      });
      return items;
    }
  } catch (err) {
    console.warn('Firestore get bookings failed, reading local:', err);
  }

  const local = getLocalBookings();
  if (hostId) {
    return local.filter(b => b.hostId === hostId);
  }
  return local;
}

/**
 * Update booking status
 */
export async function updateBookingStatus(
  bookingId: string,
  status: 'pending' | 'confirmed' | 'cancelled' | 'completed'
): Promise<void> {
  try {
    const docRef = doc(db, 'activity_bookings', bookingId);
    await updateDoc(docRef, { status });
  } catch (err) {
    console.warn('Firestore booking status update failed:', err);
  }

  const local = getLocalBookings();
  const idx = local.findIndex(b => b.id === bookingId);
  if (idx >= 0) {
    local[idx].status = status;
    saveLocalBookings(local);
  }
}

/**
 * Check remaining capacity for an activity on a specific date/time
 * Distinguishes Total Physical Capacity vs MozBook-Allocated Capacity (Prompt 28)
 */
export async function getRemainingCapacity(
  activityId: string,
  date: string,
  time?: string
): Promise<{ 
  totalCapacity: number;
  mozbookAllocatedCapacity: number;
  bookedCount: number; 
  remainingCapacity: number;
  isDateBlocked: boolean;
}> {
  const act = await getActivityTripById(activityId);
  if (!act) {
    return { totalCapacity: 0, mozbookAllocatedCapacity: 0, bookedCount: 0, remainingCapacity: 0, isDateBlocked: false };
  }

  // Check if date is blocked by operator
  const isDateBlocked = !!(act.blockedDates && act.blockedDates.includes(date));
  if (isDateBlocked) {
    return {
      totalCapacity: act.totalCapacity || act.maxGuests,
      mozbookAllocatedCapacity: 0,
      bookedCount: 0,
      remainingCapacity: 0,
      isDateBlocked: true
    };
  }

  // Distinguish total physical capacity from MozBook dedicated inventory
  const totalCapacity = act.totalCapacity || act.maxGuests;
  const mozbookAllocatedCapacity = act.mozbookAllocatedCapacity ? Math.min(totalCapacity, act.mozbookAllocatedCapacity) : totalCapacity;

  const allBookings = getLocalBookings();
  const relevantBookings = allBookings.filter(b => {
    if (b.activityId !== activityId) return false;
    if (b.date !== date) return false;
    if (time && b.time && b.time !== time) return false;
    if (b.status === 'cancelled') return false;
    return true;
  });

  const bookedCount = relevantBookings.reduce((sum, b) => sum + (b.totalGuests || 1), 0);
  const remaining = Math.max(0, mozbookAllocatedCapacity - bookedCount);

  return {
    totalCapacity,
    mozbookAllocatedCapacity,
    bookedCount,
    remainingCapacity: remaining,
    isDateBlocked: false
  };
}

/**
 * Handle Operator Inventory Failure (Overbooking / Operator Failure to Deliver)
 * Core business principle (Prompt 28):
 * - MozBook protects the customer: 100% full refund entitlement guaranteed.
 * - Operator is accountable: records debit/penalty in partner earnings ledger.
 */
export async function handleOperatorInventoryFailure(
  bookingId: string,
  notes?: string,
  operatorHostId?: string
): Promise<{ success: boolean; customerRefundAmountMzn: number; debitId: string }> {
  const allBookings = getLocalBookings();
  const booking = allBookings.find(b => b.id === bookingId);
  const refundAmount = booking?.totalMzn || 0;
  const hostId = operatorHostId || booking?.hostId || 'unknown_host';
  const now = new Date().toISOString();

  // 1. Update Booking Status to Cancelled with 100% Customer Refund Guarantee
  try {
    const docRef = doc(db, 'activity_bookings', bookingId);
    await updateDoc(docRef, {
      status: 'cancelled',
      paymentStatus: 'refunded',
      cancellationInitiator: 'operator',
      cancellationReason: 'operator_inventory_failure',
      operatorFailureNotes: notes || 'Operator inventory failure / external oversell',
      customerProtectionRefundMzn: refundAmount,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    console.warn('Firestore booking cancellation update note:', err);
  }

  // Local cache update for booking
  const bIdx = allBookings.findIndex(b => b.id === bookingId);
  if (bIdx >= 0) {
    allBookings[bIdx] = {
      ...allBookings[bIdx],
      status: 'cancelled',
      paymentStatus: 'refunded',
      cancellationInitiator: 'operator',
      cancellationReason: 'operator_inventory_failure',
      operatorFailureNotes: notes || 'Operator inventory failure / external oversell',
      customerProtectionRefundMzn: refundAmount,
      updatedAt: now
    };
    saveLocalBookings(allBookings);
  }

  // 2. Record Operator Inventory Debit
  // Standard marketplace inventory failure debit (15% platform commission loss / admin handling fee)
  const debitAmountMzn = Math.round(refundAmount * 0.15);
  const debitId = `deb_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const debitRecord: OperatorInventoryDebit = {
    id: debitId,
    hostId,
    bookingId,
    bookingRef: booking?.bookingRef || `MB-EXP-${bookingId}`,
    bookingCategory: booking?.activityType === 'trip' ? 'trip' : 'activity',
    offeringTitle: booking?.activityTitle || 'Experience Booking',
    reason: 'operator_inventory_failure',
    customerRefundAmountMzn: refundAmount,
    debitAmountMzn,
    status: 'applied',
    notes: notes || 'Operator inventory failure / overbooking debit',
    createdAt: now
  };

  try {
    await setDoc(doc(db, 'operator_inventory_debits', debitId), debitRecord);
  } catch (dErr) {
    console.warn('Firestore operator_inventory_debits setDoc note:', dErr);
  }

  const existingDebits = getLocalOperatorDebits();
  saveLocalOperatorDebits([debitRecord, ...existingDebits]);

  return {
    success: true,
    customerRefundAmountMzn: refundAmount,
    debitId
  };
}

/**
 * Retrieve Operator Inventory Debits for a Host
 */
export async function getOperatorDebits(hostId?: string): Promise<OperatorInventoryDebit[]> {
  try {
    const coll = collection(db, 'operator_inventory_debits');
    let q = query(coll, orderBy('createdAt', 'desc'));
    if (hostId) {
      q = query(coll, where('hostId', '==', hostId));
    }
    const snap = await getDocs(q);
    if (!snap.empty) {
      const list: OperatorInventoryDebit[] = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() } as OperatorInventoryDebit));
      return list;
    }
  } catch (err) {
    console.warn('Firestore get operator debits failed, using local cache:', err);
  }

  const local = getLocalOperatorDebits();
  if (hostId) {
    return local.filter(d => d.hostId === hostId);
  }
  return local;
}

/**
 * Calculate Host / Partner Earnings
 * Applies the authoritative 15% MozBook platform commission / 85% Partner share rule,
 * and accounts for Operator Inventory Debits (Prompt 28).
 */
export async function getHostEarnings(hostId?: string) {
  const bookings = await getHostBookings(hostId);
  const operatorDebits = await getOperatorDebits(hostId);
  
  // Total completed or confirmed bookings (excluding refunded)
  const validBookings = bookings.filter(b => 
    (b.status === 'confirmed' || b.status === 'completed') && 
    b.paymentStatus !== 'refunded'
  );
  const pendingBookings = bookings.filter(b => b.status === 'pending');
  
  const totalEarnedMzn = validBookings.reduce((sum, b) => sum + (b.totalMzn || 0), 0);
  const pendingMzn = pendingBookings.reduce((sum, b) => sum + (b.totalMzn || 0), 0);
  const commission = calculateCommission(totalEarnedMzn);

  // Total operator debits applied
  const totalDebitsMzn = operatorDebits
    .filter(d => d.status === 'applied')
    .reduce((sum, d) => sum + (d.debitAmountMzn || 0), 0);

  // Net payout balance = Partner share minus operator accountability debits
  const availableForPayoutMzn = Math.max(0, commission.partnerShare - totalDebitsMzn);
  
  return {
    totalBookingsCount: bookings.length,
    completedCount: validBookings.length,
    pendingCount: pendingBookings.length,
    totalEarnedMzn,
    pendingMzn,
    totalDebitsMzn,
    operatorDebitsCount: operatorDebits.length,
    availableForPayoutMzn, // Net payout balance
    partnerShareGross: commission.partnerShare,
    platformFeeMzn: commission.commissionAmount
  };
}

/**
 * Get activity and trip bookings associated with a travel group
 */
export async function getGroupActivityBookings(travelGroupId: string): Promise<ActivityBooking[]> {
  try {
    const coll = collection(db, 'activity_bookings');
    const q = query(coll, where('travelGroupId', '==', travelGroupId));
    const snap = await getDocs(q);
    if (!snap.empty) {
      const items: ActivityBooking[] = [];
      snap.forEach(d => {
        items.push({ id: d.id, ...d.data() } as ActivityBooking);
      });
      return items;
    }
  } catch (err) {
    console.warn('Firestore get group activity bookings failed, fallback to local:', err);
  }

  const local = getLocalBookings();
  return local.filter(b => b.travelGroupId === travelGroupId);
}

/**
 * Platform-Wide Session Isolation:
 * Wipes local activity bookings and operator debits cache from storage.
 */
export function clearLocalActivityBookingsCache(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_KEY_BOOKINGS);
      localStorage.removeItem(STORAGE_KEY_OPERATOR_DEBITS);
    }
  } catch (e) {
    console.warn('[activityTripService] Error clearing local activity bookings cache:', e);
  }
}

