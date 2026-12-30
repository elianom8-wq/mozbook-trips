import { toListingCardSummary } from '../services/listingService';
import type { ActivityTrip } from '../types/activityTrip';
import { DiscoverListing, PopularityMap, toMillis, UnitOffer } from '../utils/discoverSections';
import { getPrivilegedFirestore } from './paymentService';

/**
 * Shared, cached inventory feed for the public Discover page.
 *
 * Every visitor used to read the whole catalogue from Firestore. Here one server read serves
 * everybody for a few minutes, and the last good copy is kept for when Firestore refuses reads
 * (for example once the daily quota is spent).
 */

export const CATALOG_TTL_MS = 5 * 60_000;
export const POPULARITY_TTL_MS = 6 * 60 * 60_000;
export const RETRY_AFTER_FAILURE_MS = 30_000;
export const MAX_STALE_MS = 24 * 60 * 60_000;
export const POPULARITY_WINDOW_DAYS = 90;
const POPULARITY_HALF_LIFE_DAYS = 30;
const CATALOG_LIMIT = 300;
const BOOKINGS_LIMIT = 1000;
const DAY_MS = 86_400_000;

export interface DiscoverFeed {
  listings: DiscoverListing[];
  activities: ActivityTrip[];
  popularity: PopularityMap;
  generatedAt: string;
  stale: boolean;
}

interface CacheSlot<T> {
  value: T | null;
  loadedAt: number;
  expiresAt: number;
  retryAt: number;
  generation: number;
  inFlight: { generation: number; promise: Promise<T> } | null;
}

type Catalog = Pick<DiscoverFeed, 'listings' | 'activities'>;

const emptySlot = <T>(): CacheSlot<T> => ({
  value: null,
  loadedAt: 0,
  expiresAt: 0,
  retryAt: 0,
  generation: 0,
  inFlight: null,
});

let catalogSlot = emptySlot<Catalog>();
let popularitySlot = emptySlot<PopularityMap>();

/** Forces a fresh read on the next request. The old copy stays available if that read fails. */
export function invalidateDiscoverCatalog(): void {
  catalogSlot.expiresAt = 0;
  catalogSlot.generation += 1;
}

export function resetDiscoverFeedForTests(): void {
  catalogSlot = emptySlot<Catalog>();
  popularitySlot = emptySlot<PopularityMap>();
}

async function readThrough<T>(
  slot: CacheSlot<T>,
  ttlMs: number,
  now: number,
  load: () => Promise<T>
): Promise<{ value: T; stale: boolean }> {
  if (slot.value !== null && now < slot.expiresAt) return { value: slot.value, stale: false };

  const usable = slot.value !== null && now - slot.loadedAt < MAX_STALE_MS ? slot.value : null;
  if (now < slot.retryAt) {
    if (usable !== null) return { value: usable, stale: true };
    throw new Error('Discover inventory is temporarily unavailable.');
  }

  // A read that began before an edit must not be reused for, or cached after, that edit.
  const generation = slot.generation;
  let running = slot.inFlight;
  if (!running || running.generation !== generation) {
    running = { generation, promise: load() };
    slot.inFlight = running;
  }

  try {
    const value = await running.promise;
    if (slot.generation === generation) {
      slot.value = value;
      slot.loadedAt = now;
      slot.expiresAt = now + ttlMs;
      slot.retryAt = 0;
    }
    return { value, stale: false };
  } catch (error) {
    slot.retryAt = now + RETRY_AFTER_FAILURE_MS;
    if (usable !== null) return { value: usable, stale: true };
    throw error;
  } finally {
    if (slot.inFlight === running) slot.inFlight = null;
  }
}

function collectUnitOffers(accommodations: unknown): UnitOffer[] {
  if (!Array.isArray(accommodations)) return [];
  return accommodations
    .filter((unit) => unit && unit.active !== false && unit.specialOffer?.enabled === true)
    .map((unit) => ({
      id: String(unit.id || ''),
      name: String(unit.customName || unit.name || 'Room'),
      price: Number(unit.price) || 0,
      specialOffer: unit.specialOffer,
    }));
}

export function toDiscoverListing(id: string, data: Record<string, any>): DiscoverListing {
  const unitOffers = collectUnitOffers(data.accommodations);
  return {
    ...toListingCardSummary(id, data),
    createdAt: toMillis(data.createdAt),
    updatedAt: undefined,
    ...(unitOffers.length > 0 ? { unitOffers } : {}),
  };
}

