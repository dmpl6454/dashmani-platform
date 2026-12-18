import { prisma, Prisma } from "@dashmani/db";
import {
  STATS_MAX_AGE_DAYS,
  STATS_MAX_POSTS,
  STATS_MIN_AGE_HOURS,
  STATS_MIN_POSTS,
  summarisePosts,
  typicalViewsFor,
  type PostSample,
  type StatsFormat,
  type StoredStats,
  type TypicalViews,
} from "@dashmani/shared/src/campaign/stats";
import { normalizeLanguages } from "@dashmani/shared/src/campaign/languages";
import { CREATOR_KIND_PLATFORM, type CreatorAssetKind } from "@dashmani/shared/src/validators/creator";
import { AppError } from "../../middleware/error-handler";
import { decryptToken, scrubSecrets } from "../../utils/token-crypto";
import { oauthGraphFetch, makeBudget, type CallBudget, type OauthGraphResult } from "../meta-oauth/oauth-graph";
import { resolveDuplicateAssetIds } from "../meta-oauth/meta-channels.service";
import { creatorConfig } from "../creator/creator-config";
import { creatorMetaAppSecret, creatorMetaConfigured } from "../creator/creator-meta-config";
import { LIVE_CONNECTION_STATUSES } from "../creator/creator-view";
import {
  bdCanCall,
  bdNoteCall,
  classifyGraph,
  clearServerStrikes,
  isTransientGraphFailure,
  marketplaceGraphPaused,
  noteGraphAnswer,
  noteServerStrike,
  pickBdCaller,
  recordPoolUsage,
  youtubeQuotaRefusal,
  ytBlocked,
  ytMarkQuotaSpent,
  ytNoteUnits,
  ytUnitsLeft,
} from "./graph-governor";

/**
 * Creator marketplace — views-based numbers (F1, 2026-12-14).
 *
 * Every bookable page gets a profile row (campaign_target_profiles): the TAGS people set
 * (content languages; for a creator page, the creator's own category suggestion) and the
 * TYPICAL VIEWS a background job measures — the median views of the page's recent posts, overall
 * and per kind of post (stats.ts summarisePosts).
 *
 * Two writers, never touching each other's columns:
 *  • setTargetTags / setTargetLanguages write languages, category and tags_* only;
 *  • refreshTargetStats writes the stats columns only (median_*, posts_sampled, view_posts,
 *    by_format, newest/oldest_post_at, stats_*). A refresh never changes a tag.
 *
 * Where the numbers come from (DESIGN-CHANGES C5):
 *  • OUR Instagram pages: a fresh Graph read of the page's own posts once per 20 h (staff token);
 *    no token or a refusal → the meta_posts figure below.
 *  • OUR Facebook pages (and that Instagram fallback): the posts our Meta sync already stored
 *    (meta_posts) — no API call. A view counts only if it was measured ≥ 48 h after posting: the
 *    sync reads a busy page's posts only while they are new, and a first-hours figure is not what
 *    a post gets.
 *  • Creator Instagram (Facebook login): the creator's own token. Creator Facebook: the page
 *    token, through a ladder of field sets (the inline views and the comments summary are not
 *    proven on a creator token). Creator Instagram added by link: business discovery through one
 *    of OUR Instagram nodes (the scarcest allowance — graph-governor caps it).
 *  • YouTube (our channels and creators'): the uploads playlist, then the videos' statistics.
 *
 * ⚠️ Nothing here writes a meta_* table, a creator connection's status, or a creator asset.
 * ⚠️ A number we don't know is NULL, never 0. A throttle, a timeout or a spent budget is not a
 * fact about a page: it never stamps "attempted", never stores an error.
 */

export type TargetType = "meta_asset" | "social_account" | "creator_asset";
export const TARGET_TYPES_LIST: readonly TargetType[] = ["meta_asset", "social_account", "creator_asset"];

/** Brands (catalogue, planner) treat figures older than this as unknown. Staff and creators see "as of <date>". */
export const STATS_FRESH_DAYS = 7;
/** A page is read again at most this often (our pages and creator pages with a token). */
export const STATS_REFRESH_HOURS = 20;
/** Pages read through business discovery (the scarce shared allowance) refresh this often. */
export const BD_REFRESH_HOURS = 72;
/** Pages of creators still setting up are read this often. */
export const DRAFT_REFRESH_DAYS = 7;

/** Staff label for business-discovery figures (DESIGN-CHANGES C5). */
export const BUSINESS_DISCOVERY_NOTE = "Reel views from Instagram may include Facebook views of reels shared to Facebook.";
/** creator-metrics' text for a Facebook Page it lost access to: such pages are not read here. */
const LOST_PAGE_ACCESS = "Facebook no longer gives us access to this Page";

const HOUR = 3600_000;
const DAY = 86_400_000;

export const profileKey = (targetType: string, targetId: string) => `${targetType}:${targetId}`;

// ── Reading profiles ─────────────────────────────────────────────────────────────────────────

export interface TargetProfileView {
  targetType: TargetType;
  targetId: string;
  platform: string;
  /** Content language codes (normalised). Empty when none are set, or set by a creator who no longer owns the page. */
  languages: string[];
  /**
   * The page's own category on its profile. For a creator page this is the creator's SUGGESTION
   * (shown to staff only); brands and the planner use the staff category on the rate card.
   */
  category: string | null;
  tagsUpdatedAt: Date | null;
  /** "creator:<id>" or "staff:<id>". */
  tagsUpdatedBy: string | null;
  /** null = never measured (or the figures were cleared). */
  stats: StoredStats | null;
  statsFetchedAt: Date | null;
  statsAttemptedAt: Date | null;
  statsSource: string | null;
  /** Staff-facing reason the last read failed (scrubbed). Never shown to a creator. */
  statsError: string | null;
  newestPostAt: Date | null;
}

const PROFILE_SELECT = {
  targetType: true,
  targetId: true,
  platform: true,
  languages: true,
  category: true,
  tagsUpdatedAt: true,
  tagsUpdatedBy: true,
  medianViews: true,
  medianEngagements: true,
  postsSampled: true,
  viewPosts: true,
  byFormat: true,
  newestPostAt: true,
  statsSource: true,
  statsFetchedAt: true,
  statsAttemptedAt: true,
  statsError: true,
} as const;

type ProfileRow = Prisma.CampaignTargetProfileGetPayload<{ select: typeof PROFILE_SELECT }>;

function whereForKeys(keys: ReadonlyArray<{ targetType: string; targetId: string }>): Prisma.CampaignTargetProfileWhereInput {
  const byType = new Map<string, Set<string>>();
  for (const k of keys) {
    if (!k?.targetType || !k.targetId) continue;
    const ids = byType.get(k.targetType) ?? new Set<string>();
    ids.add(k.targetId);
    byType.set(k.targetType, ids);
  }
  return { OR: [...byType.entries()].map(([targetType, ids]) => ({ targetType, targetId: { in: [...ids] } })) };
}

/**
 * Tags a creator set count only while that creator still owns the page (a page can change hands:
 * a link-page takeover, a discovery takeover). Staff tags always count.
 */
function creatorTagsValid(tagsUpdatedBy: string | null, currentOwner: string | null | undefined): boolean {
  if (!tagsUpdatedBy || !tagsUpdatedBy.startsWith("creator:")) return true;
  return currentOwner != null && tagsUpdatedBy === `creator:${currentOwner}`;
}

function toView(r: ProfileRow, owner: string | null | undefined): TargetProfileView {
  const valid = r.targetType !== "creator_asset" || creatorTagsValid(r.tagsUpdatedBy, owner);
  const measured = r.statsSource != null;
  return {
    targetType: r.targetType as TargetType,
    targetId: r.targetId,
    platform: r.platform,
    languages: valid ? normalizeLanguages(r.languages) : [],
    category: valid ? r.category : null,
    tagsUpdatedAt: r.tagsUpdatedAt,
    tagsUpdatedBy: r.tagsUpdatedBy,
    stats: measured
      ? { medianViews: r.medianViews, medianEngagements: r.medianEngagements, postsSampled: r.postsSampled, viewPosts: r.viewPosts, byFormat: r.byFormat ?? null }
      : null,
    statsFetchedAt: r.statsFetchedAt,
    statsAttemptedAt: r.statsAttemptedAt,
    statsSource: r.statsSource,
    statsError: r.statsError,
    newestPostAt: r.newestPostAt,
  };
}

/** Strict: a database error is thrown (used by the tag writers, which must not pretend). */
async function loadProfiles(keys?: ReadonlyArray<{ targetType: string; targetId: string }>): Promise<Map<string, TargetProfileView>> {
  const out = new Map<string, TargetProfileView>();
  if (keys && keys.length === 0) return out;
  const rows = await prisma.campaignTargetProfile.findMany({ where: keys ? whereForKeys(keys) : {}, select: PROFILE_SELECT });
  // The current owner of every creator page whose tags a creator set (one small lookup).
  const creatorTagged = rows.filter((r) => r.targetType === "creator_asset" && r.tagsUpdatedBy?.startsWith("creator:"));
  const ownerOf = new Map<string, string>();
  if (creatorTagged.length) {
    const assets = await prisma.creatorAsset.findMany({
      where: { id: { in: creatorTagged.map((r) => r.targetId) } },
      select: { id: true, creatorId: true },
    });
    for (const a of assets) ownerOf.set(a.id, a.creatorId);
  }
  for (const r of rows) out.set(profileKey(r.targetType, r.targetId), toView(r, ownerOf.get(r.targetId)));
  return out;
}

