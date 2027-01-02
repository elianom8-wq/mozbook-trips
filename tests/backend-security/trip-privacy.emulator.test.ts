/**
 * Runs the real travelGroupService against the real firestore.rules in the Firestore emulator.
 * A trip is visible only to its creator and to invited people who accepted.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, getDocs, getFirestore, query, setDoc, updateDoc, where,
  type Firestore,
} from 'firebase/firestore';

const session = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/firebase', () => ({ get db() { return session.db; } }));

import { clearTravelGroupCache, travelGroupService as trips } from '../../src/services/travelGroupService';

const PROJECT = process.env.FIREBASE_EMULATOR_PROJECT_ID!;
const [HOST, PORT] = process.env.FIRESTORE_EMULATOR_HOST!.replace(/^https?:\/\//, '').split(':');
const apps: FirebaseApp[] = [];
const dbs: Record<string, Firestore> = {};
const locals: Record<string, Map<string, string>> = {};

const person = (uid: string) => ({ uid, displayName: uid, email: `${uid}@example.com` });
const ana = person('ana');
const beto = person('beto');
const stranger = person('stranger');
const admin = person('admin');

/** Switch browser: each person has their own login and their own local storage. */
function as(who: { uid: string }) {
  session.db = dbs[who.uid];
  const local = (locals[who.uid] ??= new Map());
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
  });
  clearTravelGroupCache();
}
const denied = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'permission-denied' });
const stay = {
  itemId: 'house_1', bookingCategory: 'stay' as const, title: 'House in Tofo', city: 'Tofo',
  dateOrStartDate: '2030-01-02', endDate: '2030-01-05', totalAmount: 10000, adults: 2, children: 0,
};

beforeAll(async () => {
  const res = await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: 'PUT',
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: fs.readFileSync(path.resolve('firestore.rules'), 'utf8') }] } }),
  });
  if (!res.ok) throw new Error(`Rules did not load: ${await res.text()}`);
  for (const p of [ana, beto, stranger, admin, null]) {
    const app = initializeApp({ projectId: PROJECT, apiKey: 'fake' }, p?.uid ?? 'signed-out');
    apps.push(app);
    const db = getFirestore(app);
    connectFirestoreEmulator(db, HOST, Number(PORT), p
      ? { mockUserToken: { sub: p.uid, email: p.email, email_verified: true, ...(p === admin ? { role: 'admin' } : {}) } as any }
      : undefined);
    dbs[p?.uid ?? 'signed-out'] = db;
  }
});
afterAll(() => Promise.all(apps.map((a) => deleteApp(a))));

let tripId: string;
let link: string;
let itemId: string;
beforeEach(async () => {
  await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  Object.keys(locals).forEach((k) => delete locals[k]);
  as(ana);
  tripId = (await trips.createTravelGroup(ana, { name: 'Coast', destination: 'Tofo', startDate: '2030-01-01', endDate: '2030-01-10' })).id;
  itemId = (await trips.savePlanItem(tripId, stay, ana)).id;
  link = (await trips.inviteMember(tripId, ana, 'Beto@Example.com')).token;
});

const everythingIn = (db: Firestore) => [
  getDoc(doc(db, 'travel_groups', tripId)),
  getDocs(collection(db, 'travel_groups')),
  getDocs(query(collection(db, 'group_members'), where('groupId', '==', tripId))),
  getDocs(query(collection(db, 'travel_group_bookings'), where('groupId', '==', tripId))),
  getDoc(doc(db, 'travel_group_bookings', itemId)),
  getDocs(query(collection(db, 'group_invitations'), where('groupId', '==', tripId))),
];

