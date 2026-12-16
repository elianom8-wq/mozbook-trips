/**
 * Central feature visibility flags for MozBook.
 *
 * Toggle these flags to temporarily hide or restore customer-facing
 * features without deleting their pages, routes, backend endpoints,
 * or supporting data integrations.
 */
export const FEATURE_FLAGS: {
  /**
   * Controls customer-facing visibility and direct route access for Eateries
   * (`/eateries`, bottom navigation bar tab, footer link, and Discover section).
   */
  readonly SHOW_EATERIES_FEATURE: boolean;
} = {
  SHOW_EATERIES_FEATURE: false,
};
