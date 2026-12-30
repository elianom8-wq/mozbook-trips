import { describe, expect, it } from 'vitest';
import { handleActivityTripCreate, rejectInlineImages, resolveCreateTarget } from '../../src/server/listingAuthorization';

function createDb(seed: Record<string, Record<string, any>> = {}) {
  const stores: Record<string, Record<string, any>> = { users: {}, listings: {}, activities_trips: {}, ...seed };
  let auto = 0;
  return {
    stores,
    collection: (coll: string) => ({
      doc: (id = `auto_${++auto}`) => ({
        id,
        get: async () => ({ exists: Boolean(stores[coll][id]), data: () => stores[coll][id] }),
        set: async (data: any) => { stores[coll][id] = data; },
      }),
    }),
  };
}

const user = { uid: 'host' } as any;
const KEY = 'form-key-123';
const tour = { type: 'activity', title: 'Dhow trip', priceAdult: 500, status: 'published', idempotencyKey: KEY };
const create = (adminDb: any, data: Record<string, any> = {}, who = user) =>
  handleActivityTripCreate({ adminDb, user: who, data: { ...tour, ...data } });

describe('submitting the same form twice', () => {
  it('keeps one record and takes the latest content while it awaits approval', async () => {
    const db = createDb();
    const first = await create(db);
    const second = await create(db, { title: 'Sunset dhow trip' });
    expect(second.body.id).toBe(first.body.id);
    expect(Object.values(db.stores.activities_trips)).toMatchObject([
      { title: 'Sunset dhow trip', status: 'pending', createdAt: first.body.activity.createdAt },
    ]);
  });

  it.each(['published', 'suspended', 'rejected'])('leaves a %s record untouched', async (status) => {
    const db = createDb();
    const { id } = (await create(db)).body;
    db.stores.activities_trips[id].status = status;
    const again = await create(db, { title: 'Changed' });
    expect(again).toMatchObject({ statusCode: 200, body: { id } });
    expect(db.stores.activities_trips[id]).toMatchObject({ title: 'Dhow trip', status });
  });

  it('keeps different forms, and different hosts using the same key, apart', async () => {
    const db = createDb();
    await create(db);
    await create(db, { idempotencyKey: 'another-form' });
    await create(db, {}, { uid: 'other' } as any);
    expect(Object.keys(db.stores.activities_trips)).toHaveLength(3);
  });

  it('still creates records for clients that send no usable key', async () => {
    const db = createDb();
    const a = await resolveCreateTarget({ adminDb: db, collection: 'listings', ownerId: 'host', idempotencyKey: undefined });
    const b = await resolveCreateTarget({ adminDb: db, collection: 'listings', ownerId: 'host', idempotencyKey: 'x' });
    expect(a.docRef.id).not.toBe(b.docRef.id);
  });
});

it('refuses photos embedded in the record', async () => {
  const photo = 'data:image/jpeg;base64,/9j/4AAQ';
  expect(rejectInlineImages({ labeledImages: [{ url: photo }] })?.statusCode).toBe(400);
  expect(rejectInlineImages({ images: ['https://example.com/a.jpg'] })).toBeNull();
  const db = createDb();
  expect((await create(db, { images: [photo] })).statusCode).toBe(400);
  expect(db.stores.activities_trips).toEqual({});
});
