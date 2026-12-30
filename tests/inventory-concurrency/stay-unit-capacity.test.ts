import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as paymentService from '../../src/server/paymentService';
import {
  checkAndSetInventoryAllocation,
  memoryBookings,
  memoryStaySlots,
  reacquireInventoryHoldForRetry,
  reserveStayInventory,
} from '../../src/server/inventoryService';
import { resolveMozbookStayUnits, resolveTotalStayUnits } from '../../src/utils/stayCapacity';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';

/** Firestore stand-in. Transactions run one at a time and reject reads after writes, as Firestore does. */
function createDb(seed: Record<string, Record<string, any>>) {
  const stores: Record<string, Record<string, any>> = { bookings: {}, inventory_stay_slots: {}, users: {}, ...seed };
  const refFor = (coll: string, id: string): any => ({
    id,
    coll,
    path: `${coll}/${id}`,
    get: async () => {
      const data = stores[coll]?.[id];
      return { id, exists: Boolean(data), data: () => (data ? structuredClone(data) : undefined) };
    },
    set: async (data: any, opts?: any) => write(coll, id, data, opts?.merge),
    update: async (data: any) => write(coll, id, data, true),
  });
  const write = (coll: string, id: string, data: any, merge?: boolean) => {
    stores[coll] ??= {};
    stores[coll][id] = merge ? { ...stores[coll][id], ...data } : { ...data };
  };
  let queue: Promise<unknown> = Promise.resolve();
  return {
    stores,
    collection: (coll: string) => ({
      doc: (id: string) => refFor(coll, id),
      where: vi.fn((field: string, _op: string, value: any) => ({
        get: async () => {
          const docs = Object.entries(stores[coll] || {})
            .filter(([, d]) => d[field] === value)
            .map(([id, d]) => ({ id, data: () => d }));
          return { empty: !docs.length, docs, forEach: (cb: any) => docs.forEach(cb) };
        },
      })),
    }),
    runTransaction(fn: (tx: any) => Promise<any>) {
      const run = async () => {
        const writes: Array<() => void> = [];
        const result = await fn({
          get: async (ref: any) => {
            if (writes.length) throw new Error('Firestore transactions require all reads before writes');
            return ref.get();
          },
          set: (ref: any, data: any, opts?: any) => writes.push(() => write(ref.coll, ref.id, data, opts?.merge)),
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

const villa = { hostId: 'host', status: 'published', price: 5000, maxGuests: 8 };
const lodge = {
  hostId: 'host',
  status: 'published',
  price: 3000,
  maxGuests: 2,
  isMultiUnit: true,
  totalLodgeUnits: 10,
  accommodations: [
    { id: 'chalet', name: 'Chalet', units: 2, price: 6000, active: true },
    { id: 'room', name: 'Room', units: 8, price: 3000, active: true },
  ],
};

let db: ReturnType<typeof createDb>;
const useDb = (seed: Record<string, Record<string, any>>) => {
  db = createDb(seed);
  vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(db as any);
};
const reserve = (listingId: string, guest: string, extra: Record<string, any> = {}): Promise<any> =>
  reserveStayInventory({
    listingId, listingTitle: 'Test', hostId: 'host', startDate: day(5), endDate: day(7), nights: 2,
    adults: 2, children: 0, totalGuests: 2, customerUserId: guest, customerName: guest,
    customerEmail: `${guest}@example.com`, customerPhone: '', totalAmount: 0, ...extra,
  });

beforeEach(() => {
  memoryBookings.clear();
  memoryStaySlots.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('unit counts', () => {
  it('never treats guest capacity as units', () => {
    expect(resolveTotalStayUnits(villa)).toBe(1);
    expect(resolveTotalStayUnits({})).toBe(1);
  });
  it('ignores a guest count that the old dialog saved as units, until the host confirms it', () => {
    const saved = { ...villa, totalLodgeUnits: 8, mozbookAllocatedUnits: 8 };
    expect(resolveMozbookStayUnits(saved)).toBe(1);
    expect(resolveMozbookStayUnits({ ...saved, unitCountConfirmed: true })).toBe(8);
  });
  it('ignores a saved guest count on properties with room types too', () => {
    const oneChalet = { maxGuests: 8, totalLodgeUnits: 8, mozbookAllocatedUnits: 8, accommodations: [{ id: 'chalet', units: 1 }] };
    expect(resolveMozbookStayUnits(oneChalet)).toBe(1);
    expect(resolveMozbookStayUnits({ ...oneChalet, unitCountConfirmed: true })).toBe(8);
    expect(resolveTotalStayUnits({ ...lodge, maxGuests: 10 })).toBe(10);
  });
  it('keeps real unit counts and the MozBook allocation', () => {
    expect(resolveTotalStayUnits(lodge)).toBe(10);
    expect(resolveMozbookStayUnits({ ...lodge, mozbookAllocatedUnits: 4 })).toBe(4);
    expect(resolveTotalStayUnits({ ...villa, totalLodgeUnits: 3 })).toBe(3);
  });
});

describe('single properties', () => {
  it('sells a villa that sleeps 8 only once per night, even when guests book together', async () => {
    useDb({ listings: { villa } });
    const results = await Promise.allSettled(['a', 'b', 'c', 'd'].map((g) => reserve('villa', g)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.statusCode).toBe(409);
  });
  it('reads existing bookings once per reservation, not once per night', async () => {
    useDb({ listings: { villa } });
    const collection = vi.spyOn(db, 'collection');
    await reserve('villa', 'a', { endDate: day(12), nights: 7 });
    const queries = collection.mock.results.filter((r, i) => collection.mock.calls[i][0] === 'bookings' && r.value.where.mock?.calls.length);
    expect(queries).toHaveLength(1);
  });
  it('allows back-to-back stays', async () => {
    useDb({ listings: { villa } });
    await reserve('villa', 'a');
    await expect(reserve('villa', 'b', { startDate: day(7), endDate: day(8) })).resolves.toBeTruthy();
  });
  it('gives a guest their own hold back when they retry the same stay', async () => {
    useDb({ listings: { villa } });
    const first = await reserve('villa', 'a');
    expect((await reserve('villa', 'a')).id).toBe(first.id);
  });
  it('does not hand back a booking for different dates', async () => {
    useDb({ listings: { villa } });
    await reserve('villa', 'a');
    await expect(reserve('villa', 'a', { endDate: day(6), nights: 1 })).rejects.toMatchObject({ statusCode: 409 });
  });
  it('refuses a payment retry once someone else has the night', async () => {
    useDb({ listings: { villa } });
    const lost = await reserve('villa', 'a');
    for (const slot of Object.values(db.stores.inventory_stay_slots)) slot.holds = [];
    await reserve('villa', 'b');
    await expect(reacquireInventoryHoldForRetry(lost.id, 'stay')).rejects.toMatchObject({ statusCode: 409 });
  });
  it('marks the unit count as confirmed when the host saves it', async () => {
    useDb({ listings: { villa } });
    await checkAndSetInventoryAllocation({
      itemId: 'villa', itemType: 'accommodation', totalCapacity: 1, mozbookCapacity: 1,
      blockedDates: [], operatorUser: { uid: 'host' },
    });
    expect(db.stores.listings.villa.unitCountConfirmed).toBe(true);
  });
});

describe('room types', () => {
  it('stops selling a room type when it is full but keeps selling the others', async () => {
    useDb({ listings: { lodge } });
    await reserve('lodge', 'a', { accommodationId: 'chalet' });
    await reserve('lodge', 'b', { accommodationId: 'chalet' });
    await expect(reserve('lodge', 'c', { accommodationId: 'chalet' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(reserve('lodge', 'c', { accommodationId: 'room' })).resolves.toMatchObject({ accommodationId: 'room' });
  });
  it('does not return a chalet hold to a guest who then picks a room', async () => {
    useDb({ listings: { lodge } });
    const chalet = await reserve('lodge', 'a', { accommodationId: 'chalet' });
    const room = await reserve('lodge', 'a', { accommodationId: 'room' });
    expect(room.id).not.toBe(chalet.id);
  });
  it('still respects the overall MozBook allocation', async () => {
    useDb({ listings: { lodge: { ...lodge, mozbookAllocatedUnits: 1 } } });
    await reserve('lodge', 'a', { accommodationId: 'chalet' });
    await expect(reserve('lodge', 'b', { accommodationId: 'room' })).rejects.toMatchObject({ statusCode: 409 });
  });
  it('counts existing bookings, with or without a slot record, against the right room type', async () => {
    const booking = (accommodationId: string) => ({
      listingId: 'lodge', userId: 'old', status: 'confirmed', startDate: day(5), endDate: day(6), accommodationId,
    });
    const oldHold = (bookingId: string) => ({ bookingId, customerUserId: 'old', units: 1, status: 'confirmed' });
    const bookings = { b1: booking('chalet'), b2: booking('chalet'), b3: booking('room') };
    const stay = { endDate: day(6), nights: 1 };
    for (const inventory_stay_slots of [
      {},
      { [`lodge_${day(5)}`]: { confirmedUnits: 3, holds: [oldHold('b1'), oldHold('b2'), oldHold('b3')] } },
    ]) {
      useDb({ listings: { lodge }, bookings: structuredClone(bookings), inventory_stay_slots });
      await expect(reserve('lodge', 'n', { ...stay, accommodationId: 'chalet' })).rejects.toMatchObject({ statusCode: 409 });
      await expect(reserve('lodge', 'n', { ...stay, accommodationId: 'room' })).resolves.toBeTruthy();
    }
  });
  it('refuses a payment retry when that room type has since filled up', async () => {
    useDb({ listings: { lodge } });
    const lost = await reserve('lodge', 'a', { accommodationId: 'chalet' });
    for (const slot of Object.values(db.stores.inventory_stay_slots)) slot.holds = [];
    await reserve('lodge', 'b', { accommodationId: 'chalet' });
    await expect(reacquireInventoryHoldForRetry(lost.id, 'stay')).resolves.toBeTruthy();
    for (const slot of Object.values(db.stores.inventory_stay_slots)) slot.holds = slot.holds.filter((h: any) => h.bookingId !== lost.id);
    await reserve('lodge', 'c', { accommodationId: 'chalet' });
    await expect(reacquireInventoryHoldForRetry(lost.id, 'stay')).rejects.toMatchObject({ statusCode: 409 });
  });
});
