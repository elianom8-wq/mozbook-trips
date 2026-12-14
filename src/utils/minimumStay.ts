/**
 * Host-Controlled Minimum Stay Utilities
 *
 * Shared across host listing creation/editing, customer property booking UI,
 * and authoritative server-side reservation validation.
 *
 * INVARIANTS:
 * - Never impose a platform-wide default minimum stay.
 * - Never invent or coerce a minimum of 1, 2, or any number of nights when unconfigured.
 * - Only enforce a minimum stay if the host configured a valid positive integer (>= 1)
 *   on that specific property.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Returns the host-configured minimum stay (positive integer >= 1) if set on the property,
 * or null if no minimum stay has been configured.
 */
export function getConfiguredMinNights(minNights?: number | null): number | null {
  if (typeof minNights !== 'number' || !Number.isFinite(minNights)) {
    return null;
  }
  const normalized = Math.floor(minNights);
  return normalized >= 1 ? normalized : null;
}

/**
 * Parses a YYYY-MM-DD (or ISO timestamp starting with YYYY-MM-DD) into UTC midnight ms.
 * Validates calendar components so impossible dates (e.g. 2026-02-30) return null.
 */
export function parseIsoDateToUtcMs(dateStr?: string | null): number | null {
  if (!dateStr || typeof dateStr !== 'string') {
    return null;
  }
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) {
    const parsed = new Date(dateStr);
    if (isNaN(parsed.getTime())) return null;
    return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Computes the number of calendar nights between check-in and check-out dates.
 * Returns 0 if either date is invalid or if check-out is not strictly after check-in.
 */
export function calculateStayNights(checkInDate?: string | null, checkOutDate?: string | null): number {
  const startMs = parseIsoDateToUtcMs(checkInDate);
  const endMs = parseIsoDateToUtcMs(checkOutDate);
  if (startMs === null || endMs === null || endMs <= startMs) {
    return 0;
  }
  return Math.round((endMs - startMs) / MS_PER_DAY);
}

/**
 * Adds a whole number of days to a YYYY-MM-DD date string in UTC and returns YYYY-MM-DD.
 */
export function addDaysToIsoDate(dateStr: string, days: number): string {
  const startMs = parseIsoDateToUtcMs(dateStr);
  if (startMs === null) {
    return dateStr;
  }
  return new Date(startMs + days * MS_PER_DAY).toISOString().split('T')[0];
}

export interface StayMinimumValidationResult {
  valid: boolean;
  nights: number;
  configuredMinNights: number | null;
  error?: string;
}

/**
 * Validates that selected stay dates form at least 1 calendar night (existing rule)
 * and satisfy the property's host-configured minimum stay (if configured).
 */
export function validateStayMinimumDuration(params: {
  checkInDate?: string | null;
  checkOutDate?: string | null;
  minNights?: number | null;
}): StayMinimumValidationResult {
  const nights = calculateStayNights(params.checkInDate, params.checkOutDate);
  const configuredMinNights = getConfiguredMinNights(params.minNights);

  if (nights < 1) {
    return {
      valid: false,
      nights: 0,
      configuredMinNights,
      error: 'Stay must be for at least one night.',
    };
  }

  if (configuredMinNights !== null && nights < configuredMinNights) {
    return {
      valid: false,
      nights,
      configuredMinNights,
      error: `Minimum stay requirement not met: This property requires at least ${configuredMinNights} ${configuredMinNights === 1 ? 'night' : 'nights'} (selected ${nights} ${nights === 1 ? 'night' : 'nights'}).`,
    };
  }

  return {
    valid: true,
    nights,
    configuredMinNights,
  };
}

export const MAPUTO_TIME_ZONE = 'Africa/Maputo';

/**
 * Returns the current calendar date in Mozambique (Africa/Maputo, CAT UTC+2) as YYYY-MM-DD.
 * Uses Intl.DateTimeFormat parts with safe UTC+2 arithmetic fallback.
 */
export function getTodayInMaputoIso(now: Date = new Date()): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: MAPUTO_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(now);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback to fixed CAT (UTC+2)
  }
  const catMs = now.getTime() + 2 * 60 * 60 * 1000;
  return new Date(catMs).toISOString().split('T')[0];
}

