import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('Customer UI & Services Mock Data Removal Audit', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof localStorage !== 'undefined') {
      localStorage.clear();
    }
  });

  it('Home.tsx no longer imports, merges, or re-exports MOCK_LISTINGS', () => {
    const src = readSrc('src/pages/Home.tsx');
    expect(src).not.toContain('MOCK_LISTINGS');
    expect(src).not.toContain("from '../data/mockListings'");
    expect(src).toContain('setListings(dbListings)');
  });

  it('listingService.getListingById rejects showcase mock IDs instead of returning MOCK_LISTINGS', async () => {
    const src = readSrc('src/services/listingService.ts');
    expect(src).not.toContain('MOCK_LISTINGS');
    expect(src).toContain('isShowcaseListingId(id)');

    const { getListingById } = await import('../../src/services/listingService');
    const mockRes = await getListingById('mock-1');
    expect(mockRes).toBeNull();
  });

  it('Discover.tsx removes hardcoded TOP_DESTINATIONS, HIDDEN_GEMS, Unsplash fallbacks, and fabricated 4.5 rating', () => {
    const src = readSrc('src/pages/Discover.tsx');
    expect(src).not.toContain('TOP_DESTINATIONS');
    expect(src).not.toContain('HIDDEN_GEMS');
    expect(src).not.toContain('images.unsplash.com');
    expect(src).not.toContain('p.rating || 4.5');
    expect(src).not.toContain('verified recent interest & guest ratings');
    // Genuine sections & map preserved
    expect(src).toContain('MOZAMBIQUE_PROVINCES');
    expect(src).toContain('MozambiqueInteractiveMap');
    expect(src).toContain('FEATURE_FLAGS.SHOW_EATERIES_FEATURE');
  });

  it('activityTripService removes INITIAL_ACTIVITIES seed data and returns zero public items without Firestore records', async () => {
    const src = readSrc('src/services/activityTripService.ts');
    expect(src).not.toContain('const INITIAL_ACTIVITIES');
    expect(src).not.toContain('INITIAL_ACTIVITY_IDS');
    expect(src).not.toContain('images.unsplash.com');

    const { getActivitiesTrips, getActivityTripById } = await import('../../src/services/activityTripService');
    const items = await getActivitiesTrips({ status: 'published' });
    expect(items).toEqual([]);
    expect(await getActivityTripById('act-dolphin-ponta')).toBeNull();
    expect(await getActivityTripById('trip-dhow-bazaruto')).toBeNull();
  });

  it('travelGroupService removes INITIAL_DEMO_GROUPS and INITIAL_DEMO_MEMBERS and returns empty list for new visitors', async () => {
    const src = readSrc('src/services/travelGroupService.ts');
    expect(src).not.toContain('INITIAL_DEMO_GROUPS');
    expect(src).not.toContain('INITIAL_DEMO_MEMBERS');
    expect(src).not.toContain('Edson Machel');

    const { travelGroupService } = await import('../../src/services/travelGroupService');
    const groups = await travelGroupService.getUserGroups('brand_new_visitor_uid', 'visitor@example.com');
    expect(groups).toEqual([]);
  });

  it('ListingDetails.tsx and ListingCard.tsx omit fabricated ratings, Superhost badges, default amenities, default guest counts, and Unsplash fallbacks', () => {
    const detailsSrc = readSrc('src/pages/ListingDetails.tsx');
    const cardSrc = readSrc('src/components/ListingCard.tsx');

    expect(detailsSrc).not.toContain("'4.95'");
    expect(detailsSrc).not.toContain('Superhost Status');
    expect(detailsSrc).not.toContain("['wifi', 'ac', 'pool', 'kitchen']");
    expect(detailsSrc).not.toContain('listing.maxGuests || 4');
    expect(detailsSrc).not.toContain('listing.bedrooms || 2');
    expect(detailsSrc).not.toContain('images.unsplash.com');

    expect(cardSrc).not.toContain('(rating ?? 0).toFixed(1)');
    expect(cardSrc).not.toContain('Flexible dates available');
    expect(cardSrc).toContain('hasRating');
  });

  it('MozBookTrips.tsx and TravelPackageDetails.tsx remove Unsplash fallbacks and fake INATUR/OP-REG license number', () => {
    const tripsSrc = readSrc('src/pages/MozBookTrips.tsx');
    const pkgSrc = readSrc('src/pages/TravelPackageDetails.tsx');

    expect(tripsSrc).not.toContain('images.unsplash.com');
    expect(tripsSrc).toContain('typeof activity.rating === \'number\' && activity.rating > 0');

    expect(pkgSrc).not.toContain('images.unsplash.com');
    expect(pkgSrc).not.toContain('INATUR/OP-REG');
  });

  it('SearchModal.tsx, Eateries.tsx, CreateListing.tsx, and CreateActivityTrip.tsx remove misleading popularity labels, AVAILABLE_TRIPS, and hardcoded 4.95 defaults', () => {
    const searchSrc = readSrc('src/components/SearchModal.tsx');
    const eateriesSrc = readSrc('src/pages/Eateries.tsx');
    const createListingSrc = readSrc('src/pages/CreateListing.tsx');
    const createActivitySrc = readSrc('src/pages/CreateActivityTrip.tsx');

    expect(searchSrc).not.toContain('Popular Destinations in Mozambique');
    expect(eateriesSrc).not.toContain('AVAILABLE_TRIPS');
    expect(createListingSrc).not.toContain('rating: 4.95');
    expect(createActivitySrc).not.toContain('rating: 4.95');
    expect(createActivitySrc).not.toContain('reviewsCount: 12');
  });
});
