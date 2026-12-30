/**
 * MozBook Authoritative Server-Side Inventory & Concurrency Engine (Prompt 28C)
 *
 * ARCHITECTURAL REQUIREMENTS:
 * 1. Concurrency Safety: Atomic checks prevent double-booking the final seat or unit.
 * 2. Temporary Holds: 15-minute hold matching the PaySuite payment intent window.
 * 3. Safe Release: Expired uncompleted holds or failed payments do not permanently consume inventory.
 * 4. Allocation Guard: Operators cannot reduce MozBook allocation below already-confirmed bookings.
 * 5. Privileged Execution: All writes use Firebase Admin SDK to bypass client-side tampering.
 */

import { getPrivilegedFirestore, isUserAdmin } from './paymentService';
import { FieldValue as AdminFieldValue } from 'firebase-admin/firestore';
import { OperatorInventoryDebit } from '../types/payment';
import { createRefundRequest } from './paymentService';
import { 
  buildBookingCancellationSnapshot, 
  evaluateCancellationSettlement,
  CancellationInitiator,
  CancellationReasonType 
} from '../types/cancellationPolicy';
import { isShowcaseListingId } from '../data/mockListings';
import {
  getConfiguredMinNights,
  getTodayInMaputoIso,
  getUtcDateRangeList,
  parseIsoDateToUtcMs,
  validateExperienceBookingDate,
  validateStayMinimumDuration,
  validateBookingDateRange,
} from '../utils/minimumStay';
import {
  calculateCustomerExperiencePriceBreakdown,
  calculateCustomerStayPriceBreakdown,
  sanitizeCancellationSettlementForCustomer,
} from '../utils/listingFees';
import {
  countUnitsForAccommodation,
  resolveAccommodationUnits,
  resolveMozbookStayUnits,
} from '../utils/stayCapacity';
import { evaluatePromotion, PromotionEvaluationResult } from '../utils/pricingEngine';

export const HOLD_DURATION_MS = 15 * 60 * 1000; // 15 minutes

export function resolveAuthoritativeStayPricing(params: {
  listing: Record<string, any>;
  nights: number;
  adults?: number;
  children?: number;
  accommodationId?: string | null;
  now?: Date;
  referenceTodayIso?: string;
}): {
  effectiveNightlyRate: number;
  promotionEvaluation: PromotionEvaluationResult;
  stayBreakdown: ReturnType<typeof calculateCustomerStayPriceBreakdown>;
  selectedAccommodation: Record<string, any> | null;
} {
  const { listing, nights, adults, children, accommodationId, now, referenceTodayIso } = params;

  let regularPrice = Number(listing?.price || 0);
  let activeOffer = listing?.specialOffer;
  let selectedAccommodation: Record<string, any> | null = null;

  if (accommodationId) {
    const units = Array.isArray(listing?.accommodations) ? listing.accommodations : [];
    const matched = units.find((u: any) => u && u.id === accommodationId);
    if (!matched) {
      throw new InventoryError(
        400,
        `Selected accommodation unit '${accommodationId}' was not found on this listing.`
      );
    }
    if (matched.active === false) {
      throw new InventoryError(
        400,
        `Selected accommodation unit '${matched.name || accommodationId}' is currently inactive and unavailable.`
      );
    }
    selectedAccommodation = matched;
    regularPrice = Number(matched.price || 0);
    activeOffer = matched.specialOffer;
  }

  const promotionEvaluation = evaluatePromotion({
    regularPrice,
    offer: activeOffer,
    now,
    referenceTodayIso,
  });
  const effectiveNightlyRate = promotionEvaluation.effectivePrice;
  const stayBreakdown = calculateCustomerStayPriceBreakdown({
    nightlyRate: effectiveNightlyRate,
    nights,
    adults,
    children,
    listing,
  });
  return {
    effectiveNightlyRate,
    promotionEvaluation,
    stayBreakdown,
    selectedAccommodation,
  };
}

export class InventoryError extends Error {
  constructor(public statusCode: number, message: string, public details?: any) {
    super(message);
    this.name = 'InventoryError';
  }
}

/**
 * Diagnostics helper: checks if an error is a gRPC PERMISSION_DENIED / IAM service account authorization error
 */
export function isPermissionDenied(err: any): boolean {
  if (!err) return false;
  const msg = typeof err === 'string' ? err : (err.message || '');
  const details = typeof err.details === 'string' ? err.details : '';
  return msg.includes('PERMISSION_DENIED') ||
         err.code === 7 ||
         details.includes('PERMISSION_DENIED') ||
         msg.includes('Missing or insufficient permissions');
}

export interface MemorySlotHold {
  bookingId: string;
  customerUserId: string;
  seats?: number;
  units?: number;
  status: 'hold' | 'confirmed';
  holdExpiresAt: string;
  createdAt: string;
  paymentInFlight?: boolean;
  inFlightUntil?: string;
  confirmedAt?: string;
}