/**
 * Validates that a string is strictly formatted YYYY-MM-DD and represents a real calendar date.
 */
export function isStrictlyIsoDate(dateStr?: string | null): dateStr is string {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  return parseIsoDateToUtcMs(trimmed) !== null;
}

/**
 * Full customer booking date validation:
 * - Both dates must be explicitly selected valid YYYY-MM-DD dates.
 * - Check-in cannot be in the past relative to Africa/Maputo today.
 * - Checkout must be strictly after check-in (>= 1 night).
 * - When hasConfiguredBookingWindow === true with valid bounds, stay must fall entirely within [availableFrom, availableTo].
 * - Host-configured minimum stay (if set) must be satisfied.
 */
export function validateBookingDateRange(params: {
  checkInDate?: string | null;
  checkOutDate?: string | null;
  minNights?: number | null;
  availableFrom?: string | null;
  availableTo?: string | null;
  hasConfiguredBookingWindow?: boolean | null;
  now?: Date;
  referenceTodayIso?: string;
}): StayMinimumValidationResult {
  const configuredMinNights = getConfiguredMinNights(params.minNights);
  const checkIn = typeof params.checkInDate === 'string' ? params.checkInDate.trim() : '';
  const checkOut = typeof params.checkOutDate === 'string' ? params.checkOutDate.trim() : '';

  if (!checkIn || !checkOut) {
    return {
      valid: false,
      nights: 0,
      configuredMinNights,
      error: 'Please select check-in and checkout dates.',
    };
  }

  if (!isStrictlyIsoDate(checkIn) || !isStrictlyIsoDate(checkOut)) {
    return {
      valid: false,
      nights: 0,
      configuredMinNights,
      error: 'Please enter valid check-in and checkout dates.',
    };
  }

  const todayMaputo = params.referenceTodayIso || getTodayInMaputoIso(params.now);
  if (checkIn < todayMaputo) {
    return {
      valid: false,
      nights: 0,
      configuredMinNights,
      error: `Check-in date (${checkIn}) cannot be in the past. Today in Mozambique (Africa/Maputo) is ${todayMaputo}.`,
    };
  }

  const nights = calculateStayNights(checkIn, checkOut);
  if (nights < 1) {
    return {
      valid: false,
      nights: 0,
      configuredMinNights,
      error: 'Stay must be for at least one night.',
    };
  }

  if (params.hasConfiguredBookingWindow === true) {
    const windowStart = typeof params.availableFrom === 'string' ? params.availableFrom.trim() : '';
    const windowEnd = typeof params.availableTo === 'string' ? params.availableTo.trim() : '';

    if (isStrictlyIsoDate(windowStart) && isStrictlyIsoDate(windowEnd) && windowEnd > windowStart) {
      if (checkIn < windowStart) {
        return {
          valid: false,
          nights,
          configuredMinNights,
          error: `Check-in date (${checkIn}) cannot be earlier than this property's available booking window (${windowStart} to ${windowEnd}).`,
        };
      }

      if (checkOut > windowEnd) {
        return {
          valid: false,
          nights,
          configuredMinNights,
          error: `Checkout date (${checkOut}) cannot be later than this property's available booking window (${windowStart} to ${windowEnd}).`,
        };
      }
    }
  }

  return validateStayMinimumDuration({
    checkInDate: checkIn,
    checkOutDate: checkOut,
    minNights: params.minNights,
  });
}

/**
 * Sanitizes search date filters so only explicitly selected, non-past, valid date ranges carry over.
 * Any missing, partial, past, or inverted dates resolve cleanly to blank strings.
 */
