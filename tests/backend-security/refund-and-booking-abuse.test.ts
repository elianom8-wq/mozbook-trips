import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ stores: {} as Record<string, Record<string, any>>, refund: vi.fn() }));

vi.mock('firebase-admin/firestore', async (original) => {
  const ref = (coll: string, id: string): any => {
    const write = async (data: any) => { (h.stores[coll] ??= {})[id] = { ...h.stores[coll]?.[id], ...data }; };
    return {
      id,
      get: async () => ({ id, exists: Boolean(h.stores[coll]?.[id]), ref: ref(coll, id), data: () => h.stores[coll]?.[id] }),
      set: write,
      update: write,
    };
  };
  const query = (coll: string, filters: Array<[string, any]>): any => ({
    where: (field: string, _op: string, value: any) => query(coll, [...filters, [field, value]]),
    limit: () => query(coll, filters),
    get: async () => {
      const docs = Object.entries(h.stores[coll] || {})
        .filter(([, d]) => filters.every(([f, v]) => d[f] === v))
        .map(([id, d]) => ({ id, ref: ref(coll, id), data: () => d }));
      return { docs, empty: !docs.length, size: docs.length, forEach: (cb: any) => docs.forEach(cb) };
    },
  });
  const db = {
    settings() {},
    collection: (coll: string) => ({ ...query(coll, []), doc: (id: string) => ref(coll, id) }),
    runTransaction: async (fn: any) =>
      fn({ get: (r: any) => r.get(), set: (r: any, d: any) => r.set(d), update: (r: any, d: any) => r.update(d) }),
  };
  return { ...(await original<any>()), getFirestore: () => db };
});
vi.mock('../../src/server/paysuiteClient', async (original) => ({
  ...(await original<any>()),
  requestPaySuiteRefund: h.refund,
}));

import { createRefundRequest, isUserAdmin } from '../../src/server/paymentService';
import { cancelBookingWithOperatorAccountability, reserveExperienceInventory } from '../../src/server/inventoryService';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';

const day = (n: number) => addDaysToIsoDate(getTodayInMaputoIso(), n);
const guest = { uid: 'guest' };
const host = { uid: 'host' };
const admin = { uid: 'admin', email: 'admin@mozbook.mz', emailVerified: true };

function seed(booking: Record<string, any> = {}) {
  h.stores = {
    bookings: {
      b1: {
        userId: 'guest', hostId: 'host', listingId: 'villa', status: 'confirmed', paymentStatus: 'paid',
        totalAmount: 10000, startDate: day(30), endDate: day(32),
        cancellationSnapshot: { tierId: 'non_refundable', policyVersion: '1', isNonRefundable: true },
        ...booking,
      },
    },
    payments: { p1: { bookingId: 'b1', status: 'paid', amount: 10000, paysuitePaymentId: 'ps1', hostId: 'host' } },
    activities_trips: {
      tour: { hostId: 'host', status: 'published', type: 'activity', title: 'Tour', pricingType: 'per_person', priceAdult: 1000, priceChild: 500, maxGuests: 20 },
    },
  };
}
const cancel = (operatorUser: any, cancellationReason?: string, extra = {}) =>
  cancelBookingWithOperatorAccountability({ bookingId: 'b1', bookingCategory: 'stay', cancellationReason, operatorUser, ...extra } as any);
const debits = () => Object.values(h.stores.operator_inventory_debits || {});

