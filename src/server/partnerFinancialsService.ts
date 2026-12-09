import { calculateCommission } from '../config/platformCommission';
import { isUserAdmin } from './paymentService';
import { AuthenticatedAdminIdentity } from './adminAuth';

export interface PartnerBookingFinancialRow {
  bookingId: string;
  bookingRef: string;
  bookingCategory: 'stay' | 'activity' | 'trip';
  title: string;
  startDate: string;
  endDate: string;
  status: string;
  paymentStatus: string;
  nightlyRate?: number;
  cleaningFee: number;
  serviceFee: number;
  bedAndBreakfastFee: number;
  partnerServiceFee: number;
  partnerServiceFeeBasis?: string;
  grossAmountMzn: number;
  commissionRatePercent: number;
  commissionMzn: number;
  partnerShareRatePercent: number;
  netPartnerEarningsMzn: number;
  refundAmountMzn: number;
}

export interface PartnerFinancialOverviewSummary {
  hostId: string;
  commissionPercent: number;
  partnerSharePercent: number;
  totalBookingsCount: number;
  completedCount: number;
  pendingCount: number;
  totalEarnedMzn: number;
  pendingMzn: number;
  platformFeeMzn: number;
  partnerShareGross: number;
  totalDebitsMzn: number;
  operatorDebitsCount: number;
  completedPayoutsMzn: number;
  pendingPayoutsMzn: number;
  completedRefundsMzn: number;
  disputedPartnerShareMzn: number;
  availableForPayoutMzn: number;
  outstandingLiabilityMzn: number;
}

export interface PartnerFinancialOverviewResult {
  statusCode: number;
  body: {
    success: boolean;
    error?: string;
    summary?: PartnerFinancialOverviewSummary;
    bookingsBreakdown?: PartnerBookingFinancialRow[];
  };
}

/**
 * Verifies whether a user has partner/host standing in the database.
 */
async function verifyPartnerStanding(adminDb: any, uid: string): Promise<boolean> {
  try {
    const userDoc = await adminDb.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const u = userDoc.data() || {};
      if (
        u.role === 'host' ||
        u.isHostVerified === true ||
        u.verificationStatus === 'verified' ||
        u.verificationStatus === 'pending' ||
        Boolean(u.partnerType)
      ) {
        return true;
      }
    }

    const [verifSnap, listingsSnap, actSnap, transportSnap, dmcSnap] = await Promise.all([
      adminDb.collection('verifications').where('userId', '==', uid).limit(1).get().catch(() => ({ empty: true })),
      adminDb.collection('listings').where('hostId', '==', uid).limit(1).get().catch(() => ({ empty: true })),
      adminDb.collection('activities_trips').where('hostId', '==', uid).limit(1).get().catch(() => ({ empty: true })),
      adminDb.collection('transport_services').where('hostId', '==', uid).limit(1).get().catch(() => ({ empty: true })),
      adminDb.collection('dmc_profiles').where('hostId', '==', uid).limit(1).get().catch(() => ({ empty: true })),
    ]);

    return (
      !verifSnap.empty ||
      !listingsSnap.empty ||
      !actSnap.empty ||
      !transportSnap.empty ||
      !dmcSnap.empty
    );
  } catch {
    return false;
  }
}

/**
 * Computes authoritative, strictly host-scoped partner financials (15% MozBookings commission, 85% partner share)
 * on the backend. Cross-partner access and non-partner customer queries are rejected with 403.
 */
