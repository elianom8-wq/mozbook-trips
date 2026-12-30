import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiscoverItems,
  filterByProvince,
  formatDealDeadline,
  selectDeals,
  selectFeaturedExperiences,
  selectHiddenGems,
  selectTopDestinations,
  selectTrending,
} from '../../src/utils/discoverSections';
import {
  CATALOG_TTL_MS,
  getDiscoverFeed,
  invalidateDiscoverCatalog,
  resetDiscoverFeedForTests,
  RETRY_AFTER_FAILURE_MS,
  scorePopularity,
  toDiscoverActivity,
  toDiscoverListing,
} from '../../src/server/discoverFeedService';

const TODAY = '2026-12-30';
const NOW = Date.parse('2026-12-30T12:00:00Z');
const MAPUTO = { lat: -25.9692, lng: 32.5732 };

const stay = (id: string, over: any = {}): any => ({
  id, title: id, status: 'published', price: 1000, rating: 0, images: ['x.jpg'], hostId: 'h',
  location: '', description: '', city: 'Maputo', province: 'Maputo Cidade', ...over,
});
const trip = (id: string, over: any = {}): any => ({
  id, title: id, status: 'published', type: 'activity', category: 'Snorkeling', city: 'Tofo',
  duration: '2 hours', pricingType: 'per_person', priceAdult: 500, rating: 0, images: [], ...over,
});
const offer = (endDate: string, price = 1000) => ({
  enabled: true, offerType: 'percentage', discountPercent: 20, originalPrice: price,
  specialPrice: price * 0.8, startDate: '2026-12-01', endDate,
});
const build = (listings: any[], activities: any[] = [], extra: any = {}) =>
  buildDiscoverItems({ listings, activities, todayIso: TODAY, ...extra });
const ids = (items: Array<{ id: string }>) => items.map((i) => i.id);

describe('Discover inventory', () => {
  it('drops unpublished, transfer and fully past inventory', () => {
    const items = build(
      [stay('ok'), stay('draft', { status: 'draft' }), stay('over', { availableTo: '2026-12-29' })],
      [
        trip('taxi', { type: 'transport' }),
        trip('past', { scheduleType: 'specific_dates', specificDates: ['2026-12-01'] }),
        trip('next', { scheduleType: 'specific_dates', specificDates: ['2026-12-01', '2027-01-05'] }),
      ]
    );
    expect(ids(items)).toEqual(['ok', 'next']);
  });

  it('matches provinces for Portuguese names and for activities that only store a town', () => {
    const items = build(
      [stay('city'), stay('prov', { city: 'Matola', province: 'Maputo Província' }), stay('zam', { city: 'Gurué', province: 'Zambézia' })],
      [trip('dive'), trip('pkg', { city: 'Gorongosa National Park & Sofala', type: 'dmc_package' })]
    );
    expect(ids(filterByProvince(items, 'Maputo City'))).toEqual(['city']);
    expect(ids(filterByProvince(items, 'Maputo Province'))).toEqual(['prov']);
    expect(ids(filterByProvince(items, 'Zambézia'))).toEqual(['zam']);
    expect(ids(filterByProvince(items, 'Inhambane'))).toEqual(['dive']);
    expect(ids(filterByProvince(items, 'Sofala'))).toEqual(['pkg']);
  });
});

