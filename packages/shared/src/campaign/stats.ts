/**
 * Views-based numbers for a bookable page: "typical views per post" (the median of its recent
 * posts) and the money maths built on it (cost per 1,000 views, a suggested price).
 *
 * Why the median and not followers or an average: follower counts can be bought and one viral
 * post drags an average far above what a brand should expect. The median is what a post on this
 * page usually gets.
 *
 * ⚠️ A number we do not know is null and renders "—". Never 0 for unknown: a page whose posts we
 * could not read has no typical views, it does not have zero.
 *
 * Pure: imported by the API, the client portal, the creators portal and the staff portals BY
 * MODULE PATH, never through the @dashmani/shared barrel.
 */

export const STATS_FORMATS = ["reel", "post", "carousel"] as const;
export type StatsFormat = (typeof STATS_FORMATS)[number];
/**
 * Keys of the per-format figures: the three formats plus "feed" (feed posts and carousels
 * together). Reels and feed posts are never mixed: a reel usually gets several times the views
 * of a photo, so one standing in for the other would mislead a brand and the planner.
 */
export type StatsKey = StatsFormat | "feed";

/** Newest posts considered per page. */
export const STATS_MAX_POSTS = 20;
/** Posts older than this say little about what a post gets today. */
export const STATS_MAX_AGE_DAYS = 90;
/** A post younger than this is still collecting views; counting it would pull the median down. */
export const STATS_MIN_AGE_HOURS = 48;
/** Fewer measured posts than this is not a "typical" figure, so none is shown. */
export const STATS_MIN_POSTS = 3;

export interface PostSample {
  /** reel | post | carousel, or null when the platform does not tell us. */
  format: StatsFormat | null;
  /** null = the platform publishes no view count for this post. */
  views: number | null;
  /** Likes + comments. null = not published. */
  engagements: number | null;
  postedAt: Date | string | null;
}

export interface FormatStats {
  /** Median views over the posts that have a view count; null below STATS_MIN_POSTS. */
  views: number | null;
  /** Median likes + comments; null below STATS_MIN_POSTS. */
  engagements: number | null;
  /** Posts of this format in the sample. */
  posts: number;
  /** Of those, how many carried a view count. */
  viewPosts: number;
}

