import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, any>());

function assertNoUndefined(value: any, path = ''): void {
  if (value === undefined) throw new Error(`Unsupported field value: undefined (${path})`);
  if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => assertNoUndefined(v, `${path}.${k}`));
  }
}

// In-memory Firestore that, like the real one, rejects undefined values
vi.mock('firebase/firestore', () => {
  const snapOf = (key: string) => ({
    id: key.split('/')[1],
    exists: () => store.has(key),
    data: () => structuredClone(store.get(key)),
  });
  return {
    collection: (_db: unknown, name: string) => ({ name }),
    doc: (_db: unknown, name: string, id: string) => ({ key: `${name}/${id}` }),
    where: (field: string, _op: string, value: unknown) => ({ field, value }),
    documentId: () => '__name__',
    limit: () => null,
    query: (coll: { name: string }, ...filters: any[]) => ({ name: coll.name, filters: filters.filter(Boolean) }),
    getDoc: async (ref: { key: string }) => snapOf(ref.key),
    getDocs: async (q: { name: string; filters: any[] }) => {
      const docs = [...store.keys()]
        .filter((k) => k.startsWith(`${q.name}/`))
        .filter((k) => q.filters.every((f) => store.get(k)[f.field] === f.value))
        .map(snapOf);
      return { empty: docs.length === 0, docs, forEach: (cb: any) => docs.forEach(cb) };
    },
    setDoc: async (ref: { key: string }, data: any) => {
      assertNoUndefined(data);
      store.set(ref.key, structuredClone(data));
    },
    updateDoc: async (ref: { key: string }, data: any) => {
      assertNoUndefined(data);
      if (!store.has(ref.key)) throw new Error('not-found');
      store.set(ref.key, { ...store.get(ref.key), ...structuredClone(data) });
    },
    deleteDoc: async (ref: { key: string }) => void store.delete(ref.key),
  };
});

import { travelGroupService, clearTravelGroupCache } from '../../src/services/travelGroupService';
import {
  buildPlanItemUrl,
  getDefaultSplitMode,
  getTripDateNotes,
  getTripRoute,
  summariseTrip,
  validateCustomShares,
  withTravelGroup,
} from '../../src/utils/tripPlan';

const G = 'tg_1';
const ana = { uid: 'ana', displayName: 'Ana', email: 'ana@example.com' };
const beto = { uid: 'beto', displayName: 'Beto', email: 'beto@example.com' };

const stay = (city: string, from: string, to: string, totalAmount = 10000) => ({
  itemId: `house_${city}`, bookingCategory: 'stay' as const, title: `House in ${city}`, city,
  location: undefined, image: undefined, dateOrStartDate: from, endDate: to, totalAmount, adults: 2, children: 0,
});
const activity = (pricingType: string, totalAmount = 3000) => ({
  itemId: 'act_1', bookingCategory: 'activity' as const, title: 'Ocean safari', city: 'Tofo',
  dateOrStartDate: '2030-01-06', time: '09:00', totalAmount, pricingType, adults: 1, children: 0,
});
const addMember = (u: typeof ana, role: string) =>
  store.set(`group_members/${G}_${u.uid}`, {
    id: `${G}_${u.uid}`, groupId: G, userId: u.uid, displayName: u.displayName, email: u.email, role, status: 'active',
  });
const shares = (link: any) => Object.fromEntries(link.participants.map((p: any) => [p.userId, p.allocatedShareMzn]));

beforeEach(() => {
  const local = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
  });
  store.clear();
  clearTravelGroupCache();
  store.set(`travel_groups/${G}`, {
    id: G, ownerId: 'ana', name: 'Coast', destination: 'Tofo', startDate: '2030-01-01', endDate: '2030-01-10',
  });
  addMember(ana, 'owner');
});

