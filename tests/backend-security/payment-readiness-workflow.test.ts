import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';
import { calculateCommission } from '../../src/config/platformCommission';

const mocks = vi.hoisted(() => ({
  activeAdminDb: null as any,
  requestPaySuitePayment: vi.fn(),
  requestPaySuiteRefund: vi.fn(),
  failClientWrites: false,
}));

vi.mock('firebase-admin/app', () => ({
  getApps: () => [{ name: 'mock-admin-app' }],
  initializeApp: () => ({ name: 'mock-admin-app' }),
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
    getDocs: vi.fn(async () => ({ empty: true, docs: [] })),
    setDoc: vi.fn(async () => {
      if (mocks.failClientWrites) {
        throw new Error('PERMISSION_DENIED: Unauthenticated client SDK cannot write payments');
      }
    }),
    updateDoc: vi.fn(async () => {
      if (mocks.failClientWrites) {
        throw new Error('PERMISSION_DENIED: Unauthenticated client SDK cannot update bookings');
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
import {
  reserveStayInventory,
  reserveStayInventoryInMemory,
  reserveExperienceInventory,
  confirmInventorySlotReservation,
  releaseInventorySlotReservation,
  memoryBookings,
  memoryExperienceSlots,
  memoryStaySlots,
} from '../../src/server/inventoryService';
import { getPartnerFinancialOverview } from '../../src/server/partnerFinancialsService';

function createInMemoryAdminDb(seed?: Record<string, Record<string, any>>) {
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
    host_notifications: {},
    payout_requests: {},
    operator_inventory_debits: {},
    users: {},
    verifications: {},
    transport_services: {},
    dmc_profiles: {},
    ...(seed || {}),
  };

  let autoSeq = 1;

  const makeQuery = (
    collName: string,
    filters: Array<{ field: string; op: string; value: any }> = []
  ) => ({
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
          filters.every((f) => (f.op === '==' ? data?.[f.field] === f.value : false))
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
          const id = `auto_${autoSeq++}`;
          stores[collName][id] = { ...payload };
          return { id, path: `${collName}/${id}` };
        },
        where(field: string, op: string, value: any) {
          return makeQuery(collName, [{ field, op, value }]);
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        async get(ref: any) {
          return ref.get();
        },
        set(ref: any, payload: Record<string, any>, options?: { merge?: boolean }) {
          const [, collName, docId] = ref.path.match(/^([^/]+)\/(.+)$/) || [];
          if (!stores[collName]) stores[collName] = {};
          if (options?.merge && stores[collName][docId]) {
            stores[collName][docId] = { ...stores[collName][docId], ...payload };
          } else {
            stores[collName][docId] = { ...payload };
          }
        },
        update(ref: any, payload: Record<string, any>) {
          const [, collName, docId] = ref.path.match(/^([^/]+)\/(.+)$/) || [];
          if (!stores[collName]?.[docId]) {
            throw new Error(`Document ${ref.path} missing inside transaction`);
          }
          stores[collName][docId] = { ...stores[collName][docId], ...payload };
        },
      };
      return fn(tx);
    },
  };

  return db;
}

function signWebhook(body: unknown, secret: string): string {
  return createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
}

describe('Phase 1 Payment Readiness: End-to-End PaySuite Workflow & Failure Matrix', () => {
  const secret = 'test_paysuite_readiness_secret';
  const originalWebhookSecret = process.env.PAYSUITE_WEBHOOK_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.failClientWrites = true; // Simulate real production client SDK denial in server process
    process.env.PAYSUITE_WEBHOOK_SECRET = secret;
    memoryBookings.clear();
    memoryExperienceSlots.clear();
    memoryStaySlots.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWebhookSecret !== undefined) {
      process.env.PAYSUITE_WEBHOOK_SECRET = originalWebhookSecret;
    } else {
      delete process.env.PAYSUITE_WEBHOOK_SECRET;
    }
  });

  it('1. Full 11-step stay & experience settlement: intent persisted via Admin SDK, webhook settles booking & slot, records 15%/85% split, and generates host notification', async () => {
    const today = getTodayInMaputoIso();
    const checkIn = addDaysToIsoDate(today, 3);
    const checkOut = addDaysToIsoDate(today, 5);

    const db = createInMemoryAdminDb({
      listings: {
        stay_bazaruto: {
          id: 'stay_bazaruto',
          hostId: 'host_bazaruto',
          title: 'Bazaruto Ocean Villa',
          status: 'published',
          price: 2500,
          cleaningFee: 500,
          serviceFee: 250,
          totalLodgeUnits: 2,
          mozbookAllocatedUnits: 2,
          maxGuests: 4,
        },
      },
      users: {
        guest_1: { verificationStatus: 'active' },
        host_bazaruto: { role: 'host', verificationStatus: 'verified', isHostVerified: true },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    // Step 1-2: Reserve stay atomically (2 nights * 2500 + 500 cleaning + 250 service = 5750 MZN)
    const booking: any = await reserveStayInventory({
      listingId: 'stay_bazaruto',
      listingTitle: 'Bazaruto Ocean Villa',
      hostId: 'host_bazaruto',
      startDate: checkIn,
      endDate: checkOut,
      nights: 2,
      adults: 2,
      children: 0,
      totalGuests: 2,
      customerUserId: 'guest_1',
      customerName: 'Ana Traveler',
      customerEmail: 'ana@mozbook.mz',
      customerPhone: '+258841234567',
      totalAmount: 10, // Client tamper ignored
    });

    expect(booking.totalAmount).toBe(5750);
    expect(booking.status).toBe('pending');
    expect(booking.paymentStatus).toBe('unpaid');

    // Step 3-4: Create payment intent even when unauthenticated client SDK writes are denied
    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_intent_101',
      checkout_url: 'https://paysuite.tech/checkout/ps_intent_101',
      status: 'pending',
    });

    const intent = await paymentService.createPaymentIntent({
      bookingId: booking.id,
      bookingCategory: 'stay',
      paymentMethod: 'mpesa',
      authenticatedUser: { uid: 'guest_1', email: 'ana@mozbook.mz' },
    });

    expect(intent.amount).toBe(5750);
    expect(intent.checkoutUrl).toBe('https://paysuite.tech/checkout/ps_intent_101');
    expect(db.stores.payments[intent.paymentId]).toBeDefined();
    expect(db.stores.payments[intent.paymentId].amount).toBe(5750);
    expect(db.stores.bookings[booking.id].paymentId).toBe(intent.paymentId);
    expect(db.stores.bookings[booking.id].paymentInFlightUntil).toBeTruthy();

    // Pending intent reuse on second click returns exact same paymentId without calling PaySuite again
    const reused = await paymentService.createPaymentIntent({
      bookingId: booking.id,
      bookingCategory: 'stay',
      paymentMethod: 'mpesa',
      authenticatedUser: { uid: 'guest_1', email: 'ana@mozbook.mz' },
    });
    expect(reused.reusedExisting).toBe(true);
    expect(reused.paymentId).toBe(intent.paymentId);
    expect(mocks.requestPaySuitePayment).toHaveBeenCalledTimes(1);

    // Step 6-9: Signed PaySuite webhook settles payment, confirms booking & inventory slot
    const webhookBody = {
      event: 'payment.success',
      data: {
        id: 'ps_intent_101',
        transaction_id: 'txn_mpesa_001',
        amount: 5750,
        currency: 'MZN',
        reference: booking.bookingRef,
        status: 'paid',
      },
    };
    const res = await paymentService.processPaySuiteWebhook(
      webhookBody as any,
      JSON.stringify(webhookBody),
      signWebhook(webhookBody, secret)
    );

    expect(res.success).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(db.stores.payments[intent.paymentId].status).toBe('paid');
    expect(db.stores.bookings[booking.id].status).toBe('confirmed');
    expect(db.stores.bookings[booking.id].paymentStatus).toBe('paid');
    expect(db.stores.bookings[booking.id].fulfillmentStatus).toBe('unfulfilled');

    const slotNight1 = db.stores.inventory_stay_slots[`stay_bazaruto_${checkIn}`];
    expect(slotNight1.confirmedUnits).toBe(1);
    expect(slotNight1.holds.find((h: any) => h.bookingId === booking.id)?.status).toBe('confirmed');

    // Step 10: Partner financial split (15% MozBookings / 85% Partner)
    const fin = await getPartnerFinancialOverview({
      user: { uid: 'host_bazaruto', email: 'host@mozbook.mz' },
      adminDb: db,
    });
    expect(fin.statusCode).toBe(200);
    const expectedSplit = calculateCommission(5750);
    expect(fin.body.summary?.totalEarnedMzn).toBe(5750);
    expect(fin.body.summary?.platformFeeMzn).toBe(expectedSplit.commissionAmount);
    expect(fin.body.summary?.partnerShareGross).toBe(expectedSplit.partnerShare);
    expect(
      (fin.body.summary?.platformFeeMzn || 0) + (fin.body.summary?.partnerShareGross || 0)
    ).toBe(5750);

    // Step 11: Host booking notification generated
    const notif = db.stores.host_notifications[`notif_booking_${booking.id}`];
    expect(notif).toBeDefined();
    expect(notif.hostId).toBe('host_bazaruto');
    expect(notif.bookingId).toBe(booking.id);
    expect(notif.amountMzn).toBe(5750);
    expect(notif.partnerShareMzn).toBe(expectedSplit.partnerShare);
    expect(notif.read).toBe(false);
  });

  it('2. Invalid webhook HMAC signature is rejected (401) and leaves booking, payment, inventory, and notifications untouched', async () => {
    const today = getTodayInMaputoIso();
    const db = createInMemoryAdminDb({
      bookings: {
        bk_sig_1: {
          id: 'bk_sig_1',
          bookingRef: 'MB-SIG-1',
          hostId: 'host_1',
          userId: 'guest_1',
          startDate: addDaysToIsoDate(today, 2),
          endDate: addDaysToIsoDate(today, 3),
          totalAmount: 2000,
          currency: 'MZN',
          status: 'pending',
          paymentStatus: 'unpaid',
        },
      },
      payments: {
        pay_sig_1: {
          id: 'pay_sig_1',
          bookingId: 'bk_sig_1',
          bookingRef: 'MB-SIG-1',
          bookingCategory: 'stay',
          hostId: 'host_1',
          amount: 2000,
          currency: 'MZN',
          status: 'pending',
          paysuitePaymentId: 'ps_sig_1',
        },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    const payload = {
      event: 'payment.success',
      data: { id: 'ps_sig_1', amount: 2000, currency: 'MZN', status: 'paid' },
    };

    const res = await paymentService.processPaySuiteWebhook(
      payload as any,
      JSON.stringify(payload),
      '0'.repeat(64)
    );

    expect(res.success).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(db.stores.payments.pay_sig_1.status).toBe('pending');
    expect(db.stores.bookings.bk_sig_1.status).toBe('pending');
    expect(Object.keys(db.stores.host_notifications)).toHaveLength(0);
  });

  it('3. Duplicate webhook delivery is strictly idempotent and never double-counts inventory or notifications', async () => {
    const today = getTodayInMaputoIso();
    const checkIn = addDaysToIsoDate(today, 4);
    const checkOut = addDaysToIsoDate(today, 5);

    const db = createInMemoryAdminDb({
      listings: {
        stay_dup: {
          id: 'stay_dup',
          hostId: 'host_dup',
          title: 'Vilanculos Suite',
          status: 'published',
          price: 3000,
          totalLodgeUnits: 3,
          mozbookAllocatedUnits: 3,
          maxGuests: 2,
        },
      },
      users: {
        guest_dup: { verificationStatus: 'active' },
        host_dup: { role: 'host', verificationStatus: 'verified' },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    const booking: any = await reserveStayInventory({
      listingId: 'stay_dup',
      listingTitle: 'Vilanculos Suite',
      hostId: 'host_dup',
      startDate: checkIn,
      endDate: checkOut,
      nights: 1,
      adults: 2,
      children: 0,
      totalGuests: 2,
      customerUserId: 'guest_dup',
      customerName: 'Dup Guest',
      customerEmail: 'dup@mozbook.mz',
      customerPhone: '+258840000001',
      totalAmount: 3000,
    });

    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_dup_1',
      checkout_url: 'https://paysuite.tech/checkout/ps_dup_1',
      status: 'pending',
    });
    const intent = await paymentService.createPaymentIntent({
      bookingId: booking.id,
      bookingCategory: 'stay',
      authenticatedUser: { uid: 'guest_dup', email: 'dup@mozbook.mz' },
    });

    const body = {
      event: 'payment.success',
      data: { id: 'ps_dup_1', amount: 3000, currency: 'MZN', status: 'paid' },
    };
    const sig = signWebhook(body, secret);

    const first = await paymentService.processPaySuiteWebhook(body as any, JSON.stringify(body), sig);
    expect(first.statusCode).toBe(200);
    expect(first.status).toBe('settled');

    // Mark notification as read to also confirm duplicate webhook doesn't reset read=false
    db.stores.host_notifications[`notif_booking_${booking.id}`].read = true;

    const second = await paymentService.processPaySuiteWebhook(body as any, JSON.stringify(body), sig);
    expect(second.statusCode).toBe(200);
    expect(second.status).toBe('already_settled');

    // Also invoke confirmInventorySlotReservation directly twice to verify slot-level idempotency
    await confirmInventorySlotReservation(booking.id, 'stay');
    const slot = db.stores.inventory_stay_slots[`stay_dup_${checkIn}`];
    expect(slot.confirmedUnits).toBe(1);
    expect(Object.keys(db.stores.host_notifications)).toHaveLength(1);
    expect(db.stores.host_notifications[`notif_booking_${booking.id}`].read).toBe(true);
    expect(intent.paymentId).toBeTruthy();
  });

  it('4 & 5. Amount mismatch and non-MZN currency webhooks are rejected (422)', async () => {
    const today = getTodayInMaputoIso();
    const db = createInMemoryAdminDb({
      bookings: {
        bk_val_1: {
          id: 'bk_val_1',
          bookingRef: 'MB-VAL-1',
          hostId: 'host_1',
          userId: 'guest_1',
          startDate: addDaysToIsoDate(today, 2),
          endDate: addDaysToIsoDate(today, 3),
          totalAmount: 5000,
          currency: 'MZN',
          status: 'pending',
          paymentStatus: 'unpaid',
        },
      },
      payments: {
        pay_val_1: {
          id: 'pay_val_1',
          bookingId: 'bk_val_1',
          bookingRef: 'MB-VAL-1',
          bookingCategory: 'stay',
          hostId: 'host_1',
          amount: 5000,
          currency: 'MZN',
          status: 'pending',
          paysuitePaymentId: 'ps_val_1',
        },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    const badAmountPayload = {
      event: 'payment.success',
      data: { id: 'ps_val_1', amount: 4999, currency: 'MZN', status: 'paid' },
    };
    const amtRes = await paymentService.processPaySuiteWebhook(
      badAmountPayload as any,
      JSON.stringify(badAmountPayload),
      signWebhook(badAmountPayload, secret)
    );
    expect(amtRes.success).toBe(false);
    expect(amtRes.statusCode).toBe(422);
    expect(db.stores.bookings.bk_val_1.status).toBe('pending');

    const badCurrencyPayload = {
      event: 'payment.success',
      data: { id: 'ps_val_1', amount: 5000, currency: 'USD', status: 'paid' },
    };
    const curRes = await paymentService.processPaySuiteWebhook(
      badCurrencyPayload as any,
      JSON.stringify(badCurrencyPayload),
      signWebhook(badCurrencyPayload, secret)
    );
    expect(curRes.success).toBe(false);
    expect(curRes.statusCode).toBe(422);
    expect(db.stores.bookings.bk_val_1.status).toBe('pending');
  });

  it('6. Cancelled booking rejects createPaymentIntent (400) and refunds a payment that still arrives', async () => {
    const today = getTodayInMaputoIso();
    const db = createInMemoryAdminDb({
      bookings: {
        bk_cancel_1: {
          id: 'bk_cancel_1',
          bookingRef: 'MB-CAN-1',
          hostId: 'host_1',
          userId: 'guest_1',
          startDate: addDaysToIsoDate(today, 3),
          endDate: addDaysToIsoDate(today, 4),
          totalAmount: 4000,
          currency: 'MZN',
          status: 'cancelled',
          paymentStatus: 'unpaid',
        },
      },
      payments: {
        pay_cancel_1: {
          id: 'pay_cancel_1',
          bookingId: 'bk_cancel_1',
          bookingRef: 'MB-CAN-1',
          bookingCategory: 'stay',
          hostId: 'host_1',
          amount: 4000,
          currency: 'MZN',
          status: 'pending',
          paysuitePaymentId: 'ps_cancel_1',
        },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    await expect(
      paymentService.createPaymentIntent({
        bookingId: 'bk_cancel_1',
        bookingCategory: 'stay',
        authenticatedUser: { uid: 'guest_1', email: 'g@mozbook.mz' },
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    mocks.requestPaySuiteRefund.mockResolvedValueOnce({ id: 'ps_refund_cancel_1', status: 'pending' });
    const payload = {
      event: 'payment.success',
      data: { id: 'ps_cancel_1', amount: 4000, currency: 'MZN', status: 'paid' },
    };
    const whRes = await paymentService.processPaySuiteWebhook(
      payload as any,
      JSON.stringify(payload),
      signWebhook(payload, secret)
    );
    expect(whRes).toMatchObject({ statusCode: 200, status: 'unapplied_refund_requested' });
    expect(mocks.requestPaySuiteRefund).toHaveBeenCalledTimes(1);
    expect(db.stores.bookings.bk_cancel_1.status).toBe('cancelled');
  });

  it('7. Failed payment releases slot hold cleanly, clears paymentInFlightUntil, allows safe retry when available, and blocks retry (409) if sold out', async () => {
    const today = getTodayInMaputoIso();
    const eventDate = addDaysToIsoDate(today, 5);

    const db = createInMemoryAdminDb({
      activities_trips: {
        act_dhow: {
          id: 'act_dhow',
          hostId: 'host_dhow',
          title: 'Sunset Dhow Sail',
          type: 'activity',
          status: 'published',
          priceAdult: 1500,
          pricePerPersonMzn: 1500,
          pricingType: 'per_person',
          totalCapacity: 2,
          mozbookAllocatedCapacity: 2,
          scheduleType: 'always',
        },
      },
      users: {
        guest_a: { verificationStatus: 'active' },
        guest_b: { verificationStatus: 'active' },
        host_dhow: { role: 'host', verificationStatus: 'verified' },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    // Guest A holds all 2 seats
    const bookingA: any = await reserveExperienceInventory({
      activityId: 'act_dhow',
      activityTitle: 'Sunset Dhow Sail',
      activityType: 'activity',
      hostId: 'host_dhow',
      date: eventDate,
      time: '16:30',
      totalGuests: 2,
      adults: 2,
      children: 0,
      customerUserId: 'guest_a',
      customerName: 'Guest A',
      customerEmail: 'a@moz.mz',
      customerPhone: '+258841111111',
      totalMzn: 3000,
    });

    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_fail_a1',
      checkout_url: 'https://paysuite.tech/checkout/ps_fail_a1',
      status: 'pending',
    });
    await paymentService.createPaymentIntent({
      bookingId: bookingA.id,
      bookingCategory: 'activity',
      authenticatedUser: { uid: 'guest_a', email: 'a@moz.mz' },
    });

    // Payment fails -> hold must be released & paymentInFlightUntil cleared
    const failPayload = {
      event: 'payment.failed',
      data: { id: 'ps_fail_a1', amount: 3000, currency: 'MZN', status: 'failed', reason: 'Insufficient M-Pesa balance' },
    };
    const failRes = await paymentService.processPaySuiteWebhook(
      failPayload as any,
      JSON.stringify(failPayload),
      signWebhook(failPayload, secret)
    );
    expect(failRes.statusCode).toBe(200);
    expect(failRes.status).toBe('failed_recorded');
    expect(db.stores.activity_bookings[bookingA.id].paymentStatus).toBe('failed');
    expect(db.stores.activity_bookings[bookingA.id].paymentInFlightUntil).toBeNull();
    expect(db.stores.inventory_experience_slots[`act_dhow_${eventDate}`].holds).toHaveLength(0);

    // Retry while capacity is still available re-acquires the hold and creates a fresh PaySuite intent
    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_retry_a2',
      checkout_url: 'https://paysuite.tech/checkout/ps_retry_a2',
      status: 'pending',
    });
    const retryIntent = await paymentService.createPaymentIntent({
      bookingId: bookingA.id,
      bookingCategory: 'activity',
      authenticatedUser: { uid: 'guest_a', email: 'a@moz.mz' },
    });
    expect(retryIntent.reusedExisting).toBe(false);
    expect(retryIntent.amount).toBe(3000);
    expect(db.stores.inventory_experience_slots[`act_dhow_${eventDate}`].holds).toHaveLength(1);

    // Now simulate second failure so seats become free, and Guest B reserves & confirms all 2 seats
    const fail2Payload = {
      event: 'payment.failed',
      data: { id: 'ps_retry_a2', amount: 3000, currency: 'MZN', status: 'failed' },
    };
    await paymentService.processPaySuiteWebhook(
      fail2Payload as any,
      JSON.stringify(fail2Payload),
      signWebhook(fail2Payload, secret)
    );

    const bookingB: any = await reserveExperienceInventory({
      activityId: 'act_dhow',
      activityTitle: 'Sunset Dhow Sail',
      activityType: 'activity',
      hostId: 'host_dhow',
      date: eventDate,
      time: '16:30',
      totalGuests: 2,
      adults: 2,
      children: 0,
      customerUserId: 'guest_b',
      customerName: 'Guest B',
      customerEmail: 'b@moz.mz',
      customerPhone: '+258842222222',
      totalMzn: 3000,
    });
    await confirmInventorySlotReservation(bookingB.id, 'activity');

    // Guest A trying to retry now MUST be rejected with 409 because Guest B took all capacity
    await expect(
      paymentService.createPaymentIntent({
        bookingId: bookingA.id,
        bookingCategory: 'activity',
        authenticatedUser: { uid: 'guest_a', email: 'a@moz.mz' },
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('8. Confirmed inventory prevents overbooking in both Firestore and in-memory modes without double-counting', async () => {
    const today = getTodayInMaputoIso();
    const checkIn = addDaysToIsoDate(today, 6);
    const checkOut = addDaysToIsoDate(today, 7);

    // A. Firestore mode overbooking guard (mozbookAllocatedUnits = 2)
    const db = createInMemoryAdminDb({
      listings: {
        fs_lodge_1: {
          id: 'fs_lodge_1',
          hostId: 'host_fs',
          title: 'FS Lodge',
          status: 'published',
          price: 1000,
          totalLodgeUnits: 2,
          mozbookAllocatedUnits: 2,
          unitCountConfirmed: true,
          maxGuests: 2,
        },
      },
      users: {
        fs_guest_1: { verificationStatus: 'active' },
        fs_guest_2: { verificationStatus: 'active' },
        fs_guest_3: { verificationStatus: 'active' },
        host_fs: { role: 'host', verificationStatus: 'verified' },
      },
    });
    mocks.activeAdminDb = db;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);

    for (let i = 1; i <= 2; i++) {
      const b: any = await reserveStayInventory({
        listingId: 'fs_lodge_1',
        listingTitle: 'FS Lodge',
        hostId: 'host_fs',
        startDate: checkIn,
        endDate: checkOut,
        nights: 1,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: `fs_guest_${i}`,
        customerName: `Guest ${i}`,
        customerEmail: `f${i}@moz.mz`,
        customerPhone: '+258840000000',
        totalAmount: 1000,
      });
      await confirmInventorySlotReservation(b.id, 'stay');
    }

    await expect(
      reserveStayInventory({
        listingId: 'fs_lodge_1',
        listingTitle: 'FS Lodge',
        hostId: 'host_fs',
        startDate: checkIn,
        endDate: checkOut,
        nights: 1,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'fs_guest_3',
        customerName: 'Guest 3',
        customerEmail: 'f3@moz.mz',
        customerPhone: '+258840000000',
        totalAmount: 1000,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // B. Verify in-memory mode does not double-count confirmed stay holds (capacity = 5 units)
    mocks.activeAdminDb = null;
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockImplementation(() => {
      throw new Error('PERMISSION_DENIED: testing in-memory capacity');
    });

    const memBookings: any[] = [];
    for (let i = 1; i <= 5; i++) {
      const nowMs = Date.now() + i;
      const b: any = reserveStayInventoryInMemory(
        {
          listingId: 'mem_lodge_1',
          listingTitle: 'Mem Lodge',
          hostId: 'host_mem',
          startDate: checkIn,
          endDate: checkOut,
          nights: 1,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: `mem_guest_${i}`,
          customerName: `Guest ${i}`,
          customerEmail: `g${i}@moz.mz`,
          customerPhone: '+258840000000',
          totalAmount: 1000,
        },
        [checkIn],
        `bk_mem_${i}`,
        `MB-MEM-${i}`,
        nowMs,
        new Date(nowMs).toISOString(),
        new Date(nowMs + 15 * 60_000).toISOString()
      );
      await confirmInventorySlotReservation(b.id, 'stay');
      memBookings.push(b);
    }

    // Confirm all 5 units were allowed (would have failed on #4 before double-counting fix!)
    expect(memBookings).toHaveLength(5);

    // 6th unit must fail with 409
    expect(() =>
      reserveStayInventoryInMemory(
        {
          listingId: 'mem_lodge_1',
          listingTitle: 'Mem Lodge',
          hostId: 'host_mem',
          startDate: checkIn,
          endDate: checkOut,
          nights: 1,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'mem_guest_6',
          customerName: 'Guest 6',
          customerEmail: 'g6@moz.mz',
          customerPhone: '+258840000000',
          totalAmount: 1000,
        },
        [checkIn],
        'bk_mem_6',
        'MB-MEM-6',
        Date.now(),
        new Date().toISOString(),
        new Date(Date.now() + 15 * 60_000).toISOString()
      )
    ).toThrow(/No units available/);

    // Releasing one confirmed hold frees capacity safely back to 4/5
    await releaseInventorySlotReservation(memBookings[0].id, 'stay');
    const slotAfterRelease = memoryStaySlots.get(`mem_lodge_1_${checkIn}`);
    expect(slotAfterRelease?.confirmedUnits).toBe(4);
  });

  it('9 & 10. Enforces cross-host financial isolation (403) and fails loudly (500) if payment ledger write fails', async () => {
    const today = getTodayInMaputoIso();
    const db = createInMemoryAdminDb({
      bookings: {
        bk_persist_fail: {
          id: 'bk_persist_fail',
          bookingRef: 'MB-PF-1',
          hostId: 'host_alpha',
          userId: 'guest_pf',
          startDate: addDaysToIsoDate(today, 2),
          endDate: addDaysToIsoDate(today, 3),
          totalAmount: 2000,
          currency: 'MZN',
          holdExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          status: 'pending',
          paymentStatus: 'unpaid',
        },
      },
      users: {
        host_alpha: { role: 'host', verificationStatus: 'verified' },
        host_beta: { role: 'host', verificationStatus: 'verified' },
      },
    });

    // Cross-host access blocked with 403
    const crossHostRes = await getPartnerFinancialOverview({
      user: { uid: 'host_beta', email: 'beta@moz.mz' },
      requestedHostId: 'host_alpha',
      adminDb: db,
    });
    expect(crossHostRes.statusCode).toBe(403);

    // Simulate both Admin SDK payments write failure & Client SDK denial
    mocks.activeAdminDb = {
      ...db,
      collection: (collName: string) => {
        if (collName === 'payments') {
          return {
            doc: () => ({
              async set() {
                throw new Error('Firestore outage');
              },
            }),
            where: () => ({
              where: () => ({
                async get() {
                  return { empty: true, forEach() {} };
                },
              }),
            }),
          };
        }
        return db.collection(collName);
      },
    };
    vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(mocks.activeAdminDb as any);
    mocks.requestPaySuitePayment.mockResolvedValueOnce({
      id: 'ps_lost_1',
      checkout_url: 'https://paysuite.tech/checkout/ps_lost_1',
      status: 'pending',
    });

    await expect(
      paymentService.createPaymentIntent({
        bookingId: 'bk_persist_fail',
        bookingCategory: 'stay',
        authenticatedUser: { uid: 'guest_pf', email: 'pf@moz.mz' },
      })
    ).rejects.toMatchObject({ statusCode: 500 });
  });
});
