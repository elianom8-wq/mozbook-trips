import type { ActivityTrip } from '../types/activityTrip';
import type { DiscoverListing, PopularityMap } from '../utils/discoverSections';

export interface DiscoverFeedResponse {
  listings: DiscoverListing[];
  activities: ActivityTrip[];
  popularity: PopularityMap;
}

/** Loads the shared, server-cached Discover inventory. Throws when the server has nothing to serve. */
export async function fetchDiscoverFeed(signal?: AbortSignal): Promise<DiscoverFeedResponse> {
  const res = await fetch('/api/discover', { signal });
  if (!res.ok) throw new Error(`Discover feed unavailable (HTTP ${res.status}).`);
  const data = await res.json();
  if (!data?.success || !Array.isArray(data.listings) || !Array.isArray(data.activities)) {
    throw new Error('Discover feed returned an unexpected response.');
  }
  return { listings: data.listings, activities: data.activities, popularity: data.popularity || {} };
}