let lastProfileWarnAt = 0;

/**
 * The profiles of these targets (all when keys is omitted), keyed `${targetType}:${targetId}`.
 *
 * ⚠️ FAIL-OPEN: the catalogue, the rate-card grid, the creator Prices page and the staff creator
 * page all read this, and none of them may break because of it (a slow query, or the table not
 * there yet). Any error → an empty map (no figures, no tags) and one warning per 10 minutes.
 */
export async function getTargetProfiles(keys?: ReadonlyArray<{ targetType: string; targetId: string }>): Promise<Map<string, TargetProfileView>> {
  try {
    return await loadProfiles(keys);
  } catch (e) {
    const now = Date.now();
    if (now - lastProfileWarnAt > 10 * 60_000) {
      lastProfileWarnAt = now;
      console.warn(`[target-stats] could not read page profiles — showing no typical views or tags: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`);
    }
    return new Map();
  }
}

/** Measured within STATS_FRESH_DAYS. */
export function isStatsFresh(fetchedAt: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!fetchedAt) return false;
  const t = (fetchedAt instanceof Date ? fetchedAt : new Date(fetchedAt)).getTime();
  return Number.isFinite(t) && now.getTime() - t <= STATS_FRESH_DAYS * DAY;
}

/** The figures brands may see: only when measured within the last STATS_FRESH_DAYS, else null ("—"). */
export function freshStats(view: TargetProfileView | null | undefined, now: Date = new Date()): StoredStats | null {
  return view?.stats && isStatsFresh(view.statsFetchedAt, now) ? view.stats : null;
}