export function sanitizeSearchDateRange(params: {
  checkIn?: string | null;
  checkOut?: string | null;
  now?: Date;
  referenceTodayIso?: string;
}): { checkIn: string; checkOut: string; isExplicitValid: boolean } {
  const checkIn = typeof params.checkIn === 'string' ? params.checkIn.trim() : '';
  const checkOut = typeof params.checkOut === 'string' ? params.checkOut.trim() : '';

  if (!isStrictlyIsoDate(checkIn) || !isStrictlyIsoDate(checkOut)) {
    return { checkIn: '', checkOut: '', isExplicitValid: false };
  }

  const todayMaputo = params.referenceTodayIso || getTodayInMaputoIso(params.now);
  if (checkIn < todayMaputo || checkOut <= checkIn) {
    return { checkIn: '', checkOut: '', isExplicitValid: false };
  }

  return { checkIn, checkOut, isExplicitValid: true };
}

/**
 * Resolves a property's optional host-configured availability window.
 * Filters out missing, expired, invalid, or legacy synthetic 90-day creation defaults
 * so stale dates (e.g. creationDate -> creationDate + 90 days) are never presented as active booking windows.
 */
export function getEffectiveListingAvailabilityWindow(
  listing: {
    availableFrom?: string | null;
    availableTo?: string | null;
    hasConfiguredBookingWindow?: boolean | null;
  },
  now: Date = new Date(),
  referenceTodayIso?: string
): { start: string; end: string } | null {
  const rawStart = typeof listing.availableFrom === 'string' ? listing.availableFrom.trim() : '';
  const rawEnd = typeof listing.availableTo === 'string' ? listing.availableTo.trim() : '';

  if (!isStrictlyIsoDate(rawStart) || !isStrictlyIsoDate(rawEnd)) {
    return null;
  }

  if (rawEnd <= rawStart) {
    return null;
  }

  const todayMaputo = referenceTodayIso || getTodayInMaputoIso(now);

  // Expired booking windows are no longer active availability
  if (rawEnd < todayMaputo) {
    return null;
  }

  // Filter legacy auto-populated 90-day defaults created automatically without host configuration
  if (
    listing.hasConfiguredBookingWindow !== true &&
    rawStart < todayMaputo &&
    calculateStayNights(rawStart, rawEnd) === 90
  ) {
    return null;
  }

  const effectiveStart = rawStart < todayMaputo ? todayMaputo : rawStart;
  if (rawEnd <= effectiveStart) {
    return null;
  }

  return {
    start: effectiveStart,
    end: rawEnd,
  };
}

/**
 * Returns safe display text for property cards & summaries without leaking stale creation date ranges.
 */
export function getDisplayAvailabilityText(
  listing: {
    availableFrom?: string | null;
    availableTo?: string | null;
    dates?: string | null;
    hasConfiguredBookingWindow?: boolean | null;
  },
  now: Date = new Date(),
  referenceTodayIso?: string
): string {
  const activeWindow = getEffectiveListingAvailabilityWindow(listing, now, referenceTodayIso);
  if (activeWindow) {
    return `${activeWindow.start} – ${activeWindow.end}`;
  }

  const rawDates = typeof listing.dates === 'string' ? listing.dates.trim() : '';
  if (!rawDates) {
    return 'Flexible dates available';
  }

  // Omit raw YYYY-MM-DD range strings that were suppressed as stale/expired
  if (/^\d{4}-\d{2}-\d{2}\s*(to|–|-)\s*\d{4}-\d{2}-\d{2}$/i.test(rawDates)) {
    return 'Flexible dates available';
  }

  return rawDates;
}

/**
 * Generates an exclusive-end list of YYYY-MM-DD calendar dates in UTC from startDate (inclusive)
 * to endDate (exclusive), avoiding local timezone / DST drift from Date#setDate.
 */
export function getUtcDateRangeList(startDate?: string | null, endDate?: string | null): string[] {
  const startMs = parseIsoDateToUtcMs(startDate);
  const endMs = parseIsoDateToUtcMs(endDate);
  if (startMs === null || endMs === null || endMs <= startMs) {
    return [];
  }
  const result: string[] = [];
  for (let ms = startMs; ms < endMs; ms += MS_PER_DAY) {
    result.push(new Date(ms).toISOString().split('T')[0]);
  }
  return result;
}