describe('Trip privacy', () => {
  it.each(['stranger', 'admin', 'signed-out', 'beto'])('hides the trip from %s (beto is invited but has not accepted)', async (who) => {
    for (const read of everythingIn(dbs[who])) await denied(read);
  });

  it('shows the whole trip to the creator and to an invited person who accepts', async () => {
    as(beto);
    expect((await trips.getUserPendingInvitations('beto', beto.email)).map((i) => i.token)).toEqual([link]);
    await trips.acceptInvitationByToken(link, beto);
    for (const p of [ana, beto]) {
      as(p);
      expect((await trips.getUserGroups(p.uid, p.email)).map((g) => g.id)).toEqual([tripId]);
      expect((await trips.getGroupMembers(tripId)).map((m) => m.userId).sort()).toEqual(['ana', 'beto']);
      expect((await trips.getGroupBookings(tripId, p.uid, p.email)).map((b) => b.id)).toEqual([itemId]);
    }
    await trips.savePlanItem(tripId, { ...stay, itemId: 'house_2' }, beto);
    // Reopening an old link still leads to the trip
    await trips.acceptInvitationByToken(link, beto);
    expect((await trips.getUserGroups('beto', beto.email))[0].membersCount).toBe(2);
  });

  it('refuses an emailed link opened by someone else', async () => {
    as(stranger);
    await expect(trips.acceptInvitationByToken(link, stranger)).rejects.toThrow('beto@example.com');
    await denied(updateDoc(doc(dbs.stranger, 'group_invitations', link), { status: 'accepted', acceptedByUserId: 'stranger' }));
  });

  it('lets a link sent to a phone number work once only', async () => {
    const phoneLink = (await trips.inviteMember(tripId, ana, '+258 84 000 0000')).token;
    as(beto);
    await trips.acceptInvitationByToken(phoneLink, beto);
    as(stranger);
    await expect(trips.acceptInvitationByToken(phoneLink, stranger)).rejects.toThrow('already been used');
  });

  it('stops outsiders adding themselves, taking over, changing or deleting anything', async () => {
    for (const who of ['stranger', 'admin']) {
      const db = dbs[who];
      const me = { id: `${tripId}_${who}`, groupId: tripId, userId: who, status: 'active' };
      await denied(setDoc(doc(db, 'group_members', me.id), { ...me, role: 'member' }));
      await denied(setDoc(doc(db, 'group_members', me.id), { ...me, role: 'member', invitationId: link }));
      await denied(setDoc(doc(db, 'group_members', me.id), { ...me, role: 'owner' }));
      await denied(updateDoc(doc(db, 'travel_groups', tripId), { ownerId: who }));
      await denied(setDoc(doc(db, 'group_invitations', 'x'.repeat(40)), {
        groupId: tripId, inviterId: who, inviteeIdentifier: who, status: 'pending', createdAt: '2030', expiresAtMs: Date.now() + 1e6,
      }));
      await denied(updateDoc(doc(db, 'travel_group_bookings', itemId), { totalAmountMzn: 1 }));
      await denied(deleteDoc(doc(db, 'travel_group_bookings', itemId)));
    }
  });

  it('only lets the creator invite, and shuts out people who are removed or leave', async () => {
    as(beto);
    await trips.acceptInvitationByToken(link, beto);
    await expect(trips.inviteMember(tripId, beto, 'stranger@example.com')).rejects.toThrow('Only the person who created');

    as(ana);
    await trips.removeMember(tripId, 'beto', 'ana');
    as(beto);
    expect(await trips.getUserGroups('beto', beto.email)).toEqual([]);
    await denied(getDocs(query(collection(dbs.beto, 'travel_group_bookings'), where('groupId', '==', tripId))));
    await denied(updateDoc(doc(dbs.beto, 'group_members', `${tripId}_beto`), { status: 'active' }));
    await trips.acceptInvitationByToken(link, beto);
    expect(await trips.getTravelGroup(tripId)).toBeNull();

    // A fresh invitation lets them back in, and then they can leave
    as(ana);
    const again = (await trips.inviteMember(tripId, ana, beto.email)).token;
    as(beto);
    await trips.acceptInvitationByToken(again, beto);
    expect((await trips.getTravelGroup(tripId))?.id).toBe(tripId);
    await trips.leaveGroup(tripId, 'beto');
    await vi.waitFor(() => denied(getDoc(doc(dbs.beto, 'travel_groups', tripId))));
  });

  it('cancelling an invitation kills its link', async () => {
    await trips.removeMember(tripId, beto.email, 'ana');
    as(beto);
    await expect(trips.acceptInvitationByToken(link, beto)).rejects.toThrow('expired');
  });
});