describe('Discover sections', () => {
  it('Trending ranks stays and trips together by bookings and tops up when bookings are few', () => {
    const items = build(
      [stay('a'), stay('b', { rating: 4.9 }), stay('c'), stay('d'), stay('e')],
      [trip('t')],
      { popularity: { 'exp:t': 1, 'stay:c': 0.5 } }
    );
    const result = ids(selectTrending(items));
    expect(result.slice(0, 3)).toEqual(['t', 'c', 'b']);
    expect(result).toHaveLength(4);
  });

  it('Top Destinations merges spellings of a place and ranks by bookings, not by listing count', () => {
    const items = build(
      [stay('m1'), stay('m2'), stay('m3'), stay('t1', { city: 'Praia do Tofo', province: 'Inhambane' })],
      [trip('t2', { city: 'Barra' })],
      { popularity: { 'exp:t2': 1, 'stay:m1': 0.2 } }
    );
    const [first, second] = selectTopDestinations(items);
    expect(first).toMatchObject({ id: 'tofo', staysCount: 1, experiencesCount: 1 });
    expect(second).toMatchObject({ id: 'maputo', staysCount: 3 });
  });

  it('Hidden Gems keeps lesser-known offers in popular areas only', () => {
    const items = build(
      [
        stay('star', { city: 'Tofo' }),
        stay('quiet', { city: 'Tofo' }),
        stay('remote', { city: 'Smalltown', province: 'Tete' }),
      ],
      [],
      { popularity: { 'stay:star': 1, 'stay:quiet': 0.1 } }
    );
    expect(ids(selectHiddenGems(items))).toEqual(['quiet']);
    expect(selectHiddenGems(items, ['stay:quiet'])).toEqual([]);
  });

  it('Featured Experiences are company packages, multi-day trips and safaris', () => {
    const items = build([], [
      trip('snorkel'),
      trip('half-day', { duration: 'Half Day (4 hrs)' }),
      trip('full-day', { duration: 'Full Day (7-8 hrs)' }),
      trip('package', { type: 'dmc_package' }),
      trip('days', { type: 'trip', duration: '3 Days / 2 Nights' }),
      trip('safari', { type: 'trip', category: 'Safari' }),
    ]);
    expect(ids(selectFeaturedExperiences(items)).sort()).toEqual(['days', 'package', 'safari']);
  });

  it('Deals with no location run from soonest to latest expiry, including distant ones', () => {
    const items = build(
      [
        stay('later', { specialOffer: offer('2027-03-01') }),
        stay('expired', { specialOffer: offer('2026-12-29') }),
        stay('none'),
        stay('soon', { specialOffer: offer('2026-12-31') }),
      ],
      [trip('mid', { specialOffer: offer('2027-01-10', 500) })]
    );
    const deals = selectDeals(items, 4, TODAY);
    expect(deals.map((d) => d.item.id)).toEqual(['soon', 'mid', 'later']);
    expect(deals[0]).toMatchObject({ daysRemaining: 1, currentPrice: 800, discountLabel: '20% OFF' });
  });

  it('Deals put offers near the traveller first and still fill with the rest', () => {
    const items = build(
      [
        stay('tofo-soon', { city: 'Tofo', specialOffer: offer('2026-12-31') }),
        stay('near-later', { specialOffer: offer('2027-02-01') }),
        stay('near-soon', { specialOffer: offer('2027-01-05') }),
      ],
      [],
      { userCoords: MAPUTO }
    );
    expect(selectDeals(items, 4, TODAY).map((d) => d.item.id)).toEqual(['near-soon', 'near-later', 'tofo-soon']);
  });

  it('shows a discounted lodge room as one deal per property', () => {
    const lodge = toDiscoverListing('lodge', {
      title: 'Lodge', status: 'published', price: 1000, city: 'Bilene',
      accommodations: [
        { id: '1', name: 'Chalet', price: 3000, active: true, specialOffer: offer('2027-01-20', 3000) },
        { id: '2', name: 'Tent', price: 1000, active: true, specialOffer: offer('2027-01-02') },
        { id: '3', name: 'Closed', price: 1000, active: false, specialOffer: offer('2026-12-30') },
      ],
    });
    const deals = selectDeals(build([lodge]), 4, TODAY);
    expect(deals.map((d) => d.title)).toEqual(['Lodge – Tent']);
  });

  it('formats deadlines', () => {
    expect([0, 1, 5, null].map(formatDealDeadline)).toEqual(['Ends today', 'Ends tomorrow', '5 days left', null]);
  });
});