beforeEach(() => {
  seed();
  h.refund.mockReset().mockResolvedValue({ id: 'r1', status: 'completed' });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

describe('direct refunds', () => {
  it.each([['guest', guest], ['host', host]])('are refused for the %s', async (_who, authenticatedUser) => {
    await expect(createRefundRequest({ bookingId: 'b1', reason: 'x', authenticatedUser })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.refund).not.toHaveBeenCalled();
  });
  it('still work for an admin', async () => {
    await expect(createRefundRequest({ bookingId: 'b1', reason: 'x', authenticatedUser: admin })).resolves.toMatchObject({ amount: 10000 });
  });
});

describe('cancellation', () => {
  it.each(['operator_inventory_failure', 'operator_overbooking', 'material_inaccuracy', 'weather', 'mutual_agreement', 'force_majeure', 'duplicate_payment'])(
    'does not let a guest claim %s', async (reason) => {
      await expect(cancel(guest, reason)).rejects.toMatchObject({ statusCode: 403 });
      expect(h.refund).not.toHaveBeenCalled();
      expect(debits()).toEqual([]);
      expect(h.stores.bookings.b1.status).toBe('confirmed');
    });
  it('ignores a guest claiming that the host cancelled', async () => {
    await expect(cancel(guest, 'customer_request', { cancellationInitiator: 'operator' })).resolves.toMatchObject({ refundAmountMzn: 0 });
    expect(debits()).toEqual([]);
  });
  it('treats a guest who gives no reason as a normal cancellation', async () => {
    await expect(cancel(guest)).resolves.toMatchObject({ status: 'cancelled', refundAmountMzn: 0 });
  });
  it('still refunds a guest who is entitled to it', async () => {
    seed({ cancellationSnapshot: null });
    await expect(cancel(guest, 'customer_request')).resolves.toMatchObject({ refundAmountMzn: 10000, refundInitiated: true });
    expect(debits()).toEqual([]);
  });
  it('still refunds the guest and charges the host when the host cancels, whoever the host blames', async () => {
    await expect(cancel(host, 'customer_request', { cancellationInitiator: 'customer' })).resolves.toMatchObject({ refundAmountMzn: 10000 });
    expect(debits()).toMatchObject([{ hostId: 'host', debitAmountMzn: 1500 }]);
  });
  it('lets a host record a no-show only once the stay has started', async () => {
    await expect(cancel(host, 'customer_no_show')).rejects.toMatchObject({ statusCode: 400 });
    seed({ startDate: day(0) });
    await expect(cancel(host, 'customer_no_show')).resolves.toMatchObject({ refundAmountMzn: 0 });
  });
  it('lets an admin record any party and reason', async () => {
    await expect(cancel(admin, 'operator_inventory_failure', { cancellationInitiator: 'operator' })).resolves.toMatchObject({ refundAmountMzn: 10000 });
    expect(debits()).toHaveLength(1);
  });
});

it('grants admin rights by email only when the email is verified', () => {
  expect(isUserAdmin(admin)).toBe(true);
  expect(isUserAdmin({ ...admin, emailVerified: false })).toBe(false);
  expect(isUserAdmin({ uid: 'x', email: 'mozbookinfo@gmail.com' })).toBe(false);
});

describe('activity seats', () => {
  const book = (party: Record<string, any>): Promise<any> =>
    reserveExperienceInventory({
      activityId: 'tour', activityTitle: 'Tour', activityType: 'activity', hostId: 'host', date: day(5), time: '09:00',
      customerUserId: 'guest', customerName: 'G', customerEmail: 'g@example.com', customerPhone: '', totalMzn: 0, pricingType: 'per_person', ...party,
    } as any);

  it.each([
    { totalGuests: 10, adults: 1, children: 0 },
    { totalGuests: 10, adults: 0 },
    { totalGuests: 1, adults: 5, children: -4 },
    { totalGuests: -3 },
    { totalGuests: 0 },
    { totalGuests: 1.5 },
    { totalGuests: 'many' },
  ])('refuses a party that does not add up: %o', async (party) => {
    await expect(book(party)).rejects.toMatchObject({ statusCode: 400 });
    expect(h.stores.activity_bookings).toBeUndefined();
  });
  it('charges for every seat', async () => {
    await expect(book({ totalGuests: 10, adults: 8, children: 2 })).resolves.toMatchObject({ totalMzn: 9000, totalGuests: 10 });
  });
  it('charges adults when the split is not given', async () => {
    await expect(book({ totalGuests: 3 })).resolves.toMatchObject({ totalMzn: 3000, adults: 3 });
  });
  it('does not let the guest choose the pricing type', async () => {
    delete h.stores.activities_trips.tour.pricingType;
    await expect(book({ totalGuests: 4, adults: 4, pricingType: 'per_group' })).resolves.toMatchObject({ totalMzn: 4000 });
  });
});
