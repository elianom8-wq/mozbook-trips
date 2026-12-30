import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createHmac } from 'crypto';
import {
  calculateCustomerExperiencePriceBreakdown,
  calculateCustomerStayPriceBreakdown,
} from '../../src/utils/listingFees';
import {
  evaluatePromotion,
  getEffectiveListingOfferPrice,
} from '../../src/utils/pricingEngine';
import { calculateCommission } from '../../src/config/platformCommission';
import {
  addDaysToIsoDate,
  getTodayInMaputoIso,
} from '../../src/utils/minimumStay';
import {
  handleHostListingPatch,
} from '../../src/server/listingAuthorization';
import {
  reserveExperienceInventory,
  reserveStayInventory,
  resolveAuthoritativeStayPricing,
} from '../../src/server/inventoryService';

const mocks = vi.hoisted(() => ({
  activeAdminDb: null as any,
  clientPaymentsStore: new Map<string, Record<string, any>>(),
  requestPaySuitePayment: vi.fn(),
  requestPaySuiteRefund: vi.fn(),
}));

vi.mock('firebase-admin/app', () => ({
  getApps: () => [{ name: 'mock-admin' }],
  initializeApp: () => ({ name: 'mock-admin' }),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: (coll: string) => {
      if (!mocks.activeAdminDb) {
        throw new Error('activeAdminDb is not configured for this test');
      }
      return mocks.activeAdminDb.collection(coll);
    },
    runTransaction: (fn: any) => {
      if (!mocks.activeAdminDb) {
        throw new Error('activeAdminDb is not configured for this test');
      }
      return mocks.activeAdminDb.runTransaction(fn);
    },
  }),
  FieldValue: {
    serverTimestamp: () => 'MOCK_SERVER_TIMESTAMP',
  },
}));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    collection: (_db: any, name: string) => ({ __collName: name }),
    doc: (_db: any, coll: string, id: string) => ({ __collName: coll, id }),
    where: (field: string, op: string, value: any) => ({ field, op, value }),
    query: (collRef: any, ...clauses: any[]) => ({ collName: collRef.__collName, clauses }),
    getDocs: vi.fn(async (q: any) => {
      if (q?.collName !== 'payments') {
        return { empty: true, docs: [] };
      }
      const matched: Array<{ id: string; data: () => any }> = [];
      for (const [id, data] of mocks.clientPaymentsStore.entries()) {
        const ok = (q.clauses || []).every((c: any) => data[c.field] === c.value);
        if (ok) {
          matched.push({ id, data: () => ({ ...data }) });
        }
      }
      return { empty: matched.length === 0, docs: matched };
    }),
    setDoc: vi.fn(async (docRef: any, data: Record<string, any>) => {
      if (docRef?.__collName === 'payments') {
        mocks.clientPaymentsStore.set(docRef.id, { ...data });
      }
    }),
  };
});

vi.mock('../../src/server/paysuiteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/paysuiteClient')>();
  return {
    ...actual,
    requestPaySuitePayment: mocks.requestPaySuitePayment,
    requestPaySuiteRefund: mocks.requestPaySuiteRefund,
  };
});

import * as paymentService from '../../src/server/paymentService';