/** Public card fields only. Partner email and phone never leave the server here. */
export function toDiscoverActivity(id: string, data: Record<string, any>): ActivityTrip {
  const cover = data.coverImage || (Array.isArray(data.images) ? data.images[0] : '') || '';
  const metadata = Array.isArray(data.imageMetadata) ? data.imageMetadata : [];
  const coverMeta = metadata.find((m: any) => m?.url === cover) || (cover ? undefined : metadata[0]);
  return {
    id,
    hostId: data.hostId || '',
    hostName: data.agencyName || data.hostName || '',
    type: data.type,
    title: data.title || 'Untitled Experience',
    shortDescription: String(data.shortDescription || data.description || '').slice(0, 240),
    category: data.category || '',
    customCategory: data.customCategory,
    city: data.city || '',
    meetingPoint: data.meetingPoint || '',
    coordinates: data.coordinates,
    duration: data.duration || '',
    multiDayDetails:
      data.multiDayDetails ||
      (data.durationDays ? { days: data.durationDays, nights: data.durationNights || 0 } : undefined),
    scheduleType: data.scheduleType,
    specificDates: data.specificDates || data.departureDates,
    maxGuests: data.maxGuests,
    pricingType: data.pricingType || 'per_person',
    priceAdult: Number(data.priceAdult || data.pricePerPersonMzn) || 0,
    priceGroup: data.priceGroup,
    pricePerBooking: data.pricePerBooking,
    currency: 'MZN',
    specialOffer: data.specialOffer,
    coverImage: cover,
    images: [],
    imageMetadata: coverMeta ? [coverMeta] : undefined,
    status: data.status,
    rating: Number(data.rating) || 0,
    reviewsCount: Number(data.reviewsCount) || 0,
    createdAt: toMillis(data.createdAt),
  } as unknown as ActivityTrip;
}

/**
 * Scores items from paid bookings, weighting recent ones more, then scales so the top item is 1.
 * Unpaid and cancelled bookings are ignored, otherwise anyone could push a listing up for free.
 */
export function scorePopularity(
  bookings: Array<{ key: string; status?: string; paymentStatus?: string; createdAt?: unknown }>,
  now: number
): PopularityMap {
  const raw: Record<string, number> = {};
  for (const booking of bookings) {
    if (booking.status !== 'confirmed' && booking.status !== 'completed') continue;
    if (booking.paymentStatus !== 'paid') continue;
    const ageDays = Math.max(0, (now - toMillis(booking.createdAt)) / DAY_MS);
    if (ageDays > POPULARITY_WINDOW_DAYS) continue;
    raw[booking.key] = (raw[booking.key] || 0) + 0.5 ** (ageDays / POPULARITY_HALF_LIFE_DAYS);
  }
  const top = Math.max(0, ...Object.values(raw));
  if (top === 0) return {};
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, Math.max(0.001, Math.round((value / top) * 1000) / 1000)])
  );
}

async function loadCatalog(adminDb: any): Promise<Catalog> {
  const published = (name: string) =>
    adminDb.collection(name).where('status', '==', 'published').limit(CATALOG_LIMIT).get();
  const [listingSnap, activitySnap] = await Promise.all([published('listings'), published('activities_trips')]);
  return {
    listings: listingSnap.docs.map((d: any) => toDiscoverListing(d.id, d.data())),
    activities: activitySnap.docs.map((d: any) => toDiscoverActivity(d.id, d.data())),
  };
}

async function loadPopularity(adminDb: any, now: number): Promise<PopularityMap> {
  const since = new Date(now - POPULARITY_WINDOW_DAYS * DAY_MS).toISOString();
  const recent = (name: string) =>
    adminDb
      .collection(name)
      .where('createdAt', '>=', since)
      .orderBy('createdAt', 'desc')
      .limit(BOOKINGS_LIMIT)
      .get();
  const [staySnap, activitySnap] = await Promise.all([recent('bookings'), recent('activity_bookings')]);
  const pick = (prefix: string, idField: string) => (d: any) => {
    const b = d.data();
    return {
      key: `${prefix}:${b[idField]}`,
      status: b.status,
      paymentStatus: b.paymentStatus,
      createdAt: b.createdAt,
    };
  };
  return scorePopularity(
    [...staySnap.docs.map(pick('stay', 'listingId')), ...activitySnap.docs.map(pick('exp', 'activityId'))],
    now
  );
}

export async function getDiscoverFeed(options?: { adminDb?: any; now?: number }): Promise<DiscoverFeed> {
  const now = options?.now ?? Date.now();
  const db = () => options?.adminDb ?? getPrivilegedFirestore();

  const catalog = await readThrough(catalogSlot, CATALOG_TTL_MS, now, async () => loadCatalog(db()));
  // Ranking is a bonus: without it the page still lists everything, best rated and newest first.
  const popularity = await readThrough(popularitySlot, POPULARITY_TTL_MS, now, async () =>
    loadPopularity(db(), now)
  )
    .then((result) => result.value)
    .catch((error) => {
      console.warn('[Discover] Booking popularity unavailable:', error?.message || error);
      return {} as PopularityMap;
    });

  return {
    ...catalog.value,
    popularity,
    generatedAt: new Date(catalogSlot.loadedAt || now).toISOString(),
    stale: catalog.stale,
  };
}
