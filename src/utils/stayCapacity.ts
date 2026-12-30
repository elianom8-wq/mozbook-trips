/**
 * Single source of truth for how many stays can be sold per night.
 *
 * Units are bookable homes, rooms or chalets. Guest capacity (`maxGuests`) is never a unit count:
 * a villa that sleeps 8 is still ONE bookable unit.
 */

function toUnitCount(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function getActiveAccommodations(listing: Record<string, any>): Record<string, any>[] {
  const all = Array.isArray(listing?.accommodations) ? listing.accommodations : [];
  return all.filter((a: any) => a && a.active !== false);
}

/** Total physical units on the property. */
export function resolveTotalStayUnits(listing: Record<string, any>): number {
  const stored = toUnitCount(listing?.totalLodgeUnits);
  const accommodations = getActiveAccommodations(listing);

  // What the listing itself describes: the sum of its room types, or a single home.
  const described = accommodations.length > 0
    ? accommodations.reduce((sum, a) => sum + (toUnitCount(a.units) ?? 1), 0)
    : 1;

  if (!stored) return described;

  // Older versions of the allocation dialog pre-filled the unit count with maxGuests, so saving it
  // (for example, just to block a date) stored a guest count as units. Unless the host has confirmed
  // the count since, ignore a stored value that matches maxGuests.
  const looksLikeGuestCount = stored === toUnitCount(listing?.maxGuests);
  if (looksLikeGuestCount && listing?.unitCountConfirmed !== true) return described;

  return stored;
}

/** Units the host has made available on MozBook. Never more than the physical total. */
export function resolveMozbookStayUnits(listing: Record<string, any>): number {
  const total = resolveTotalStayUnits(listing);
  const allocated = toUnitCount(listing?.mozbookAllocatedUnits);
  return allocated ? Math.min(allocated, total) : total;
}

/** Physical units of one room type, or null when the booking is not for a specific room type. */
export function resolveAccommodationUnits(
  listing: Record<string, any>,
  accommodationId: string | null | undefined
): number | null {
  if (!accommodationId) return null;
  const all = Array.isArray(listing?.accommodations) ? listing.accommodations : [];
  const match = all.find((a: any) => a && a.id === accommodationId);
  return match ? toUnitCount(match.units) ?? 1 : null;
}

/**
 * Units already taken from one room type.
 * Holds with no known room type could occupy any room, so they count against every type.
 */
export function countUnitsForAccommodation(
  holds: Array<Record<string, any>>,
  accommodationId: string
): number {
  return holds
    .filter((h) => !h.accommodationId || h.accommodationId === accommodationId)
    .reduce((sum, h) => sum + Number(h.units || 1), 0);
}
