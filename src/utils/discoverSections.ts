import { TOURISM_AREAS, TourismArea } from '../data/mozambiqueTourismAreas';
import type { Listing, SpecialOffer } from '../services/listingService';
import type { ActivityTrip } from '../types/activityTrip';
import { getTodayInMaputoIso, parseIsoDateToUtcMs } from './minimumStay';
import {
  evaluatePromotion,
  formatPromotionBadgeLabel,
  PromotionEvaluationResult,
} from './pricingEngine';

/**
 * Ranking rules for the Discover page. Pure functions over published stays and experiences.
 *
 * Popularity is a 0..1 score per item, computed on the server from paid bookings, so the page
 * can rank by demand without ever receiving booking counts.
 */

export interface Coords {
  lat: number;
  lng: number;
}

/** A lodge room or chalet with its own offer. The listing projection drops the full room list. */
export interface UnitOffer {
  id: string;
  name: string;
  price: number;
  specialOffer: SpecialOffer;
}

export type DiscoverListing = Listing & { unitOffers?: UnitOffer[] };

/** `stay:<listingId>` or `exp:<activityId>` to a score between 0 and 1. */
export type PopularityMap = Record<string, number>;

interface DiscoverItemBase {
  key: string;
  id: string;
  title: string;
  /** Town exactly as the partner typed it. Used for search links. */
  city: string;
  area: TourismArea | null;
  province: string | null;
  coords: Coords | null;
  distanceKm: number | null;
  popularity: number;
  rating: number;
  createdMs: number;
}

export type DiscoverItem =
  | (DiscoverItemBase & { kind: 'stay'; listing: DiscoverListing })
  | (DiscoverItemBase & { kind: 'experience'; activity: ActivityTrip });

export interface DiscoverDestination {
  id: string;
  name: string;
  searchCity: string;
  province: string;
  tag?: string;
  description?: string;
  staysCount: number;
  experiencesCount: number;
  score: number;
  cover: DiscoverItem;
}

export interface DiscoverDeal {
  key: string;
  item: DiscoverItem;
  title: string;
  offerName?: string;
  discountLabel: string;
  daysRemaining: number | null;
  currentPrice: number;
  originalPrice: number;
}

/** Offers within this distance count as near the traveller. */
export const NEAR_KM = 150;
const REGIONAL_KM = 400;
/** Items scoring above this share of the most booked item are not "lesser-known". */
const HIDDEN_GEM_MAX_POPULARITY = 0.35;

const stripAccents = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

const containsPhrase = (haystack: string, phrase: string): boolean => {
  const at = ` ${haystack.replace(/[^a-z0-9-]+/g, ' ')} `;
  return at.includes(` ${phrase} `);
};

export function resolveTourismArea(...places: Array<string | null | undefined>): TourismArea | null {
  // Each argument is tried in turn, so a town wins over a broader address line.
  for (const place of places) {
    const text = stripAccents(place);
    if (!text) continue;
    const match = TOURISM_AREAS.find((area) => area.aliases.some((alias) => containsPhrase(text, alias)));
    if (match) return match;
  }
  return null;
}

const PROVINCE_ALIASES: Array<[string, string[]]> = [
  ['Maputo City', ['maputo city', 'maputo cidade', 'cidade de maputo']],
  ['Maputo Province', ['maputo province', 'maputo provincia', 'provincia de maputo']],
  ['Gaza', ['gaza']],
  ['Inhambane', ['inhambane']],
  ['Sofala', ['sofala']],
  ['Manica', ['manica']],
  ['Tete', ['tete']],
  ['Zambézia', ['zambezia']],
  ['Nampula', ['nampula']],
  ['Niassa', ['niassa']],
  ['Cabo Delgado', ['cabo delgado']],
];

export function resolveProvince(...places: Array<string | null | undefined>): string | null {
  for (const place of places) {
    const text = stripAccents(place);
    if (!text) continue;
    const match = PROVINCE_ALIASES.find(([, aliases]) => aliases.some((alias) => containsPhrase(text, alias)));
    if (match) return match[0];
  }
  return null;
}