function createInMemoryFirestore(seed?: Record<string, Record<string, any>>) {
  const stores: Record<string, Record<string, any>> = {
    listings: {},
    activities_trips: {},
    bookings: {},
    activity_bookings: {},
    inventory_stay_slots: {},
    inventory_experience_slots: {},
    payments: {},
    refunds: {},
    payment_audit_logs: {},
    booking_financial_settlements: {},
    users: {},
    verifications: {},
    special_offers: {},
    ...(seed || {}),
  };

  let autoSeq = 1;

  const makeQuery = (collName: string, filters: Array<{ field: string; op: string; value: any }> = []) => ({
    where(field: string, op: string, value: any) {
      return makeQuery(collName, [...filters, { field, op, value }]);
    },
    limit() {
      return makeQuery(collName, filters);
    },
    async get() {
      const coll = stores[collName] || {};
      const docs = Object.entries(coll)
        .filter(([, data]) =>
          filters.every((f) => {
            if (f.op === '==') return data?.[f.field] === f.value;
            return false;
          })
        )
        .map(([id, data]) => ({
          id,
          exists: true,
          ref: db.collection(collName).doc(id),
          data: () => ({ ...data }),
        }));
      return {
        empty: docs.length === 0,
        docs,
        forEach(cb: (d: any) => void) {
          docs.forEach(cb);
        },
      };
    },
  });

  const db = {
    stores,
    collection(collName: string) {
      if (!stores[collName]) stores[collName] = {};
      return {
        doc(docId?: string) {
          const id = docId || `auto_${autoSeq++}`;
          const docRefObj = {
            id,
            path: `${collName}/${id}`,
            async get() {
              const data = stores[collName][id];
              return {
                id,
                exists: Boolean(data),
                ref: docRefObj,
                data: () => (data ? { ...data } : undefined),
              };
            },
            async set(payload: Record<string, any>, options?: { merge?: boolean }) {
              if (options?.merge && stores[collName][id]) {
                stores[collName][id] = { ...stores[collName][id], ...payload };
              } else {
                stores[collName][id] = { ...payload };
              }
            },
            async update(payload: Record<string, any>) {
              if (!stores[collName][id]) {
                throw new Error(`Document ${collName}/${id} does not exist`);
              }
              stores[collName][id] = { ...stores[collName][id], ...payload };
            },
          };
          return docRefObj;
        },
        async add(payload: Record<string, any>) {
          const id = `added_${autoSeq++}`;
          stores[collName][id] = { ...payload };
          return { id };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(collName, [{ field, op, value }]);
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        async get(target: any) {
          return target.get();
        },
        set(docRef: any, payload: Record<string, any>, options?: { merge?: boolean }) {
          const [collName, id] = String(docRef.path).split('/');
          if (!stores[collName]) stores[collName] = {};
          if (options?.merge && stores[collName][id]) {
            stores[collName][id] = { ...stores[collName][id], ...payload };
          } else {
            stores[collName][id] = { ...payload };
          }
        },
        update(docRef: any, payload: Record<string, any>) {
          const [collName, id] = String(docRef.path).split('/');
          if (!stores[collName]?.[id]) {
            throw new Error(`Document ${docRef.path} does not exist`);
          }
          stores[collName][id] = { ...stores[collName][id], ...payload };
        },
      };
      return fn(tx);
    },
  };

  return db;
}

function toFirestoreRestFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') fields[key] = { stringValue: val };
    else if (typeof val === 'boolean') fields[key] = { booleanValue: val };
    else if (typeof val === 'number') {
      fields[key] = Number.isInteger(val)
        ? { integerValue: String(val) }
        : { doubleValue: val };
    }
  }
  return fields;
}

function signWebhook(body: any, secret: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(body))
    .digest('hex');
}

