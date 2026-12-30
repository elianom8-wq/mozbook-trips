import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { DefaultNodeImageProcessor, FirebaseAdminStorageUploader, parseBase64DataUri, removeDuplicateListing, runBase64ImageMigration } from '../../src/server/imageMigrationService';

const photo = async (seed: number, opts: { width?: number; height?: number; orientation?: number } = {}) => {
  const { width = 2400, height = 1600, orientation } = opts;
  const buf = await sharp({ create: { width, height, channels: 3, background: { r: seed, g: 90, b: 160 }, noise: { type: 'gaussian', mean: 128, sigma: 20 } } })
    .withMetadata(orientation ? { orientation } : {})
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
};

function setup(listings: Record<string, any>) {
  const files = new Map<string, Buffer>();
  const update = vi.fn(async (id: string, data: any, _precondition?: any) => {
    listings[id] = { ...listings[id], ...data };
  });
  const adminDb = {
    collection: () => ({
      get: async () => ({
        docs: Object.keys(listings).map((id) => ({ id, updateTime: `v-${id}`, data: () => structuredClone(listings[id]) })),
      }),
      doc: (id: string) => ({ update: (data: any, precondition?: any) => update(id, data, precondition) }),
    }),
  };
  const bucket = {
    name: 'bucket',
    file: (path: string) => ({
      save: async (b: Buffer) => void files.set(path, b),
      exists: async () => [files.has(path)],
      getMetadata: async () => [{ size: files.get(path)?.length }],
      delete: async () => void files.delete(path),
    }),
  };
  const run = (extra: Record<string, any> = {}) =>
    runBase64ImageMigration({
      adminDb, storageUploader: new FirebaseAdminStorageUploader(bucket), dryRun: false,
      collections: ['listings'], skipDuplicateHostTitles: false, ...extra,
    });
  return { files, update, run, listings };
}

// Resizing real photos is slow when the whole suite runs at once
describe('moving old photos to file storage', { timeout: 30_000 }, () => {
  it('shrinks each photo and keeps order, labels and photos missing from the labelled list', async () => {
    const [a, b, c] = await Promise.all([photo(10), photo(60), photo(110)]);
    const t = setup({ l1: { hostId: 'h', title: 'House', images: [a, b, c], labeledImages: [{ url: b, label: 'Pool' }, { url: a, label: 'Lounge' }] } });
    expect((await t.run()).failedDocs).toBe(0);
    const after = t.listings.l1;
    expect(after.images).toHaveLength(3);
    expect(after.images.every((u: string) => u.startsWith('https://firebasestorage.googleapis.com/'))).toBe(true);
    expect(after.labeledImages).toEqual([{ imageIndex: 0, label: 'Pool' }, { imageIndex: 1, label: 'Lounge' }, { imageIndex: 2 }]);
    expect(JSON.stringify(after).length).toBeLessThan(20_000);
    const original = parseBase64DataUri(a)!.buffer.length;
    for (const [path, file] of t.files) {
      const meta = await sharp(file).metadata();
      expect(meta.format).toBe('webp');
      expect(file.length).toBeLessThan(original);
      if (path.includes('_thumbnail')) expect(meta.width).toBe(320);
      if (path.includes('_full')) expect(meta.width).toBe(1920);
    }
  });
  it('turns portrait phone photos upright at full size', async () => {
    const parsed = parseBase64DataUri(await photo(10, { orientation: 6 }))!;
    const out = await new DefaultNodeImageProcessor().processVariants(parsed, ['gallery']);
    expect(out).toMatchObject({ naturalWidth: 1600, naturalHeight: 2400 });
    expect(out.variants.gallery).toMatchObject({ width: 1067, height: 1600 });
  });
  it('changes nothing in a trial run and does nothing the second time', async () => {
    const t = setup({ l1: { hostId: 'h', title: 'House', images: [await photo(10)] } });
    expect((await t.run({ dryRun: true })).records[0].status).toBe('dry_run_planned');
    expect(t.update).not.toHaveBeenCalled();
    expect(t.files.size).toBe(0);
    await t.run();
    expect((await t.run()).skippedAlreadyMigrated).toBe(1);
    expect(t.update).toHaveBeenCalledTimes(1);
  });
  it('converts both copies of a duplicated listing', async () => {
    const images = [await photo(10)];
    const t = setup({ l1: { hostId: 'h', title: 'House', images }, l2: { hostId: 'h', title: 'House', images } });
    expect((await t.run()).migratedOrPlannedDocs).toBe(2);
  });
  it('saves the original values first, and leaves the record alone if that fails', async () => {
    const image = await photo(10);
    const t = setup({ l1: { hostId: 'h', title: 'House', images: [image] } });
    const failed = await t.run({ backup: async () => { throw new Error('disk full'); } });
    expect(failed.failedDocs).toBe(1);
    expect(t.listings.l1.images).toEqual([image]);
    expect(t.files.size).toBe(0);
    const backup = vi.fn(async (_entry: any) => {});
    await t.run({ backup });
    expect(backup.mock.calls[0][0]).toMatchObject({ collection: 'listings', docId: 'l1', fields: { images: [image], imageMetadata: null } });
  });
  it('refuses to overwrite a record that changed meanwhile', async () => {
    const t = setup({ l1: { hostId: 'h', title: 'House', images: [await photo(10)] } });
    await t.run();
    expect(t.update.mock.calls[0][2]).toEqual({ lastUpdateTime: 'v-l1' });
  });
  it('never deletes uploaded photos once the record may be using them', async () => {
    const t = setup({ l1: { hostId: 'h', title: 'House', images: [await photo(10)] } });
    const load = async () => ({ version: 1, startedAt: '', updatedAt: '', completedDocKeys: [], migratedHostTitleKeys: [], failedDocKeys: [] });
    const save = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    await t.run({ checkpointStore: { load, save } });
    expect(t.listings.l1.images[0]).toContain('firebasestorage');
    expect(t.files.size).toBe(4);
  });
});

