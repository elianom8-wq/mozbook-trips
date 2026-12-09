import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  calculateCustomerStayPriceBreakdown,
  stripInternalFinancialFields,
  sanitizeCancellationSettlementForCustomer,
  sanitizeRefundForCustomer,
  validateHostFeeInput,
  INTERNAL_FINANCIAL_FIELD_KEYS,
} from '../../src/utils/listingFees';
import { handleHostListingPatch } from '../../src/server/listingAuthorization';
import { getPartnerFinancialOverview } from '../../src/server/partnerFinancialsService';

function createMockDb(seed: Record<string, Record<string, any>>) {
  const store: Record<string, Record<string, any>> = {};
  for (const [coll, docs] of Object.entries(seed)) {
    store[coll] = { ...docs };
  }

  const makeSnap = (id: string, data: any) => ({
    id,
    exists: data !== undefined,
    data: () => data,
  });

  const makeQuery = (collName: string, filters: Array<{ field: string; val: any }> = []) => ({
    where(field: string, op: string, val: any) {
      if (op !== '==') throw new Error(`Unsupported mock op ${op}`);
      return makeQuery(collName, [...filters, { field, val }]);
    },
    limit(_n: number) {
      return makeQuery(collName, filters);
    },
    async get() {
      const coll = store[collName] || {};
      const docs = Object.entries(coll)
        .filter(([, data]) => filters.every((f) => data?.[f.field] === f.val))
        .map(([id, data]) => makeSnap(id, data));
      return {
        empty: docs.length === 0,
        docs,
      };
    },
  });

  return {
    store,
    collection(collName: string) {
      if (!store[collName]) store[collName] = {};
      return {
        doc(id: string) {
          return {
            async get() {
              const data = store[collName]?.[id];
              return makeSnap(id, data);
            },
            async set(data: any) {
              store[collName][id] = { ...data };
            },
            async update(updates: any) {
              if (!store[collName]?.[id]) throw new Error('Doc missing');
              store[collName][id] = { ...store[collName][id], ...updates };
            },
          };
        },
        where(field: string, op: string, val: any) {
          return makeQuery(collName, []).where(field, op, val);
        },
        async get() {
          return makeQuery(collName, []).get();
        },
      };
    },
  };
}