export interface MemorySlotState {
  id: string;
  itemId: string;
  date: string;
  confirmedSeats?: number;
  confirmedUnits?: number;
  holds: MemorySlotHold[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

// Authoritative in-memory atomic OCC inventory stores
export const memoryExperienceSlots = new Map<string, MemorySlotState>();
export const memoryStaySlots = new Map<string, MemorySlotState>();
export const memoryBookings = new Map<string, any>();
export const memorySuspendedHosts = new Set<string>();
export const memorySuspendedUsers = new Set<string>();

/**
 * Authoritative Customer Suspension Guard.
 * Enforces account suspension across all MozBook booking and reservation operations.
 * - Suspended customers cannot make new bookings.
 */
export async function assertCustomerNotSuspended(
  userId: string | undefined,
  adminDb?: any,
  transaction?: any
): Promise<void> {
  if (!userId) return;

  // 1. Authoritative in-memory customer suspension check
  if (memorySuspendedUsers.has(userId)) {
    throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
  }

  // 2. Authoritative Firestore check
  if (adminDb) {
    try {
      const userRef = adminDb.collection('users').doc(userId);
      const userSnap = transaction ? await transaction.get(userRef) : await userRef.get();
      if (userSnap.exists) {
        const userData = userSnap.data()!;
        if (userData.accountStatus === 'suspended' || userData.status === 'suspended') {
          throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
        }
      }
    } catch (err: any) {
      if (err instanceof InventoryError) throw err;
    }
  }
}

/**
 * Authoritative Host Suspension Guard.
 * Enforces account suspension across all MozBook booking and reservation operations.
 * - Suspended hosts (safety, misconduct, or document expiry past 90-day grace period)
 *   cannot have their listings or experiences booked or reserved.
 * - Leaves memory and Firestore stores completely pristine without creating holds or bookings.
 */
export async function assertHostNotSuspended(
  hostId: string | undefined,
  adminDb?: any,
  transaction?: any
): Promise<void> {
  if (!hostId) return;

  // 1. Authoritative in-memory suspension store check
  if (memorySuspendedHosts.has(hostId)) {
    throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
  }

  // 2. Authoritative Firestore check
  if (adminDb) {
    try {
      const userRef = adminDb.collection('users').doc(hostId);
      const userSnap = transaction ? await transaction.get(userRef) : await userRef.get();
      if (userSnap.exists) {
        const userData = userSnap.data()!;
        if (userData.accountStatus === 'suspended' || userData.verificationStatus === 'suspended') {
          throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
        }
      }

      // Check verification documents for this host
      const verifQuery = adminDb.collection('verifications').where('userId', '==', hostId);
      const verifsSnap = transaction ? await transaction.get(verifQuery) : await verifQuery.get();
      if (verifsSnap && !verifsSnap.empty) {
        verifsSnap.forEach((vDoc: any) => {
          const v = vDoc.data();
          if (v.status === 'suspended') {
            throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
          }
          if (v.expiryDate) {
            // Check against Mozambique CAT timezone (Africa/Maputo, UTC+2)
            const catTodayMs = parseIsoDateToUtcMs(getTodayInMaputoIso());
            const expMs = parseIsoDateToUtcMs(v.expiryDate);
            if (catTodayMs !== null && expMs !== null) {
              const diffDays = Math.round((expMs - catTodayMs) / (1000 * 60 * 60 * 24));
              // Exceeded 90-day grace period
              if (diffDays < -90) {
                throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended due to expired credentials.');
              }
            }
          }
        });
      }
    } catch (err: any) {
      if (err instanceof InventoryError) throw err;
      // Continue if non-inventory error
    }
  }
}

/**
 * Server-authoritative in-memory OCC atomic reservation engine for experiences.
 * Guarantees zero overselling, 15-minute hold windows, and strict customer authentication.
 */
export function reserveExperienceInventoryInMemory(
  params: ReserveExperienceParams,
  slotDocId: string,
  requestedSeats: number,
  bookingId: string,
  bookingRef: string,
  now: number,
  nowIso: string,
  holdExpiresAtIso: string
) {
  if (isShowcaseListingId(params.activityId)) {
    throw new InventoryError(
      400,
      `Showcase Property — Reservations Unavailable. Listing '${params.activityId}' is a demonstration property and cannot be reserved.`
    );
  }

  if (params.isCustomerSuspended || (params.customerUserId && memorySuspendedUsers.has(params.customerUserId))) {
    throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
  }

  if (params.isHostSuspended || (params.hostId && memorySuspendedHosts.has(params.hostId))) {
    throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
  }

  if (params.status && params.status !== 'published') {
    throw new InventoryError(400, `Booking unavailable: Experience '${params.activityId}' is not published (status: ${params.status}).`);
  }

  const dateValidation = validateExperienceBookingDate({
    date: params.date,
    offeringType: params.activityType,
    scheduleType: params.scheduleType,
    specificDates: params.specificDates,
    departureDates: params.departureDates,
    blockedDates: params.blockedDates,
    now: params.now,
    referenceTodayIso: params.referenceTodayIso,
  });
  if (!dateValidation.valid) {
    throw new InventoryError(400, dateValidation.error || 'Invalid booking date.');
  }

  let slot = memoryExperienceSlots.get(slotDocId);
  if (!slot) {
    slot = {
      id: slotDocId,
      itemId: params.activityId,
      date: params.date,
      confirmedSeats: 0,
      holds: [],
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    memoryExperienceSlots.set(slotDocId, slot);
  }

  // Filter holds: purge expired holds
  const validHolds: MemorySlotHold[] = [];
  let reusableExistingBookingId: string | null = null;
  let totalCommittedSeats = 0;

  for (const h of slot.holds) {
    const seats = Number(h.seats || 1);
    if (h.status === 'confirmed') {
      validHolds.push(h);
      totalCommittedSeats += seats;
    } else if (h.status === 'hold') {
      const expTime = new Date(h.holdExpiresAt || 0).getTime();
      const inFlightTime = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
      const isStillValid = expTime > now || inFlightTime > now;
      if (isStillValid) {
        validHolds.push(h);
        totalCommittedSeats += seats;

        // Idempotent duplicate request by exact same customer
        if (
          h.customerUserId === params.customerUserId &&
          seats === requestedSeats &&
          !reusableExistingBookingId
        ) {
          reusableExistingBookingId = h.bookingId;
        }
      }
    }
  }

  if (reusableExistingBookingId && memoryBookings.has(reusableExistingBookingId)) {
    console.log(`[Inventory Engine] Reusing existing unexpired hold '${reusableExistingBookingId}' for user '${params.customerUserId}'`);
    return memoryBookings.get(reusableExistingBookingId);
  }

  const mozbookCapacity = 12; // Authoritative default slot capacity limit
  const remainingSeats = Math.max(0, mozbookCapacity - totalCommittedSeats);

  if (requestedSeats > remainingSeats) {
    console.warn(`[Inventory Conflict] Experience '${params.activityId}' date '${params.date}': requested ${requestedSeats}, remaining ${remainingSeats}/${mozbookCapacity}`);
    throw new InventoryError(
      409,
      `Insufficient capacity: only ${remainingSeats} seat(s) remaining on ${params.date}. Cannot reserve ${requestedSeats} seats.`
    );
  }

  const newBooking = {
    id: bookingId,
    bookingRef,
    activityId: params.activityId,
    activityTitle: params.activityTitle,
    activityType: params.activityType,
    hostId: params.hostId || 'host_wild_ocean',
    date: params.date,
    time: params.time || '',
    totalGuests: requestedSeats,
    adults: params.adults || requestedSeats,
    children: params.children || 0,
    userId: params.customerUserId,
    customerName: params.customerName,
    customerEmail: params.customerEmail,
    customerPhone: params.customerPhone,
    totalMzn: Number(params.totalMzn),
    currency: 'MZN',
    pricingType: params.pricingType || 'per_person',
    travelGroupId: params.travelGroupId || null,
    status: 'pending',
    paymentStatus: 'unpaid',
    fulfillmentStatus: 'unfulfilled',
    isWeatherDependent: false,
    cancellationSnapshot: buildBookingCancellationSnapshot({
      tierId: 'flexible',
      startDate: params.date,
      startTime: params.time,
      isWeatherDependent: false,
      isNonRefundable: false
    }),
    holdExpiresAt: holdExpiresAtIso,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  const newHold: MemorySlotHold = {
    bookingId,
    customerUserId: params.customerUserId,
    seats: requestedSeats,
    status: 'hold',
    holdExpiresAt: holdExpiresAtIso,
    createdAt: nowIso
  };

  validHolds.push(newHold);
  slot.holds = validHolds;
  slot.version++;
  slot.updatedAt = nowIso;

  memoryBookings.set(bookingId, newBooking);
  console.log(`[Inventory Atomic Lock] In-Memory OCC reserved ${requestedSeats} seat(s) on '${params.activityId}' on ${params.date}. Remaining: ${remainingSeats - requestedSeats}/${mozbookCapacity}`);

  return newBooking;
}

export interface ReserveExperienceParams {
  activityId: string;
  activityTitle: string;
  activityType: 'activity' | 'trip' | 'transport' | 'dmc_package';
  hostId: string;
  date: string; // YYYY-MM-DD
  time?: string;
  totalGuests: number;
  adults?: number;
  children?: number;
  customerUserId: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  totalMzn: number;
  pricingType?: string;
  travelGroupId?: string;
  idempotencyKey?: string;
  pickupRequested?: boolean;
  pickupNotes?: string;
  includeSingleSupplement?: boolean;
  days?: number;
  status?: string;
  isHostSuspended?: boolean;
  isCustomerSuspended?: boolean;
  /** Optional schedule/date test-parity overrides for reserveExperienceInventoryInMemory; Firestore path reads authoritative doc. */
  scheduleType?: string;
  specificDates?: string[];
  departureDates?: string[];
  blockedDates?: string[];
  now?: Date;
  referenceTodayIso?: string;
}

export interface ReserveStayParams {
  listingId: string;
  listingTitle: string;
  hostId: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  nights: number;
  adults: number;
  children: number;
  totalGuests: number;
  customerUserId: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  totalAmount: number;
  accommodationId?: string;
  travelGroupId?: string;
  idempotencyKey?: string;
  status?: string;
  isHostSuspended?: boolean;
  isCustomerSuspended?: boolean;
  /** Test-only minimum stay override for reserveStayInventoryInMemory; Firestore reservations always read listing.minNights. */
  minNights?: number | null;
  /** Test-only availability window overrides for reserveStayInventoryInMemory; Firestore reservations always read listing fields. */
  availableFrom?: string | null;
  availableTo?: string | null;
  hasConfiguredBookingWindow?: boolean | null;
}

/**
 * Authoritatively reserves seats on an Experience (Activity/Tour) with atomic Firestore transaction concurrency protection.
 * Prevents concurrent travelers from overselling the final seat.
 */
export async function reserveExperienceInventory(params: ReserveExperienceParams) {
  if (isShowcaseListingId(params.activityId)) {
    throw new InventoryError(
      400,
      `Showcase Property — Reservations Unavailable. Listing '${params.activityId}' is a demonstration property and cannot be reserved.`
    );
  }

  // Enforce customer suspension safeguard prior to taking any locks
  if (params.isCustomerSuspended || (params.customerUserId && memorySuspendedUsers.has(params.customerUserId))) {
    throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
  }

  // Enforce host suspension safeguard prior to taking any locks
  if (params.isHostSuspended || (params.hostId && memorySuspendedHosts.has(params.hostId))) {
    throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
  }

  // Enforce global Africa/Maputo booking date validity before taking any slot locks
  const preDateCheck = validateExperienceBookingDate({
    date: params.date,
    offeringType: params.activityType,
    now: params.now,
    referenceTodayIso: params.referenceTodayIso,
  });
  if (!preDateCheck.valid) {
    throw new InventoryError(400, preDateCheck.error || 'Invalid experience booking date.');
  }

  const now = params.now ? params.now.getTime() : Date.now();
  const nowIso = new Date(now).toISOString();
  const holdExpiresAtIso = new Date(now + HOLD_DURATION_MS).toISOString();
  const normalizedDate = preDateCheck.normalizedDate;
  const slotDocId = `${params.activityId}_${normalizedDate}`;
  const requestedSeats = Number(params.totalGuests ?? 1);
  // Price follows adults and children while capacity follows seats, so the two must agree.
  const childrenCount = Number(params.children ?? 0);
  const adultsCount = Number(params.adults ?? requestedSeats - childrenCount);
  if (
    ![requestedSeats, adultsCount, childrenCount].every((n) => Number.isInteger(n) && n >= 0) ||
    requestedSeats < 1 ||
    adultsCount + childrenCount !== requestedSeats
  ) {
    throw new InventoryError(400, 'The number of adults and children must add up to the number of guests.');
  }
  const bookingId = `bk_exp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const bookingRef = 'MB-EXP-' + Math.floor(100000 + Math.random() * 900000);

  // Attempt privileged Firestore Admin transaction first
  try {
    const adminDb = getPrivilegedFirestore();
    const actRef = adminDb.collection('activities_trips').doc(params.activityId);
    const slotRef = adminDb.collection('inventory_experience_slots').doc(slotDocId);

    // 1. One-time seed of the inventory slot document if it does not exist yet
    const slotSnapBefore = await slotRef.get();
    if (!slotSnapBefore.exists) {
      const actDocSnap = await actRef.get();
      if (!actDocSnap.exists) {
        throw new InventoryError(404, `Experience '${params.activityId}' not found.`);
      }

      const bookingsSnap = await adminDb
        .collection('activity_bookings')
        .where('activityId', '==', params.activityId)
        .where('date', '==', normalizedDate)
        .get();

      let initialConfirmedSeats = 0;
      const initialHolds: any[] = [];

      bookingsSnap.forEach((docSnap) => {
        const b = docSnap.data();
        if (b.status === 'cancelled') return;
        if (params.time && b.time && b.time !== params.time) return;

        const seats = Number(b.totalGuests || 1);
        if (b.status === 'confirmed' || b.status === 'completed') {
          initialConfirmedSeats += seats;
          initialHolds.push({
            bookingId: docSnap.id,
            customerUserId: b.userId || '',
            seats,
            status: 'confirmed',
            holdExpiresAt: nowIso,
            createdAt: b.createdAt || nowIso
          });
        } else if (b.status === 'pending' && b.paymentStatus !== 'failed') {
          const expiresAt = b.holdExpiresAt ? new Date(b.holdExpiresAt).getTime() : new Date(b.createdAt || 0).getTime() + HOLD_DURATION_MS;
          if (expiresAt > now) {
            initialHolds.push({
              bookingId: docSnap.id,
              customerUserId: b.userId || '',
              seats,
              status: 'hold',
              holdExpiresAt: new Date(expiresAt).toISOString(),
              createdAt: b.createdAt || nowIso
            });
          }
        }
      });

      await slotRef.set({
        activityId: params.activityId,
        date: normalizedDate,
        confirmedSeats: initialConfirmedSeats,
        holds: initialHolds,
        createdAt: nowIso,
        updatedAt: nowIso
      }, { merge: true });
    }

    const bDocRef = adminDb.collection('activity_bookings').doc(bookingId);

    // 2. ATOMIC FIRESTORE TRANSACTION — Guarantees zero overselling of final seat
    const transactionResult = await adminDb.runTransaction(async (transaction) => {
      const actSnap = await transaction.get(actRef);
      if (!actSnap.exists) {
        throw new InventoryError(404, `Experience '${params.activityId}' not found.`);
      }
      const act = actSnap.data()!;

      // Enforce experience publication status
      if (act.status && act.status !== 'published') {
        throw new InventoryError(400, `Booking unavailable: Experience '${params.activityId}' is not published (status: ${act.status}).`);
      }

      // Enforce both customer and host suspension checks authoritatively
      await assertCustomerNotSuspended(params.customerUserId, adminDb, transaction);
      const hostId = act.hostId || params.hostId;
      await assertHostNotSuspended(hostId, adminDb, transaction);

      // Authoritative Africa/Maputo date, blockedDates, specificDates, and DMC departureDates validation
      const actDateCheck = validateExperienceBookingDate({
        date: preDateCheck.normalizedDate,
        offeringType: act.type || params.activityType,
        scheduleType: act.scheduleType,
        specificDates: act.specificDates,
        departureDates: act.departureDates,
        blockedDates: act.blockedDates,
        now: params.now,
        referenceTodayIso: params.referenceTodayIso,
      });
      if (!actDateCheck.valid) {
        throw new InventoryError(400, actDateCheck.error || 'Invalid experience booking date.');
      }

      const totalPhysicalCapacity = Number(act.totalCapacity || act.maxGuests || 10);
      const mozbookCapacity = Number(
        act.mozbookAllocatedCapacity ? Math.min(totalPhysicalCapacity, act.mozbookAllocatedCapacity) : totalPhysicalCapacity
      );

      const slotSnap = await transaction.get(slotRef);
      const slotData = slotSnap.exists ? slotSnap.data()! : { confirmedSeats: 0, holds: [] };
      const rawHolds = Array.isArray(slotData.holds) ? slotData.holds : [];

      // Filter holds: purge expired holds
      const validHolds: any[] = [];
      let reusableExistingBookingId: string | null = null;
      let totalCommittedSeats = 0;

      for (const h of rawHolds) {
        const seats = Number(h.seats || 1);
        if (h.status === 'confirmed') {
          validHolds.push(h);
          totalCommittedSeats += seats;
        } else if (h.status === 'hold') {
          const expTime = new Date(h.holdExpiresAt || 0).getTime();
          const inFlightTime = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
          const isStillValid = expTime > now || inFlightTime > now;
          if (isStillValid) {
            validHolds.push(h);
            totalCommittedSeats += seats;

            // Check idempotent duplicate request from exact same customer
            if (
              h.customerUserId === params.customerUserId &&
              seats === requestedSeats &&
              !reusableExistingBookingId
            ) {
              reusableExistingBookingId = h.bookingId;
            }
          }
        }
      }

      if (reusableExistingBookingId) {
        return { reusableBookingId: reusableExistingBookingId };
      }

      const remainingSeats = Math.max(0, mozbookCapacity - totalCommittedSeats);

      if (requestedSeats > remainingSeats) {
        console.warn(`[Inventory Conflict] Experience '${params.activityId}' date '${normalizedDate}': requested ${requestedSeats}, remaining ${remainingSeats}/${mozbookCapacity}`);
        throw new InventoryError(
          409,
          `Insufficient capacity: only ${remainingSeats} seat(s) remaining on ${normalizedDate}. Cannot reserve ${requestedSeats} seats.`
        );
      }

      // Authoritative pricing calculation strictly from trusted database activity/transport/package record
      const actPricingType = act.pricingType || 'per_person';

      const expBreakdown = calculateCustomerExperiencePriceBreakdown({
        offering: {
          ...act,
          pricingType: actPricingType,
        },
        adults: adultsCount,
        children: childrenCount,
        totalGuests: requestedSeats,
        pickupRequested: params.pickupRequested,
        includeSingleSupplement: params.includeSingleSupplement,
        days: params.days,
      });

      const authoritativeTotalMzn = expBreakdown.totalPayable;

      const newBooking = {
        id: bookingId,
        bookingRef,
        activityId: params.activityId,
        activityTitle: params.activityTitle,
        activityType: act.type || params.activityType,
        hostId: act.hostId || params.hostId || 'unknown_host',
        date: preDateCheck.normalizedDate,
        time: params.time || '',
        totalGuests: requestedSeats,
        adults: adultsCount,
        children: childrenCount,
        userId: params.customerUserId,
        customerName: params.customerName,
        customerEmail: params.customerEmail,
        customerPhone: params.customerPhone,
        baseRateTotal: expBreakdown.baseTotal,
        pickupFee: expBreakdown.pickupFee,
        singleSupplementFee: expBreakdown.singleSupplementFee,
        partnerServiceFee: expBreakdown.partnerServiceFee,
        ...(expBreakdown.partnerServiceFee > 0 && expBreakdown.partnerServiceFeeBasis
          ? { partnerServiceFeeBasis: expBreakdown.partnerServiceFeeBasis }
          : {}),
        totalMzn: authoritativeTotalMzn,
        currency: 'MZN',
        pricingType: actPricingType,
        pickupRequested: Boolean(params.pickupRequested),
        pickupNotes: params.pickupNotes || '',
        travelGroupId: params.travelGroupId || null,
        status: 'pending',
        paymentStatus: 'unpaid',
        fulfillmentStatus: 'unfulfilled',
        isWeatherDependent: Boolean(act.isWeatherDependent),
        weatherStatus: act.isWeatherDependent ? 'normal' : undefined,
        cancellationSnapshot: buildBookingCancellationSnapshot({
          tierId: act.cancellationTier || (act.isWeatherDependent ? 'weather_dependent' : 'flexible'),
          startDate: normalizedDate,
          startTime: params.time,
          isWeatherDependent: Boolean(act.isWeatherDependent),
          isNonRefundable: Boolean(act.isNonRefundable)
        }),
        holdExpiresAt: holdExpiresAtIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdAtServer: AdminFieldValue.serverTimestamp()
      };

      const newHold = {
        bookingId,
        customerUserId: params.customerUserId,
        seats: requestedSeats,
        status: 'hold',
        holdExpiresAt: holdExpiresAtIso,
        createdAt: nowIso
      };

      validHolds.push(newHold);

      transaction.set(bDocRef, newBooking);
      transaction.set(slotRef, {
        activityId: params.activityId,
        date: normalizedDate,
        confirmedSeats: slotData.confirmedSeats || 0,
        holds: validHolds,
        updatedAt: nowIso
      }, { merge: true });

      console.log(`[Inventory Atomic Lock] Reserved ${requestedSeats} seat(s) on '${params.activityId}' on ${normalizedDate}. Remaining: ${remainingSeats - requestedSeats}/${mozbookCapacity}`);

      return { booking: newBooking };
    });

    if (transactionResult.reusableBookingId) {
      const existingSnap = await adminDb.collection('activity_bookings').doc(transactionResult.reusableBookingId).get();
      if (existingSnap.exists) {
        console.log(`[Inventory] Reusing existing unexpired hold '${transactionResult.reusableBookingId}' for user '${params.customerUserId}'`);
        return { id: existingSnap.id, ...existingSnap.data() };
      }
    }

    return transactionResult.booking;
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      console.error(`[Inventory Error] Firestore Admin PERMISSION_DENIED: persistent reservation failed for experience '${params.activityId}'.`);
      throw new InventoryError(
        500,
        `Persistent reservation failed: Firestore database access denied (PERMISSION_DENIED). Booking could not be saved.`
      );
    }
    throw err;
  }
}

/**
 * Server-authoritative in-memory OCC atomic reservation engine for stays.
 */
export function reserveStayInventoryInMemory(
  params: ReserveStayParams,
  nightsList: string[],
  bookingId: string,
  bookingRef: string,
  now: number,
  nowIso: string,
  holdExpiresAtIso: string
) {
  if (isShowcaseListingId(params.listingId)) {
    throw new InventoryError(
      400,
      `Showcase Property — Reservations Unavailable. Listing '${params.listingId}' is a demonstration property and cannot be reserved.`
    );
  }

  if (params.isCustomerSuspended || (params.customerUserId && memorySuspendedUsers.has(params.customerUserId))) {
    throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
  }

  if (params.isHostSuspended || (params.hostId && memorySuspendedHosts.has(params.hostId))) {
    throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
  }

  if (params.status && params.status !== 'published') {
    throw new InventoryError(400, `Booking unavailable: Property '${params.listingId}' is not published (status: ${params.status}).`);
  }

  if (nightsList.length === 0) {
    throw new InventoryError(400, 'Stay must be for at least one night.');
  }

  const dateValidation = validateBookingDateRange({
    checkInDate: params.startDate,
    checkOutDate: params.endDate,
    minNights: params.minNights,
    availableFrom: params.availableFrom,
    availableTo: params.availableTo,
    hasConfiguredBookingWindow: params.hasConfiguredBookingWindow,
  });
  if (!dateValidation.valid) {
    throw new InventoryError(400, dateValidation.error || 'Invalid stay booking dates.');
  }

  const configuredMinNights = getConfiguredMinNights(params.minNights);
  if (configuredMinNights !== null && nightsList.length < configuredMinNights) {
    throw new InventoryError(
      400,
      `Minimum stay requirement not met: This property requires at least ${configuredMinNights} ${configuredMinNights === 1 ? 'night' : 'nights'} (selected ${nightsList.length} ${nightsList.length === 1 ? 'night' : 'nights'}).`
    );
  }

  const mozbookUnits = 5; // Authoritative default stay unit allocation limit
  let reusableExistingBookingId: string | null = null;

  // Check each night slot
  for (const nightStr of nightsList) {
    const slotDocId = `${params.listingId}_${nightStr}`;
    let slot = memoryStaySlots.get(slotDocId);
    if (!slot) {
      slot = {
        id: slotDocId,
        itemId: params.listingId,
        date: nightStr,
        confirmedUnits: 0,
        holds: [],
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      memoryStaySlots.set(slotDocId, slot);
    }

    let committedUnits = 0;
    const validHolds: MemorySlotHold[] = [];

    for (const h of slot.holds) {
      const units = Number(h.units || 1);
      if (h.status === 'confirmed') {
        validHolds.push(h);
        committedUnits += units;
      } else if (h.status === 'hold') {
        const expTime = new Date(h.holdExpiresAt || 0).getTime();
        const inFlightTime = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
        const isStillValid = expTime > now || inFlightTime > now;
        if (isStillValid) {
          validHolds.push(h);
          committedUnits += units;

          if (h.customerUserId === params.customerUserId && !reusableExistingBookingId) {
            reusableExistingBookingId = h.bookingId;
          }
        }
      }
    }

    if (committedUnits >= mozbookUnits) {
      console.warn(`[Inventory Conflict] Property '${params.listingId}' on ${nightStr}: ${committedUnits}/${mozbookUnits} units committed`);
      throw new InventoryError(
        409,
        `No units available for ${params.startDate} to ${params.endDate}. Date ${nightStr} is fully booked (${committedUnits}/${mozbookUnits} allocated units reserved).`
      );
    }
  }

  if (reusableExistingBookingId && memoryBookings.has(reusableExistingBookingId)) {
    console.log(`[Inventory Engine] Reusing existing unexpired stay hold '${reusableExistingBookingId}' for user '${params.customerUserId}'`);
    return memoryBookings.get(reusableExistingBookingId);
  }

  const newBooking = {
    id: bookingId,
    bookingRef,
    listingId: params.listingId,
    listingTitle: params.listingTitle,
    hostId: params.hostId || 'unknown_host',
    startDate: params.startDate,
    endDate: params.endDate,
    checkInDate: params.startDate,
    checkOutDate: params.endDate,
    nights: params.nights,
    adults: params.adults,
    children: params.children,
    totalGuests: params.totalGuests,
    userId: params.customerUserId,
    customerName: params.customerName,
    customerEmail: params.customerEmail,
    customerPhone: params.customerPhone,
    totalAmount: Number(params.totalAmount),
    currency: 'MZN',
    accommodationId: params.accommodationId || null,
    travelGroupId: params.travelGroupId || null,
    status: 'pending',
    paymentStatus: 'unpaid',
    fulfillmentStatus: 'unfulfilled',
    cancellationSnapshot: buildBookingCancellationSnapshot({
      tierId: 'flexible',
      startDate: params.startDate,
      startTime: '14:00',
      isWeatherDependent: false,
      isNonRefundable: false
    }),
    holdExpiresAt: holdExpiresAtIso,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  const newHold: MemorySlotHold = {
    bookingId,
    customerUserId: params.customerUserId,
    units: 1,
    status: 'hold',
    holdExpiresAt: holdExpiresAtIso,
    createdAt: nowIso
  };

  // Add hold to each night slot
  for (const nightStr of nightsList) {
    const slotDocId = `${params.listingId}_${nightStr}`;
    const slot = memoryStaySlots.get(slotDocId)!;
    slot.holds.push(newHold);
    slot.version++;
    slot.updatedAt = nowIso;
  }

  memoryBookings.set(bookingId, newBooking);
  console.log(`[Inventory Atomic Lock] In-Memory OCC reserved stay unit on '${params.listingId}' across ${nightsList.length} night(s).`);

  return newBooking;
}

/**
 * Slot holds created before room types were tracked have no `accommodationId`.
 * Look it up from the booking so existing reservations count against the right room type.
 * Must run in the read phase of the transaction.
 */
async function attachRoomTypesToLegacyHolds(
  transaction: any,
  adminDb: any,
  holds: any[],
  cache: Map<string, string | null>
): Promise<any[]> {
  const result: any[] = [];
  for (const h of holds) {
    if (h.accommodationId !== undefined || !h.bookingId) {
      result.push(h);
      continue;
    }
    if (!cache.has(h.bookingId)) {
      const snap = await transaction.get(adminDb.collection('bookings').doc(h.bookingId));
      cache.set(h.bookingId, (snap.exists && snap.data()?.accommodationId) || null);
    }
    result.push({ ...h, accommodationId: cache.get(h.bookingId) ?? null });
  }
  return result;
}

/**
 * Authoritatively reserves accommodation units across dates with atomic Firestore transaction protection.
 */
export async function reserveStayInventory(params: ReserveStayParams) {
  if (isShowcaseListingId(params.listingId)) {
    throw new InventoryError(
      400,
      `Showcase Property — Reservations Unavailable. Listing '${params.listingId}' is a demonstration property and cannot be reserved.`
    );
  }

  // Enforce customer suspension safeguard prior to taking any locks
  if (params.isCustomerSuspended || (params.customerUserId && memorySuspendedUsers.has(params.customerUserId))) {
    throw new InventoryError(403, 'Booking unavailable: Customer account is currently suspended.');
  }

  // Enforce host suspension safeguard prior to taking any locks
  if (params.isHostSuspended || (params.hostId && memorySuspendedHosts.has(params.hostId))) {
    throw new InventoryError(403, 'Booking unavailable: Host account is currently suspended for safety or compliance.');
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const holdExpiresAtIso = new Date(now + HOLD_DURATION_MS).toISOString();

  // Compute all night dates in UTC
  const nightsList: string[] = [];
  const startMs = parseIsoDateToUtcMs(params.startDate);
  const endMs = parseIsoDateToUtcMs(params.endDate);
  if (startMs !== null && endMs !== null && endMs > startMs) {
    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    for (let ms = startMs; ms < endMs; ms += MS_PER_DAY) {
      nightsList.push(new Date(ms).toISOString().split('T')[0]);
    }
  }

  const preDateValidation = validateBookingDateRange({
    checkInDate: params.startDate,
    checkOutDate: params.endDate,
    minNights: null,
  });
  if (!preDateValidation.valid) {
    throw new InventoryError(400, preDateValidation.error || 'Invalid stay booking dates.');
  }

  if (nightsList.length === 0) {
    throw new InventoryError(400, 'Stay must be for at least one night.');
  }

  const bookingId = `bk_stay_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const bookingRef = 'MB-STAY-' + Math.floor(100000 + Math.random() * 900000);

  // Attempt privileged Firestore Admin transaction first
  try {
    const adminDb = getPrivilegedFirestore();
    const listingRef = adminDb.collection('listings').doc(params.listingId);

    // 1. One-time seed for each night slot if missing
    let bookingsSnap: any = null;
    for (const nightStr of nightsList) {
      const slotDocId = `${params.listingId}_${nightStr}`;
      const slotRef = adminDb.collection('inventory_stay_slots').doc(slotDocId);
      const snap = await slotRef.get();
      if (!snap.exists) {
        // One query serves every missing night; running it per night multiplied the reads by the stay length.
        bookingsSnap ??= await adminDb
          .collection('bookings')
          .where('listingId', '==', params.listingId)
          .get();

        let initialConfirmedUnits = 0;
        const initialHolds: any[] = [];

        bookingsSnap.forEach((docSnap: any) => {
          const b = docSnap.data();
          if (b.status === 'cancelled') return;
          const bCheckIn = b.checkInDate || b.startDate;
          const bCheckOut = b.checkOutDate || b.endDate;
          if (!bCheckIn || !bCheckOut) return;
          if (nightStr >= bCheckIn && nightStr < bCheckOut) {
            if (b.status === 'confirmed' || b.status === 'completed') {
              initialConfirmedUnits += 1;
              initialHolds.push({
                bookingId: docSnap.id,
                customerUserId: b.userId || '',
                accommodationId: b.accommodationId || null,
                units: 1,
                status: 'confirmed',
                holdExpiresAt: nowIso,
                createdAt: b.createdAt || nowIso
              });
            } else if (b.status === 'pending' && b.paymentStatus !== 'failed') {
              const expTime = b.holdExpiresAt ? new Date(b.holdExpiresAt).getTime() : new Date(b.createdAt || 0).getTime() + HOLD_DURATION_MS;
              if (expTime > now) {
                initialHolds.push({
                  bookingId: docSnap.id,
                  customerUserId: b.userId || '',
                  accommodationId: b.accommodationId || null,
                  startDate: bCheckIn,
                  endDate: bCheckOut,
                  units: 1,
                  status: 'hold',
                  holdExpiresAt: new Date(expTime).toISOString(),
                  createdAt: b.createdAt || nowIso
                });
              }
            }
          }
        });

        await slotRef.set({
          listingId: params.listingId,
          date: nightStr,
          confirmedUnits: initialConfirmedUnits,
          holds: initialHolds,
          createdAt: nowIso,
          updatedAt: nowIso
        }, { merge: true });
      }
    }

    const bDocRef = adminDb.collection('bookings').doc(bookingId);

    // 2. ATOMIC FIRESTORE TRANSACTION — Verifies all nights concurrently
    const transactionResult = await adminDb.runTransaction(async (transaction) => {
      const listingSnap = await transaction.get(listingRef);
      if (!listingSnap.exists) {
        throw new InventoryError(404, `Property '${params.listingId}' not found.`);
      }

      const listing = listingSnap.data()!;

      // Enforce property publication status
      if (listing.status && listing.status !== 'published') {
        throw new InventoryError(400, `Booking unavailable: Property '${params.listingId}' is not published (status: ${listing.status}).`);
      }

      // Enforce authoritative Africa/Maputo date validity, configured availability window, and host-configured minimum stay duration
      const stayValidation = validateBookingDateRange({
        checkInDate: params.startDate,
        checkOutDate: params.endDate,
        minNights: listing.minNights,
        availableFrom: listing.availableFrom,
        availableTo: listing.availableTo,
        hasConfiguredBookingWindow: listing.hasConfiguredBookingWindow,
      });
      if (!stayValidation.valid) {
        throw new InventoryError(400, stayValidation.error || 'Booking date validation failed.');
      }

      // Enforce both customer and host suspension checks authoritatively
      await assertCustomerNotSuspended(params.customerUserId, adminDb, transaction);
      const hostId = listing.hostId || params.hostId;
      await assertHostNotSuspended(hostId, adminDb, transaction);

      // Blocked dates check
      if (listing.blockedDates && Array.isArray(listing.blockedDates)) {
        for (const nightStr of nightsList) {
          if (listing.blockedDates.includes(nightStr)) {
            throw new InventoryError(400, `Date ${nightStr} is blocked by the host and unavailable for check-in.`);
          }
        }
      }

      const mozbookUnits = resolveMozbookStayUnits(listing);
      const requestedAccommodationId = params.accommodationId || null;
      const accommodationUnits = resolveAccommodationUnits(listing, requestedAccommodationId);
      const roomTypeCache = new Map<string, string | null>();

      // Read and validate all night slots
      const nightSlotsToUpdate: { ref: any; validHolds: any[]; confirmedUnits: number; date: string }[] = [];
      const activeHoldsByNight: { ref: any; validHolds: any[]; confirmedUnits: number; date: string }[] = [];

      for (const nightStr of nightsList) {
        const slotRef = adminDb.collection('inventory_stay_slots').doc(`${params.listingId}_${nightStr}`);
        const slotSnap = await transaction.get(slotRef);
        const slotData = slotSnap.exists ? slotSnap.data()! : { confirmedUnits: 0, holds: [] };
        const rawHolds = Array.isArray(slotData.holds) ? slotData.holds : [];

        const activeHolds = rawHolds.filter((h: any) => {
          if (h.status === 'confirmed') return true;
          if (h.status !== 'hold') return false;
          const expTime = new Date(h.holdExpiresAt || 0).getTime();
          const inFlightTime = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
          return expTime > now || inFlightTime > now;
        });

        activeHoldsByNight.push({
          ref: slotRef,
          validHolds: await attachRoomTypesToLegacyHolds(transaction, adminDb, activeHolds, roomTypeCache),
          confirmedUnits: slotData.confirmedUnits || 0,
          date: nightStr
        });
      }

      // A guest retrying the same stay gets their existing hold back. This must run before the capacity
      // check, otherwise their own hold would make a one-unit property look sold out to them.
      const ownHold = activeHoldsByNight[0]?.validHolds.find(
        (h: any) =>
          h.status === 'hold' &&
          h.customerUserId === params.customerUserId &&
          (h.accommodationId || null) === requestedAccommodationId &&
          (!h.startDate || h.startDate === params.startDate) &&
          (!h.endDate || h.endDate === params.endDate) &&
          activeHoldsByNight.every((n) => n.validHolds.some((x: any) => x.bookingId === h.bookingId))
      );
      if (ownHold) {
        return { reusableBookingId: ownHold.bookingId as string };
      }

      for (const night of activeHoldsByNight) {
        const committedUnits = night.validHolds.reduce((sum: number, h: any) => sum + Number(h.units || 1), 0);
        if (committedUnits >= mozbookUnits) {
          console.warn(`[Inventory Conflict] Property '${params.listingId}' on ${night.date}: ${committedUnits}/${mozbookUnits} units committed`);
          throw new InventoryError(
            409,
            `No units available for ${params.startDate} to ${params.endDate}. Date ${night.date} is fully booked (${committedUnits}/${mozbookUnits} allocated units reserved).`
          );
        }

        if (requestedAccommodationId && accommodationUnits !== null) {
          const committedOfType = countUnitsForAccommodation(night.validHolds, requestedAccommodationId);
          if (committedOfType >= accommodationUnits) {
            console.warn(`[Inventory Conflict] Property '${params.listingId}' room type '${requestedAccommodationId}' on ${night.date}: ${committedOfType}/${accommodationUnits} units committed`);
            throw new InventoryError(
              409,
              `This room type is fully booked on ${night.date}. Please choose another room type or different dates.`
            );
          }
        }

        nightSlotsToUpdate.push(night);
      }

      // Authoritative pricing calculation strictly from trusted database listing/unit record
      const stayNights = nightsList.length;
      const { effectiveNightlyRate, stayBreakdown, selectedAccommodation } = resolveAuthoritativeStayPricing({
        listing,
        nights: stayNights,
        adults: params.adults,
        children: params.children,
        accommodationId: params.accommodationId,
      });
      const cleaningFee = stayBreakdown.cleaningFee;
      const serviceFee = stayBreakdown.serviceFee;
      const bedAndBreakfastPerNight = stayBreakdown.bedAndBreakfastPerNight;
      const bedAndBreakfastGuestBasis = stayBreakdown.bedAndBreakfastGuestBasis;
      const bedAndBreakfastEligibleGuests = stayBreakdown.bedAndBreakfastEligibleGuests;
      const bedAndBreakfastFee = stayBreakdown.bedAndBreakfastFee;
      const authoritativeTotalAmount = stayBreakdown.totalPayable;

      const newBooking = {
        id: bookingId,
        bookingRef,
        listingId: params.listingId,
        listingTitle: params.listingTitle,
        hostId: listing.hostId || params.hostId || 'unknown_host',
        startDate: params.startDate,
        endDate: params.endDate,
        checkInDate: params.startDate,
        checkOutDate: params.endDate,
        nights: stayNights,
        nightlyRate: stayBreakdown.nightlyRate,
        adults: params.adults,
        children: params.children,
        totalGuests: params.totalGuests,
        userId: params.customerUserId,
        customerName: params.customerName,
        customerEmail: params.customerEmail,
        customerPhone: params.customerPhone,
        cleaningFee,
        serviceFee,
        bedAndBreakfastPerNight,
        bedAndBreakfastGuestBasis,
        bedAndBreakfastEligibleGuests,
        bedAndBreakfastFee,
        totalAmount: authoritativeTotalAmount,
        currency: 'MZN',
        accommodationId: selectedAccommodation?.id || params.accommodationId || null,
        ...(selectedAccommodation?.name ? { accommodationName: selectedAccommodation.name } : {}),
        travelGroupId: params.travelGroupId || null,
        status: 'pending',
        paymentStatus: 'unpaid',
        fulfillmentStatus: 'unfulfilled',
        cancellationSnapshot: buildBookingCancellationSnapshot({
          tierId: listing.cancellationTier || 'flexible',
          startDate: params.startDate,
          startTime: '14:00',
          isWeatherDependent: false,
          isNonRefundable: Boolean(listing.isNonRefundable)
        }),
        holdExpiresAt: holdExpiresAtIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdAtServer: AdminFieldValue.serverTimestamp()
      };

      const newHold = {
        bookingId,
        customerUserId: params.customerUserId,
        accommodationId: newBooking.accommodationId,
        startDate: params.startDate,
        endDate: params.endDate,
        units: 1,
        status: 'hold',
        holdExpiresAt: holdExpiresAtIso,
        createdAt: nowIso
      };

      transaction.set(bDocRef, newBooking);

      for (const slot of nightSlotsToUpdate) {
        slot.validHolds.push(newHold);
        transaction.set(slot.ref, {
          listingId: params.listingId,
          date: slot.date,
          confirmedUnits: slot.confirmedUnits,
          holds: slot.validHolds,
          updatedAt: nowIso
        }, { merge: true });
      }

      console.log(`[Inventory Atomic Lock] Reserved stay unit on '${params.listingId}' across ${nightsList.length} night(s).`);

      return { booking: newBooking };
    });

    if (transactionResult.reusableBookingId) {
      const existingSnap = await adminDb.collection('bookings').doc(transactionResult.reusableBookingId).get();
      if (existingSnap.exists) {
        console.log(`[Inventory] Reusing existing unexpired stay hold '${transactionResult.reusableBookingId}' for user '${params.customerUserId}'`);
        return { id: existingSnap.id, ...existingSnap.data() };
      }
    }

    return transactionResult.booking;
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      console.error(`[Inventory Error] Firestore Admin PERMISSION_DENIED: persistent reservation failed for stay '${params.listingId}'.`);
      throw new InventoryError(
        500,
        `Persistent reservation failed: Firestore database access denied (PERMISSION_DENIED). Stay booking could not be saved.`
      );
    }
    throw err;
  }
}

/**
 * Transitions an inventory slot hold to confirmed upon successful payment settlement.
 * Idempotent & atomic across both in-memory and Firestore slot ledgers.
 */
export async function confirmInventorySlotReservation(
  bookingId: string,
  category: 'stay' | 'activity' | 'trip'
) {
  const nowIso = new Date().toISOString();

  // Update in-memory stores idempotently if booking or slots are managed in-memory
  if (memoryBookings.has(bookingId)) {
    const b = memoryBookings.get(bookingId);
    b.status = 'confirmed';
    b.paymentStatus = 'paid';
    b.paymentInFlightUntil = null;
    b.updatedAt = nowIso;
  }

  if (category === 'stay') {
    for (const slot of memoryStaySlots.values()) {
      for (const h of slot.holds) {
        if (h.bookingId === bookingId && h.status !== 'confirmed') {
          h.status = 'confirmed';
          h.paymentInFlight = false;
          h.confirmedAt = nowIso;
          slot.confirmedUnits = (slot.confirmedUnits || 0) + Number(h.units || 1);
          slot.updatedAt = nowIso;
        }
      }
    }
  } else {
    for (const slot of memoryExperienceSlots.values()) {
      for (const h of slot.holds) {
        if (h.bookingId === bookingId && h.status !== 'confirmed') {
          h.status = 'confirmed';
          h.paymentInFlight = false;
          h.confirmedAt = nowIso;
          slot.confirmedSeats = (slot.confirmedSeats || 0) + Number(h.seats || 1);
          slot.updatedAt = nowIso;
        }
      }
    }
  }

  try {
    const adminDb = getPrivilegedFirestore();
    const bookingColl = category === 'stay' ? 'bookings' : 'activity_bookings';
    const bRef = adminDb.collection(bookingColl).doc(bookingId);

    await adminDb.runTransaction(async (transaction) => {
      const bSnap = await transaction.get(bRef);
      if (!bSnap.exists) return;
      const b = bSnap.data()!;

      if (category === 'stay') {
        const nightsRange = getUtcDateRangeList(
          b.checkInDate || b.startDate,
          b.checkOutDate || b.endDate
        );

        const slotReads: Array<{ ref: any; snap: any }> = [];
        for (const nightStr of nightsRange) {
          const slotRef = adminDb.collection('inventory_stay_slots').doc(`${b.listingId}_${nightStr}`);
          const slotSnap = await transaction.get(slotRef);
          slotReads.push({ ref: slotRef, snap: slotSnap });
        }

        for (const { ref: slotRef, snap: slotSnap } of slotReads) {
          if (!slotSnap.exists) continue;
          const data = slotSnap.data()!;
          const rawHolds = Array.isArray(data.holds) ? data.holds : [];
          let newlyConfirmedUnits = 0;
          let foundHold = false;

          const holds = rawHolds.map((h: any) => {
            if (h.bookingId === bookingId) {
              foundHold = true;
              if (h.status !== 'confirmed') {
                newlyConfirmedUnits += Number(h.units || 1);
                return { ...h, status: 'confirmed', paymentInFlight: false, confirmedAt: nowIso };
              }
            }
            return h;
          });

          if (foundHold && newlyConfirmedUnits > 0) {
            const confirmedFromHolds = holds
              .filter((h: any) => h.status === 'confirmed')
              .reduce((sum: number, h: any) => sum + Number(h.units || 1), 0);
            transaction.update(slotRef, {
              holds,
              confirmedUnits: Math.max(confirmedFromHolds, (data.confirmedUnits || 0) + newlyConfirmedUnits),
              updatedAt: nowIso
            });
          }
        }
      } else {
        const slotRef = adminDb.collection('inventory_experience_slots').doc(`${b.activityId}_${b.date}`);
        const slotSnap = await transaction.get(slotRef);
        if (slotSnap.exists) {
          const data = slotSnap.data()!;
          const rawHolds = Array.isArray(data.holds) ? data.holds : [];
          let newlyConfirmedSeats = 0;
          let foundHold = false;

          const holds = rawHolds.map((h: any) => {
            if (h.bookingId === bookingId) {
              foundHold = true;
              if (h.status !== 'confirmed') {
                newlyConfirmedSeats += Number(h.seats || b.totalGuests || 1);
                return { ...h, status: 'confirmed', paymentInFlight: false, confirmedAt: nowIso };
              }
            }
            return h;
          });

          if (foundHold && newlyConfirmedSeats > 0) {
            const confirmedFromHolds = holds
              .filter((h: any) => h.status === 'confirmed')
              .reduce((sum: number, h: any) => sum + Number(h.seats || 1), 0);
            transaction.update(slotRef, {
              holds,
              confirmedSeats: Math.max(confirmedFromHolds, (data.confirmedSeats || 0) + newlyConfirmedSeats),
              updatedAt: nowIso
            });
          }
        }
      }

      if (b.paymentInFlightUntil) {
        transaction.update(bRef, {
          paymentInFlightUntil: null,
          updatedAt: nowIso
        });
      }
    });
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      console.warn(`[Inventory] confirmInventorySlotReservation operating on authoritative in-memory store (Admin IAM restricted).`);
      return;
    }
    console.warn('[Inventory] confirmInventorySlotReservation error:', err.message);
  }
}

/**
 * Safely marks inventory hold as having an active payment in-flight,
 * preventing expired hold releases while customer completes PaySuite checkout (Prompt 28C - Part 4).
 */
export async function markPaymentInFlight(
  bookingId: string,
  category: 'stay' | 'activity' | 'trip'
) {
  const now = Date.now();
  const inFlightExpiresAtIso = new Date(now + 20 * 60 * 1000).toISOString(); // 20-minute in-flight payment grace period

  if (memoryBookings.has(bookingId)) {
    const b = memoryBookings.get(bookingId);
    b.paymentInFlightUntil = inFlightExpiresAtIso;
    b.holdExpiresAt = inFlightExpiresAtIso;
  }

  // Update in-memory stores
  if (category === 'stay') {
    for (const slot of memoryStaySlots.values()) {
      for (const h of slot.holds) {
        if (h.bookingId === bookingId) {
          h.paymentInFlight = true;
          h.inFlightUntil = inFlightExpiresAtIso;
          h.holdExpiresAt = inFlightExpiresAtIso;
        }
      }
    }
  } else {
    for (const slot of memoryExperienceSlots.values()) {
      for (const h of slot.holds) {
        if (h.bookingId === bookingId) {
          h.paymentInFlight = true;
          h.inFlightUntil = inFlightExpiresAtIso;
          h.holdExpiresAt = inFlightExpiresAtIso;
        }
      }
    }
  }

  try {
    const adminDb = getPrivilegedFirestore();
    const bookingColl = category === 'stay' ? 'bookings' : 'activity_bookings';
    const bRef = adminDb.collection(bookingColl).doc(bookingId);

    const bSnap = await bRef.get();
    if (!bSnap.exists) return;
    const b = bSnap.data()!;

    if (category === 'stay') {
      const nightsRange = getUtcDateRangeList(
        b.checkInDate || b.startDate,
        b.checkOutDate || b.endDate
      );

      for (const nightStr of nightsRange) {
        const slotRef = adminDb.collection('inventory_stay_slots').doc(`${b.listingId}_${nightStr}`);
        const slotSnap = await slotRef.get();
        if (slotSnap.exists) {
          const data = slotSnap.data()!;
          const holds = (data.holds || []).map((h: any) => {
            if (h.bookingId === bookingId) {
              return {
                ...h,
                paymentInFlight: true,
                inFlightUntil: inFlightExpiresAtIso,
                holdExpiresAt: inFlightExpiresAtIso
              };
            }
            return h;
          });
          await slotRef.update({ holds, updatedAt: new Date().toISOString() });
        }
      }
    } else {
      const slotRef = adminDb.collection('inventory_experience_slots').doc(`${b.activityId}_${b.date}`);
      const slotSnap = await slotRef.get();
      if (slotSnap.exists) {
        const data = slotSnap.data()!;
        const holds = (data.holds || []).map((h: any) => {
          if (h.bookingId === bookingId) {
            return {
              ...h,
              paymentInFlight: true,
              inFlightUntil: inFlightExpiresAtIso,
              holdExpiresAt: inFlightExpiresAtIso
            };
          }
          return h;
        });
        await slotRef.update({ holds, updatedAt: new Date().toISOString() });
      }
    }

    await bRef.update({
      paymentInFlightUntil: inFlightExpiresAtIso,
      holdExpiresAt: inFlightExpiresAtIso,
      updatedAt: new Date().toISOString()
    });
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      return;
    }
    console.warn('[Inventory] markPaymentInFlight error:', err.message);
  }
}

/**
 * Releases inventory hold or confirmed seats upon cancellation or payment failure.
 * Idempotent & atomic across both in-memory and Firestore slot ledgers.
 */
export async function releaseInventorySlotReservation(
  bookingId: string,
  category: 'stay' | 'activity' | 'trip'
) {
  const nowIso = new Date().toISOString();

  if (memoryBookings.has(bookingId)) {
    const b = memoryBookings.get(bookingId);
    b.paymentInFlightUntil = null;
    b.holdExpiresAt = nowIso;
    b.updatedAt = nowIso;
  }

  // In-memory hold release
  if (category === 'stay') {
    for (const slot of memoryStaySlots.values()) {
      const targetHold = slot.holds.find(h => h.bookingId === bookingId);
      const wasConfirmed = targetHold?.status === 'confirmed';
      const units = Number(targetHold?.units || 1);
      slot.holds = slot.holds.filter(h => h.bookingId !== bookingId);
      if (wasConfirmed) {
        slot.confirmedUnits = Math.max(0, (slot.confirmedUnits || 0) - units);
      }
      slot.updatedAt = nowIso;
    }
  } else {
    for (const slot of memoryExperienceSlots.values()) {
      const targetHold = slot.holds.find(h => h.bookingId === bookingId);
      const wasConfirmed = targetHold?.status === 'confirmed';
      const seats = Number(targetHold?.seats || 1);
      slot.holds = slot.holds.filter(h => h.bookingId !== bookingId);
      if (wasConfirmed) {
        slot.confirmedSeats = Math.max(0, (slot.confirmedSeats || 0) - seats);
      }
      slot.updatedAt = nowIso;
    }
  }

  try {
    const adminDb = getPrivilegedFirestore();
    const bookingColl = category === 'stay' ? 'bookings' : 'activity_bookings';
    const bRef = adminDb.collection(bookingColl).doc(bookingId);

    await adminDb.runTransaction(async (transaction) => {
      const bSnap = await transaction.get(bRef);
      if (!bSnap.exists) return;
      const b = bSnap.data()!;

      if (category === 'stay') {
        const nightsRange = getUtcDateRangeList(
          b.checkInDate || b.startDate,
          b.checkOutDate || b.endDate
        );

        const slotReads: Array<{ ref: any; snap: any }> = [];
        for (const nightStr of nightsRange) {
          const slotRef = adminDb.collection('inventory_stay_slots').doc(`${b.listingId}_${nightStr}`);
          const slotSnap = await transaction.get(slotRef);
          slotReads.push({ ref: slotRef, snap: slotSnap });
        }

        for (const { ref: slotRef, snap: slotSnap } of slotReads) {
          if (!slotSnap.exists) continue;
          const data = slotSnap.data()!;
          const rawHolds = Array.isArray(data.holds) ? data.holds : [];
          const targetHold = rawHolds.find((h: any) => h.bookingId === bookingId);
          if (!targetHold) continue;
          const wasConfirmed = targetHold.status === 'confirmed';
          const units = Number(targetHold.units || 1);
          const remainingHolds = rawHolds.filter((h: any) => h.bookingId !== bookingId);
          transaction.update(slotRef, {
            holds: remainingHolds,
            confirmedUnits: wasConfirmed ? Math.max(0, (data.confirmedUnits || 0) - units) : (data.confirmedUnits || 0),
            updatedAt: nowIso
          });
        }
      } else {
        const slotRef = adminDb.collection('inventory_experience_slots').doc(`${b.activityId}_${b.date}`);
        const slotSnap = await transaction.get(slotRef);
        if (slotSnap.exists) {
          const data = slotSnap.data()!;
          const rawHolds = Array.isArray(data.holds) ? data.holds : [];
          const targetHold = rawHolds.find((h: any) => h.bookingId === bookingId);
          if (targetHold) {
            const wasConfirmed = targetHold.status === 'confirmed';
            const seats = Number(targetHold.seats || b.totalGuests || 1);
            const remainingHolds = rawHolds.filter((h: any) => h.bookingId !== bookingId);
            transaction.update(slotRef, {
              holds: remainingHolds,
              confirmedSeats: wasConfirmed ? Math.max(0, (data.confirmedSeats || 0) - seats) : (data.confirmedSeats || 0),
              updatedAt: nowIso
            });
          }
        }
      }

      transaction.update(bRef, {
        paymentInFlightUntil: null,
        holdExpiresAt: nowIso,
        updatedAt: nowIso
      });
    });
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      return;
    }
    console.warn('[Inventory] releaseInventorySlotReservation error:', err.message);
  }
}

