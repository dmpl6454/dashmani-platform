import { mutate } from "swr";

/**
 * Forget every SWR response held in memory. Called when a creator signs in and when they log out.
 *
 * The portal signs in and out with router navigation, so the JS context — and SWR's global cache —
 * survive a creator switch on a shared browser (an agency laptop). Without this, creator B's
 * dashboard, Bookings and Prices first render creator A's cached answers (tracked links, codes,
 * post numbers, typical views, prices) and keep them if B's own request fails.
 *
 * ⚠️ It must be exactly mutate(filter, undefined, { revalidate: false }) — the same helper as the
 * staff and HR portals (apps/internal/src/lib/swr-cache.ts explains why: a bare mutate(filter)
 * only revalidates, and cache.delete() stamps no mutation time, so an old in-flight request
 * would land after the clear). Locked by apps/api/tests/pipeline/bell-session-cache.test.ts.
 */
export function clearSwrCache(): Promise<unknown> {
  return mutate(() => true, undefined, { revalidate: false });
}