/**
 * Formats a YYYY-MM-DD calendar date (or ISO string) strictly in UTC calendar coordinates
 * so negative-UTC browsers never render the previous calendar day.
 */
export function formatIsoDateCalendar(
  dateStr?: string | null,
  options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' },
  locale = 'en-GB'
): string {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const utcMs = parseIsoDateToUtcMs(dateStr);
  if (utcMs === null) return dateStr;
  return new Date(utcMs).toLocaleDateString(locale, {
    ...options,
    timeZone: 'UTC',
  });
}

export interface ExperienceDateValidationResult {
  valid: boolean;
  normalizedDate: string;
  error?: string;
}

/**
 * Authoritative booking-date validator for Activities, Trips, Transport, DMC Travel Packages,
 * and Rescheduling in Africa/Maputo calendar time:
 * - Today is allowed; yesterday/past dates are rejected; tomorrow and all future dates are allowed.
 * - Malformed/non-YYYY-MM-DD dates are rejected.
 * - Operator blockedDates are rejected.
 * - Scheduled specificDates / DMC departureDates are enforced when configured.
 */
export function validateExperienceBookingDate(params: {
  date?: string | null;
  offeringType?: string | null;
  activityType?: string | null;
  scheduleType?: string | null;
  specificDates?: string[] | null;
  departureDates?: string[] | null;
  blockedDates?: string[] | null;
  now?: Date;
  referenceTodayIso?: string;
}): ExperienceDateValidationResult {
  const normalizedDate = typeof params.date === 'string' ? params.date.trim() : '';

  if (!normalizedDate || !isStrictlyIsoDate(normalizedDate)) {
    return {
      valid: false,
      normalizedDate: '',
      error: 'Please select a valid booking date in YYYY-MM-DD format.',
    };
  }

  const todayMaputo = params.referenceTodayIso || getTodayInMaputoIso(params.now);
  if (normalizedDate < todayMaputo) {
    return {
      valid: false,
      normalizedDate,
      error: `Booking date (${normalizedDate}) cannot be in the past. Today in Mozambique (Africa/Maputo) is ${todayMaputo}.`,
    };
  }

  const blocked = Array.isArray(params.blockedDates)
    ? params.blockedDates.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean)
    : [];
  if (blocked.includes(normalizedDate)) {
    return {
      valid: false,
      normalizedDate,
      error: `The date ${normalizedDate} has been blocked by the operator and is unavailable.`,
    };
  }

  const specificDates = Array.isArray(params.specificDates)
    ? params.specificDates.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean)
    : [];
  const departureDates = Array.isArray(params.departureDates)
    ? params.departureDates.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean)
    : [];

  const effectiveOfferingType = params.offeringType ?? params.activityType ?? null;

  if (effectiveOfferingType === 'dmc_package') {
    const usesScheduledDepartures =
      params.scheduleType === 'scheduled_dates' ||
      (departureDates.length > 0 &&
        params.scheduleType !== 'flexible_daily' &&
        params.scheduleType !== 'on_request');
    if (usesScheduledDepartures && !departureDates.includes(normalizedDate)) {
      return {
        valid: false,
        normalizedDate,
        error: `Selected departure date (${normalizedDate}) is not an available scheduled departure for this travel package.`,
      };
    }
  } else {
    const usesSpecificDates =
      params.scheduleType === 'specific_dates' ||
      (specificDates.length > 0 && params.scheduleType !== 'recurring');
    if (usesSpecificDates && !specificDates.includes(normalizedDate)) {
      return {
        valid: false,
        normalizedDate,
        error: `Selected date (${normalizedDate}) is not available in this experience's scheduled dates.`,
      };
    }
  }

  return {
    valid: true,
    normalizedDate,
  };
}