describe('Host-Configured Fees, Pricing Visibility & Financial Privacy Verification', () => {
  // =========================================================================
  // Acceptance Test 1: Host Fee Configuration & Customer Price Breakdown
  // =========================================================================
  describe('1. Host-Configured Optional Fees (Zero Hardcoded Defaults)', () => {
    it('calculates customer total from host-configured cleaningFee, serviceFee, and per-night bedAndBreakfastFee', () => {
      const breakdown = calculateCustomerStayPriceBreakdown({
        nightlyRate: 5000,
        nights: 3,
        listing: {
          cleaningFee: 1000,
          serviceFee: 400,
          bedAndBreakfastFee: 550,
        },
      });

      expect(breakdown.nightlySubtotal).toBe(15000);
      expect(breakdown.cleaningFee).toBe(1000);
      expect(breakdown.serviceFee).toBe(400);
      expect(breakdown.bedAndBreakfastPerNight).toBe(550);
      expect(breakdown.bedAndBreakfastFee).toBe(1650); // 550 * 3 nights
      expect(breakdown.totalExtraFees).toBe(3050);
      expect(breakdown.totalPayable).toBe(18050);
    });

    it('adds zero additional fees when host leaves fees blank/null/undefined (never applies 1200 or 850)', () => {
      const breakdownUnset = calculateCustomerStayPriceBreakdown({
        nightlyRate: 4000,
        nights: 2,
        listing: {},
      });
      expect(breakdownUnset.cleaningFee).toBe(0);
      expect(breakdownUnset.serviceFee).toBe(0);
      expect(breakdownUnset.bedAndBreakfastFee).toBe(0);
      expect(breakdownUnset.totalExtraFees).toBe(0);
      expect(breakdownUnset.totalPayable).toBe(8000);

      const breakdownCleared = calculateCustomerStayPriceBreakdown({
        nightlyRate: 4000,
        nights: 2,
        listing: { cleaningFee: null, serviceFee: null, bedAndBreakfastFee: null },
      });
      expect(breakdownCleared.totalPayable).toBe(8000);
    });

    it('verifies CreateListing.tsx and EditListing.tsx expose all three fee inputs and clear hardcoded 1200/850 from ListingDetails & inventoryService', () => {
      const createSrc = fs.readFileSync(path.resolve(__dirname, '../../src/pages/CreateListing.tsx'), 'utf-8');
      const editSrc = fs.readFileSync(path.resolve(__dirname, '../../src/pages/EditListing.tsx'), 'utf-8');
      const detailsSrc = fs.readFileSync(path.resolve(__dirname, '../../src/pages/ListingDetails.tsx'), 'utf-8');
      const inventorySrc = fs.readFileSync(path.resolve(__dirname, '../../src/server/inventoryService.ts'), 'utf-8');

      for (const src of [createSrc, editSrc]) {
        expect(src).toContain('cleaningFeeInput');
        expect(src).toContain('serviceFeeInput');
        expect(src).toContain('bedAndBreakfastFeeInput');
        expect(src).toContain('Cleaning & Hospitality Fee');
        expect(src).toContain('Partner Service Fee');
        expect(src).toContain('Bed & Breakfast');
      }

      // Hardcoded 1200 / 850 defaults must never exist in customer UI or stay reservation engine
      expect(detailsSrc).not.toContain('cleaningFee = 1200');
      expect(detailsSrc).not.toContain('serviceFee = 850');
      expect(detailsSrc).not.toContain('MZN 1,200');
      expect(detailsSrc).not.toContain('MZN 850');
      expect(inventorySrc).not.toContain(': 1200');
      expect(inventorySrc).not.toContain(': 850');
    });

    it('allows hosts to update and clear optional fees via handleHostListingPatch and rejects negative values', async () => {
      const mockDb = createMockDb({
        listings: {
          lst_1: { id: 'lst_1', hostId: 'host_a', price: 3000, status: 'published' },
        },
        users: {
          host_a: { verificationStatus: 'verified', isHostVerified: true },
        },
      });

      const okRes = await handleHostListingPatch({
        listingId: 'lst_1',
        updates: { cleaningFee: 900, serviceFee: '', bedAndBreakfastFee: 450 },
        user: { uid: 'host_a', email: 'hosta@example.com' },
        adminDb: mockDb,
      });

      expect(okRes.statusCode).toBe(200);
      expect(mockDb.store.listings.lst_1.cleaningFee).toBe(900);
      expect(mockDb.store.listings.lst_1.serviceFee).toBeNull();
      expect(mockDb.store.listings.lst_1.bedAndBreakfastFee).toBe(450);

      const badRes = await handleHostListingPatch({
        listingId: 'lst_1',
        updates: { cleaningFee: -50 },
        user: { uid: 'host_a', email: 'hosta@example.com' },
        adminDb: mockDb,
      });
      expect(badRes.statusCode).toBe(400);
      expect(validateHostFeeInput(-10, 'Cleaning & Hospitality Fee').ok).toBe(false);
    });
  });

  // =========================================================================
  // Acceptance Test 2: Zero Commission / 85% Partner Earnings Leakage to Customers
  // =========================================================================
  describe('2. Customer Interface & API Financial Privacy', () => {
    it('strips all internal commission and partner share fields from listings and customer-facing objects', () => {
      const dirtyListing = {
        id: 'lst_1',
        title: 'Ocean Villa',
        price: 5000,
        cleaningFee: 800,
        commissionRate: 0.15,
        commissionPercent: 15,
        commissionAmount: 750,
        partnerShare: 4250,
        partnerSharePercent: 85,
        netPartnerEarnings: 4250,
        platformCommission: 750,
      };

      const cleaned = stripInternalFinancialFields(dirtyListing);
      expect(cleaned.price).toBe(5000);
      expect(cleaned.cleaningFee).toBe(800);
      for (const forbiddenKey of INTERNAL_FINANCIAL_FIELD_KEYS) {
        expect(cleaned).not.toHaveProperty(forbiddenKey);
      }
    });

    it('removes internal 15%/85% commission splits and operator debits from customer cancellation & refund payloads', () => {
      const rawSettlement = {
        bookingId: 'bk_1',
        totalBookingAmountMzn: 10000,
        initiator: 'customer',
        reason: 'customer_request_after_deadline',
        snapshotAvailable: true,
        tierId: 'moderate',
        isPastDeadline: true,
        deadlineIso: '2026-10-01T12:00:00.000Z',
        refundPercent: 0,
        customerRefundMzn: 0,
        retainedAmountMzn: 10000,
        platformCommissionReversedMzn: 0,
        platformCommissionRetainedMzn: 1500,
        partnerShareReversedMzn: 0,
        partnerShareRetainedMzn: 8500,
        operatorAccountabilityDebitMzn: 1500,
        explanation: 'Past deadline',
      };

      const customerSettlement = sanitizeCancellationSettlementForCustomer(rawSettlement);
      expect(customerSettlement?.customerRefundMzn).toBe(0);
      expect(customerSettlement?.retainedAmountMzn).toBe(10000);
      expect(customerSettlement).not.toHaveProperty('platformCommissionRetainedMzn');
      expect(customerSettlement).not.toHaveProperty('partnerShareRetainedMzn');
      expect(customerSettlement).not.toHaveProperty('operatorAccountabilityDebitMzn');

      const rawRefund = {
        id: 'ref_1',
        bookingId: 'bk_1',
        amount: 5000,
        status: 'completed',
        commissionAdjustmentMzn: 750,
        partnerShareAdjustmentMzn: 4250,
        gatewayFeeDeductedMzn: 0,
      };

      const customerRefund = sanitizeRefundForCustomer(rawRefund);
      expect(customerRefund?.amount).toBe(5000);
      expect(customerRefund).not.toHaveProperty('commissionAdjustmentMzn');
      expect(customerRefund).not.toHaveProperty('partnerShareAdjustmentMzn');
      expect(customerRefund).not.toHaveProperty('gatewayFeeDeductedMzn');
    });

    it('verifies customer UI components contain zero commission or 85% partner share copy', () => {
      const customerFiles = [
        '../../src/pages/ListingDetails.tsx',
        '../../src/components/CheckoutSummaryModal.tsx',
        '../../src/pages/BookingStatusPage.tsx',
        '../../src/pages/MyBookings.tsx',
      ];
      for (const rel of customerFiles) {
        const content = fs.readFileSync(path.resolve(__dirname, rel), 'utf-8').toLowerCase();
        expect(content).not.toContain('commission');
        expect(content).not.toContain('85%');
        expect(content).not.toContain('partnershare');
        expect(content).not.toContain('platformfee');
      }
    });

    it('verifies backend booking status, refund endpoints, and cancellation handler strip customer-unpermitted financial data', () => {
      const serverSrc = fs.readFileSync(path.resolve(__dirname, '../../server.ts'), 'utf-8');
      const inventorySrc = fs.readFileSync(path.resolve(__dirname, '../../src/server/inventoryService.ts'), 'utf-8');

      expect(serverSrc).toContain('sanitizeRefundForCustomer(refund)');
      expect(serverSrc).toContain('refunds.map((r: any) => sanitizeRefundForCustomer(r))');
      expect(serverSrc).toContain('sanitizeRefundForCustomer(updatedRefund)');
      expect(inventorySrc).toContain("adminDb.collection('booking_financial_settlements').doc(params.bookingId)");
      expect(inventorySrc).toContain('const customerSafeSettlement = sanitizeCancellationSettlementForCustomer(settlement)');
      expect(inventorySrc).toContain('const canViewInternalFinancials = isHost || isAdmin');
    });
  });

  // =========================================================================
  // Acceptance Test 3 & 5: Host Financial Isolation & Unauthorized Rejection
  // =========================================================================
  describe('3 & 5. Host Financial Isolation and 401/403 Authorization Enforcement', () => {
    it('returns strictly host-scoped 15% commission and 85% net partner earnings for authenticated host', async () => {
      const mockDb = createMockDb({
        users: {
          host_a: { uid: 'host_a', role: 'host', verificationStatus: 'verified' },
          host_b: { uid: 'host_b', role: 'host', verificationStatus: 'verified' },
          cust_1: { uid: 'cust_1', role: 'user' },
        },
        bookings: {
          bk_a1: {
            id: 'bk_a1',
            bookingRef: 'MB-STAY-A1',
            hostId: 'host_a',
            listingTitle: 'Villa A',
            startDate: '2026-11-01',
            endDate: '2026-11-03',
            status: 'confirmed',
            paymentStatus: 'paid',
            cleaningFee: 1000,
            serviceFee: 500,
            bedAndBreakfastFee: 500,
            totalAmount: 10000,
          },
          bk_b1: {
            id: 'bk_b1',
            bookingRef: 'MB-STAY-B1',
            hostId: 'host_b',
            listingTitle: 'Villa B',
            startDate: '2026-11-02',
            endDate: '2026-11-04',
            status: 'confirmed',
            paymentStatus: 'paid',
            totalAmount: 90000,
          },
        },
        activity_bookings: {},
        payments: {},
        refunds: {},
        payout_requests: {
          po_a1: { hostId: 'host_a', amount: 2500, status: 'completed' },
        },
        operator_inventory_debits: {
          deb_a1: { hostId: 'host_a', debitAmountMzn: 500, status: 'applied' },
        },
      });

      // Host A gets strictly Host A's metrics (10,000 gross -> 1,500 commission, 8,500 partner share - 500 debit - 2,500 payout = 5,500 available)
      const resA = await getPartnerFinancialOverview({
        user: { uid: 'host_a', email: 'hosta@example.com' },
        adminDb: mockDb,
      });

      expect(resA.statusCode).toBe(200);
      expect(resA.body.summary?.totalEarnedMzn).toBe(10000);
      expect(resA.body.summary?.platformFeeMzn).toBe(1500);
      expect(resA.body.summary?.partnerShareGross).toBe(8500);
      expect(resA.body.summary?.availableForPayoutMzn).toBe(5500);
      expect(resA.body.bookingsBreakdown?.length).toBe(1);
      expect(resA.body.bookingsBreakdown?.[0].bookingRef).toBe('MB-STAY-A1');
      expect(resA.body.bookingsBreakdown?.[0].commissionMzn).toBe(1500);
      expect(resA.body.bookingsBreakdown?.[0].netPartnerEarningsMzn).toBe(8500);

      // Cross-partner query rejected with 403
      const crossRes = await getPartnerFinancialOverview({
        user: { uid: 'host_a', email: 'hosta@example.com' },
        requestedHostId: 'host_b',
        adminDb: mockDb,
      });
      expect(crossRes.statusCode).toBe(403);

      // Non-partner customer rejected with 403
      const custRes = await getPartnerFinancialOverview({
        user: { uid: 'cust_1', email: 'cust@example.com' },
        adminDb: mockDb,
      });
      expect(custRes.statusCode).toBe(403);

      // Unauthenticated request rejected with 401
      const unauthRes = await getPartnerFinancialOverview({
        user: null,
        adminDb: mockDb,
      });
      expect(unauthRes.statusCode).toBe(401);
    });
  });

  // =========================================================================
  // Acceptance Test 4 & 5: Admin Financials Access & Firestore Rules Hardening
  // =========================================================================
  describe('4 & 5. Admin Platform Financials & Firestore Security Rules', () => {
    it('verifies GET /api/admin/financials/overview enforces REPORTS_VIEW permission and includes categoryBreakdown', () => {
      const serverSrc = fs.readFileSync(path.resolve(__dirname, '../../server.ts'), 'utf-8');
      expect(serverSrc).toContain('app.get("/api/admin/financials/overview"');
      expect(serverSrc).toContain('authorizeAdminRequest(user, ADMIN_PERMISSIONS.REPORTS_VIEW)');
      expect(serverSrc).toContain('categoryBreakdown');
    });

    it('verifies firestore.rules restricts /refunds and /booking_financial_settlements from customers and blocks internal financial fields on listings', () => {
      const rulesSrc = fs.readFileSync(path.resolve(__dirname, '../../firestore.rules'), 'utf-8');
      expect(rulesSrc).toContain('hasNoInternalFinancialFields');
      expect(rulesSrc).toContain("isValidOptionalFee(data, 'cleaningFee')");
      expect(rulesSrc).toContain("isValidOptionalFee(data, 'serviceFee')");
      expect(rulesSrc).toContain("isValidOptionalFee(data, 'bedAndBreakfastFee')");
      expect(rulesSrc).toContain('match /booking_financial_settlements/{settlementId}');
      // Customers (requestedByUserId) cannot directly read raw refund documents with internal commission adjustments
      const refundMatchBlock = rulesSrc.match(/match \/refunds\/\{refundId\}[\s\S]*?\n\s*\}/)?.[0] || '';
      expect(refundMatchBlock).toContain('resource.data.hostId == request.auth.uid');
      expect(refundMatchBlock).not.toContain('requestedByUserId');
    });
  });

  // =========================================================================
  // Acceptance Test 6: Legacy Bookings & PaySuite Compatibility
  // =========================================================================
  describe('6. Existing Confirmed Bookings & PaySuite Transaction Integrity', () => {
    it('confirms paymentService continues charging stored booking.totalAmount/totalMzn without altering historical records', () => {
      const paymentSrc = fs.readFileSync(path.resolve(__dirname, '../../src/server/paymentService.ts'), 'utf-8');
      expect(paymentSrc).toContain('const authoritativeAmount = Number(booking.totalAmount || booking.totalMzn || 0);');
      expect(paymentSrc).not.toContain('cleaningFee = 1200');
      expect(paymentSrc).not.toContain('serviceFee = 850');
    });
  });
});