describe('Discover feed', () => {
  beforeEach(() => {
    resetDiscoverFeedForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  function fakeDb(data: Record<string, any[]>) {
    const state = { reads: [] as string[], fail: false };
    const collection = (name: string) => {
      const q: any = {
        where: () => q, orderBy: () => q, limit: () => q,
        get: async () => {
          state.reads.push(name);
          if (state.fail) throw new Error('RESOURCE_EXHAUSTED: Quota exceeded.');
          return { docs: (data[name] || []).map((d) => ({ id: d.id, data: () => d })) };
        },
      };
      return q;
    };
    return { state, db: { collection } };
  }

  it('counts only paid bookings, favours recent ones and never exposes raw counts', () => {
    const recent = new Date(NOW - 86_400_000).toISOString();
    const old = new Date(NOW - 80 * 86_400_000).toISOString();
    const paid = { status: 'confirmed', paymentStatus: 'paid' };
    const scores = scorePopularity(
      [
        { key: 'stay:a', ...paid, createdAt: recent },
        { key: 'stay:b', ...paid, createdAt: old },
        { key: 'stay:c', status: 'pending', paymentStatus: 'unpaid', createdAt: recent },
        { key: 'stay:d', status: 'cancelled', paymentStatus: 'paid', createdAt: recent },
        { key: 'stay:e', status: 'confirmed', paymentStatus: 'refunded', createdAt: recent },
      ],
      NOW
    );
    expect(scores['stay:a']).toBe(1);
    expect(scores['stay:b']).toBeLessThan(0.3);
    expect(Object.keys(scores)).toEqual(['stay:a', 'stay:b']);
  });

  it('omits partner contact details', () => {
    const out = JSON.stringify(
      toDiscoverActivity('x', { title: 'X', status: 'published', hostEmail: 'p@x.mz', hostPhone: '+25884' })
    );
    expect(out).not.toContain('p@x.mz');
    expect(out).not.toContain('+25884');
  });

  it('serves many visitors from one read, refreshes after an edit, and survives a quota failure', async () => {
    const { state, db } = fakeDb({ listings: [stay('a')], activities_trips: [trip('t')] });
    const visits = await Promise.all([1, 2, 3].map(() => getDiscoverFeed({ adminDb: db, now: NOW })));
    expect(visits[2].listings[0].id).toBe('a');
    expect(state.reads).toHaveLength(4);

    invalidateDiscoverCatalog();
    await getDiscoverFeed({ adminDb: db, now: NOW + 1000 });
    expect(state.reads).toHaveLength(6);

    state.fail = true;
    const later = NOW + 1000 + CATALOG_TTL_MS;
    const feed = await getDiscoverFeed({ adminDb: db, now: later });
    expect(feed).toMatchObject({ stale: true });
    expect(feed.listings).toHaveLength(1);
    const readsAfterFailure = state.reads.length;
    await getDiscoverFeed({ adminDb: db, now: later + 1000 });
    expect(state.reads).toHaveLength(readsAfterFailure);

    state.fail = false;
    expect((await getDiscoverFeed({ adminDb: db, now: later + RETRY_AFTER_FAILURE_MS })).stale).toBe(false);
  });

  it('fails when nothing was ever loaded, but tolerates missing booking data', async () => {
    const broken = fakeDb({});
    broken.state.fail = true;
    await expect(getDiscoverFeed({ adminDb: broken.db, now: NOW })).rejects.toThrow('Quota');

    resetDiscoverFeedForTests();
    const ok = fakeDb({ listings: [stay('a')] });
    const db = {
      collection: (n: string) =>
        n.includes('bookings') ? { where: () => { throw new Error('denied'); } } : ok.db.collection(n),
    };
    const feed = await getDiscoverFeed({ adminDb: db, now: NOW });
    expect(feed.popularity).toEqual({});
    expect(feed.listings).toHaveLength(1);
  });
});