describe('End-to-End Pricing Integrity & PaySuite Readiness Regression Suite', () => {
  const secret = 'test_e2e_pricing_webhook_secret';

  beforeEach(() => {
    process.env.PAYSUITE_WEBHOOK_SECRET = secret;
    mocks.clientPaymentsStore.clear();
    mocks.activeAdminDb = null;
    mocks.requestPaySuitePayment.mockReset();
    mocks.requestPaySuiteRefund.mockReset();
    vi.restoreAllMocks();
  });

  it('1. Spanish Villa regression: MZN 20 × 2 nights = MZN 40 across display, reservation, PaySuite intent, webhook settlement & 15%/85% split', async () => {
    const today = getTodayInMaputoIso();
    const checkIn = addDaysToIsoDate(today, 2);
    const checkOut = addDaysToIsoDate(today, 4);

    const spanishVilla = {
      id: 'q3SthSJZpYe50tAi2PFh',
      hostId: 'host_spanish_villa',
      title: 'Spanish Villa Belo Horizonte',
      status: 'published',
      price: 20,
      maxGuests: 4,
      specialOffer: {
        enabled: true,
        offerType: 'seasonal' as const,
        specialPrice: 1,
        originalPrice: 20,
        startDate: '2025-01-01',
        endDate: '2025-01-31', // Expired!
      },
    };

    const db = createInMemoryFirestore({
      listings: { [spanishVilla.id]: spanishVilla },
      users: {
        guest_sv: { verificationStatus: 'active' },
        host_spanish_villa: { verificationStatus: 'verified' },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    // Stage 1-3: Discovery card & checkout breakdown
    const display = getEffectiveListingOfferPrice(spanishVilla);
    expect(display.hasActiveOffer).toBe(false);
    expect(display.currentPrice).toBe(20);

    const checkoutBreakdown = calculateCustomerStayPriceBreakdown({
      nightlyRate: display.currentPrice,
      nights: 2,
      adults: 2,
      children: 0,
      listing: spanishVilla as any,
    });
    expect(checkoutBreakdown.totalExtraFees).toBe(0);
    expect(checkoutBreakdown.totalPayable).toBe(40);

    // Stage 4-5: Authoritative server reservation (ignores client totalAmount=999 tamper!)
    const reserved: any = await reserveStayInventory({
      listingId: spanishVilla.id,
      listingTitle: spanishVilla.title,
      hostId: spanishVilla.hostId,
      startDate: checkIn,
      endDate: checkOut,
      nights: 2,
      adults: 2,
      children: 0,
      totalGuests: 2,
      customerUserId: 'guest_sv',
      customerName: 'Test Guest',
      customerEmail: 'guest@mozbook.mz',
      customerPhone: '+258840000001',
      totalAmount: 999, // Tamper attempt ignored
    });

    expect(reserved.nightlyRate).toBe(20);
    expect(reserved.cleaningFee).toBe(0);
    expect(reserved.serviceFee).toBe(0);
    expect(reserved.bedAndBreakfastFee).toBe(0);
    expect(reserved.totalAmount).toBe(40);
    expect(db.stores.bookings[reserved.id].totalAmount).toBe(40);

    // Stage 6: PaySuite Payment Intent receives exact 40 MZN
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ fields: toFirestoreRestFields(db.stores.bookings[reserved.id]) }),
    } as any);

    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_sv_40',
      checkout_url: 'https://checkout.paysuite.mz/sv_40',
      status: 'pending',
    });

    const intent = await paymentService.createPaymentIntent({
      bookingId: reserved.id,
      bookingCategory: 'stay',
      paymentMethod: 'mpesa',
      authenticatedUser: { uid: 'guest_sv', email: 'guest@mozbook.mz', idToken: 'tok_sv' },
    });

    expect(mocks.requestPaySuitePayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 40, reference: reserved.bookingRef })
    );
    expect(intent.amount).toBe(40);

    // Sync payment entry into admin mock store for webhook lookup
    const recordedPayment = mocks.clientPaymentsStore.get(intent.paymentId)!;
    db.stores.payments[intent.paymentId] = recordedPayment;

    // Stage 7-8: PaySuite Webhook settles exact 40 MZN and commission split is 6 / 34
    const webhookBody = {
      event: 'payment.success',
      data: { id: 'ps_sv_40', amount: 40, reference: reserved.bookingRef, status: 'paid' },
    };
    const webhookRes = await paymentService.processPaySuiteWebhook(
      webhookBody as any,
      JSON.stringify(webhookBody),
      signWebhook(webhookBody, secret)
    );
    expect(webhookRes.success).toBe(true);
    expect(webhookRes.statusCode).toBe(200);
    expect(db.stores.bookings[reserved.id].status).toBe('confirmed');
    expect(db.stores.bookings[reserved.id].paymentStatus).toBe('paid');

    const split = calculateCommission(40);
    expect(split.commissionAmount).toBe(6);
    expect(split.partnerShare).toBe(34);
    expect(split.commissionAmount + split.partnerShare).toBe(40);
  });

  it('2. Post-booking price snapshot lock: changing host price later never alters existing reservation or payment amount', async () => {
    const today = getTodayInMaputoIso();
    const checkIn = addDaysToIsoDate(today, 3);
    const checkOut = addDaysToIsoDate(today, 5);

    const db = createInMemoryFirestore({
      listings: {
        listing_lock: {
          id: 'listing_lock',
          hostId: 'host_1',
          title: 'Inhaca Cottage',
          status: 'published',
          price: 20,
          maxGuests: 4,
        },
      },
      users: {
        guest_1: { verificationStatus: 'active' },
        guest_2: { verificationStatus: 'active' },
        host_1: { verificationStatus: 'verified', isHostVerified: true },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    const booking1: any = await reserveStayInventory({
      listingId: 'listing_lock',
      listingTitle: 'Inhaca Cottage',
      hostId: 'host_1',
      startDate: checkIn,
      endDate: checkOut,
      nights: 2,
      adults: 2,
      children: 0,
      totalGuests: 2,
      customerUserId: 'guest_1',
      customerName: 'Guest One',
      customerEmail: 'g1@moz.mz',
      customerPhone: '+258841111111',
      totalAmount: 40,
    });
    expect(booking1.totalAmount).toBe(40);

    // Host updates nightly price to 100 MZN
    const patchRes = await handleHostListingPatch({
      listingId: 'listing_lock',
      updates: { price: 100 },
      user: { uid: 'host_1', email: 'host@moz.mz' },
      adminDb: db,
    });
    expect(patchRes.statusCode).toBe(200);
    expect(db.stores.listings.listing_lock.price).toBe(100);

    // Earlier booking still retains its locked 40 MZN price snapshot and payment intent charges 40 MZN
    expect(db.stores.bookings[booking1.id].totalAmount).toBe(40);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ fields: toFirestoreRestFields(db.stores.bookings[booking1.id]) }),
    } as any);
    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_lock_40',
      checkout_url: 'https://checkout.paysuite.mz/lock_40',
      status: 'pending',
    });

    const intent1 = await paymentService.createPaymentIntent({
      bookingId: booking1.id,
      bookingCategory: 'stay',
      paymentMethod: 'mpesa',
      authenticatedUser: { uid: 'guest_1', email: 'g1@moz.mz', idToken: 'tok_1' },
    });
    expect(intent1.amount).toBe(40);

    // New booking on later dates uses new 100 MZN price -> 200 MZN
    const booking2: any = await reserveStayInventory({
      listingId: 'listing_lock',
      listingTitle: 'Inhaca Cottage',
      hostId: 'host_1',
      startDate: addDaysToIsoDate(today, 10),
      endDate: addDaysToIsoDate(today, 12),
      nights: 2,
      adults: 2,
      children: 0,
      totalGuests: 2,
      customerUserId: 'guest_2',
      customerName: 'Guest Two',
      customerEmail: 'g2@moz.mz',
      customerPhone: '+258842222222',
      totalAmount: 200,
    });
    expect(booking2.totalAmount).toBe(200);
  });

  it('3. Experience, Transport (per_day & per_vehicle), and DMC Package parity from breakdown -> reserveExperienceInventory', async () => {
    const today = getTodayInMaputoIso();
    const targetDate = addDaysToIsoDate(today, 5);

    const db = createInMemoryFirestore({
      activities_trips: {
        trans_daily: {
          id: 'trans_daily',
          hostId: 'host_t',
          type: 'transport',
          title: '4x4 Safari Land Cruiser Rental',
          status: 'published',
          pricingType: 'per_day',
          price: 5000,
          partnerServiceFee: 250,
          partnerServiceFeeBasis: 'per_day',
          maxGuests: 6,
          totalCapacity: 6,
        },
        dmc_pkg: {
          id: 'dmc_pkg',
          hostId: 'host_d',
          type: 'dmc_package',
          title: 'Bazaruto Archipelago 4-Day Escape',
          status: 'published',
          pricingType: 'per_person',
          priceAdult: 20000,
          pricePerPersonMzn: 20000,
          singleSupplementMzn: 3500,
          partnerServiceFee: 500,
          partnerServiceFeeBasis: 'per_person',
          maxGuests: 10,
          totalCapacity: 10,
          scheduleType: 'flexible_daily',
          specialOffer: {
            enabled: true,
            offerType: 'percentage',
            originalPrice: 20000,
            discountPercent: 10,
            specialPrice: 18000,
            startDate: today,
            endDate: addDaysToIsoDate(today, 14),
          },
        },
      },
      users: {
        guest_exp: { verificationStatus: 'active' },
        host_t: { verificationStatus: 'verified' },
        host_d: { verificationStatus: 'verified' },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    // A. Transport per_day × 3 days + per_day partnerServiceFee (250 * 3 = 750) -> 15,750 MZN
    const transClient = calculateCustomerExperiencePriceBreakdown({
      offering: db.stores.activities_trips.trans_daily,
      adults: 2,
      children: 0,
      totalGuests: 2,
      days: 3,
      referenceTodayIso: today,
    });
    expect(transClient.baseTotal).toBe(15000);
    expect(transClient.partnerServiceFee).toBe(750);
    expect(transClient.totalPayable).toBe(15750);

    const transBooking: any = await reserveExperienceInventory({
      activityId: 'trans_daily',
      activityTitle: '4x4 Safari Land Cruiser Rental',
      activityType: 'transport',
      hostId: 'host_t',
      date: targetDate,
      time: '09:00',
      totalGuests: 2,
      adults: 2,
      children: 0,
      days: 3,
      customerUserId: 'guest_exp',
      customerName: 'Traveler',
      customerEmail: 't@moz.mz',
      customerPhone: '+258843333333',
      totalMzn: 1, // Client tamper ignored
      pricingType: 'per_day',
    });
    expect(transBooking.baseRateTotal).toBe(15000);
    expect(transBooking.partnerServiceFee).toBe(750);
    expect(transBooking.totalMzn).toBe(15750);

    // B. DMC Package: 1 adult at 18,000 promo + singleSupplement 3,500 + partnerServiceFee 500 = 22,000 MZN
    const dmcClient = calculateCustomerExperiencePriceBreakdown({
      offering: db.stores.activities_trips.dmc_pkg,
      adults: 1,
      children: 0,
      totalGuests: 1,
      includeSingleSupplement: true,
      referenceTodayIso: today,
    });
    expect(dmcClient.baseTotal).toBe(18000);
    expect(dmcClient.singleSupplementFee).toBe(3500);
    expect(dmcClient.partnerServiceFee).toBe(500);
    expect(dmcClient.totalPayable).toBe(22000);

    const dmcBooking: any = await reserveExperienceInventory({
      activityId: 'dmc_pkg',
      activityTitle: 'Bazaruto Archipelago 4-Day Escape',
      activityType: 'dmc_package',
      hostId: 'host_d',
      date: addDaysToIsoDate(today, 6),
      time: '09:00',
      totalGuests: 1,
      adults: 1,
      children: 0,
      includeSingleSupplement: true,
      customerUserId: 'guest_exp',
      customerName: 'Traveler',
      customerEmail: 't@moz.mz',
      customerPhone: '+258843333333',
      totalMzn: 100, // Client tamper ignored
      pricingType: 'per_person',
    });
    expect(dmcBooking.baseRateTotal).toBe(18000);
    expect(dmcBooking.singleSupplementFee).toBe(3500);
    expect(dmcBooking.partnerServiceFee).toBe(500);
    expect(dmcBooking.totalMzn).toBe(22000);
  });

  it('4. Payment intent rejects reusing stale mismatched pending intent & rounds integer MZN consistently', async () => {
    const today = getTodayInMaputoIso();
    const futureDate = addDaysToIsoDate(today, 4);

    const bookingDoc = {
      id: 'bk_mismatch_reuse',
      bookingRef: 'MB-STAY-900001',
      listingId: 'real_listing_1',
      userId: 'guest_reuse',
      startDate: futureDate,
      endDate: addDaysToIsoDate(futureDate, 2),
      totalAmount: 40,
      currency: 'MZN',
      holdExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      status: 'pending',
      paymentStatus: 'unpaid',
    };

    const db = createInMemoryFirestore({ bookings: { [bookingDoc.id]: bookingDoc } });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    // Existing pending intent has stale/wrong amount (2 MZN instead of 40 MZN)
    mocks.clientPaymentsStore.set('pay_stale_2', {
      id: 'pay_stale_2',
      bookingId: bookingDoc.id,
      bookingRef: bookingDoc.bookingRef,
      amount: 2,
      currency: 'MZN',
      status: 'pending',
      checkoutUrl: 'https://checkout.paysuite.mz/stale_2',
      createdAt: new Date().toISOString(),
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ fields: toFirestoreRestFields(bookingDoc) }),
    } as any);
    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_fresh_40',
      checkout_url: 'https://checkout.paysuite.mz/fresh_40',
      status: 'pending',
    });

    const intent = await paymentService.createPaymentIntent({
      bookingId: bookingDoc.id,
      bookingCategory: 'stay',
      paymentMethod: 'mpesa',
      authenticatedUser: { uid: 'guest_reuse', email: 'g@moz.mz', idToken: 'tok_reuse' },
    });

    expect(intent.reusedExisting).toBe(false);
    expect(intent.amount).toBe(40);
    expect(mocks.requestPaySuitePayment).toHaveBeenCalledTimes(1);
    expect(mocks.requestPaySuitePayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 40 })
    );
  });

  it('5. Refund 15%/85% splits always sum exactly to refundAmount even on rounding boundary values (10, 15, 20, 40, 133, 3333 MZN)', async () => {
    const testAmounts = [10, 15, 20, 40, 133, 3333];

    for (const amt of testAmounts) {
      mocks.clientPaymentsStore.clear();
      const db = createInMemoryFirestore({
        bookings: {
          [`bk_ref_${amt}`]: {
            id: `bk_ref_${amt}`,
            bookingRef: `MB-STAY-${amt}`,
            hostId: 'host_ref',
            userId: 'guest_ref',
            totalAmount: amt,
            currency: 'MZN',
            status: 'confirmed',
            paymentStatus: 'paid',
          },
        },
        payments: {
          [`pay_ref_${amt}`]: {
            id: `pay_ref_${amt}`,
            bookingId: `bk_ref_${amt}`,
            bookingRef: `MB-STAY-${amt}`,
            bookingCategory: 'stay',
            hostId: 'host_ref',
            amount: amt,
            currency: 'MZN',
            status: 'paid',
            paysuitePaymentId: `ps_ref_${amt}`,
          },
        },
        users: {
          admin_1: { role: 'admin', isAdmin: true },
        },
      });
      mocks.activeAdminDb = db;
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);
      mocks.requestPaySuiteRefund.mockResolvedValueOnce({
        id: `ps_refund_${amt}`,
        status: 'completed',
      });

      const refundRes = await paymentService.createRefundRequest({
        bookingId: `bk_ref_${amt}`,
        bookingCategory: 'stay',
        amount: amt,
        reason: 'Customer requested cancellation within window',
        authenticatedUser: { uid: 'admin_1', email: 'admin@mozbook.mz', emailVerified: true },
      });

      const savedRefund = db.stores.refunds[refundRes.refundId];
      const expectedSplit = calculateCommission(amt);
      expect(savedRefund).toBeDefined();
      expect(savedRefund.commissionAdjustmentMzn).toBe(expectedSplit.commissionAmount);
      expect(savedRefund.partnerShareAdjustmentMzn).toBe(expectedSplit.partnerShare);
      expect(
        savedRefund.commissionAdjustmentMzn + savedRefund.partnerShareAdjustmentMzn
      ).toBe(amt);
    }
  });

  it('6. Customer checkout & reservation UI safeguards remain intact', () => {
    const myBookingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/pages/MyBookings.tsx'),
      'utf-8'
    );
    expect(myBookingsSrc).toContain("b.status !== 'cancelled' && b.paymentStatus !== 'refunded'");
    expect(myBookingsSrc).toContain('bedAndBreakfastEligibleGuests');
    expect(myBookingsSrc).toContain('partnerServiceFeeBasis');

    const tripsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/pages/MozBookTrips.tsx'),
      'utf-8'
    );
    expect(tripsSrc).toContain('capacityInfo.isDateBlocked');
    expect(tripsSrc).toContain('capacityInfo.remainingCapacity <= 0');
    expect(tripsSrc).toContain('days: selectedDays');

    const statusSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/pages/BookingStatusPage.tsx'),
      'utf-8'
    );
    expect(statusSrc).toContain('singleSupplementFee: bookingStatusData.singleSupplementFee');
    expect(statusSrc).toContain('partnerServiceFee: bookingStatusData.partnerServiceFee');
  });
});