export async function getPartnerFinancialOverview(params: {
  user: AuthenticatedAdminIdentity | null;
  requestedHostId?: string | null;
  adminDb: any;
}): Promise<PartnerFinancialOverviewResult> {
  const { user, requestedHostId, adminDb } = params;

  if (!user || !user.uid) {
    return {
      statusCode: 401,
      body: { success: false, error: 'Authentication required.' },
    };
  }

  const callerIsAdmin = isUserAdmin(user);
  const trimmedRequested = requestedHostId ? String(requestedHostId).trim() : '';

  if (trimmedRequested && trimmedRequested !== user.uid && !callerIsAdmin) {
    return {
      statusCode: 403,
      body: {
        success: false,
        error: 'Forbidden: You may only access your own partner financial records.',
      },
    };
  }

  const targetHostId = trimmedRequested && callerIsAdmin ? trimmedRequested : user.uid;

  if (!callerIsAdmin) {
    const isPartner = await verifyPartnerStanding(adminDb, targetHostId);
    if (!isPartner) {
      return {
        statusCode: 403,
        body: {
          success: false,
          error: 'Forbidden: Partner account required to view partner commission and earnings.',
        },
      };
    }
  }

  const [
    staysSnap,
    actsSnap,
    paymentsSnap,
    refundsSnap,
    payoutsSnap,
    debitsSnap,
  ] = await Promise.all([
    adminDb.collection('bookings').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
    adminDb.collection('activity_bookings').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
    adminDb.collection('payments').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
    adminDb.collection('refunds').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
    adminDb.collection('payout_requests').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
    adminDb.collection('operator_inventory_debits').where('hostId', '==', targetHostId).get().catch(() => ({ docs: [] })),
  ]);

  // Index completed refunds by bookingId for per-booking net calculation
  const refundsByBookingId = new Map<string, number>();
  let completedRefundsMzn = 0;
  const seenRefundIds = new Set<string>();
  for (const docSnap of refundsSnap.docs || []) {
    const r = docSnap.data() || {};
    const id = docSnap.id;
    if (seenRefundIds.has(id)) continue;
    seenRefundIds.add(id);

    const amt = Number(r.amount || 0);
    if (String(r.status || '').toLowerCase() === 'completed') {
      completedRefundsMzn += amt;
      if (r.bookingId) {
        refundsByBookingId.set(r.bookingId, (refundsByBookingId.get(r.bookingId) || 0) + amt);
      }
    }
  }

  let totalBookingsCount = 0;
  let completedCount = 0;
  let pendingCount = 0;
  let totalEarnedMzn = 0;
  let pendingMzn = 0;
  const bookingsBreakdown: PartnerBookingFinancialRow[] = [];

  const handleBooking = (
    docId: string,
    b: Record<string, any>,
    bookingCategory: 'stay' | 'activity' | 'trip'
  ) => {
    totalBookingsCount += 1;
    const status = String(b.status || 'pending').toLowerCase();
    const paymentStatus = String(b.paymentStatus || 'unpaid').toLowerCase();
    const gross = Number(b.totalAmount || b.totalMzn || 0);

    if ((status === 'confirmed' || status === 'completed') && paymentStatus !== 'refunded') {
      completedCount += 1;
      totalEarnedMzn += gross;
    } else if (status === 'pending') {
      pendingCount += 1;
      pendingMzn += gross;
    }

    const commission = calculateCommission(gross);
    const refundAmountMzn = refundsByBookingId.get(docId) || 0;

    bookingsBreakdown.push({
      bookingId: docId,
      bookingRef: b.bookingRef || '',
      bookingCategory,
      title: b.listingTitle || b.activityTitle || 'Reservation',
      startDate: b.checkInDate || b.startDate || b.date || '',
      endDate: b.checkOutDate || b.endDate || b.date || '',
      status,
      paymentStatus,
      ...(b.nightlyRate !== undefined ? { nightlyRate: Number(b.nightlyRate) } : {}),
      cleaningFee: Number(b.cleaningFee || 0),
      serviceFee: Number(b.serviceFee || 0),
      bedAndBreakfastFee: Number(b.bedAndBreakfastFee || 0),
      partnerServiceFee: Number(b.partnerServiceFee || 0),
      ...(b.partnerServiceFeeBasis ? { partnerServiceFeeBasis: String(b.partnerServiceFeeBasis) } : {}),
      grossAmountMzn: gross,
      commissionRatePercent: commission.commissionPercent,
      commissionMzn: commission.commissionAmount,
      partnerShareRatePercent: commission.partnerPercent,
      netPartnerEarningsMzn: commission.partnerShare,
      refundAmountMzn,
    });
  };

  for (const d of staysSnap.docs || []) {
    handleBooking(d.id, d.data() || {}, 'stay');
  }
  for (const d of actsSnap.docs || []) {
    const data = d.data() || {};
    const cat = data.activityType === 'trip' ? 'trip' : 'activity';
    handleBooking(d.id, data, cat);
  }

  bookingsBreakdown.sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));

  let totalDebitsMzn = 0;
  let operatorDebitsCount = 0;
  for (const d of debitsSnap.docs || []) {
    const debit = d.data() || {};
    operatorDebitsCount += 1;
    if (String(debit.status || '').toLowerCase() === 'applied') {
      totalDebitsMzn += Number(debit.debitAmountMzn || 0);
    }
  }

  let completedPayoutsMzn = 0;
  let pendingPayoutsMzn = 0;
  for (const d of payoutsSnap.docs || []) {
    const p = d.data() || {};
    const st = String(p.status || '').toLowerCase();
    if (st === 'completed') {
      completedPayoutsMzn += Number(p.amount || 0);
    } else if (st === 'pending' || st === 'requested') {
      pendingPayoutsMzn += Number(p.amount || 0);
    }
  }

  let disputedPartnerShareMzn = 0;
  for (const d of paymentsSnap.docs || []) {
    const p = d.data() || {};
    if (
      String(p.status || '').toLowerCase() === 'paid' &&
      p.isDisputed &&
      p.disputeStatus !== 'resolved'
    ) {
      const amt = Number(p.amount || 0);
      disputedPartnerShareMzn += calculateCommission(amt).partnerShare;
    }
  }

  const totalCommission = calculateCommission(totalEarnedMzn);
  const totalDeductions = totalDebitsMzn + completedPayoutsMzn + disputedPartnerShareMzn;
  const availableForPayoutMzn = Math.max(0, totalCommission.partnerShare - totalDeductions);
  const outstandingLiabilityMzn =
    totalDeductions > totalCommission.partnerShare
      ? totalDeductions - totalCommission.partnerShare
      : 0;

  return {
    statusCode: 200,
    body: {
      success: true,
      summary: {
        hostId: targetHostId,
        commissionPercent: totalCommission.commissionPercent,
        partnerSharePercent: totalCommission.partnerPercent,
        totalBookingsCount,
        completedCount,
        pendingCount,
        totalEarnedMzn,
        pendingMzn,
        platformFeeMzn: totalCommission.commissionAmount,
        partnerShareGross: totalCommission.partnerShare,
        totalDebitsMzn,
        operatorDebitsCount,
        completedPayoutsMzn,
        pendingPayoutsMzn,
        completedRefundsMzn,
        disputedPartnerShareMzn,
        availableForPayoutMzn,
        outstandingLiabilityMzn,
      },
      bookingsBreakdown,
    },
  };
}
