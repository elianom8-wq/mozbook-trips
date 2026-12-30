import { GroupBookingLink, GroupSplitMode } from '../types/travelGroup';

/**
 * Trip plan helpers (Travel Companion).
 *
 * A "planned" item is a wish-list entry in a group's shared itinerary. It does not
 * reserve inventory and carries an estimated price until somebody books it.
 */

export function isPlannedLink(link: Pick<GroupBookingLink, 'status'>): boolean {
  return link.status === 'planned';
}

/**
 * Stays are shared. Activities, tours and transfers priced per person are booked
 * individually; anything the host sells as one hire (per group, vehicle, day, trip or
 * booking) is shared.
 */
export function getDefaultSplitMode(
  category: 'stay' | 'activity' | 'trip',
  pricingType?: string | null
): GroupSplitMode {
  if (category === 'stay') return 'equal';
  return !pricingType || pricingType === 'per_person' ? 'individual' : 'equal';
}

/** Returns an error message, or null when the custom amounts are usable. */
export function validateCustomShares(amounts: number[], totalAmount: number): string | null {
  if (amounts.length === 0) return 'Include at least one person in the split.';
  if (amounts.some((a) => !Number.isInteger(a) || a < 0)) {
    return 'Each share must be a whole MZN amount of 0 or more.';
  }
  const difference = totalAmount - amounts.reduce((sum, a) => sum + a, 0);
  if (difference > 0) return `MZN ${difference.toLocaleString()} still to assign.`;
  if (difference < 0) return `Shares are MZN ${Math.abs(difference).toLocaleString()} over the total.`;
  return null;
}

/** What one person owes for an item, whoever pays the host. */
export function getShareForUser(link: GroupBookingLink, userId: string): number {
  if (!link.participants?.length) return link.createdByUserId === userId ? link.totalAmount : 0;
  const me = link.participants.find((p) => p.userId === userId);
  return me?.status === 'included' ? me.allocatedShareMzn ?? 0 : 0;
}

function isCountable(link: GroupBookingLink): boolean {
  return link.status !== 'cancelled' && link.paymentStatus !== 'refunded';
}

export function summariseTrip(links: GroupBookingLink[], userId: string) {
  const live = links.filter(isCountable);
  const sum = (items: GroupBookingLink[]) => items.reduce((total, l) => total + (l.totalAmount || 0), 0);
  return {
    total: sum(live),
    plannedTotal: sum(live.filter(isPlannedLink)),
    plannedCount: live.filter(isPlannedLink).length,
    bookedCount: live.filter((l) => !isPlannedLink(l)).length,
    myShare: live.reduce((total, l) => total + getShareForUser(l, userId), 0),
  };
}

/** Ordered list of places the trip sleeps in, without consecutive repeats. */
export function getTripRoute(links: GroupBookingLink[]): string[] {
  const cities = links
    .filter((l) => l.bookingCategory === 'stay' && isCountable(l) && l.city)
    .sort((a, b) => a.dateOrStartDate.localeCompare(b.dateOrStartDate))
    .map((l) => l.city as string);
  return cities.filter((city, i) => i === 0 || city !== cities[i - 1]);
}

function nightsBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Date notes keyed by link id: overlapping stays, nights with no stay, items outside the trip dates. */
export function getTripDateNotes(
  links: GroupBookingLink[],
  tripStart: string,
  tripEnd: string
): Record<string, string[]> {
  const notes: Record<string, string[]> = {};
  const add = (id: string, note: string) => (notes[id] = [...(notes[id] || []), note]);
  const live = links.filter(isCountable);

  let coveredUntil = '';
  live
    .filter((l) => l.bookingCategory === 'stay' && l.endDate)
    .sort((a, b) => a.dateOrStartDate.localeCompare(b.dateOrStartDate))
    .forEach((stay) => {
      if (coveredUntil && stay.dateOrStartDate < coveredUntil) {
        add(stay.id, 'These dates overlap with another stay.');
      } else if (coveredUntil && stay.dateOrStartDate > coveredUntil) {
        const nights = nightsBetween(coveredUntil, stay.dateOrStartDate);
        add(stay.id, `No stay for ${nights} ${nights === 1 ? 'night' : 'nights'} before this one.`);
      }
      if (stay.endDate! > coveredUntil) coveredUntil = stay.endDate!;
    });

  live.forEach((l) => {
    if (l.dateOrStartDate < tripStart || (l.endDate || l.dateOrStartDate) > tripEnd) {
      add(l.id, 'Outside the trip dates.');
    }
  });
  return notes;
}

/** Opens the real booking page for a planned item with everything already filled in. */
export function buildPlanItemUrl(link: GroupBookingLink): string {
  const params = new URLSearchParams({ groupId: link.groupId, planItemId: link.bookingId });
  if (link.adults) params.set('adults', String(link.adults));
  if (link.children) params.set('children', String(link.children));
  if (link.bookingCategory === 'stay') {
    params.set('checkIn', link.dateOrStartDate);
    if (link.endDate) params.set('checkOut', link.endDate);
    if (link.accommodationId) params.set('accommodationId', link.accommodationId);
    return `/listing/${link.itemId}?${params}`;
  }
  params.set('activityId', link.itemId || '');
  params.set('date', link.dateOrStartDate);
  if (link.time) params.set('time', link.time);
  if (link.days) params.set('days', String(link.days));
  if (link.pickupRequested !== undefined) params.set('pickup', link.pickupRequested ? '1' : '0');
  return `/trips?${params}`;
}

/** Keeps the travel group attached while the traveller moves between pages. */
export function withTravelGroup(url: string, currentSearch: string): string {
  const current = new URLSearchParams(currentSearch);
  const groupId = current.get('groupId') || current.get('travelGroupId');
  if (!groupId) return url;
  return `${url}${url.includes('?') ? '&' : '?'}groupId=${encodeURIComponent(groupId)}`;
}