describe('removing a duplicated listing', () => {
  const house = { hostId: 'h', title: 'Beach House' };
  const removal = (seed: Record<string, Record<string, any>>, extra: Record<string, any> = {}) => {
    const stores: Record<string, Record<string, any>> = { listings: { a: house, b: { ...house, title: 'beach  house ' } }, ...seed };
    const docs = (coll: string) =>
      Object.entries(stores[coll] || {}).map(([id, d]) => ({
        id, updateTime: 'v1', data: () => d, ref: { delete: async () => void delete stores[coll][id] },
      }));
    const adminDb = {
      collection: (coll: string) => ({
        get: async () => ({ docs: docs(coll) }),
        doc: (id: string) => ({ get: async () => ({ exists: Boolean(stores[coll]?.[id]) }) }),
        where: (f: string, _op: string, v: any) => ({ get: async () => ({ docs: docs(coll).filter((d) => d.data()[f] === v) }) }),
      }),
    };
    const backup = vi.fn(async () => {});
    return { stores, backup, run: () => removeDuplicateListing({ adminDb, removeId: 'b', keepId: 'a', dryRun: false, backup, ...extra }) };
  };
  it('saves a copy, then removes only the chosen one', async () => {
    const t = removal({});
    await t.run();
    expect(t.backup).toHaveBeenCalledWith('b', expect.objectContaining({ hostId: 'h' }));
    expect(Object.keys(t.stores.listings)).toEqual(['a']);
  });
  it.each([
    ['a trial run', {}, { dryRun: true }, false],
    ['it has a booking', { bookings: { x: { listingId: 'b' } } }, {}, true],
    ['it has reserved dates', { inventory_stay_slots: { x: { itemId: 'b' } } }, {}, true],
    ['it has an offer', { special_offers: { offer_b: {} } }, {}, true],
    ['the other listing is a different property', { listings: { a: { hostId: 'h', title: 'Villa' }, b: house } }, {}, true],
    ['the listing to keep is missing', { listings: { b: house } }, {}, true],
    ['the copy cannot be saved', {}, { backup: async () => { throw new Error('disk full'); } }, true],
  ])('removes nothing when %s', async (_name, seed, extra, throws) => {
    const t = removal(seed as any, extra);
    if (throws) await expect(t.run()).rejects.toThrow();
    else await t.run();
    expect(t.stores.listings.b).toBeTruthy();
  });
});