export interface PageStats extends FormatStats {
  byFormat: Partial<Record<StatsKey, FormatStats>>;
  newestPostAt: string | null;
  oldestPostAt: string | null;
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Median of the usable numbers (even count: the mean of the middle two, rounded). null when empty. */
export function median(values: ReadonlyArray<number | null | undefined>): number | null {
  const nums = values.filter(isCount).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = nums.length >> 1;
  return nums.length % 2 === 1 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

function formatStats(posts: PostSample[]): FormatStats {
  const views = posts.map((p) => p.views).filter(isCount);
  const eng = posts.map((p) => p.engagements).filter(isCount);
  return {
    views: views.length >= STATS_MIN_POSTS ? median(views) : null,
    engagements: eng.length >= STATS_MIN_POSTS ? median(eng) : null,
    posts: posts.length,
    viewPosts: views.length,
  };
}

const timeOf = (d: Date | string | null): number | null => {
  if (d == null) return null;
  const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isNaN(t) ? null : t;
};

/**
 * The sample a page's numbers are taken over: posts with a known date, old enough to have
 * collected their views, not older than STATS_MAX_AGE_DAYS, newest STATS_MAX_POSTS first.
 */
export function samplePosts(posts: ReadonlyArray<PostSample>, now: Date): PostSample[] {
  const newest = now.getTime() - STATS_MIN_AGE_HOURS * 3600_000;
  const oldest = now.getTime() - STATS_MAX_AGE_DAYS * 86_400_000;
  return posts
    .map((p) => ({ p, t: timeOf(p.postedAt) }))
    .filter((x): x is { p: PostSample; t: number } => x.t != null && x.t <= newest && x.t >= oldest)
    .sort((a, b) => b.t - a.t)
    .slice(0, STATS_MAX_POSTS)
    .map((x) => x.p);
}

/** Typical views and engagement of a page, overall and per format, from its recent posts. */
export function summarisePosts(posts: ReadonlyArray<PostSample>, now: Date): PageStats {
  const sample = samplePosts(posts, now);
  const byFormat: Partial<Record<StatsKey, FormatStats>> = {};
  for (const f of STATS_FORMATS) {
    const own = sample.filter((p) => p.format === f);
    if (own.length > 0) byFormat[f] = formatStats(own);
  }
  const feed = sample.filter((p) => p.format === "post" || p.format === "carousel");
  if (feed.length > 0) byFormat.feed = formatStats(feed);
  const times = sample.map((p) => timeOf(p.postedAt)).filter((t): t is number => t != null);
  return {
    ...formatStats(sample),
    byFormat,
    newestPostAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
    oldestPostAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
  };
}

/** The stored shape (campaign_target_profiles): overall figures plus the per-format JSON. */
export interface StoredStats {
  medianViews: number | null;
  medianEngagements: number | null;
  /** Posts in the sample. */
  postsSampled: number;
  /** Of those, how many carried a view count (what medianViews is the median of). */
  viewPosts: number;
  byFormat: unknown;
}

export interface TypicalViews {
  views: number;
  /**
   * "format" = the median of that format's own posts; "feed" = of the page's feed posts and
   * carousels together (asked for a post or carousel); "all" = of every recent post (only when
   * no format was asked for).
   */
  basis: "format" | "feed" | "all";
  /** How many posts the figure is the median of. */
  posts: number;
}

function storedFormat(byFormat: unknown, format: string): FormatStats | null {
  if (!byFormat || typeof byFormat !== "object") return null;
  const f = (byFormat as Record<string, unknown>)[format];
  if (!f || typeof f !== "object") return null;
  const r = f as Record<string, unknown>;
  return {
    views: isCount(r.views) ? r.views : null,
    engagements: isCount(r.engagements) ? r.engagements : null,
    posts: isCount(r.posts) ? r.posts : 0,
    viewPosts: isCount(r.viewPosts) ? r.viewPosts : 0,
  };
}

const usable = (f: FormatStats | null): f is FormatStats & { views: number } =>
  !!f && f.views != null && f.views > 0 && f.viewPosts >= STATS_MIN_POSTS;

/**
 * What a post of this format usually gets on the page. null = not known.
 *  - reel → the reels' own median, else null;
 *  - post / carousel → its own median, else the feed's (posts and carousels together), else null;
 *  - no format → the median of every recent post.
 * Never a reel figure for a feed post or the other way round (see StatsKey).
 */
export function typicalViewsFor(stats: StoredStats | null | undefined, format: string | null | undefined): TypicalViews | null {
  if (!stats) return null;
  if (format == null) {
    if (stats.medianViews != null && stats.medianViews > 0 && stats.viewPosts >= STATS_MIN_POSTS) {
      return { views: stats.medianViews, basis: "all", posts: stats.viewPosts };
    }
    return null;
  }
  const own = storedFormat(stats.byFormat, format);
  if (usable(own)) return { views: own.views, basis: "format", posts: own.viewPosts };
  if (format === "post" || format === "carousel") {
    const feed = storedFormat(stats.byFormat, "feed");
    if (usable(feed)) return { views: feed.views, basis: "feed", posts: feed.viewPosts };
  }
  return null;
}

/** How a typical-views figure was worked out, in words: "median of 14 recent reels". */
export function typicalViewsBasisText(t: TypicalViews, format: string | null | undefined): string {
  const noun = t.basis === "all" ? "posts" : t.basis === "feed" ? "feed posts" : format === "carousel" ? "carousels" : format === "post" ? "posts" : `${format ?? "post"}s`;
  return `median of ${t.posts} recent ${noun}`;
}

/** Price per 1,000 views, in paise. null when the views are not known. */
export function costPerThousandViewsPaise(pricePaise: number | null | undefined, views: number | null | undefined): number | null {
  if (!isCount(pricePaise) || !isCount(views) || views <= 0) return null;
  return Math.round((pricePaise * 1000) / views);
}

/** Round a rupee amount the way people quote prices: ₹10 steps under ₹1,000, ₹50 under ₹10,000, then ₹100. */
function roundPricePaise(paise: number): number {
  const rupees = paise / 100;
  const step = rupees < 1000 ? 10 : rupees < 10_000 ? 50 : 100;
  return Math.round(rupees / step) * step * 100;
}

/** The lowest price a creator may set (validators/creator.ts `paise`): ₹1. A suggestion is never below ₹100. */
export const SUGGESTED_PRICE_MIN_PAISE = 10_000;
export const SUGGESTED_PRICE_MAX_PAISE = 100_000_000;

/**
 * A price for one post from the page's typical views and a standard rate per 1,000 views.
 * null when either is unknown, or the result is too small to be a sensible price.
 */
export function suggestedPricePaise(views: number | null | undefined, ratePaisePerThousand: number | null | undefined): number | null {
  if (!isCount(views) || !isCount(ratePaisePerThousand) || views <= 0 || ratePaisePerThousand <= 0) return null;
  const price = roundPricePaise((views * ratePaisePerThousand) / 1000);
  if (price < SUGGESTED_PRICE_MIN_PAISE) return null;
  return Math.min(price, SUGGESTED_PRICE_MAX_PAISE);
}

/** a ÷ b as a percentage with two decimals. null when either is unknown or b is 0. */
export function ratioPct(a: number | null | undefined, b: number | null | undefined): number | null {
  if (!isCount(a) || !isCount(b) || b <= 0) return null;
  return Math.round((a / b) * 10_000) / 100;
}

// ── Vetting hints (staff only) ──────────────────────────────────────────────────────────────

/** Below this many followers the ratios are too noisy to say anything. */
export const AUDIENCE_HINT_MIN_FOLLOWERS = 10_000;
/** Typical views under this share of followers suggests bought or inactive followers. */
export const LOW_VIEWS_PCT = 1;
/** Typical likes + comments under this share of followers is unusually quiet. */
export const LOW_ENGAGEMENT_PCT = 0.05;

export type AudienceHint = "few_posts" | "low_views" | "low_engagement";

export const AUDIENCE_HINT_TEXT: Record<AudienceHint, string> = {
  few_posts: "Fewer than 3 recent posts could be measured, so there is no typical figure yet.",
  low_views: "Posts usually reach under 1% of the followers. Check for bought or inactive followers before listing.",
  low_engagement: "Likes and comments are very low for this many followers. Look at a few posts before listing.",
};

/**
 * Things for staff to look at before listing a page. Hints only: a low ratio is a reason to look,
 * never proof, and nothing here is shown to creators or brands.
 */
export function audienceHints(input: { followers: number | null; medianViews: number | null; medianEngagements: number | null; postsSampled: number }): AudienceHint[] {
  const out: AudienceHint[] = [];
  if (input.postsSampled < STATS_MIN_POSTS) return ["few_posts"];
  if (!isCount(input.followers) || input.followers < AUDIENCE_HINT_MIN_FOLLOWERS) return out;
  const viewsPct = ratioPct(input.medianViews, input.followers);
  if (viewsPct != null && viewsPct < LOW_VIEWS_PCT) out.push("low_views");
  const engPct = ratioPct(input.medianEngagements, input.followers);
  if (engPct != null && engPct < LOW_ENGAGEMENT_PCT) out.push("low_engagement");
  return out;
}
