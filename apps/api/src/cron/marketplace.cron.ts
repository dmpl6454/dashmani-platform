import { runTargetStatsJob } from "../services/campaign/target-stats.service";
import { runItemStatsJob } from "../services/campaign/item-stats.service";
import { startClickFlusher } from "../services/campaign/tracking.service";

// Creator marketplace background work (2026-12-14):
//  • tracked-link clicks — counted in memory by the /go/:code redirect and written every 30 s
//    (one UPDATE per link, never one row per click);
//  • post results — every 30 min, first run 8 min after boot: views / likes / comments of live
//    creator and YouTube posts (bounded per run; own overlap guard; ITEM_STATS_ENABLED=0 stops it);
//  • typical views — every 3 h, first run 15 min after boot: the median views of each bookable
//    page's recent posts (our own pages from the posts we already sync, creator pages and YouTube
//    through their APIs, bounded per run; TARGET_STATS_ENABLED=0 stops it).
// MARKETPLACE_CRONS_ENABLED=0 stops the two measuring jobs (the ones that call Meta and YouTube).
// The click flusher always runs: it only writes to our database, and without it the counts the
// redirect keeps in memory would be lost. Links themselves are off while TRACKED_LINK_BASE_URL is
// unset in production. Nothing here throws into the event loop.

export function startMarketplaceCrons() {
  startClickFlusher();
  if (process.env.MARKETPLACE_CRONS_ENABLED === "0") return;

  const itemStatsTick = () => {
    runItemStatsJob().catch((err) => console.error("[item-stats] tick failed:", err));
  };
  setTimeout(() => {
    itemStatsTick();
    setInterval(itemStatsTick, 30 * 60_000).unref();
  }, 8 * 60_000).unref();

  const targetStatsTick = () => {
    runTargetStatsJob().catch((err) => console.error("[target-stats] tick failed:", err));
  };
  setTimeout(() => {
    targetStatsTick();
    setInterval(targetStatsTick, 3 * 3600_000).unref();
  }, 15 * 60_000).unref();
}