describe('Trip plan', () => {
  it('lets a solo traveller plan several places in date order, paying everything', async () => {
    await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08', 9000), ana);
    await travelGroupService.savePlanItem(G, stay('Ponta do Ouro', '2030-01-01', '2030-01-05', 6000), ana);
    const links = await travelGroupService.getGroupBookings(G, 'ana', ana.email);
    expect(getTripRoute(links)).toEqual(['Ponta do Ouro', 'Tofo']);
    expect(links.map((l) => l.city)).toEqual(['Ponta do Ouro', 'Tofo']);
    expect(summariseTrip(links, 'ana')).toMatchObject({ total: 15000, plannedCount: 2, bookedCount: 0, myShare: 15000 });
  });

  it('shares stays, and only shares activities the host sells as a group hire', async () => {
    addMember(beto, 'member');
    expect(shares(await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08'), ana))).toEqual({ ana: 5000, beto: 5000 });
    expect(shares(await travelGroupService.savePlanItem(G, activity('per_person'), ana))).toEqual({ ana: 3000 });
    expect(shares(await travelGroupService.savePlanItem(G, activity('per_group'), ana))).toEqual({ ana: 1500, beto: 1500 });
    expect(getDefaultSplitMode('activity', undefined)).toBe('individual');
    expect(getDefaultSplitMode('activity', 'per_vehicle')).toBe('equal');
  });

  it('accepts a custom split only when it adds up, and keeps it when the stay is booked', async () => {
    addMember(beto, 'member');
    const planned = await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08'), ana);
    const split = (a: number, b: number) => ({
      mode: 'custom' as const,
      people: [
        { userId: 'ana', displayName: 'Ana', included: true, amount: a },
        { userId: 'beto', displayName: 'Beto', included: true, amount: b },
      ],
    });
    await expect(travelGroupService.updateCostSplit(G, planned.bookingId, split(7000, 2000), 'ana')).rejects.toThrow(/still to assign/);
    await expect(travelGroupService.updateCostSplit(G, planned.bookingId, split(7000, 3000), 'beto')).rejects.toThrow(/Only the trip owner/);
    await travelGroupService.updateCostSplit(G, planned.bookingId, split(7000, 3000), 'ana');

    const book = { bookingId: 'bk_1', bookingCategory: 'stay' as const, bookingRef: 'MB-1', title: 'House', dateOrStartDate: '2030-01-05', planItemId: planned.bookingId };
    const booked = await travelGroupService.linkBookingToGroup(G, { ...book, totalAmount: 10000 }, ana);
    expect(shares(booked)).toEqual({ ana: 7000, beto: 3000 });
    // Saved for friends (not only locally), and the planned item is gone
    expect([...store.keys()].filter((k) => k.startsWith('travel_group_bookings/'))).toEqual([`travel_group_bookings/${G}_bk_1`]);
  });

  it('falls back to an equal split, and says so, when the price changes', async () => {
    const people = [
      { userId: 'a', displayName: 'A', email: '', status: 'included' as const, customShareMzn: 700 },
      { userId: 'b', displayName: 'B', email: '', status: 'included' as const, customShareMzn: 300 },
    ];
    const result = travelGroupService.computeCostAllocation(1200, 'a', 'A', people, 'MZN', 'custom');
    expect(result.splitMode).toBe('equal');
    expect(result.notes).toMatch(/reset to equal/);
    expect(people.map((p: any) => p.allocatedShareMzn)).toEqual([600, 600]);
  });

  it('only lets the owner or the person who added an item change or remove it', async () => {
    addMember(beto, 'member');
    const item = await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08'), ana);
    await expect(travelGroupService.removePlanItem(G, item.bookingId, 'beto')).rejects.toThrow(/Only the trip owner/);
    await expect(travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08'), { uid: 'x', email: 'x@example.com' })).rejects.toThrow(/Only active members/);
    const moved = await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-06', '2030-01-09'), ana, item.bookingId);
    expect(moved.id).toBe(item.id);
    await travelGroupService.removePlanItem(G, item.bookingId, 'ana');
    expect(await travelGroupService.getGroupBookings(G, 'ana', ana.email)).toEqual([]);
  });

  it('shares the new payment status once the booker opens the trip', async () => {
    await travelGroupService.linkBookingToGroup(G, { bookingId: 'bk_2', bookingCategory: 'stay', bookingRef: 'MB-2', title: 'House', dateOrStartDate: '2030-01-05', totalAmount: 100 }, ana);
    store.set('bookings/bk_2', { travelGroupId: G, userId: 'ana', status: 'confirmed', paymentStatus: 'paid' });
    const [link] = await travelGroupService.getGroupBookings(G, 'ana', ana.email);
    expect(link.paymentStatus).toBe('paid');
    await vi.waitFor(() => expect(store.get(`travel_group_bookings/${G}_bk_2`).paymentStatus).toBe('paid'));
  });

  it('flags overlaps, nights without a stay, and dates outside the trip', async () => {
    const a = await travelGroupService.savePlanItem(G, stay('Ponta do Ouro', '2030-01-01', '2030-01-04'), ana);
    const b = await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-06', '2030-01-09'), ana);
    const c = await travelGroupService.savePlanItem(G, stay('Vilankulo', '2030-01-08', '2030-01-12'), ana);
    const notes = getTripDateNotes([c, a, b], '2030-01-01', '2030-01-10');
    expect(notes[a.id]).toBeUndefined();
    expect(notes[b.id]).toEqual(['No stay for 2 nights before this one.']);
    expect(notes[c.id]).toEqual(['These dates overlap with another stay.', 'Outside the trip dates.']);
  });

  it('keeps the trip attached between pages and reopens planned items prefilled', async () => {
    expect(withTravelGroup('/listing/1', '?destination=Tofo&groupId=tg_1')).toBe('/listing/1?groupId=tg_1');
    expect(withTravelGroup('/listing/1?a=1', '?groupId=tg_1')).toBe('/listing/1?a=1&groupId=tg_1');
    expect(withTravelGroup('/listing/1', '')).toBe('/listing/1');
    const item = await travelGroupService.savePlanItem(G, stay('Tofo', '2030-01-05', '2030-01-08'), ana);
    const url = new URL(buildPlanItemUrl(item), 'https://x.test');
    expect(url.pathname).toBe('/listing/house_Tofo');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ groupId: G, planItemId: item.bookingId, checkIn: '2030-01-05', checkOut: '2030-01-08', adults: '2' });
    expect(validateCustomShares([1.5, 8.5], 10)).toMatch(/whole MZN/);
  });
});
