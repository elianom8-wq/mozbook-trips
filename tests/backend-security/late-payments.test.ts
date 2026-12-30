import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';

const mocks = vi.hoisted(() => ({ refund: vi.fn(), fetchRefund: vi.fn(), db: null as any }));
vi.mock('firebase-admin/app', () => ({ getApps: () => [{}], initializeApp: () => ({}) }));
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: (name: string) => mocks.db.collection(name),
    runTransaction: (fn: any) => mocks.db.runTransaction(fn),
  }),
  FieldValue: { serverTimestamp: () => 'SERVER_TIME' },
}));
vi.mock('../../src/server/paysuiteClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/server/paysuiteClient')>()),
  requestPaySuiteRefund: mocks.refund,
  fetchPaySuiteRefund: mocks.fetchRefund,
}));

import * as paymentService from '../../src/server/paymentService';
import { cancelBookingWithOperatorAccountability, memoryBookings, memoryExperienceSlots, memoryStaySlots } from '../../src/server/inventoryService';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';

/** Firestore stand-in. Transactions run one at a time and reject reads after writes, as Firestore does. */
function createDb(seed: Record<string, Record<string, any>>) {
  const stores: Record<string, Record<string, any>> = {
    bookings: {}, activity_bookings: {}, payments: {}, refunds: {}, admin_audit_logs: {}, ...seed,
  };
  let seq = 0;
  const write = (coll: string, id: string, data: any, merge?: boolean) => {
    stores[coll] ??= {};
    for (const [k, v] of Object.entries(data)) if (v === undefined) throw new Error(`undefined value for ${k}`);
    if (merge && !stores[coll][id]) throw new Error(`${coll}/${id} does not exist`);
    stores[coll][id] = merge ? { ...stores[coll][id], ...data } : { ...data };
  };
  const refFor = (coll: string, id: string): any => ({
    id, coll,
    get: async () => {
      const data = stores[coll]?.[id];
      return { id, exists: Boolean(data), ref: refFor(coll, id), data: () => (data ? structuredClone(data) : undefined) };
    },
    set: async (data: any) => write(coll, id, data),
    update: async (data: any) => write(coll, id, data, true),
  });
  const query = (coll: string, filters: [string, any][]): any => ({
    where: (f: string, _op: string, v: any) => query(coll, [...filters, [f, v]]),
    limit: () => query(coll, filters),
    get: async () => {
      const ids = Object.keys(stores[coll] || {}).filter((id) => filters.every(([f, v]) => stores[coll][id][f] === v));
      const docs = await Promise.all(ids.map((id) => refFor(coll, id).get()));
      return { empty: !docs.length, docs, forEach: (cb: any) => docs.forEach(cb) };
    },
  });
  let queue: Promise<unknown> = Promise.resolve();
  return {
    stores,
    collection: (coll: string) => ({
      doc: (id?: string) => refFor(coll, id || `auto_${++seq}`),
      add: async (data: any) => write(coll, `auto_${++seq}`, data),
      where: (f: string, _op: string, v: any) => query(coll, [[f, v]]),
    }),
    runTransaction(fn: (tx: any) => Promise<any>) {
      const run = async () => {
        const writes: Array<() => void> = [];
        const result = await fn({
          get: async (ref: any) => {
            if (writes.length) throw new Error('Firestore transactions require all reads before writes');
            return ref.get();
          },
          set: (ref: any, data: any) => writes.push(() => write(ref.coll, ref.id, data)),
          update: (ref: any, data: any) => writes.push(() => write(ref.coll, ref.id, data, true)),
        });
        writes.forEach((w) => w());
        return result;
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

const today = getTodayInMaputoIso();
const day = (n: number) => addDaysToIsoDate(today, n);
const past = new Date(Date.now() - 60 * 60_000).toISOString();
const future = new Date(Date.now() + 10 * 60_000).toISOString();
const slotId = `villa_${day(5)}`;

const booking = (extra: Record<string, any> = {}) => ({
  listingId: 'villa', hostId: 'host', userId: 'guest', bookingRef: 'MB-1', status: 'pending', paymentStatus: 'unpaid',
  startDate: day(5), endDate: day(6), totalAmount: 5000, holdExpiresAt: past, ...extra,
});
const payment = (extra: Record<string, any> = {}) => ({
  bookingId: 'b1', bookingCategory: 'stay', bookingRef: 'MB-1', hostId: 'host', amount: 5000, currency: 'MZN',
  status: 'pending', paysuitePaymentId: 'ps1', ...extra,
});
const otherGuest = { [slotId]: { confirmedUnits: 1, holds: [{ bookingId: 'b9', customerUserId: 'other', units: 1, status: 'confirmed' }] } };

let db: ReturnType<typeof createDb>;
const setup = (o: { booking?: any; payments?: any; slots?: any; listings?: any; seed?: any } = {}) => {
  db = createDb({
    listings: o.listings ?? { villa: { hostId: 'host', status: 'published', maxGuests: 8 } },
    bookings: { b1: booking(o.booking) },
    payments: o.payments ?? { p1: payment() },
    inventory_stay_slots: o.slots ?? {},
    ...o.seed,
  });
  mocks.db = db;
};
const send = (event: string, data: Record<string, any> = {}) => {
  const body: any = { event, data: { id: 'ps1', amount: 5000, ...data } };
  const raw = JSON.stringify(body);
  return paymentService.processPaySuiteWebhook(body, raw, createHmac('sha256', 'late_secret').update(raw).digest('hex'));
};
const alerts = () => Object.values(db.stores.admin_audit_logs).map((a: any) => a.action);
const refunds = () => Object.values(db.stores.refunds) as any[];
const admin = { uid: 'adm', email: 'mozbookinfo@gmail.com', emailVerified: true };

beforeEach(() => {
  vi.stubEnv('PAYSUITE_WEBHOOK_SECRET', 'late_secret');
  memoryBookings.clear();
  memoryStaySlots.clear();
  memoryExperienceSlots.clear();
  mocks.refund.mockReset().mockResolvedValue({ id: 'psr1', status: 'pending' });
  mocks.fetchRefund.mockReset();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('late payment when the space is still free', () => {
  it('confirms the stay and takes the unit', async () => {
    setup();
    expect(await send('payment.success')).toMatchObject({ statusCode: 200, status: 'settled' });
    expect(db.stores.bookings.b1).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect(db.stores.inventory_stay_slots[slotId].holds).toMatchObject([{ bookingId: 'b1', status: 'confirmed' }]);
    expect(mocks.refund).not.toHaveBeenCalled();
  });
  it('takes the unit back when an earlier attempt failed and released it', async () => {
    setup({ booking: { paymentStatus: 'failed', holdExpiresAt: future }, payments: { p1: payment({ status: 'failed' }) } });
    expect((await send('payment.success')).status).toBe('settled');
    expect(db.stores.inventory_stay_slots[slotId].holds).toMatchObject([{ bookingId: 'b1', status: 'confirmed' }]);
  });
  const activity = (capacity: number) => setup({
    payments: { p1: payment({ bookingId: 'a1', bookingCategory: 'activity' }) },
    seed: {
      activities_trips: { dive: { status: 'published', totalCapacity: capacity } },
      activity_bookings: { a1: { activityId: 'dive', hostId: 'host', userId: 'guest', status: 'pending', paymentStatus: 'unpaid', date: day(5), totalGuests: 3, totalAmount: 5000, holdExpiresAt: past } },
    },
  });
  it('confirms an activity only when enough seats are left', async () => {
    activity(3);
    expect((await send('payment.success')).status).toBe('settled');
    activity(2);
    expect((await send('payment.success')).status).toBe('unapplied_refund_requested');
    expect(db.stores.activity_bookings.a1.status).toBe('cancelled');
  });
});

describe('late payment that cannot be applied', () => {
  it('refunds in full, tells the guest and alerts the admins when the dates were taken', async () => {
    setup({ slots: otherGuest });
    expect(await send('payment.success')).toMatchObject({ statusCode: 200, status: 'unapplied_refund_requested' });
    expect(mocks.refund).toHaveBeenCalledWith(expect.objectContaining({ payment_id: 'ps1', amount: 5000 }));
    expect(refunds()).toMatchObject([{ amount: 5000, status: 'pending', paysuiteRefundId: 'psr1', incidentType: 'late_payment' }]);
    expect(db.stores.bookings.b1).toMatchObject({ status: 'cancelled', refundStatus: 'pending', cancellationReason: 'late_payment' });
    expect(db.stores.bookings.b1.operatorFailureNotes).toContain('requested a full refund');
    expect(db.stores.inventory_stay_slots[slotId].holds).toHaveLength(1);
    expect(alerts()).toEqual(['LATE_PAYMENT_REFUND_REQUESTED']);
  });
  it.each([
    ['the booking was cancelled', { booking: { status: 'cancelled', cancellationReason: 'customer_request', operatorFailureNotes: 'Host note.' } }, 'booking_cancelled'],
    ['the start date has passed', { booking: { startDate: day(-1), endDate: day(1) } }, 'start_date_passed'],
    ['the listing is gone', { listings: {} }, 'no_longer_available'],
    ['the listing is no longer published', { listings: { villa: { status: 'suspended' } } }, 'no_longer_available'],
  ])('refunds when %s', async (_name, state, reason) => {
    setup(state);
    expect((await send('payment.success')).status).toBe('unapplied_refund_requested');
    expect(db.stores.payments.p1.unappliedReason).toBe(reason);
    expect(db.stores.bookings.b1.status).toBe('cancelled');
    if (reason === 'booking_cancelled') {
      expect(db.stores.bookings.b1.cancellationReason).toBe('customer_request');
      expect(db.stores.bookings.b1.operatorFailureNotes).toContain('Host note.');
    }
  });
  it('refunds once when PaySuite repeats the message, even at the same moment or after completion', async () => {
    setup({ slots: otherGuest });
    await Promise.all([send('payment.success'), send('payment.success'), send('payment.success')]);
    await send('refund.success', { id: 'psr1', payment_id: 'ps1' });
    expect(db.stores.payments.p1.status).toBe('refunded');
    expect((await send('payment.success')).status).toBe('already_settled');
    expect(mocks.refund).toHaveBeenCalledTimes(1);
    expect(refunds()).toMatchObject([{ status: 'completed' }]);
  });
  it('does not overwrite a refund PaySuite completes before its reply is saved', async () => {
    setup({ slots: otherGuest });
    mocks.refund.mockImplementation(async () => {
      await send('refund.success', { id: 'psr1', payment_id: 'ps1' });
      return { id: 'psr1', status: 'pending' };
    });
    await send('payment.success');
    expect(refunds()[0].status).toBe('completed');
    expect(db.stores.payments.p1).toMatchObject({ status: 'refunded', refundStatus: 'completed' });
    expect(db.stores.bookings.b1.paymentStatus).toBe('refunded');
  });
  it('flags a refused refund for an admin, who can then retry it without counting it twice', async () => {
    setup({ slots: otherGuest });
    mocks.refund.mockRejectedValueOnce(new Error('Insufficient balance'));
    expect(await send('payment.success')).toMatchObject({ statusCode: 200, status: 'unapplied_refund_failed' });
    expect(alerts()).toEqual(['LATE_PAYMENT_REFUND_FAILED_ACTION_NEEDED']);
    expect(refunds()).toMatchObject([{ status: 'failed', failureReason: 'Insufficient balance' }]);
    expect(db.stores.bookings.b1.operatorFailureNotes).toContain('will process it');

    mocks.refund.mockResolvedValue({ id: 'psr2', status: 'pending' });
    await paymentService.createRefundRequest({ bookingId: 'b1', reason: 'retry', incidentType: 'admin_intervention', authenticatedUser: admin });
    await send('refund.success', { id: 'psr2', payment_id: 'ps1' });
    expect(refunds().map((r) => r.status).sort()).toEqual(['completed', 'failed']);
  });
  it('alerts the admins when PaySuite accepts a refund that later fails', async () => {
    setup({ slots: otherGuest });
    await send('payment.success');
    await send('refund.failed', { id: 'psr1', payment_id: 'ps1', reason: 'Wallet closed' });
    expect(alerts()).toContain('REFUND_FAILED_ACTION_NEEDED');
  });
  it('asks PaySuite to resend when availability cannot be checked', async () => {
    setup();
    vi.spyOn(db, 'runTransaction').mockRejectedValueOnce(new Error('UNAVAILABLE'));
    expect((await send('payment.success')).statusCode).toBe(500);
    expect(mocks.refund).not.toHaveBeenCalled();
    expect((await send('payment.success')).status).toBe('settled');
  });
});

describe('two checkouts for one booking', () => {
  const paidTwice = () => setup({
    booking: { status: 'confirmed', paymentStatus: 'paid' },
    payments: { p0: payment({ status: 'paid', paysuitePaymentId: 'ps0' }), p1: payment() },
    slots: { [slotId]: { confirmedUnits: 1, holds: [{ bookingId: 'b1', units: 1, status: 'confirmed' }] } },
  });
  const untouched = () => {
    expect(db.stores.bookings.b1).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect(db.stores.inventory_stay_slots[slotId].holds).toHaveLength(1);
  };
  it('refunds only the second payment and leaves the booking alone', async () => {
    paidTwice();
    expect((await send('payment.success')).status).toBe('unapplied_refund_requested');
    untouched();
    await send('refund.success', { id: 'psr1', payment_id: 'ps1' });
    untouched();
    expect(db.stores.payments).toMatchObject({ p0: { status: 'paid' }, p1: { status: 'refunded' } });
  });
  it('leaves the booking alone when the refund is confirmed by a manual status check', async () => {
    paidTwice();
    await send('payment.success');
    mocks.fetchRefund.mockResolvedValue({ id: 'psr1', status: 'completed' });
    await paymentService.syncPaySuiteRefundStatus(refunds()[0].id);
    untouched();
  });
  it('settles one and refunds the other when both arrive together', async () => {
    setup({ payments: { p1: payment(), p2: payment({ paysuitePaymentId: 'ps2' }) } });
    const results = await Promise.all([send('payment.success'), send('payment.success', { id: 'ps2' })]);
    expect(results.map((r) => r.status).sort()).toEqual(['settled', 'unapplied_refund_requested']);
    expect(mocks.refund).toHaveBeenCalledTimes(1);
    untouched();
  });
  it('retries the failed second refund, and a cancellation never uses it', async () => {
    paidTwice();
    mocks.refund.mockRejectedValueOnce(new Error('down'));
    await send('payment.success');
    await cancelBookingWithOperatorAccountability({
      bookingId: 'b1', bookingCategory: 'stay', cancellationReason: 'operator_inventory_failure', operatorUser: { uid: 'host' },
    } as any);
    expect(mocks.refund).toHaveBeenLastCalledWith(expect.objectContaining({ payment_id: 'ps0' }));
    await paymentService.createRefundRequest({ bookingId: 'b1', reason: 'retry', incidentType: 'duplicate_payment', authenticatedUser: admin });
    expect(mocks.refund).toHaveBeenLastCalledWith(expect.objectContaining({ payment_id: 'ps1' }));
  });
  it('keeps a paid booking when an abandoned checkout fails afterwards', async () => {
    paidTwice();
    await send('payment.failed');
    untouched();
    expect(db.stores.payments.p1.status).toBe('failed');
  });
});