export interface StatsSummary {
  /** Per kind of post: what a post of that kind usually gets (null = not known). */
  typicalViews: Record<StatsFormat, TypicalViews | null>;
  /** Median of every recent post (reels and feed posts mixed) — for staff ratios only. */
  medianViews: number | null;
  medianEngagements: number | null;
  postsSampled: number;
  viewPosts: number;
  newestPostAt: string | null;
  /** When the figures were measured ("as of"). */
  fetchedAt: string | null;
  source: string | null;
  /** Brands see these figures (measured within STATS_FRESH_DAYS); false = brands see "—". */
  fresh: boolean;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** The figures for staff and the page's own creator (with their date). null = never measured. */
export function statsSummary(view: TargetProfileView | null | undefined, now: Date = new Date()): StatsSummary | null {
  const s = view?.stats;
  if (!view || !s) return null;
  return {
    typicalViews: { reel: typicalViewsFor(s, "reel"), post: typicalViewsFor(s, "post"), carousel: typicalViewsFor(s, "carousel") },
    medianViews: s.medianViews,
    medianEngagements: s.medianEngagements,
    postsSampled: s.postsSampled,
    viewPosts: s.viewPosts,
    newestPostAt: iso(view.newestPostAt),
    fetchedAt: iso(view.statsFetchedAt),
    source: view.statsSource,
    fresh: isStatsFresh(view.statsFetchedAt, now),
  };
}

export type StatsState = "ok" | "measuring" | "too_few_posts" | "no_views" | "failed";

/**
 * Where a page's typical views stand, for the creator (one fixed sentence each on the Prices page).
 * Never the raw error: that is for staff.
 */
export function statsStateOf(view: TargetProfileView | null | undefined): StatsState {
  if (view?.stats) {
    if (view.stats.postsSampled < STATS_MIN_POSTS) return "too_few_posts";
    if (view.stats.viewPosts < STATS_MIN_POSTS) return "no_views";
    return "ok";
  }
  if (view?.statsAttemptedAt && view.statsError) return "failed";
  return "measuring";
}

/** Staff label for figures that need one (business discovery), else null. */
export function statsNoteFor(view: TargetProfileView | null | undefined): string | null {
  return view?.statsSource === "business_discovery" ? BUSINESS_DISCOVERY_NOTE : null;
}

// ── Tags ─────────────────────────────────────────────────────────────────────────────────────

interface TargetInfo {
  platform: string;
  /** The page's current owner (creator pages only). */
  creatorId: string | null;
}

/** The target's platform (and current owner). 404 when it doesn't exist (or, for a creator page, is disconnected). */
export async function targetInfo(targetType: TargetType, targetId: string): Promise<TargetInfo> {
  const found = (await targetInfos([{ targetType, targetId }])).get(profileKey(targetType, targetId));
  if (!found) throw new AppError(404, "NOT_FOUND", "That page or account wasn't found.");
  return found;
}

async function targetInfos(keys: ReadonlyArray<{ targetType: TargetType; targetId: string }>): Promise<Map<string, TargetInfo>> {
  const ids = (type: TargetType) => [...new Set(keys.filter((k) => k.targetType === type).map((k) => k.targetId))];
  const metaIds = ids("meta_asset");
  const socialIds = ids("social_account");
  const creatorIds = ids("creator_asset");
  const [meta, social, creator] = await Promise.all([
    metaIds.length ? prisma.metaAsset.findMany({ where: { id: { in: metaIds } }, select: { id: true, kind: true } }) : [],
    socialIds.length
      ? prisma.socialAccount.findMany({ where: { id: { in: socialIds } }, select: { id: true, platform: { select: { slug: true } } } })
      : [],
    creatorIds.length
      ? prisma.creatorAsset.findMany({ where: { id: { in: creatorIds }, disconnectedAt: null }, select: { id: true, kind: true, creatorId: true } })
      : [],
  ]);
  const out = new Map<string, TargetInfo>();
  for (const m of meta) out.set(profileKey("meta_asset", m.id), { platform: m.kind === "FACEBOOK_PAGE" ? "facebook" : "instagram", creatorId: null });
  for (const s of social) out.set(profileKey("social_account", s.id), { platform: s.platform.slug.slice(0, 16), creatorId: null });
  for (const c of creator) {
    out.set(profileKey("creator_asset", c.id), { platform: CREATOR_KIND_PLATFORM[c.kind as CreatorAssetKind] ?? c.kind.slice(0, 16), creatorId: c.creatorId });
  }
  return out;
}

const cleanCategory = (c: string | null | undefined): string | null => {
  const v = (c ?? "").trim().slice(0, 60);
  return v ? v : null;
};

async function invalidateCatalogue() {
  // Lazy: rate-card.service imports this module.
  const { invalidateCatalogueCache } = await import("./rate-card.service");
  invalidateCatalogueCache();
}

/**
 * Set a page's languages (and, for a creator, their category suggestion). Creates the profile row
 * when missing. Never touches the stats columns.
 *
 *  • actor "creator:<id>": `category` undefined = keep their own earlier suggestion (but not
 *    anyone else's); null / "" = clear it.
 *  • actor "staff:<id>": `category` is NOT stored here — the category brands see is the staff
 *    category on the rate cards (rate-card.service setTargetCategory). A creator's suggestion is
 *    kept while it is still valid (its creator still owns the page), else cleared.
 */
export async function setTargetTags(
  targetType: TargetType,
  targetId: string,
  input: { languages: string[]; category?: string | null },
  actor: string,
): Promise<TargetProfileView> {
  const target = await targetInfo(targetType, targetId);
  const languages = normalizeLanguages(input.languages);
  const where = { targetType_targetId: { targetType, targetId } };
  const existing = await prisma.campaignTargetProfile.findUnique({ where, select: { tagsUpdatedBy: true } });
  let category: string | null | undefined;
  if (actor.startsWith("creator:")) {
    if (input.category !== undefined) category = cleanCategory(input.category);
    else category = existing?.tagsUpdatedBy === actor ? undefined : null;
  } else {
    category = creatorTagsValid(existing?.tagsUpdatedBy ?? null, target.creatorId) ? undefined : null;
  }
  const now = new Date();
  await prisma.campaignTargetProfile.upsert({
    where,
    create: { targetType, targetId, platform: target.platform, languages, category: category ?? null, tagsUpdatedAt: now, tagsUpdatedBy: actor },
    update: { languages, ...(category !== undefined ? { category } : {}), tagsUpdatedAt: now, tagsUpdatedBy: actor },
  });
  await invalidateCatalogue();
  const view = (await loadProfiles([{ targetType, targetId }])).get(profileKey(targetType, targetId));
  if (!view) throw new AppError(500, "INTERNAL_ERROR", "The tags were saved but could not be read back.");
  return view;
}

/**
 * Staff set the same languages on many pages at once (the rate-card grid's "Set languages").
 * Every target must exist (400 UNKNOWN_TARGETS lists the missing ones; nothing is written then).
 */
export async function setTargetLanguages(
  targets: ReadonlyArray<{ targetType: TargetType; targetId: string }>,
  languagesIn: string[],
  staffId: string,
): Promise<{ updated: number; targets: Array<{ targetType: TargetType; targetId: string; languages: string[] }> }> {
  const seen = new Set<string>();
  const unique = targets.filter((t) => {
    const k = profileKey(t.targetType, t.targetId);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const infos = await targetInfos(unique);
  const unknown = targets
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !infos.has(profileKey(t.targetType, t.targetId)));
  if (unknown.length) {
    throw new AppError(
      400,
      "UNKNOWN_TARGETS",
      unknown.length === 1 ? "One of these accounts no longer exists. Refresh the page." : `${unknown.length} of these accounts no longer exist. Refresh the page.`,
      unknown.slice(0, 50).map(({ t, i }) => ({ field: `targets.${i}`, message: `${t.targetType} ${t.targetId} was not found` })),
    );
  }
  const languages = normalizeLanguages(languagesIn);
  const actor = `staff:${staffId}`;
  const now = new Date();
  const existing = await prisma.campaignTargetProfile.findMany({
    where: whereForKeys(unique.filter((t) => t.targetType === "creator_asset")),
    select: { targetType: true, targetId: true, tagsUpdatedBy: true },
  });
  const taggedBy = new Map(existing.map((e) => [profileKey(e.targetType, e.targetId), e.tagsUpdatedBy]));
  await prisma.$transaction(
    unique.map((t) => {
      const info = infos.get(profileKey(t.targetType, t.targetId))!;
      // A suggestion left by a creator who no longer owns the page is cleared with this write.
      const stale = t.targetType === "creator_asset" && !creatorTagsValid(taggedBy.get(profileKey(t.targetType, t.targetId)) ?? null, info.creatorId);
      return prisma.campaignTargetProfile.upsert({
        where: { targetType_targetId: { targetType: t.targetType, targetId: t.targetId } },
        create: { targetType: t.targetType, targetId: t.targetId, platform: info.platform, languages, tagsUpdatedAt: now, tagsUpdatedBy: actor },
        update: { languages, ...(stale ? { category: null } : {}), tagsUpdatedAt: now, tagsUpdatedBy: actor },
      });
    }),
  );
  await invalidateCatalogue();
  return { updated: unique.length, targets: unique.map((t) => ({ targetType: t.targetType, targetId: t.targetId, languages })) };
}

/**
 * Delete the profiles of creator pages that are being deleted (the 30-day purge, Meta data
 * deletion) — in the caller's transaction, so a page's figures and tags go with the page.
 * Returns how many rows went. ⚠️ The table check keeps the caller's transaction alive where the
 * marketplace DDL isn't applied yet (a failed statement would abort the whole transaction).
 */
export async function deleteCreatorPageProfiles(assetIds: string[], tx: Prisma.TransactionClient = prisma): Promise<number> {
  const ids = [...new Set(assetIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('campaign_target_profiles') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return 0;
  const r = await tx.campaignTargetProfile.deleteMany({ where: { targetType: "creator_asset", targetId: { in: ids } } });
  return r.count;
}

// ── Measuring (the background job) ─────────────────────────────────────────────────────────

export interface RefreshOutcome {
  /** Our own pages whose figures were written (changed rows only for the meta_posts part). */
  network: number;
  /** Creator pages measured (Instagram / Facebook). */
  creators: number;
  /** YouTube channels measured (ours and creators'). */
  youtube: number;
  /** Pages whose read failed (stamped, last figures kept). */
  failed: number;
  /** Graph calls made, all pools. */
  callsUsed: number;
  ytUnitsUsed: number;
  /** Meta asked us to slow down (the app-wide pause is in force). */
  rateLimited: boolean;
}

type PoolName = "creator" | "staff" | "bd";

interface RunCtx {
  now: Date;
  pools: Record<PoolName, CallBudget>;
  startUsed: Record<PoolName, number>;
  ytUnitsMax: number;
  ytUnitsUsed: number;
  ytStopped: boolean;
  graphStopped: boolean;
  unreachableStreak: number;
  /** Connections whose token Meta refused this run (their other pages are skipped). */
  lapsed: Set<string>;
  /** Tokens Meta throttled this run (code 17). */
  throttledTokens: Set<string>;
  out: RefreshOutcome;
  changed: boolean;
}

/** A non-negative whole number from the environment, else the fallback (read at call time). */
const envInt = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

type PageResult =
  | { kind: "ok"; samples: PostSample[]; source: string }
  /** Nothing is known about the page: no stamp, no error, try again next run. */
  | { kind: "transient" }
  /** A real failure: stamp attempted + the error, keep the last figures. */
  | { kind: "failed"; error: string }
  /** The page can't be read any more (Instagram no longer shows it publicly): clear the figures. */
  | { kind: "cleared"; error: string };

const TRANSIENT: PageResult = { kind: "transient" };

const nn = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** Likes + comments: null when both are unknown, the known one when one is. */
function engagementsOf(likes: unknown, comments: unknown): number | null {
  const l = nn(likes);
  const c = nn(comments);
  if (l == null && c == null) return null;
  return (l ?? 0) + (c ?? 0);
}

function insightValue(raw: unknown, name: string): number | null {
  const data = (raw as { data?: Array<{ name?: string; values?: Array<{ value?: unknown }> }> } | undefined)?.data;
  return nn(data?.find((d) => d?.name === name)?.values?.[0]?.value);
}

/** Instagram: REELS → reel; FEED carousel → carousel; FEED → post. Unknown → null. */
export function igFormat(productType: string | null | undefined, mediaType: string | null | undefined): StatsFormat | null {
  const p = String(productType ?? "").toUpperCase();
  const m = String(mediaType ?? "").toUpperCase();
  if (p === "REELS") return "reel";
  if (p === "FEED" || p === "") {
    if (m === "CAROUSEL_ALBUM") return "carousel";
    if (p === "FEED" || m === "IMAGE") return "post";
  }
  return null;
}

/** Facebook: a /reel/ link is a reel, anything else a post. */
export const fbFormat = (permalink: string | null | undefined): StatsFormat => (/\/reels?\//i.test(permalink ?? "") ? "reel" : "post");

/** ISO-8601 duration (PT1M5S) → seconds; null when unreadable. */
export function isoDurationSeconds(raw: string | null | undefined): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(raw ?? ""));
  if (!m) return null;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Math.round(Number(m[4] ?? 0));
}

/** YouTube: up to 60 s is a Short (reel), over 3 min a video (post); in between it can't be told. */
export function youtubeFormat(seconds: number | null): StatsFormat | null {
  if (seconds == null || seconds <= 0) return null;
  if (seconds <= 60) return "reel";
  if (seconds > 180) return "post";
  return null;
}

/** The read window: posts at least 48 h old and at most 90 days old (unix seconds). */
function windowOf(now: Date) {
  const until = Math.floor((now.getTime() - STATS_MIN_AGE_HOURS * HOUR) / 1000);
  const since = Math.floor((now.getTime() - STATS_MAX_AGE_DAYS * DAY) / 1000);
  return { since, until };
}

const clipError = (s: string) => {
  const v = scrubSecrets(s).replace(/\s+/g, " ").trim();
  return v.length > 300 ? `${v.slice(0, 299)}…` : v;
};

/**
 * One Graph call, through the brakes: the app-wide pause, the pool's budget and (business
 * discovery) the shared caps. null = not asked (paused, budget spent, capped) — never a fact about
 * the page. Every answer goes to the governor.
 */
async function graph<T>(
  ctx: RunCtx,
  pool: PoolName,
  path: string,
  params: Record<string, string | number | undefined>,
  token: string,
  label: string,
  appSecret?: string,
): Promise<OauthGraphResult<T> | null> {
  if (ctx.graphStopped) return null;
  if (marketplaceGraphPaused()) {
    ctx.graphStopped = true;
    ctx.out.rateLimited = true;
    return null;
  }
  const budget = ctx.pools[pool];
  if (budget.used >= budget.max) return null;
  if (pool === "bd" && !bdCanCall().ok) return null;
  const r = await oauthGraphFetch<T>(path, params, token, { label, budget, appSecret, recordUsage: false });
  if (pool === "bd") bdNoteCall(r);
  else noteGraphAnswer(r);
  const kind = classifyGraph(r);
  if (kind === "app_throttle") {
    ctx.out.rateLimited = true;
    ctx.graphStopped = true;
  }
  if (kind === "unreachable" && r.error !== "call budget exhausted") {
    // Three answers lost in a row: the network (or Meta) is down — don't spend the run on timeouts.
    if (++ctx.unreachableStreak >= 3) ctx.graphStopped = true;
  } else ctx.unreachableStreak = 0;
  return r;
}

/** A refused read → what it means for the page. */
function failureOf(ctx: RunCtx, r: OauthGraphResult<unknown>, tokenKey: string | null, connectionKey: string | null): PageResult {
  const kind = classifyGraph(r);
  if (isTransientGraphFailure(kind)) {
    if (kind === "token_throttle" && tokenKey) ctx.throttledTokens.add(tokenKey);
    return TRANSIENT;
  }
  if (kind === "auth") {
    if (connectionKey) ctx.lapsed.add(connectionKey);
    return { kind: "failed", error: "Meta no longer accepts this connection's token — it needs reconnecting" };
  }
  return { kind: "failed", error: r.error ? `Meta refused the read: ${r.error}` : `Meta refused the read (HTTP ${r.status})` };
}

const OBJECT_GONE = /does not exist|unsupported get request|cannot be loaded/i;

/** A refusal of one of the fields asked for (insights, a summary), not of the object itself. */
function isFieldError(r: OauthGraphResult<unknown>): boolean {
  if (r.ok || r.status === 0 || r.authInvalid || r.rateLimited) return false;
  if (OBJECT_GONE.test(r.error ?? "")) return false;
  const c = r.errorCode;
  return c === 100 || c === 10 || (c != null && c >= 200 && c < 300);
}

// Instagram (our pages with the staff token, creator pages with the creator's token) ──────────

interface IgMedia {
  id?: string;
  timestamp?: string;
  media_type?: string;
  media_product_type?: string;
  like_count?: number;
  comments_count?: number;
  insights?: unknown;
}
const IG_MEDIA_FIELDS = "id,timestamp,media_type,media_product_type,like_count,comments_count";

/**
 * The page's posts of the last 90 days that are at least 48 h old — the newest 20, which is the
 * sample itself (since / until keep a busy page's newest posts out). Views come inline from
 * insights.metric(views) (proven on staff tokens; NOT proven on a creator's grant): a field or
 * metric refusal reads once more without it (views null).
 */
async function readIgMedia(ctx: RunCtx, pool: PoolName, igId: string, token: string, label: string, appSecret: string | undefined, keys: { token: string; connection: string }): Promise<PageResult> {
  const { since, until } = windowOf(ctx.now);
  let withInsights = true;
  for (;;) {
    const fields = withInsights ? `${IG_MEDIA_FIELDS},insights.metric(views)` : IG_MEDIA_FIELDS;
    const r = await graph<{ data?: IgMedia[] }>(ctx, pool, `${igId}/media`, { fields, since, until, limit: STATS_MAX_POSTS }, token, label, appSecret);
    if (!r) return TRANSIENT;
    if (r.ok) {
      if (withInsights) clearServerStrikes(`${keys.token}:ig-media`);
      const samples = (r.data?.data ?? []).map<PostSample>((m) => ({
        format: igFormat(m.media_product_type, m.media_type),
        views: withInsights ? insightValue(m.insights, "views") : null,
        engagements: engagementsOf(m.like_count, m.comments_count),
        postedAt: m.timestamp ?? null,
      }));
      return { kind: "ok", samples, source: pool === "staff" ? "staff_graph" : "creator_grant" };
    }
    if (withInsights && stepDown(r, `${keys.token}:ig-media`)) {
      withInsights = false;
      continue;
    }
    return failureOf(ctx, r, keys.token, keys.connection);
  }
}

/**
 * Whether a refused read of a richer field set should be asked again with a poorer one: a real
 * field or permission refusal at once; Meta's "retry later" only after it has answered that way
 * SERVER_STRIKES_TO_STEP_DOWN times in a row for this token (before that it is a hiccup — the page
 * keeps its figure, nothing is stamped, and it is read again next run).
 */
function stepDown(r: OauthGraphResult<unknown>, strikeKey: string): boolean {
  if (isFieldError(r)) return true;
  return classifyGraph(r) === "server" && noteServerStrike(strikeKey);
}

// Facebook (creator pages, page token) ──────────────────────────────────────────────────────

/**
 * Field sets, richest first. ⚠️ Neither the inline post_media_view on published_posts nor the
 * comments summary on a CREATOR's page token is live-probed (the creator grant lacks
 * pages_read_user_content): one refused field fails the whole call, so each refusal steps down.
 */
const FB_TIERS = [
  "id,created_time,permalink_url,likes.summary(true).limit(0),comments.summary(true).limit(0),insights.metric(post_media_view)",
  "id,created_time,permalink_url,likes.summary(true).limit(0),comments.summary(true).limit(0)",
  "id,created_time,permalink_url,likes.summary(true).limit(0)",
  "id,created_time,permalink_url",
] as const;
/**
 * The field set that works, per Page TOKEN (what one creator's grant can read says nothing about
 * another's — a creator who unticked read_insights must never cost every other page its views).
 * Kept 48 h: a creator page is read about once every 20 h. Written only after a real refusal (or
 * "retry later" SERVER_STRIKES_TO_STEP_DOWN times in a row), never after a one-off hiccup.
 */
const fbTierMemo = new Map<string, { tier: number; until: number }>();
const FB_TIER_MEMO_TTL_MS = 48 * HOUR;
const FB_TIER_MEMO_MAX = 2000;

interface FbPost {
  id?: string;
  created_time?: string;
  permalink_url?: string;
  likes?: { summary?: { total_count?: unknown } };
  comments?: { summary?: { total_count?: unknown } };
  insights?: unknown;
}

async function readFbPosts(ctx: RunCtx, pageId: string, token: string, keys: { token: string; connection: string | null }): Promise<PageResult> {
  const { since, until } = windowOf(ctx.now);
  const memo = fbTierMemo.get(keys.token);
  const start = memo && memo.until > ctx.now.getTime() ? memo.tier : 0;
  let tier = start;
  let limit = STATS_MAX_POSTS;
  let reduced = false;
  while (tier < FB_TIERS.length) {
    const r = await graph<{ data?: FbPost[] }>(
      ctx, "creator", `${pageId}/published_posts`, { fields: FB_TIERS[tier], since, until, limit }, token, "target-stats-creator-fb", creatorMetaAppSecret(),
    );
    if (!r) return TRANSIENT;
    if (r.ok) {
      clearServerStrikes(`${keys.token}:fb-tier-${tier}`);
      if (tier !== start || !memo || memo.until <= ctx.now.getTime()) {
        if (fbTierMemo.size >= FB_TIER_MEMO_MAX) fbTierMemo.clear();
        fbTierMemo.set(keys.token, { tier, until: ctx.now.getTime() + FB_TIER_MEMO_TTL_MS });
      }
      const withViews = tier === 0;
      const samples = (r.data?.data ?? []).map<PostSample>((p) => ({
        format: fbFormat(p.permalink_url),
        views: withViews ? insightValue(p.insights, "post_media_view") : null,
        engagements: engagementsOf(p.likes?.summary?.total_count, tier <= 1 ? p.comments?.summary?.total_count : undefined),
        postedAt: p.created_time ?? null,
      }));
      return { kind: "ok", samples, source: "creator_grant" };
    }
    // Code 1 "Please reduce the amount of data you're asking for": once more with fewer posts.
    if (!reduced && r.errorCode === 1 && /reduce the amount of data/i.test(r.error ?? "")) {
      reduced = true;
      limit = 10;
      continue;
    }
    if (tier < FB_TIERS.length - 1 && stepDown(r, `${keys.token}:fb-tier-${tier}`)) {
      tier++;
      continue;
    }
    return failureOf(ctx, r, keys.token, keys.connection);
  }
  return { kind: "failed", error: "Facebook refused every way we read this Page's posts" };
}

// Business discovery (creator Instagram pages added by link) ───────────────────────────────

interface BdMedia {
  id?: string;
  timestamp?: string;
  media_type?: string;
  media_product_type?: string;
  like_count?: number;
  comments_count?: number;
  view_count?: number;
}
interface BdResponse {
  business_discovery?: { followers_count?: number; media?: { data?: BdMedia[]; paging?: { cursors?: { after?: string } } } };
}
const BD_FIELDS = "id,timestamp,media_type,media_product_type,like_count,comments_count,view_count";
const BD_FIELDS_NO_VIEWS = BD_FIELDS.replace(",view_count", "");
const BD_MAX_PAGES = 3;
const IG_USERNAME_RE = /^[a-z0-9._]{1,30}$/;

/**
 * Someone else's public Instagram professional account, read through one of OUR Instagram nodes.
 * No time filter exists here, so it pages (50 a page) until it has 20 posts older than 48 h, has
 * reached posts older than 90 days, or has read 3 pages. ⚠️ view_count is for reels only (other
 * posts get views null), and since 2026-04 it includes Facebook views of reels shared there.
 * An interrupted read (a cap or a pause between pages) writes nothing: half a sample would be the
 * newest posts only.
 */
async function readBusinessDiscovery(ctx: RunCtx, usernameRaw: string | null): Promise<PageResult> {
  const username = (usernameRaw ?? "").trim().toLowerCase();
  if (!IG_USERNAME_RE.test(username)) return { kind: "failed", error: "This page has no Instagram username we can look up" };
  const caller = await pickBdCaller();
  if (!caller) return TRANSIENT; // none of our Instagram accounts can make the call right now
  const now = ctx.now.getTime();
  const newest = now - STATS_MIN_AGE_HOURS * HOUR;
  const oldest = now - STATS_MAX_AGE_DAYS * DAY;
  const media: BdMedia[] = [];
  let withViews = true;
  let after: string | undefined;
  for (let page = 0; page < BD_MAX_PAGES; page++) {
    const mediaPart = `media.limit(50)${after ? `.after(${after})` : ""}{${withViews ? BD_FIELDS : BD_FIELDS_NO_VIEWS}}`;
    const fields = `business_discovery.username(${username}){followers_count,${mediaPart}}`;
    const r = await graph<BdResponse>(ctx, "bd", caller.igId, { fields }, caller.token, "target-stats-bd");
    if (!r) return TRANSIENT;
    if (!r.ok) {
      if (withViews && /view_count/i.test(r.error ?? "") && isFieldError(r)) {
        withViews = false;
        page--;
        continue;
      }
      if (r.errorCode === 110 || r.errorSubcode === 2207013 || /cannot find user|invalid user id/i.test(r.error ?? "")) {
        return { kind: "cleared", error: "Instagram no longer shows this account publicly" };
      }
      const kind = classifyGraph(r);
      // Our caller's token or permissions, or a throttle: not a fact about this creator's page.
      if (isTransientGraphFailure(kind) || kind === "auth" || kind === "permission") return TRANSIENT;
      return { kind: "failed", error: r.error ? `Instagram refused the read: ${r.error}` : `Instagram refused the read (HTTP ${r.status})` };
    }
    const items = r.data?.business_discovery?.media?.data ?? [];
    media.push(...items);
    const time = (m: BdMedia) => (m.timestamp ? new Date(m.timestamp).getTime() : NaN);
    const usable = media.filter((m) => {
      const t = time(m);
      return Number.isFinite(t) && t <= newest && t >= oldest;
    }).length;
    if (usable >= STATS_MAX_POSTS) break;
    if (items.some((m) => time(m) < oldest)) break;
    after = r.data?.business_discovery?.media?.paging?.cursors?.after;
    if (!after || items.length === 0) break;
  }
  const samples = media.map<PostSample>((m) => ({
    format: igFormat(m.media_product_type, m.media_type),
    views: withViews && String(m.media_product_type ?? "").toUpperCase() === "REELS" ? nn(m.view_count) : null,
    engagements: engagementsOf(m.like_count, m.comments_count),
    postedAt: m.timestamp ?? null,
  }));
  return { kind: "ok", samples, source: "business_discovery" };
}

// Writing ───────────────────────────────────────────────────────────────────────────────────

interface TargetRef {
  targetType: TargetType;
  targetId: string;
  platform: string;
}

/** Stats columns from a summary — never a tag column. */
function statsColumns(samples: PostSample[], now: Date) {
  const s = summarisePosts(samples, now);
  return {
    medianViews: s.views,
    medianEngagements: s.engagements,
    postsSampled: s.posts,
    viewPosts: s.viewPosts,
    byFormat: s.byFormat as Prisma.InputJsonValue,
    newestPostAt: s.newestPostAt ? new Date(s.newestPostAt) : null,
    oldestPostAt: s.oldestPostAt ? new Date(s.oldestPostAt) : null,
  };
}

async function writeResult(ctx: RunCtx, t: TargetRef, res: Exclude<PageResult, { kind: "transient" }>): Promise<void> {
  const where = { targetType_targetId: { targetType: t.targetType, targetId: t.targetId } };
  const base = { targetType: t.targetType, targetId: t.targetId, platform: t.platform };
  if (res.kind === "ok") {
    const data = { ...statsColumns(res.samples, ctx.now), statsSource: res.source, statsFetchedAt: ctx.now, statsAttemptedAt: ctx.now, statsError: null };
    await prisma.campaignTargetProfile.upsert({ where, create: { ...base, ...data }, update: data });
    ctx.changed = true;
    return;
  }
  if (res.kind === "cleared") {
    const data = {
      medianViews: null,
      medianEngagements: null,
      postsSampled: 0,
      viewPosts: 0,
      byFormat: Prisma.DbNull,
      newestPostAt: null,
      oldestPostAt: null,
      statsSource: null,
      statsFetchedAt: null,
      statsAttemptedAt: ctx.now,
      statsError: clipError(res.error),
    };
    await prisma.campaignTargetProfile.upsert({ where, create: { ...base, ...data }, update: data });
    ctx.changed = true;
    return;
  }
  const data = { statsAttemptedAt: ctx.now, statsError: clipError(res.error) };
  await prisma.campaignTargetProfile.upsert({ where, create: { ...base, ...data }, update: data });
}

/** The stats rows of these targets, for rotation (when each was last attempted, and from where). */
async function rotationOf(keys: ReadonlyArray<{ targetType: string; targetId: string }>) {
  const out = new Map<string, { statsAttemptedAt: Date | null; statsSource: string | null }>();
  if (keys.length === 0) return out;
  const rows = await prisma.campaignTargetProfile.findMany({
    where: whereForKeys(keys),
    select: { targetType: true, targetId: true, statsAttemptedAt: true, statsSource: true },
  });
  for (const r of rows) out.set(profileKey(r.targetType, r.targetId), { statsAttemptedAt: r.statsAttemptedAt, statsSource: r.statsSource });
  return out;
}

const dueSince = (now: Date, hours: number) => new Date(now.getTime() - hours * HOUR);
const isDue = (attempted: Date | null | undefined, cutoff: Date) => attempted == null || attempted < cutoff;
/** Never attempted first, then the oldest attempt. */
const byAttempt = (a: Date | null | undefined, b: Date | null | undefined) => (a ? a.getTime() : -1) - (b ? b.getTime() : -1);

// Part 1 — our own Meta pages ─────────────────────────────────────────────────────────────────

const LIVE_META_CONNECTION = ["ACTIVE", "PARTIAL_SCOPE", "NEEDS_REAUTH_SOON", "RATE_LIMITED"] as const;

interface MetaPostRow {
  asset_id: string;
  posted_at: Date | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  media_type: string | null;
  media_product_type: string | null;
  permalink: string | null;
  fb_views_late: boolean | null;
  updated_late: boolean | null;
}

async function refreshNetwork(ctx: RunCtx): Promise<void> {
  const [assets, hidden] = await Promise.all([
    prisma.metaAsset.findMany({
      where: { disconnectedAt: null, selected: true },
      select: {
        id: true,
        kind: true,
        metaId: true,
        connectionId: true,
        lastPostSyncAt: true,
        lastPostSyncStatus: true,
        connection: { select: { userTokenEnc: true, status: true, revokedAt: true } },
      },
    }),
    resolveDuplicateAssetIds(),
  ]);
  const live = assets.filter((a) => !hidden.has(a.id));
  if (live.length === 0) return;
  const rotation = await rotationOf(live.map((a) => ({ targetType: "meta_asset", targetId: a.id })));
  const cutoff = dueSince(ctx.now, STATS_REFRESH_HOURS);

  /** Assets whose figure this run comes from meta_posts. */
  const fromPosts = new Set<string>();
  const ig = live.filter((a) => a.kind === "INSTAGRAM_ACCOUNT");
  for (const a of live) if (a.kind !== "INSTAGRAM_ACCOUNT") fromPosts.add(a.id);

  // Instagram: a fresh read once per 20 h with the page's own (staff) connection.
  const dueIg = ig
    .filter((a) => isDue(rotation.get(profileKey("meta_asset", a.id))?.statsAttemptedAt, cutoff))
    .sort((x, y) => byAttempt(rotation.get(profileKey("meta_asset", x.id))?.statsAttemptedAt, rotation.get(profileKey("meta_asset", y.id))?.statsAttemptedAt));
  const dueIds = new Set(dueIg.map((a) => a.id));
  for (const a of ig) {
    if (!dueIds.has(a.id) && rotation.get(profileKey("meta_asset", a.id))?.statsSource !== "staff_graph") fromPosts.add(a.id);
  }
  for (const a of dueIg) {
    const ref: TargetRef = { targetType: "meta_asset", targetId: a.id, platform: "instagram" };
    const keepsStaffFigure = rotation.get(profileKey("meta_asset", a.id))?.statsSource === "staff_graph";
    const conn = a.connection;
    const connLive = conn && conn.revokedAt == null && (LIVE_META_CONNECTION as readonly string[]).includes(conn.status);
    const connKey = `meta:${a.connectionId}`;
    let token: string | null = null;
    if (connLive && conn.userTokenEnc && !ctx.lapsed.has(connKey)) {
      try {
        token = decryptToken(conn.userTokenEnc);
      } catch {
        token = null;
      }
    }
    if (!token) {
      // No usable token: the meta_posts figure stands in (no call, nothing stamped).
      fromPosts.add(a.id);
      continue;
    }
    if (ctx.throttledTokens.has(connKey)) {
      if (!keepsStaffFigure) fromPosts.add(a.id);
      continue;
    }
    const res = await readIgMedia(ctx, "staff", a.metaId, token, "target-stats-staff-ig", undefined, { token: connKey, connection: connKey });
    if (res.kind === "transient") {
      // Asked nothing (or Meta slowed us down): keep a staff figure, else refresh from meta_posts.
      if (!keepsStaffFigure) fromPosts.add(a.id);
      continue;
    }
    if (res.kind === "ok") {
      await writeResult(ctx, ref, res);
      ctx.out.network++;
      continue;
    }
    // A real refusal: stamp the attempt, then fall back to the meta_posts figure.
    await writeResult(ctx, ref, res);
    fromPosts.add(a.id);
  }

  await writeFromMetaPosts(ctx, live.filter((a) => fromPosts.has(a.id)));
}

/**
 * Typical views from the posts our Meta sync stored — one bounded query (it walks the
 * (asset_id, posted_at DESC) index and stops at 20 per page) and one set-based write that leaves
 * unchanged rows alone and never touches a tag.
 */
async function writeFromMetaPosts(
  ctx: RunCtx,
  assets: Array<{ id: string; kind: string; lastPostSyncAt: Date | null; lastPostSyncStatus: string | null }>,
): Promise<void> {
  if (assets.length === 0) return;
  const ids = assets.map((a) => a.id);
  const since = new Date(ctx.now.getTime() - STATS_MAX_AGE_DAYS * DAY).toISOString();
  const until = new Date(ctx.now.getTime() - STATS_MIN_AGE_HOURS * HOUR).toISOString();
  const rows = await prisma.$queryRaw<MetaPostRow[]>`
    SELECT a.id AS asset_id, p.posted_at, p.views, p.likes, p.comments, p.media_type, p.media_product_type, p.permalink,
      (p.metrics_status = 'ok' AND p.metrics_fetched_at IS NOT NULL AND p.metrics_fetched_at >= p.posted_at + interval '48 hours') AS fb_views_late,
      (p.updated_at >= p.posted_at + interval '48 hours') AS updated_late
    FROM unnest(${ids}::text[]) AS a(id)
    CROSS JOIN LATERAL (
      SELECT posted_at, views, likes, comments, media_type, media_product_type, permalink, metrics_status, metrics_fetched_at, updated_at
      FROM meta_posts
      WHERE asset_id = a.id
        AND posted_at BETWEEN (${since}::timestamptz AT TIME ZONE 'UTC') AND (${until}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY posted_at DESC
      LIMIT ${STATS_MAX_POSTS}
    ) p`;
  const byAsset = new Map<string, MetaPostRow[]>();
  for (const r of rows) byAsset.set(r.asset_id, [...(byAsset.get(r.asset_id) ?? []), r]);

  const payload = assets.map((a) => {
    const isIg = a.kind === "INSTAGRAM_ACCOUNT";
    const posts = byAsset.get(a.id) ?? [];
    let early = 0;
    const samples = posts.map<PostSample>((p) => {
      // Instagram views are rewritten with updated_at (the feed pass and the insights pass);
      // Facebook views come only from the insights pass (metrics_fetched_at).
      const late = isIg ? p.updated_late === true : p.fb_views_late === true;
      if (p.views != null && !late) early++;
      return {
        format: isIg ? igFormat(p.media_product_type, p.media_type) : fbFormat(p.permalink),
        views: late ? nn(p.views) : null,
        engagements: p.updated_late === true ? engagementsOf(p.likes, p.comments) : null,
        postedAt: p.posted_at,
      };
    });
    const s = summarisePosts(samples, ctx.now);
    const error =
      s.posts > 0 && s.viewPosts < STATS_MIN_POSTS
        ? early > 0
          ? "Views were only measured in the first hours after posting"
          : "Meta hasn't given us view counts for these posts yet"
        : null;
    // statsFetchedAt = when the page's posts were last synced successfully (else keep the last one).
    const fetchedAt = a.lastPostSyncStatus === "ok" && a.lastPostSyncAt ? a.lastPostSyncAt.toISOString() : null;
    return {
      target_type: "meta_asset",
      target_id: a.id,
      platform: isIg ? "instagram" : "facebook",
      median_views: s.views,
      median_engagements: s.engagements,
      posts_sampled: s.posts,
      view_posts: s.viewPosts,
      by_format: s.byFormat,
      newest_post_at: s.newestPostAt,
      oldest_post_at: s.oldestPostAt,
      stats_source: "meta_posts",
      stats_fetched_at: fetchedAt,
      stats_error: error,
    };
  });

  const changed = await prisma.$executeRaw`
    INSERT INTO campaign_target_profiles AS t
      (target_type, target_id, platform, median_views, median_engagements, posts_sampled, view_posts, by_format,
       newest_post_at, oldest_post_at, stats_source, stats_fetched_at, stats_error, created_at, updated_at)
    SELECT r.target_type, r.target_id, r.platform, r.median_views, r.median_engagements, r.posts_sampled, r.view_posts, r.by_format,
       r.newest_post_at AT TIME ZONE 'UTC', r.oldest_post_at AT TIME ZONE 'UTC', r.stats_source,
       r.stats_fetched_at AT TIME ZONE 'UTC', r.stats_error, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
    FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS r(
      target_type text, target_id text, platform text, median_views int, median_engagements int, posts_sampled int,
      view_posts int, by_format jsonb, newest_post_at timestamptz, oldest_post_at timestamptz, stats_source text,
      stats_fetched_at timestamptz, stats_error text)
    ON CONFLICT (target_type, target_id) DO UPDATE SET
      median_views = EXCLUDED.median_views,
      median_engagements = EXCLUDED.median_engagements,
      posts_sampled = EXCLUDED.posts_sampled,
      view_posts = EXCLUDED.view_posts,
      by_format = EXCLUDED.by_format,
      newest_post_at = EXCLUDED.newest_post_at,
      oldest_post_at = EXCLUDED.oldest_post_at,
      stats_source = EXCLUDED.stats_source,
      -- An unknown sync time keeps the last one, but only for figures from the same source: the
      -- date of a staff_graph read must never vouch for a meta_posts figure.
      stats_fetched_at = CASE WHEN t.stats_source = EXCLUDED.stats_source
                              THEN COALESCE(EXCLUDED.stats_fetched_at, t.stats_fetched_at)
                              ELSE EXCLUDED.stats_fetched_at END,
      stats_error = EXCLUDED.stats_error,
      updated_at = EXCLUDED.updated_at
    WHERE (t.median_views, t.median_engagements, t.posts_sampled, t.view_posts, t.by_format, t.newest_post_at,
           t.oldest_post_at, t.stats_source, t.stats_fetched_at, t.stats_error)
      IS DISTINCT FROM
          (EXCLUDED.median_views, EXCLUDED.median_engagements, EXCLUDED.posts_sampled, EXCLUDED.view_posts, EXCLUDED.by_format,
           EXCLUDED.newest_post_at, EXCLUDED.oldest_post_at, EXCLUDED.stats_source,
           CASE WHEN t.stats_source = EXCLUDED.stats_source
                THEN COALESCE(EXCLUDED.stats_fetched_at, t.stats_fetched_at)
                ELSE EXCLUDED.stats_fetched_at END,
           EXCLUDED.stats_error)`;
  if (changed > 0) {
    ctx.changed = true;
    ctx.out.network += changed;
  }
}

// Part 2 — creator pages (Instagram, Facebook) ─────────────────────────────────────────────────

const CREATOR_READ_STATUSES = ["approved", "in_review", "draft"] as const;

/** Read order: enabled pages of approved creators, creators in review, approved creators' other pages, creators setting up. */
function creatorTier(status: string, enabled: boolean): number {
  if (status === "approved") return enabled ? 0 : 2;
  if (status === "in_review") return 1;
  return 3;
}

async function eligibleCreatorPages() {
  const rows = await prisma.creatorAsset.findMany({
    where: {
      disconnectedAt: null,
      networkDuplicateOf: null,
      kind: { in: ["instagram_account", "facebook_page", "youtube_channel"] },
      creator: { status: { in: [...CREATOR_READ_STATUSES] } },
      OR: [
        { source: "meta", connection: { is: { revokedAt: null, status: { in: [...LIVE_CONNECTION_STATUSES] } } } },
        { source: "link", verifiedAt: { not: null } },
      ],
    },
    select: {
      id: true,
      kind: true,
      source: true,
      metaId: true,
      username: true,
      enabled: true,
      metricsError: true,
      pageTokenEnc: true,
      connectionId: true,
      creator: { select: { status: true } },
      connection: { select: { userTokenEnc: true } },
    },
  });
  // creator-metrics found this Page's token dead: don't spend a call on it every run.
  return rows.filter((r) => !(r.kind === "facebook_page" && r.metricsError?.startsWith(LOST_PAGE_ACCESS)));
}
type CreatorPage = Awaited<ReturnType<typeof eligibleCreatorPages>>[number];

function creatorCutoff(ctx: RunCtx, p: CreatorPage): Date {
  if (p.creator.status === "draft") return new Date(ctx.now.getTime() - DRAFT_REFRESH_DAYS * DAY);
  if (p.kind === "instagram_account" && p.source === "link") return dueSince(ctx.now, BD_REFRESH_HOURS);
  return dueSince(ctx.now, STATS_REFRESH_HOURS);
}

function sortDue<T>(rows: T[], tier: (r: T) => number, attempted: (r: T) => Date | null | undefined): T[] {
  return [...rows].sort((a, b) => tier(a) - tier(b) || byAttempt(attempted(a), attempted(b)));
}

async function refreshCreators(ctx: RunCtx, pages: CreatorPage[]): Promise<void> {
  const metaPages = pages.filter((p) => p.kind === "instagram_account" || p.kind === "facebook_page");
  if (metaPages.length === 0) return;
  const rotation = await rotationOf(metaPages.map((p) => ({ targetType: "creator_asset", targetId: p.id })));
  const attemptedOf = (p: CreatorPage) => rotation.get(profileKey("creator_asset", p.id))?.statsAttemptedAt;
  const due = sortDue(
    metaPages.filter((p) => isDue(attemptedOf(p), creatorCutoff(ctx, p))),
    (p) => creatorTier(p.creator.status, p.enabled),
    attemptedOf,
  );
  for (const p of due) {
    if (ctx.graphStopped) break;
    const ref: TargetRef = { targetType: "creator_asset", targetId: p.id, platform: p.kind === "facebook_page" ? "facebook" : "instagram" };
    let res: PageResult;
    if (p.kind === "instagram_account" && p.source === "link") {
      if (ctx.pools.bd.used >= ctx.pools.bd.max) continue;
      res = await readBusinessDiscovery(ctx, p.username);
    } else if (p.source === "meta" && p.connectionId) {
      if (ctx.pools.creator.used >= ctx.pools.creator.max) continue;
      const connKey = `creator:${p.connectionId}`;
      if (ctx.lapsed.has(connKey)) continue;
      const isIg = p.kind === "instagram_account";
      const tokenKey = isIg ? connKey : `page:${p.id}`;
      if (ctx.throttledTokens.has(tokenKey)) continue;
      let token: string | null = null;
      try {
        const enc = isIg ? p.connection?.userTokenEnc : p.pageTokenEnc;
        token = enc ? decryptToken(enc) : null;
      } catch {
        token = null;
      }
      if (!token) {
        // No Facebook-login page falls back to business discovery (it would change what the figure measures).
        res = { kind: "failed", error: isIg ? "This connection's token can't be read — the creator needs to reconnect" : "This Page's token can't be read — the creator needs to check their pages again" };
      } else if (isIg) {
        res = await readIgMedia(ctx, "creator", p.metaId, token, "target-stats-creator-ig", creatorMetaAppSecret(), { token: tokenKey, connection: connKey });
      } else {
        res = await readFbPosts(ctx, p.metaId, token, { token: tokenKey, connection: connKey });
      }
    } else {
      continue;
    }
    if (res.kind === "transient") continue;
    await writeResult(ctx, ref, res);
    if (res.kind === "ok") ctx.out.creators++;
    else ctx.out.failed++;
  }
}

// Part 3 — YouTube (our channels and creators') ────────────────────────────────────────────────

const YT_BASE = "https://www.googleapis.com/youtube/v3";
const YT_TIMEOUT_MS = 10_000;
const YT_MAX_PLAYLIST_PAGES = 4;
const UC_RE = /^UC[\w-]{20,}$/;
let ytKeyWarned = false;

type YtAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; stop: boolean; status: number; error: string };

/** One YouTube call (1 unit), inside this run's units and the jobs' shared daily ceiling. */
async function ytGet(ctx: RunCtx, endpoint: string, params: Record<string, string>, key: string): Promise<YtAnswer> {
  if (ctx.ytStopped || ytBlocked() || ctx.ytUnitsUsed >= ctx.ytUnitsMax || ytUnitsLeft() <= 0) {
    ctx.ytStopped = true;
    return { ok: false, stop: true, status: 0, error: "no units left" };
  }
  ctx.ytUnitsUsed++;
  ytNoteUnits(1);
  const url = new URL(`${YT_BASE}/${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), YT_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), { signal: controller.signal });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (youtubeQuotaRefusal(body)) {
      // Spent for the day (Google sometimes says so with HTTP 200): no YouTube call until midnight Pacific.
      ytMarkQuotaSpent();
      ctx.ytStopped = true;
      return { ok: false, stop: true, status: res.status, error: "quota" };
    }
    const err = (body as { error?: { message?: unknown } } | null)?.error;
    if (res.status >= 500 || res.status === 429) {
      // Google is failing or busy (backendError, 503): a fact about Google, not about the channel —
      // stop YouTube for this run and stamp nothing, like a network failure.
      ctx.ytStopped = true;
      return { ok: false, stop: true, status: res.status, error: `HTTP ${res.status}` };
    }
    if (!res.ok || err) {
      const message = typeof err?.message === "string" ? err.message : `HTTP ${res.status}`;
      return { ok: false, stop: false, status: res.status, error: scrubSecrets(message) };
    }
    return { ok: true, body: (body ?? {}) as Record<string, unknown> };
  } catch {
    // The network or Google is down: stop YouTube for this run without stamping anything.
    ctx.ytStopped = true;
    return { ok: false, stop: true, status: 0, error: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

interface YtTarget {
  ref: TargetRef;
  channelId: string | null;
  tier: number;
  attemptedAt: Date | null;
}

function networkChannelId(handle: string | null, profileUrl: string | null): string | null {
  const h = (handle ?? "").trim().replace(/^@/, "");
  if (UC_RE.test(h)) return h;
  const m = /\/channel\/(UC[\w-]{20,})/.exec(profileUrl ?? "");
  return m ? m[1] : null;
}

async function refreshYouTube(ctx: RunCtx, creatorPages: CreatorPage[]): Promise<void> {
  const key = (process.env.YOUTUBE_API_KEY ?? "").trim();
  if (!key) {
    // No key: attempt nothing, stamp nothing, keep every figure as it is.
    if (!ytKeyWarned) {
      ytKeyWarned = true;
      console.warn("[target-stats] YOUTUBE_API_KEY is not set — YouTube typical views are not measured");
    }
    return;
  }
  const network = await prisma.socialAccount.findMany({
    where: { status: "ACTIVE", platform: { slug: "youtube" } },
    select: { id: true, handle: true, profileUrl: true },
  });
  const creators = creatorPages.filter((p) => p.kind === "youtube_channel");
  const keys = [
    ...network.map((n) => ({ targetType: "social_account", targetId: n.id })),
    ...creators.map((c) => ({ targetType: "creator_asset", targetId: c.id })),
  ];
  if (keys.length === 0) return;
  const rotation = await rotationOf(keys);
  const cutoff = dueSince(ctx.now, STATS_REFRESH_HOURS);
  const draftCutoff = new Date(ctx.now.getTime() - DRAFT_REFRESH_DAYS * DAY);
  const targets: YtTarget[] = [];
  for (const n of network) {
    const attemptedAt = rotation.get(profileKey("social_account", n.id))?.statsAttemptedAt ?? null;
    if (!isDue(attemptedAt, cutoff)) continue;
    targets.push({ ref: { targetType: "social_account", targetId: n.id, platform: "youtube" }, channelId: networkChannelId(n.handle, n.profileUrl), tier: 0, attemptedAt });
  }
  for (const c of creators) {
    const attemptedAt = rotation.get(profileKey("creator_asset", c.id))?.statsAttemptedAt ?? null;
    if (!isDue(attemptedAt, c.creator.status === "draft" ? draftCutoff : cutoff)) continue;
    targets.push({
      ref: { targetType: "creator_asset", targetId: c.id, platform: "youtube" },
      channelId: UC_RE.test(c.metaId) ? c.metaId : null,
      tier: creatorTier(c.creator.status, c.enabled),
      attemptedAt,
    });
  }
  const due = sortDue(targets, (t) => t.tier, (t) => t.attemptedAt);

  for (const t of due.filter((x) => !x.channelId)) {
    await writeResult(ctx, t.ref, { kind: "failed", error: "No channel id yet" });
    ctx.out.failed++;
  }
  const withId = due.filter((x) => x.channelId);
  const { since, until } = windowOf(ctx.now);
  for (let i = 0; i < withId.length && !ctx.ytStopped; i += 50) {
    const chunk = withId.slice(i, i + 50);
    const ch = await ytGet(ctx, "channels", { part: "contentDetails", id: chunk.map((c) => c.channelId!).join(","), maxResults: "50" }, key);
    if (!ch.ok) {
      if (ch.stop || ch.status === 403) {
        ctx.ytStopped = true;
        break;
      }
      for (const t of chunk) {
        await writeResult(ctx, t.ref, { kind: "failed", error: `YouTube refused the channel read: ${ch.error}` });
        ctx.out.failed++;
      }
      continue;
    }
    const uploadsOf = new Map<string, string>();
    for (const item of (ch.body.items as Array<{ id?: string; contentDetails?: { relatedPlaylists?: { uploads?: string } } }> | undefined) ?? []) {
      const uploads = item.contentDetails?.relatedPlaylists?.uploads;
      if (item.id && uploads) uploadsOf.set(item.id, uploads);
    }
    for (const t of chunk) {
      if (ctx.ytStopped) break;
      const uploads = uploadsOf.get(t.channelId!);
      if (!uploads) {
        await writeResult(ctx, t.ref, { kind: "failed", error: "YouTube didn't return this channel (renamed, deleted or terminated?)" });
        ctx.out.failed++;
        continue;
      }
      // Room for at least one playlist page and the videos call.
      if (ctx.ytUnitsMax - ctx.ytUnitsUsed < 2 || ytUnitsLeft() < 2) {
        ctx.ytStopped = true;
        break;
      }
      const res = await readChannelUploads(ctx, uploads, key, since, until);
      if (res.kind === "transient") continue;
      await writeResult(ctx, t.ref, res);
      if (res.kind === "ok") ctx.out.youtube++;
      else ctx.out.failed++;
    }
  }
}

/**
 * A channel's uploads in the window (newest first, up to 20) and their statistics. Pages through
 * the uploads playlist (50 a page, 1 unit each) until it has 20 uploads older than 48 h, has
 * passed 90 days, or has read 4 pages; then one videos.list call (1 unit).
 */
async function readChannelUploads(ctx: RunCtx, playlistId: string, key: string, sinceSec: number, untilSec: number): Promise<PageResult> {
  const inWindow: Array<{ id: string; publishedAt: string }> = [];
  let pageToken: string | undefined;
  for (let page = 0; page < YT_MAX_PLAYLIST_PAGES; page++) {
    // Keep one unit for the videos call.
    if (page > 0 && (ctx.ytUnitsMax - ctx.ytUnitsUsed < 2 || ytUnitsLeft() < 2)) break;
    const r = await ytGet(ctx, "playlistItems", { part: "contentDetails", playlistId, maxResults: "50", ...(pageToken ? { pageToken } : {}) }, key);
    if (!r.ok) {
      if (r.stop) return TRANSIENT;
      return { kind: "failed", error: `YouTube refused the uploads list: ${r.error}` };
    }
    const items = (r.body.items as Array<{ contentDetails?: { videoId?: string; videoPublishedAt?: string } }> | undefined) ?? [];
    let passedWindow = false;
    for (const it of items) {
      const id = it.contentDetails?.videoId;
      const at = it.contentDetails?.videoPublishedAt;
      const t = at ? Date.parse(at) / 1000 : NaN;
      if (!id || !Number.isFinite(t)) continue;
      if (t < sinceSec) {
        passedWindow = true;
        continue;
      }
      if (t <= untilSec && inWindow.length < STATS_MAX_POSTS) inWindow.push({ id, publishedAt: at! });
    }
    pageToken = typeof r.body.nextPageToken === "string" ? r.body.nextPageToken : undefined;
    if (inWindow.length >= STATS_MAX_POSTS || passedWindow || !pageToken || items.length === 0) break;
  }
  if (inWindow.length === 0) return { kind: "ok", samples: [], source: "youtube_api" };
  const v = await ytGet(ctx, "videos", { part: "statistics,contentDetails", id: inWindow.map((x) => x.id).join(","), maxResults: "50" }, key);
  if (!v.ok) {
    if (v.stop) return TRANSIENT;
    return { kind: "failed", error: `YouTube refused the videos read: ${v.error}` };
  }
  const stats = new Map<string, { statistics?: Record<string, unknown>; contentDetails?: { duration?: string } }>();
  for (const it of (v.body.items as Array<{ id?: string; statistics?: Record<string, unknown>; contentDetails?: { duration?: string } }> | undefined) ?? []) {
    if (it.id) stats.set(it.id, it);
  }
  const count = (raw: unknown): number | null => {
    if (raw == null) return null; // hidden (e.g. likes switched off) → unknown, never 0
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  };
  const samples = inWindow.map<PostSample>((x) => {
    const s = stats.get(x.id);
    return {
      format: youtubeFormat(isoDurationSeconds(s?.contentDetails?.duration)),
      views: count(s?.statistics?.viewCount),
      engagements: engagementsOf(count(s?.statistics?.likeCount), count(s?.statistics?.commentCount)),
      postedAt: x.publishedAt,
    };
  });
  return { kind: "ok", samples, source: "youtube_api" };
}

// The run ───────────────────────────────────────────────────────────────────────────────────

/**
 * One measuring pass over every bookable page, inside separate per-run allowances (DESIGN-CHANGES
 * C5): creator tokens, our page tokens, business discovery, YouTube units. Pages are read
 * least-recently-attempted first, so a pass that runs out of budget picks up where it stopped.
 * Each part is isolated: a database error in one never stops the others.
 */
export async function refreshTargetStats(opts?: {
  now?: Date;
  /** Creator-token calls (default TARGET_STATS_CREATOR_CALLS = 120). `graphBudget` is the same. */
  creatorBudget?: CallBudget;
  graphBudget?: CallBudget;
  /** Our page tokens (default TARGET_STATS_STAFF_CALLS = 40). */
  staffBudget?: CallBudget;
  /** Business discovery (default TARGET_STATS_BD_CALLS = 15; the governor's caps apply too). */
  bdBudget?: CallBudget;
  /** YouTube units this run (default TARGET_STATS_YT_UNITS = 60; the governor's daily ceiling applies too). */
  ytUnits?: number;
}): Promise<RefreshOutcome> {
  const pools: Record<PoolName, CallBudget> = {
    creator: opts?.creatorBudget ?? opts?.graphBudget ?? makeBudget(envInt("TARGET_STATS_CREATOR_CALLS", 120)),
    staff: opts?.staffBudget ?? makeBudget(envInt("TARGET_STATS_STAFF_CALLS", 40)),
    bd: opts?.bdBudget ?? makeBudget(envInt("TARGET_STATS_BD_CALLS", 15)),
  };
  const ctx: RunCtx = {
    now: opts?.now ?? new Date(),
    pools,
    startUsed: { creator: pools.creator.used, staff: pools.staff.used, bd: pools.bd.used },
    ytUnitsMax: opts?.ytUnits ?? envInt("TARGET_STATS_YT_UNITS", 60),
    ytUnitsUsed: 0,
    ytStopped: false,
    graphStopped: false,
    unreachableStreak: 0,
    lapsed: new Set(),
    throttledTokens: new Set(),
    out: { network: 0, creators: 0, youtube: 0, failed: 0, callsUsed: 0, ytUnitsUsed: 0, rateLimited: false },
    changed: false,
  };

  const part = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      console.error(`[target-stats] ${name} failed:`, scrubSecrets(e instanceof Error ? e.message : String(e)));
    }
  };

  await part("our pages", () => refreshNetwork(ctx));

  // Creator pages: only while the creator portal and its jobs are on (and, for Meta reads, the
  // creator Meta app is configured). Never rejected, suspended or closed creators.
  const creatorsOn = creatorConfig.enabled() && creatorConfig.cronsEnabled();
  let creatorPages: CreatorPage[] = [];
  if (creatorsOn) {
    await part("creator pages (list)", async () => {
      creatorPages = await eligibleCreatorPages();
    });
    if (creatorMetaConfigured()) await part("creator pages", () => refreshCreators(ctx, creatorPages));
  }
  await part("YouTube", () => refreshYouTube(ctx, creatorPages));

  const used = (p: PoolName) => ctx.pools[p].used - ctx.startUsed[p];
  ctx.out.callsUsed = used("creator") + used("staff") + used("bd");
  ctx.out.ytUnitsUsed = ctx.ytUnitsUsed;
  ctx.out.rateLimited = ctx.out.rateLimited || marketplaceGraphPaused();
  recordPoolUsage("meta", "target-stats-creator", used("creator"));
  recordPoolUsage("meta", "target-stats-staff", used("staff"));
  recordPoolUsage("meta", "target-stats-bd", used("bd"));
  recordPoolUsage("youtube", "youtube-target-stats", ctx.ytUnitsUsed, ctx.ytUnitsUsed);
  if (ctx.changed) await invalidateCatalogue().catch(() => undefined);
  return ctx.out;
}

let running = false;

/**
 * The 3-hourly job (cron/marketplace.cron.ts). Overlap guard claimed before the first await;
 * kill switch TARGET_STATS_ENABLED=0; one summary line; never throws.
 */
export async function runTargetStatsJob(): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (process.env.TARGET_STATS_ENABLED === "0") return;
    const o = await refreshTargetStats();
    console.log(
      `[target-stats] network=${o.network} creators=${o.creators} youtube=${o.youtube} failed=${o.failed} calls=${o.callsUsed} ytUnits=${o.ytUnitsUsed}` +
        (o.rateLimited ? " RATE_LIMITED" : ""),
    );
  } catch (e) {
    console.error("[target-stats] run failed:", scrubSecrets(e instanceof Error ? e.message : String(e)));
  } finally {
    running = false;
  }
}

/** Tests only: forget what this process learned (the Facebook field set, the one-time warnings). */
export function __resetTargetStatsForTesting(): void {
  fbTierMemo.clear();
  ytKeyWarned = false;
  lastProfileWarnAt = 0;
}