export interface SetInventoryAllocationParams {
  itemId: string;
  itemType: 'accommodation' | 'activity' | 'trip';
  totalCapacity: number;
  mozbookCapacity: number;
  blockedDates: string[];
  operatorUser: { uid: string; email?: string };
}

/**
 * Enforces Partner Inventory Allocation Guard (Prompt 28C - Part 5)
 * Rejects reductions below existing active/confirmed reservations.
 */
export async function checkAndSetInventoryAllocation(params: SetInventoryAllocationParams) {
  if (isShowcaseListingId(params.itemId)) {
    throw new InventoryError(
      400,
      `Showcase Property — Inventory Modification Unavailable. Listing '${params.itemId}' is a demonstration property.`
    );
  }

  const adminDb = getPrivilegedFirestore();
  const targetCollection = params.itemType === 'accommodation' ? 'listings' : 'activities_trips';
  const targetDocSnap = await adminDb.collection(targetCollection).doc(params.itemId).get();

  if (!targetDocSnap.exists) {
    throw new InventoryError(404, `Item '${params.itemId}' not found.`);
  }

  const item = targetDocSnap.data()!;

  // Ownership verification
  const isOwner = item.hostId === params.operatorUser.uid;
  const isAdmin = isUserAdmin(params.operatorUser);

  if (!isOwner && !isAdmin) {
    throw new InventoryError(403, 'Unauthorized: You can only modify your own property or activity allocation.');
  }

  if (params.mozbookCapacity > params.totalCapacity) {
    throw new InventoryError(400, 'MozBook allocated inventory cannot exceed total physical capacity.');
  }

  if (params.mozbookCapacity < 1) {
    throw new InventoryError(400, 'MozBook allocated capacity must be at least 1.');
  }

  const todayStr = getTodayInMaputoIso();

  // Check upcoming bookings to prevent reducing capacity below active reservations
  if (params.itemType === 'accommodation') {
    const bookingsSnap = await adminDb
      .collection('bookings')
      .where('listingId', '==', params.itemId)
      .get();

    // Map each upcoming date to active bookings
    const dateOccupancyMap: Record<string, number> = {};

    bookingsSnap.forEach((docSnap) => {
      const b = docSnap.data();
      if (b.status === 'cancelled') return;
      if (b.endDate < todayStr) return; // Ignore past bookings

      const nightsRange = getUtcDateRangeList(
        b.startDate || b.checkInDate,
        b.endDate || b.checkOutDate
      );

      for (const dStr of nightsRange) {
        dateOccupancyMap[dStr] = (dateOccupancyMap[dStr] || 0) + 1;
      }
    });

    // Check if new mozbookCapacity is below active bookings on any upcoming date
    for (const [dateStr, bookedUnits] of Object.entries(dateOccupancyMap)) {
      if (bookedUnits > params.mozbookCapacity) {
        throw new InventoryError(
          400,
          `Cannot reduce MozBook allocation to ${params.mozbookCapacity} unit(s). On ${dateStr}, you already have ${bookedUnits} active/confirmed booking(s). You must honour your represented reservations.`
        );
      }

      if (params.blockedDates.includes(dateStr)) {
        throw new InventoryError(
          400,
          `Cannot block date ${dateStr}. There is already an active reservation (${bookedUnits} unit) booked on this date.`
        );
      }
    }

    // Persist safe update
    await adminDb.collection('listings').doc(params.itemId).update({
      totalLodgeUnits: params.totalCapacity,
      mozbookAllocatedUnits: params.mozbookCapacity,
      unitCountConfirmed: true,
      blockedDates: params.blockedDates,
      updatedAt: new Date().toISOString()
    });
  } else {
    // Activities and Trips
    const bookingsSnap = await adminDb
      .collection('activity_bookings')
      .where('activityId', '==', params.itemId)
      .where('date', '>=', todayStr)
      .get();

    const datePaxMap: Record<string, number> = {};

    bookingsSnap.forEach((docSnap) => {
      const b = docSnap.data();
      if (b.status === 'cancelled') return;
      const dStr = b.date;
      const pax = Number(b.totalGuests || 1);
      datePaxMap[dStr] = (datePaxMap[dStr] || 0) + pax;
    });

    for (const [dateStr, totalPax] of Object.entries(datePaxMap)) {
      if (totalPax > params.mozbookCapacity) {
        throw new InventoryError(
          400,
          `Cannot reduce MozBook capacity to ${params.mozbookCapacity} pax. On ${dateStr}, you already have ${totalPax} traveler(s) confirmed/reserved. You must honour your represented capacity.`
        );
      }

      if (params.blockedDates.includes(dateStr)) {
        throw new InventoryError(
          400,
          `Cannot block date ${dateStr}. There are already ${totalPax} active traveler reservation(s) on this date.`
        );
      }
    }

    await adminDb.collection('activities_trips').doc(params.itemId).update({
      totalCapacity: params.totalCapacity,
      maxGuests: params.totalCapacity,
      mozbookAllocatedCapacity: params.mozbookCapacity,
      blockedDates: params.blockedDates,
      updatedAt: new Date().toISOString()
    });
  }

  return {
    success: true,
    itemId: params.itemId,
    mozbookCapacity: params.mozbookCapacity,
    blockedDates: params.blockedDates
  };
}