export function distanceKm(a: Coords, b: Coords): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

function validCoords(value: unknown): Coords | null {
  const c = value as { lat?: unknown; lng?: unknown } | null | undefined;
  if (!c || typeof c.lat !== 'number' || typeof c.lng !== 'number') return null;
  if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng) || (c.lat === 0 && c.lng === 0)) return null;
  return { lat: c.lat, lng: c.lng };
}

export function toMillis(value: any): number {
  if (!value) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  const seconds = value.seconds ?? value._seconds;
  if (typeof seconds === 'number') return seconds * 1000;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

/** False once every bookable date is in the past. */
export function isStillBookable(
  source: {
    availableTo?: string | null;
    scheduleType?: string;
    specificDates?: string[];
  },
  todayIso: string
): boolean {
  if (source.availableTo && source.availableTo < todayIso) return false;
  const fixedDates = source.scheduleType === 'specific_dates' || source.scheduleType === 'scheduled_dates';
  if (fixedDates && Array.isArray(source.specificDates) && source.specificDates.length > 0) {
    return source.specificDates.some((date) => date >= todayIso);
  }
  return true;
}

export function buildDiscoverItems(input: {
  listings: DiscoverListing[];
  activities: ActivityTrip[];
  popularity?: PopularityMap;
  userCoords?: Coords | null;
  todayIso?: string;
}): DiscoverItem[] {
  const today = input.todayIso || getTodayInMaputoIso();
  const popularity = input.popularity || {};
  const withPlace = (own: Coords | null, area: TourismArea | null) => {
    const coords = own || area?.coords || null;
    return {
      coords,
      distanceKm: coords && input.userCoords ? distanceKm(input.userCoords, coords) : null,
    };
  };

  const stays = input.listings
    .filter((l) => l.id && l.status === 'published' && isStillBookable(l, today))
    .map((listing): DiscoverItem => {
      const area = resolveTourismArea(listing.city, listing.location);
      const key = `stay:${listing.id}`;
      return {
        kind: 'stay',
        key,
        id: listing.id!,
        listing,
        title: listing.title,
        city: (listing.city || area?.name || listing.location || '').trim(),
        area,
        province: resolveProvince(listing.province) || area?.province || resolveProvince(listing.location),
        ...withPlace(validCoords(listing.coordinates), area),
        popularity: popularity[key] || 0,
        rating: Number(listing.rating) || 0,
        createdMs: toMillis(listing.createdAt),
      };
    });

  const experiences = input.activities
    // Transfers are a service, not something to discover.
    .filter((a) => a.id && a.status === 'published' && a.type !== 'transport' && isStillBookable(a, today))
    .map((activity): DiscoverItem => {
      const area = resolveTourismArea(activity.city, activity.meetingPoint);
      const key = `exp:${activity.id}`;
      return {
        kind: 'experience',
        key,
        id: activity.id,
        activity,
        title: activity.title,
        city: (activity.city || area?.name || '').trim(),
        area,
        province: area?.province || resolveProvince(activity.city),
        ...withPlace(validCoords(activity.coordinates), area),
        popularity: popularity[key] || 0,
        rating: Number(activity.rating) || 0,
        createdMs: toMillis(activity.createdAt),
      };
    });

  return [...stays, ...experiences];
}

export function filterByProvince(items: DiscoverItem[], province: string): DiscoverItem[] {
  if (province === 'all') return items;
  const target = stripAccents(province);
  return items.filter((item) => stripAccents(item.province) === target);
}

const byDemand = (a: DiscoverItem, b: DiscoverItem): number =>
  b.popularity - a.popularity || b.rating - a.rating || b.createdMs - a.createdMs;

/**
 * Trending Now: the most booked stays, activities and trips.
 * Until there are enough bookings it is topped up with the best rated, then newest, offers.
 */
export function selectTrending(items: DiscoverItem[], max = 8, fillTo = 4): DiscoverItem[] {
  const ranked = [...items].sort(byDemand);
  const booked = ranked.filter((item) => item.popularity > 0).slice(0, max);
  if (booked.length >= fillTo) return booked;
  return [...booked, ...ranked.filter((item) => item.popularity <= 0).slice(0, fillTo - booked.length)];
}

/** Top Destinations: places ranked by the bookings their stays and experiences receive. */
export function selectTopDestinations(items: DiscoverItem[], max = 6): DiscoverDestination[] {
  const groups = new Map<string, DiscoverItem[]>();
  for (const item of items) {
    const id = item.area?.id || stripAccents(item.city);
    if (!id) continue;
    groups.set(id, [...(groups.get(id) || []), item]);
  }

  return Array.from(groups.entries())
    .map(([id, members]): DiscoverDestination => {
      const ranked = [...members].sort(byDemand);
      const { area } = ranked[0];
      const cover = ranked.find(hasPhoto) || ranked[0];
      const stay = ranked.find((item) => item.kind === 'stay');
      return {
        id,
        name: area?.name || ranked[0].city,
        searchCity: (stay || ranked[0]).city,
        province: area?.province || ranked[0].province || 'Mozambique',
        tag: area?.tag,
        description: area?.description,
        staysCount: members.filter((item) => item.kind === 'stay').length,
        experiencesCount: members.filter((item) => item.kind === 'experience').length,
        score: members.reduce((sum, item) => sum + item.popularity, 0),
        cover,
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.staysCount + b.experiencesCount - (a.staysCount + a.experiencesCount) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, max);
}

function hasPhoto(item: DiscoverItem): boolean {
  return item.kind === 'stay'
    ? Boolean(item.listing.images?.length || item.listing.primaryImageVariants)
    : Boolean(item.activity.coverImage || item.activity.images?.length);
}

function distanceTier(item: DiscoverItem): number {
  if (item.distanceKm === null) return 2;
  if (item.distanceKm <= NEAR_KM) return 0;
  return item.distanceKm <= REGIONAL_KM ? 1 : 2;
}

/**
 * Hidden Gems: lesser-known offers inside popular travel areas.
 * An area is popular when it is a known travel area or already receives bookings.
 */
export function selectHiddenGems(
  items: DiscoverItem[],
  excludeKeys: Iterable<string> = [],
  max = 4
): DiscoverItem[] {
  const excluded = new Set(excludeKeys);
  const demandByPlace = new Map<string, number>();
  const placeOf = (item: DiscoverItem) => item.area?.id || stripAccents(item.city);
  for (const item of items) {
    demandByPlace.set(placeOf(item), (demandByPlace.get(placeOf(item)) || 0) + item.popularity);
  }
  const demand = (item: DiscoverItem) => demandByPlace.get(placeOf(item)) || 0;

  const candidates = items
    .filter(
      (item) =>
        !excluded.has(item.key) &&
        item.popularity <= HIDDEN_GEM_MAX_POPULARITY &&
        (item.area?.popular || demand(item) > 0)
    )
    .sort(
      (a, b) =>
        distanceTier(a) - distanceTier(b) ||
        demand(b) - demand(a) ||
        b.rating - a.rating ||
        a.popularity - b.popularity ||
        b.createdMs - a.createdMs
    );

  // At most two per place at first, so one busy town cannot fill the section.
  const perPlace = new Map<string, number>();
  const picked: DiscoverItem[] = [];
  const overflow: DiscoverItem[] = [];
  for (const item of candidates) {
    const seen = perPlace.get(placeOf(item)) || 0;
    if (seen < 2) {
      perPlace.set(placeOf(item), seen + 1);
      picked.push(item);
    } else {
      overflow.push(item);
    }
  }
  return [...picked, ...overflow].slice(0, max);
}

/** Travel company packages, trips lasting more than a day, and safaris. */
export function isNicheExperience(activity: ActivityTrip): boolean {
  if (activity.type === 'dmc_package') return true;
  if (activity.type === 'transport') return false;
  const days = Number(activity.multiDayDetails?.days) || 0;
  const nights = Number(activity.multiDayDetails?.nights) || 0;
  if (days >= 2 || nights >= 1) return true;
  const durationDays = /(\d+)\s*days?\b/i.exec(activity.duration || '');
  if (durationDays && Number(durationDays[1]) >= 2) return true;
  return /safari|multi-day/i.test(`${activity.category || ''} ${activity.customCategory || ''} ${activity.title || ''}`);
}

export function selectFeaturedExperiences(items: DiscoverItem[], max = 6) {
  return items
    .filter(
      (item): item is Extract<DiscoverItem, { kind: 'experience' }> =>
        item.kind === 'experience' && isNicheExperience(item.activity)
    )
    .sort(byDemand)
    .slice(0, max);
}

function activityBasePrice(a: ActivityTrip): number {
  if (a.pricingType === 'per_group') return Number(a.priceGroup || a.priceAdult || 0);
  if (a.pricingType === 'per_person') return Number(a.priceAdult || 0);
  return Number(a.pricePerBooking || a.priceAdult || 0);
}

/**
 * Last-Minute Deals: every active host offer, soonest to expire first.
 * With a known traveller location, nearby offers lead and the rest follow by distance band,
 * so the section stays populated even when nothing nearby is discounted.
 */
export function selectDeals(items: DiscoverItem[], max = 4, todayIso?: string): DiscoverDeal[] {
  const today = todayIso || getTodayInMaputoIso();
  const todayMs = parseIsoDateToUtcMs(today) ?? 0;

  const toDeal = (
    item: DiscoverItem,
    title: string,
    evaluation: PromotionEvaluationResult,
    endDate?: string | null
  ): DiscoverDeal => {
    const endMs = endDate ? parseIsoDateToUtcMs(endDate) : null;
    return {
      key: item.key,
      item,
      title,
      offerName: evaluation.offerName,
      discountLabel: formatPromotionBadgeLabel(evaluation) || 'SPECIAL RATE',
      daysRemaining: endMs === null ? null : Math.round((endMs - todayMs) / 86_400_000),
      currentPrice: evaluation.effectivePrice,
      originalPrice: evaluation.regularPrice,
    };
  };

  const bySoonest = (a: DiscoverDeal, b: DiscoverDeal): number => {
    const saving = (d: DiscoverDeal) => (d.originalPrice > 0 ? 1 - d.currentPrice / d.originalPrice : 0);
    return (
      (a.daysRemaining ?? Number.MAX_SAFE_INTEGER) - (b.daysRemaining ?? Number.MAX_SAFE_INTEGER) ||
      saving(b) - saving(a)
    );
  };

  const deals: DiscoverDeal[] = [];
  for (const item of items) {
    const offers =
      item.kind === 'stay'
        ? [
            { title: item.title, price: item.listing.price, offer: item.listing.specialOffer },
            ...(item.listing.unitOffers || []).map((unit) => ({
              title: `${item.title} – ${unit.name}`,
              price: unit.price,
              offer: unit.specialOffer,
            })),
          ]
        : [{ title: item.title, price: activityBasePrice(item.activity), offer: item.activity.specialOffer }];

    const active = offers
      .map(({ title, price, offer }) => ({
        title,
        offer,
        evaluation: evaluatePromotion({ regularPrice: price, offer, referenceTodayIso: today }),
      }))
      .filter(({ evaluation }) => evaluation.isActive)
      .map(({ title, offer, evaluation }) => toDeal(item, title, evaluation, offer?.endDate))
      .sort(bySoonest);
    // One card per property: a lodge with ten discounted rooms must not fill the section.
    if (active[0]) deals.push(active[0]);
  }

  return deals
    .sort((a, b) => distanceTier(a.item) - distanceTier(b.item) || bySoonest(a, b))
    .slice(0, max);
}

export function formatDealDeadline(daysRemaining: number | null): string | null {
  if (daysRemaining === null || daysRemaining < 0) return null;
  if (daysRemaining === 0) return 'Ends today';
  if (daysRemaining === 1) return 'Ends tomorrow';
  return `${daysRemaining} days left`;
}