export interface CancelBookingParams {
  bookingId: string;
  bookingCategory: 'stay' | 'activity' | 'trip';
  cancellationReason: CancellationReasonType | 'operator_inventory_failure' | 'customer_request' | 'weather' | 'other' | string;
  cancellationInitiator?: CancellationInitiator;
  notes?: string;
  operatorUser: { uid: string; email?: string; emailVerified?: boolean; displayName?: string };
}

/** What a guest may say about their own cancellation. Everything else is decided by the host or MozBook. */
const CUSTOMER_CANCELLATION_REASONS = new Set([
  'customer_request',
  'customer_request_before_deadline',
  'customer_request_after_deadline',
  'customer_date_change',
  'non_refundable',
  'other',
]);

/**
 * Authoritatively executes booking cancellation with server-side operator accountability,
 * versioned policy evaluation, 15% / 85% commission reconciliation, and privileged refund initiation (Stage 4A).
 */
export async function cancelBookingWithOperatorAccountability(params: CancelBookingParams) {
  const adminDb = getPrivilegedFirestore();
  const targetCollection = params.bookingCategory === 'stay' ? 'bookings' : 'activity_bookings';
  const bookingRef = adminDb.collection(targetCollection).doc(params.bookingId);

  const bookingSnap = await bookingRef.get();
  if (!bookingSnap.exists) {
    throw new InventoryError(404, `Reservation '${params.bookingId}' not found.`);
  }

  const booking = bookingSnap.data()!;

  // Ownership verification: host, customer, or admin
  const isHost = booking.hostId === params.operatorUser.uid;
  const isCustomer = booking.userId === params.operatorUser.uid || 
    (params.operatorUser.email && booking.customerEmail && params.operatorUser.email.toLowerCase() === booking.customerEmail.toLowerCase());
  const isAdmin = isUserAdmin(params.operatorUser);

  if (!isHost && !isCustomer && !isAdmin) {
    throw new InventoryError(403, 'Unauthorized: Only the assigned host, booking customer, or MozBook administration can cancel this reservation.');
  }

  if (booking.status === 'cancelled') {
    throw new InventoryError(400, 'This reservation is already cancelled.');
  }

  const now = new Date().toISOString();
  const bookingAmount = Number(booking.totalAmount || booking.totalMzn || 0);
  const hostId = booking.hostId || params.operatorUser.uid;

  // The initiator decides who pays, so it comes from the caller's role. Only an admin may record another party.
  const initiator: CancellationInitiator = isAdmin
    ? params.cancellationInitiator || 'admin'
    : isHost
      ? 'operator'
      : 'customer';

  if (!isAdmin && !isHost && params.cancellationReason && !CUSTOMER_CANCELLATION_REASONS.has(params.cancellationReason)) {
    throw new InventoryError(
      403,
      'Only the host or MozBook can record this cancellation reason. Please contact MozBook support if the host could not honour your booking.'
    );
  }

  // A no-show keeps the guest's money, so a host cannot claim one before the booking has started.
  const bookingStartDate = String(booking.startDate || booking.checkInDate || booking.date || '');
  if (isHost && !isAdmin && params.cancellationReason === 'customer_no_show' && !(bookingStartDate && bookingStartDate <= getTodayInMaputoIso())) {
    throw new InventoryError(400, 'A no-show can only be recorded on or after the start date.');
  }

  // Normalize reason
  let reason: CancellationReasonType = 'customer_request_before_deadline';
  if (params.cancellationReason === 'operator_inventory_failure' || params.cancellationReason === 'operator_overbooking') {
    reason = 'operator_inventory_failure';
  } else if (params.cancellationReason === 'severe_weather' || params.cancellationReason === 'weather') {
    reason = 'severe_weather';
  } else if (params.cancellationReason === 'material_inaccuracy') {
    reason = 'material_inaccuracy';
  } else if (params.cancellationReason === 'exceptional_circumstances' || params.cancellationReason === 'force_majeure') {
    reason = 'exceptional_circumstances';
  } else if (params.cancellationReason === 'mutual_agreement') {
    reason = 'mutual_agreement';
  } else if (params.cancellationReason === 'customer_no_show') {
    reason = 'customer_no_show';
  } else if (params.cancellationReason === 'non_refundable') {
    reason = 'non_refundable';
  } else if (initiator === 'operator') {
    reason = 'operator_cancellation';
  } else {
    reason = (params.cancellationReason as CancellationReasonType) || 'customer_request_before_deadline';
  }

  // Authoritative settlement calculation against stored snapshot (or safe legacy fallback)
  const settlement = evaluateCancellationSettlement({
    bookingId: params.bookingId,
    totalBookingAmountMzn: bookingAmount,
    initiator,
    reason,
    snapshot: booking.cancellationSnapshot || null,
    cancelledAt: now,
    legacyStartDate: booking.startDate || booking.date || booking.checkInDate,
    isWeatherDependent: Boolean(booking.isWeatherDependent),
    notes: params.notes
  });

  let debitRecord: OperatorInventoryDebit | null = null;
  let refundResult: any = null;

  // 1. Authoritative customer-safe cancellation update (never expose 15%/85% commission splits or internal debits on booking doc)
  const customerSafeSettlement = sanitizeCancellationSettlementForCustomer(settlement);
  const updates: Record<string, any> = {
    status: 'cancelled',
    cancellationInitiator: initiator,
    cancellationReason: reason,
    operatorFailureNotes: params.notes || '',
    cancellationSettlement: customerSafeSettlement,
    customerProtectionRefundMzn: settlement.customerRefundMzn,
    refundEntitlementStatus: settlement.customerRefundMzn > 0 ? 'entitled' : 'none',
    updatedAt: now,
    updatedAtServer: AdminFieldValue.serverTimestamp()
  };

  let operatorDebitId: string | null = null;
  let inventoryFailureDebitMzn = 0;

  // 2. Handle Operator Accountability Debit (15% penalty on inventory failure or provider default)
  if (settlement.operatorAccountabilityDebitMzn > 0) {
    const debitAmountMzn = settlement.operatorAccountabilityDebitMzn;
    const debitId = `deb_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    debitRecord = {
      id: debitId,
      hostId,
      hostName: booking.hostName || params.operatorUser.displayName || 'MozBook Partner',
      bookingId: params.bookingId,
      bookingRef: booking.bookingRef || `MB-REF-${params.bookingId.substring(0, 8)}`,
      bookingCategory: params.bookingCategory,
      offeringTitle: booking.listingTitle || booking.activityTitle || 'Reserved Offering',
      reason: 'operator_inventory_failure',
      customerRefundAmountMzn: settlement.customerRefundMzn,
      debitAmountMzn,
      status: 'applied',
      notes: params.notes || settlement.explanation,
      createdAt: now
    };

    // Privileged write to operator_inventory_debits
    await adminDb.collection('operator_inventory_debits').doc(debitId).set(debitRecord);
    operatorDebitId = debitId;
    inventoryFailureDebitMzn = debitAmountMzn;
  }

  // Persist internal commission/partner settlement strictly in privileged settlement collection (readable only by host & admin)
  await adminDb.collection('booking_financial_settlements').doc(params.bookingId).set({
    id: params.bookingId,
    bookingId: params.bookingId,
    bookingRef: booking.bookingRef || '',
    bookingCategory: params.bookingCategory,
    hostId,
    cancellationSettlement: settlement,
    ...(operatorDebitId ? { operatorDebitId, inventoryFailureDebitMzn } : {}),
    createdAt: now,
    updatedAt: now,
  }, { merge: true });

  // 3. If booking was paid and refund is entitled (> 0), initiate authoritative provider refund request
  if (booking.paymentStatus === 'paid' && settlement.customerRefundMzn > 0) {
    try {
      refundResult = await createRefundRequest({
        bookingId: params.bookingId,
        bookingCategory: params.bookingCategory,
        amount: settlement.customerRefundMzn,
        reason: `${settlement.explanation} Notes: ${params.notes || ''}`.trim(),
        incidentType: reason as any,
        policyTier: settlement.tierId,
        policyVersion: booking.cancellationSnapshot?.policyVersion || '1.0.0',
        retainedAmountMzn: settlement.retainedAmountMzn,
        fromCancellation: true,
        authenticatedUser: params.operatorUser
      });
      updates.refundStatus = refundResult.status;
      updates.refundId = refundResult.refundId;
    } catch (refErr: any) {
      console.warn(`[Cancellation] Refund request initiation note: ${refErr.message}`);
      updates.refundStatus = 'pending_manual_processing';
      updates.refundError = refErr.message;
    }
  }

  // Update booking
  await bookingRef.update(updates);

  // Safely release inventory hold or confirmed capacity in atomic inventory slot
  try {
    await releaseInventorySlotReservation(params.bookingId, params.bookingCategory);
  } catch (slotErr) {
    console.warn(`[Cancellation] Slot release note for ${params.bookingId}:`, slotErr);
  }

  const canViewInternalFinancials = isHost || isAdmin;
  return {
    success: true,
    bookingId: params.bookingId,
    status: 'cancelled',
    cancellationReason: reason,
    settlement: canViewInternalFinancials ? settlement : customerSafeSettlement,
    debitRecord: canViewInternalFinancials ? debitRecord : null,
    refundResult,
    refundAmountMzn: settlement.customerRefundMzn,
    refundInitiated: Boolean(refundResult && refundResult.success)
  };
}

export interface RescheduleBookingParams {
  bookingId: string;
  newDate: string;
  newTime?: string;
  notes?: string;
  initiatedBy: 'operator' | 'customer' | 'admin';
  user: { uid: string; email?: string; displayName?: string };
}

/**
 * Authoritatively reschedules a weather-dependent or requested experience booking.
 * Atomically checks capacity on newDate, transfers confirmed/held inventory, and releases old date.
 */
export async function rescheduleExperienceBooking(params: RescheduleBookingParams) {
  const preDateCheck = validateExperienceBookingDate({
    date: params.newDate,
  });
  if (!preDateCheck.valid) {
    throw new InventoryError(400, preDateCheck.error || 'Invalid reschedule date.');
  }

  const adminDb = getPrivilegedFirestore();
  const bookingRef = adminDb.collection('activity_bookings').doc(params.bookingId);
  const nowIso = new Date().toISOString();

  return await adminDb.runTransaction(async (transaction) => {
    const bookingSnap = await transaction.get(bookingRef);
    if (!bookingSnap.exists) {
      throw new InventoryError(404, `Booking '${params.bookingId}' not found.`);
    }

    const booking = bookingSnap.data()!;

    // Verification: operator or customer or admin
    const isHost = booking.hostId === params.user.uid;
    const isCustomer = booking.userId === params.user.uid;
    const isAdmin = isUserAdmin(params.user);

    if (!isHost && !isCustomer && !isAdmin) {
      throw new InventoryError(403, 'Unauthorized: Only the guest, operator, or admin may reschedule this reservation.');
    }

    if (booking.status === 'cancelled') {
      throw new InventoryError(400, 'Cancelled reservations cannot be rescheduled.');
    }

    const oldDate = booking.date;
    const candidateNewDate = preDateCheck.normalizedDate;

    if (oldDate === candidateNewDate && (!params.newTime || params.newTime === booking.time)) {
      throw new InventoryError(400, 'The new date and time match the current reservation schedule.');
    }

    const activityId = booking.activityId;
    const requestedSeats = Number(booking.totalGuests || 1);

    // Fetch activity doc for capacity
    const actRef = adminDb.collection('activities_trips').doc(activityId);
    const actSnap = await transaction.get(actRef);
    if (!actSnap.exists) {
      throw new InventoryError(404, `Activity '${activityId}' not found.`);
    }

    const act = actSnap.data()!;

    // Enforce global Africa/Maputo booking date & schedule validity for reschedule target date
    const rescheduleDateCheck = validateExperienceBookingDate({
      date: candidateNewDate,
      offeringType: act.type,
      scheduleType: act.scheduleType,
      specificDates: act.specificDates,
      departureDates: act.departureDates,
      blockedDates: act.blockedDates,
    });
    if (!rescheduleDateCheck.valid) {
      throw new InventoryError(400, rescheduleDateCheck.error || 'Invalid reschedule date.');
    }

    const normalizedNewDate = rescheduleDateCheck.normalizedDate;
    const mozbookCapacity = Number(act.mozbookAllocatedCapacity || act.maxGuests || 12);

    // Read BOTH newSlotRef and oldSlotRef BEFORE any transaction writes (Firestore transaction invariant)
    const isSameDate = oldDate === normalizedNewDate;
    const newSlotRef = adminDb.collection('inventory_experience_slots').doc(`${activityId}_${normalizedNewDate}`);
    const newSlotSnap = await transaction.get(newSlotRef);
    const oldSlotRef =
      !isSameDate && oldDate
        ? adminDb.collection('inventory_experience_slots').doc(`${activityId}_${oldDate}`)
        : null;
    const oldSlotSnap = oldSlotRef ? await transaction.get(oldSlotRef) : null;

    const existingHoldOnNewSlot = newSlotSnap.exists
      ? (newSlotSnap.data()?.holds || []).find((h: any) => h.bookingId === params.bookingId)
      : undefined;
    const existingHoldOnOldSlot = isSameDate
      ? existingHoldOnNewSlot
      : oldSlotSnap?.exists
      ? (oldSlotSnap.data()?.holds || []).find((h: any) => h.bookingId === params.bookingId)
      : undefined;

    const nowMs = Date.now();
    const wasConfirmed =
      booking.paymentStatus === 'paid' ||
      booking.status === 'confirmed' ||
      existingHoldOnOldSlot?.status === 'confirmed';

    const resolvedHoldExpiresAt: string | undefined =
      existingHoldOnOldSlot?.holdExpiresAt || booking.holdExpiresAt || undefined;
    const resolvedPaymentInFlight = Boolean(
      existingHoldOnOldSlot?.paymentInFlight || booking.paymentInFlight
    );
    const resolvedInFlightUntil: string | undefined =
      existingHoldOnOldSlot?.inFlightUntil ||
      booking.paymentInFlightUntil ||
      booking.inFlightUntil ||
      undefined;

    if (!wasConfirmed) {
      const holdExpMs = resolvedHoldExpiresAt ? new Date(resolvedHoldExpiresAt).getTime() : NaN;
      const inFlightExpMs =
        resolvedPaymentInFlight && resolvedInFlightUntil
          ? new Date(resolvedInFlightUntil).getTime()
          : NaN;
      const isHoldActive = Number.isFinite(holdExpMs) && holdExpMs > nowMs;
      const isInFlightActive = Number.isFinite(inFlightExpMs) && inFlightExpMs > nowMs;

      if (!isHoldActive && !isInFlightActive) {
        throw new InventoryError(
          409,
          'This unpaid reservation hold has expired. Please create a new reservation before rescheduling.'
        );
      }
    }

    let committedOnNewDate = 0;
    let confirmedSeatsOnlyOnNewDate = 0;
    const validHoldsOnNewSlot: any[] = [];

    if (newSlotSnap.exists) {
      const slotData = newSlotSnap.data()!;
      const existingHolds = slotData.holds || [];
      for (const h of existingHolds) {
        if (h.bookingId === params.bookingId) continue; // Skip self if already present
        const seats = Number(h.seats || 1);
        if (h.status === 'confirmed') {
          validHoldsOnNewSlot.push(h);
          committedOnNewDate += seats;
          confirmedSeatsOnlyOnNewDate += seats;
        } else if (h.status === 'hold') {
          const expTime = new Date(h.holdExpiresAt || 0).getTime();
          const inFlightTime = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
          if (expTime > nowMs || inFlightTime > nowMs) {
            validHoldsOnNewSlot.push(h);
            committedOnNewDate += seats;
          }
        }
      }
    }

    const remainingSeatsNewDate = Math.max(0, mozbookCapacity - committedOnNewDate);
    if (requestedSeats > remainingSeatsNewDate) {
      throw new InventoryError(
        409,
        `Cannot reschedule to ${normalizedNewDate}: Only ${remainingSeatsNewDate} spaces remaining out of ${mozbookCapacity}.`
      );
    }

    // Allocate on target slot while preserving unpaid hold expiration & paymentInFlight grace metadata
    const movedSlotEntry: Record<string, any> = {
      bookingId: params.bookingId,
      customerUserId: booking.userId,
      seats: requestedSeats,
      status: wasConfirmed ? 'confirmed' : 'hold',
      rescheduledAt: nowIso,
    };
    if (existingHoldOnOldSlot?.createdAt) {
      movedSlotEntry.createdAt = existingHoldOnOldSlot.createdAt;
    }
    if (!wasConfirmed) {
      if (resolvedHoldExpiresAt) {
        movedSlotEntry.holdExpiresAt = resolvedHoldExpiresAt;
      }
      if (resolvedPaymentInFlight) {
        movedSlotEntry.paymentInFlight = true;
        if (resolvedInFlightUntil) {
          movedSlotEntry.inFlightUntil = resolvedInFlightUntil;
        }
      }
    }
    validHoldsOnNewSlot.push(movedSlotEntry);

    transaction.set(
      newSlotRef,
      {
        activityId,
        date: normalizedNewDate,
        mozbookAllocatedCapacity: mozbookCapacity,
        holds: validHoldsOnNewSlot,
        confirmedSeats: confirmedSeatsOnlyOnNewDate + (wasConfirmed ? requestedSeats : 0),
        updatedAt: nowIso
      },
      { merge: true }
    );

    // Release old date inventory slot (only when moving to a different calendar date)
    if (!isSameDate && oldSlotRef && oldSlotSnap?.exists) {
      const oldData = oldSlotSnap.data()!;
      const remainingHoldsOld = (oldData.holds || []).filter((h: any) => h.bookingId !== params.bookingId);
      const wasOldConfirmed = (oldData.holds || []).some(
        (h: any) => h.bookingId === params.bookingId && h.status === 'confirmed'
      );
      transaction.set(
        oldSlotRef,
        {
          holds: remainingHoldsOld,
          confirmedSeats: wasOldConfirmed
            ? Math.max(0, (oldData.confirmedSeats || 0) - requestedSeats)
            : oldData.confirmedSeats || 0,
          updatedAt: nowIso
        },
        { merge: true }
      );
    }

    // Update booking record
    transaction.update(bookingRef, {
      date: normalizedNewDate,
      time: params.newTime || booking.time || '',
      weatherStatus: 'rescheduled',
      rescheduledFromDate: oldDate,
      rescheduledToDate: normalizedNewDate,
      rescheduledAt: nowIso,
      rescheduledBy: params.initiatedBy,
      rescheduleNotes: params.notes || 'Weather-related schedule adjustment',
      updatedAt: nowIso,
      updatedAtServer: AdminFieldValue.serverTimestamp()
    });

    return {
      success: true,
      bookingId: params.bookingId,
      oldDate,
      newDate: normalizedNewDate,
      newTime: params.newTime || booking.time,
      rescheduledBy: params.initiatedBy,
      rescheduledAt: nowIso
    };
  });
}

/**
 * Inspects whether an unpaid reservation's inventory hold is still active (either unexpired holdExpiresAt
 * or protected by an active paymentInFlight grace window) across in-memory and Firestore slot stores.
 */
export async function inspectBookingHoldState(
  bookingId: string,
  category: 'stay' | 'activity' | 'trip',
  booking: Record<string, any>,
  nowMs: number = Date.now()
): Promise<{ isActive: boolean; reason?: string }> {
  const holdExpiresMs = booking?.holdExpiresAt ? new Date(booking.holdExpiresAt).getTime() : NaN;
  const bookingInFlightMs = booking?.paymentInFlightUntil ? new Date(booking.paymentInFlightUntil).getTime() : NaN;
  const bookingHasValidInFlight = Number.isFinite(bookingInFlightMs) && bookingInFlightMs > nowMs;
  if (bookingHasValidInFlight) {
    return { isActive: true, reason: 'booking_payment_in_flight' };
  }

  const slotStore = category === 'stay' ? memoryStaySlots : memoryExperienceSlots;
  let foundInMemorySlot = false;
  for (const slot of slotStore.values()) {
    const matchingHold = slot.holds.find((h) => h.bookingId === bookingId);
    if (matchingHold) {
      foundInMemorySlot = true;
      const expMs = new Date(matchingHold.holdExpiresAt || 0).getTime();
      const inFlightMs = matchingHold.paymentInFlight ? new Date(matchingHold.inFlightUntil || 0).getTime() : 0;
      if (matchingHold.status === 'confirmed' || expMs > nowMs || inFlightMs > nowMs) {
        return { isActive: true, reason: inFlightMs > nowMs ? 'memory_payment_in_flight' : 'memory_active_hold' };
      }
    }
  }
  if (foundInMemorySlot) {
    return { isActive: false, reason: 'memory_hold_expired' };
  }

  try {
    const adminDb = getPrivilegedFirestore();
    if (category === 'stay') {
      const start = booking?.checkInDate || booking?.startDate;
      const end = booking?.checkOutDate || booking?.endDate;
      const nights = getUtcDateRangeList(start, end);
      if (nights.length > 0 && booking?.listingId) {
        let sawSlotDoc = false;
        for (const nightStr of nights) {
          const slotSnap = await adminDb.collection('inventory_stay_slots').doc(`${booking.listingId}_${nightStr}`).get();
          if (slotSnap.exists) {
            sawSlotDoc = true;
            const holds = Array.isArray(slotSnap.data()?.holds) ? slotSnap.data()!.holds : [];
            const match = holds.find((h: any) => h.bookingId === bookingId);
            if (!match) {
              if (Number.isFinite(holdExpiresMs) && holdExpiresMs <= nowMs) {
                return { isActive: false, reason: 'stay_slot_hold_missing_and_expired' };
              }
            } else {
              const expMs = new Date(match.holdExpiresAt || 0).getTime();
              const inFlightMs = match.paymentInFlight ? new Date(match.inFlightUntil || 0).getTime() : 0;
              if (match.status !== 'confirmed' && expMs <= nowMs && inFlightMs <= nowMs) {
                return { isActive: false, reason: 'stay_slot_hold_expired' };
              }
              return { isActive: true, reason: inFlightMs > nowMs ? 'stay_slot_in_flight' : 'stay_slot_active_hold' };
            }
          }
        }
        if (sawSlotDoc && Number.isFinite(holdExpiresMs) && holdExpiresMs <= nowMs) {
          return { isActive: false, reason: 'stay_hold_expired' };
        }
      }
    } else if (booking?.activityId && booking?.date) {
      const slotSnap = await adminDb.collection('inventory_experience_slots').doc(`${booking.activityId}_${booking.date}`).get();
      if (slotSnap.exists) {
        const holds = Array.isArray(slotSnap.data()?.holds) ? slotSnap.data()!.holds : [];
        const match = holds.find((h: any) => h.bookingId === bookingId);
        if (match) {
          const expMs = new Date(match.holdExpiresAt || 0).getTime();
          const inFlightMs = match.paymentInFlight ? new Date(match.inFlightUntil || 0).getTime() : 0;
          if (match.status === 'confirmed' || expMs > nowMs || inFlightMs > nowMs) {
            return { isActive: true, reason: inFlightMs > nowMs ? 'exp_slot_in_flight' : 'exp_slot_active_hold' };
          }
          return { isActive: false, reason: 'exp_slot_hold_expired' };
        }
        if (Number.isFinite(holdExpiresMs) && holdExpiresMs <= nowMs) {
          return { isActive: false, reason: 'exp_slot_hold_missing_and_expired' };
        }
      }
    }
  } catch (err: any) {
    if (!isPermissionDenied(err)) {
      console.warn('[Inventory] inspectBookingHoldState lookup note:', err?.message || err);
    }
  }

  if (Number.isFinite(holdExpiresMs) && holdExpiresMs <= nowMs) {
    return { isActive: false, reason: 'booking_hold_expired' };
  }

  return { isActive: true, reason: Number.isFinite(holdExpiresMs) ? 'booking_hold_valid' : 'legacy_no_hold_expiry' };
}

/**
 * Re-acquires an inventory hold atomically when a guest retries payment after a failed
 * PaySuite attempt (`paymentStatus === 'failed'`), verifying capacity has not sold out.
 */
export async function reacquireInventoryHoldForRetry(
  bookingId: string,
  category: 'stay' | 'activity' | 'trip',
  bookingHint?: Record<string, any>
): Promise<{ holdExpiresAt: string; inFlightUntil: string }> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const newHoldIso = new Date(now + 20 * 60 * 1000).toISOString();

  // Helper for in-memory retry hold re-acquisition
  const reacquireInMemory = (b: Record<string, any>) => {
    if (!b) return;
    if (category === 'stay') {
      const start = b.checkInDate || b.startDate;
      const end = b.checkOutDate || b.endDate;
      const nights = getUtcDateRangeList(start, end);
      const listingId = b.listingId;
      if (!listingId || nights.length === 0) return;

      const mozbookUnits = 5;
      for (const nightStr of nights) {
        const slotDocId = `${listingId}_${nightStr}`;
        let slot = memoryStaySlots.get(slotDocId);
        if (!slot) {
          slot = {
            id: slotDocId,
            itemId: listingId,
            date: nightStr,
            confirmedUnits: 0,
            holds: [],
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          memoryStaySlots.set(slotDocId, slot);
        }
        const validOtherHolds = slot.holds.filter((h) => {
          if (h.bookingId === bookingId) return false;
          if (h.status === 'confirmed') return true;
          const exp = new Date(h.holdExpiresAt || 0).getTime();
          const inf = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
          return exp > now || inf > now;
        });
        const committedUnits = validOtherHolds.reduce((s, h) => s + Number(h.units || 1), 0);
        if (committedUnits >= mozbookUnits) {
          throw new InventoryError(
            409,
            `Sorry, property is now sold out on ${nightStr} since your previous payment attempt.`
          );
        }
      }

      for (const nightStr of nights) {
        const slotDocId = `${listingId}_${nightStr}`;
        const slot = memoryStaySlots.get(slotDocId)!;
        const validOtherHolds = slot.holds.filter((h) => {
          if (h.bookingId === bookingId) return false;
          if (h.status === 'confirmed') return true;
          const exp = new Date(h.holdExpiresAt || 0).getTime();
          const inf = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
          return exp > now || inf > now;
        });
        validOtherHolds.push({
          bookingId,
          customerUserId: b.userId || '',
          units: 1,
          status: 'hold',
          holdExpiresAt: newHoldIso,
          createdAt: b.createdAt || nowIso,
          paymentInFlight: true,
          inFlightUntil: newHoldIso,
        });
        slot.holds = validOtherHolds;
        slot.updatedAt = nowIso;
      }
    } else {
      const activityId = b.activityId;
      const dateStr = b.date;
      if (!activityId || !dateStr) return;
      const requestedSeats = Number(b.totalGuests || 1);
      const slotDocId = `${activityId}_${dateStr}`;
      let slot = memoryExperienceSlots.get(slotDocId);
      if (!slot) {
        slot = {
          id: slotDocId,
          itemId: activityId,
          date: dateStr,
          confirmedSeats: 0,
          holds: [],
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        memoryExperienceSlots.set(slotDocId, slot);
      }
      const validOtherHolds = slot.holds.filter((h) => {
        if (h.bookingId === bookingId) return false;
        if (h.status === 'confirmed') return true;
        const exp = new Date(h.holdExpiresAt || 0).getTime();
        const inf = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
        return exp > now || inf > now;
      });
      const committedSeats = validOtherHolds.reduce((s, h) => s + Number(h.seats || 1), 0);
      const mozbookCapacity = 12;
      if (committedSeats + requestedSeats > mozbookCapacity) {
        throw new InventoryError(
          409,
          `Sorry, this experience has sold out on ${dateStr} since your previous payment attempt.`
        );
      }
      validOtherHolds.push({
        bookingId,
        customerUserId: b.userId || '',
        seats: requestedSeats,
        status: 'hold',
        holdExpiresAt: newHoldIso,
        createdAt: b.createdAt || nowIso,
        paymentInFlight: true,
        inFlightUntil: newHoldIso,
      });
      slot.holds = validOtherHolds;
      slot.updatedAt = nowIso;
    }

    if (memoryBookings.has(bookingId)) {
      const mb = memoryBookings.get(bookingId);
      mb.holdExpiresAt = newHoldIso;
      mb.paymentInFlightUntil = newHoldIso;
      mb.paymentStatus = 'unpaid';
      mb.updatedAt = nowIso;
    }
  };

  try {
    const adminDb = getPrivilegedFirestore();
    const bookingColl = category === 'stay' ? 'bookings' : 'activity_bookings';
    const bRef = adminDb.collection(bookingColl).doc(bookingId);

    await adminDb.runTransaction(async (transaction) => {
      const bSnap = await transaction.get(bRef);
      if (!bSnap.exists) {
        if (bookingHint) {
          reacquireInMemory(bookingHint);
        }
        return;
      }
      const b = bSnap.data()!;
      if (b.status === 'cancelled') {
        throw new InventoryError(400, 'Cannot retry payment for a cancelled reservation.');
      }
      if (b.paymentStatus === 'paid') {
        throw new InventoryError(400, 'This reservation has already been paid.');
      }

      if (category === 'stay') {
        const start = b.checkInDate || b.startDate;
        const end = b.checkOutDate || b.endDate;
        const nights = getUtcDateRangeList(start, end);
        if (nights.length === 0 || !b.listingId) {
          throw new InventoryError(400, 'Invalid stay reservation dates for retry.');
        }

        const listingRef = adminDb.collection('listings').doc(b.listingId);
        const listingSnap = await transaction.get(listingRef);
        if (!listingSnap.exists || (listingSnap.data()!.status && listingSnap.data()!.status !== 'published')) {
          throw new InventoryError(409, 'This property is no longer available for booking.');
        }
        const listingData = listingSnap.data()!;
        const blockedDates: string[] = Array.isArray(listingData.blockedDates) ? listingData.blockedDates : [];
        const mozbookUnits = resolveMozbookStayUnits(listingData);
        const accommodationId: string | null = b.accommodationId || null;
        const accommodationUnits = resolveAccommodationUnits(listingData, accommodationId);
        const roomTypeCache = new Map<string, string | null>();

        const slotReads: Array<{ nightStr: string; ref: any; snap: any }> = [];
        for (const nightStr of nights) {
          if (blockedDates.includes(nightStr)) {
            throw new InventoryError(409, `Date ${nightStr} is no longer available for booking.`);
          }
          const slotRef = adminDb.collection('inventory_stay_slots').doc(`${b.listingId}_${nightStr}`);
          const slotSnap = await transaction.get(slotRef);
          slotReads.push({ nightStr, ref: slotRef, snap: slotSnap });
        }

        const slotWrites: Array<{ ref: any; snap: any; validOtherHolds: any[]; nightStr: string }> = [];
        for (const { nightStr, ref, snap } of slotReads) {
          const data = snap.exists ? snap.data()! : { confirmedUnits: 0, holds: [] };
          const rawHolds = Array.isArray(data.holds) ? data.holds : [];
          let committedUnits = 0;
          let validOtherHolds: any[] = [];
          for (const h of rawHolds) {
            if (h.bookingId === bookingId) continue;
            const units = Number(h.units || 1);
            if (h.status === 'confirmed') {
              validOtherHolds.push(h);
              committedUnits += units;
            } else if (h.status === 'hold') {
              const exp = new Date(h.holdExpiresAt || 0).getTime();
              const inf = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
              if (exp > now || inf > now) {
                validOtherHolds.push(h);
                committedUnits += units;
              }
            }
          }
          if (committedUnits >= mozbookUnits) {
            throw new InventoryError(
              409,
              `Sorry, no units remain on ${nightStr} (${committedUnits}/${mozbookUnits} committed). Cannot retry payment.`
            );
          }
          validOtherHolds = await attachRoomTypesToLegacyHolds(transaction, adminDb, validOtherHolds, roomTypeCache);
          if (
            accommodationId &&
            accommodationUnits !== null &&
            countUnitsForAccommodation(validOtherHolds, accommodationId) >= accommodationUnits
          ) {
            throw new InventoryError(
              409,
              `Sorry, this room type is now fully booked on ${nightStr}. Cannot retry payment.`
            );
          }
          slotWrites.push({ ref, snap, validOtherHolds, nightStr });
        }

        for (const { ref, snap, validOtherHolds, nightStr } of slotWrites) {
          const data = snap.exists ? snap.data()! : { confirmedUnits: 0 };
          validOtherHolds.push({
            bookingId,
            customerUserId: b.userId || '',
            accommodationId,
            startDate: start,
            endDate: end,
            units: 1,
            status: 'hold',
            holdExpiresAt: newHoldIso,
            createdAt: b.createdAt || nowIso,
            paymentInFlight: true,
            inFlightUntil: newHoldIso,
          });
          if (snap.exists) {
            transaction.update(ref, {
              holds: validOtherHolds,
              updatedAt: nowIso,
            });
          } else {
            transaction.set(ref, {
              id: `${b.listingId}_${nightStr}`,
              itemId: b.listingId,
              date: nightStr,
              confirmedUnits: data.confirmedUnits || 0,
              holds: validOtherHolds,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }
      } else {
        const actRef = adminDb.collection('activities_trips').doc(b.activityId);
        const actSnap = await transaction.get(actRef);
        if (!actSnap.exists || (actSnap.data()!.status && actSnap.data()!.status !== 'published')) {
          throw new InventoryError(409, 'This experience is no longer available for booking.');
        }
        const actData = actSnap.data()!;
        const blockedDates: string[] = Array.isArray(actData.blockedDates) ? actData.blockedDates : [];
        if (blockedDates.includes(b.date)) {
          throw new InventoryError(409, `Date ${b.date} is no longer available for this experience.`);
        }
        const totalPhysicalCapacity = Number(actData.totalCapacity || actData.maxGuests || 12);
        const mozbookCapacity = Number(
          actData.mozbookAllocatedCapacity
            ? Math.min(totalPhysicalCapacity, actData.mozbookAllocatedCapacity)
            : totalPhysicalCapacity
        );
        const requestedSeats = Number(b.totalGuests || 1);

        const slotRef = adminDb.collection('inventory_experience_slots').doc(`${b.activityId}_${b.date}`);
        const slotSnap = await transaction.get(slotRef);
        const data = slotSnap.exists ? slotSnap.data()! : { confirmedSeats: 0, holds: [] };
        const rawHolds = Array.isArray(data.holds) ? data.holds : [];
        let committedSeats = 0;
        const validOtherHolds: any[] = [];
        for (const h of rawHolds) {
          if (h.bookingId === bookingId) continue;
          const seats = Number(h.seats || 1);
          if (h.status === 'confirmed') {
            validOtherHolds.push(h);
            committedSeats += seats;
          } else if (h.status === 'hold') {
            const exp = new Date(h.holdExpiresAt || 0).getTime();
            const inf = h.paymentInFlight ? new Date(h.inFlightUntil || 0).getTime() : 0;
            if (exp > now || inf > now) {
              validOtherHolds.push(h);
              committedSeats += seats;
            }
          }
        }
        const remainingSeats = Math.max(0, mozbookCapacity - committedSeats);
        if (requestedSeats > remainingSeats) {
          throw new InventoryError(
            409,
            `Sorry, only ${remainingSeats} seat(s) remain on ${b.date}. Cannot retry payment for ${requestedSeats} seats.`
          );
        }
        validOtherHolds.push({
          bookingId,
          customerUserId: b.userId || '',
          seats: requestedSeats,
          status: 'hold',
          holdExpiresAt: newHoldIso,
          createdAt: b.createdAt || nowIso,
          paymentInFlight: true,
          inFlightUntil: newHoldIso,
        });
        if (slotSnap.exists) {
          transaction.update(slotRef, {
            holds: validOtherHolds,
            updatedAt: nowIso,
          });
        } else {
          transaction.set(slotRef, {
            id: `${b.activityId}_${b.date}`,
            itemId: b.activityId,
            date: b.date,
            confirmedSeats: data.confirmedSeats || 0,
            holds: validOtherHolds,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }

      transaction.update(bRef, {
        holdExpiresAt: newHoldIso,
        paymentInFlightUntil: newHoldIso,
        paymentStatus: 'unpaid',
        updatedAt: nowIso,
      });
    });

    if (memoryBookings.has(bookingId)) {
      reacquireInMemory(memoryBookings.get(bookingId));
    }
  } catch (err: any) {
    if (err instanceof InventoryError) {
      throw err;
    }
    if (isPermissionDenied(err) && bookingHint) {
      reacquireInMemory(bookingHint);
      return { holdExpiresAt: newHoldIso, inFlightUntil: newHoldIso };
    }
    if (bookingHint && (memoryBookings.has(bookingId) || memoryStaySlots.size > 0 || memoryExperienceSlots.size > 0)) {
      reacquireInMemory(bookingHint);
      return { holdExpiresAt: newHoldIso, inFlightUntil: newHoldIso };
    }
    throw err;
  }

  return { holdExpiresAt: newHoldIso, inFlightUntil: newHoldIso };
}



