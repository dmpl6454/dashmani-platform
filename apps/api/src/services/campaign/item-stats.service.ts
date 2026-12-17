import { prisma, type Prisma } from "@dashmani/db";
import { canonicalKey, LIVE_ITEM_STATUSES } from "@dashmani/shared";
import { decryptToken, scrubSecrets } from "../../utils/token-crypto";
import { makeBudget, oauthGraphFetch, type CallBudget, type OauthGraphResult } from "../meta-oauth/oauth-graph";
import { creatorConfig } from "../creator/creator-config";
import { creatorMetaAppSecret, creatorMetaConfigured } from "../creator/creator-meta-config";
import { resolveOpaqueFacebookUrl } from "../social-insights/facebook.provider";
import { channelIdFrom } from "./youtube.service";
import {
  bdCanCall,
  classifyGraph,
  clearServerStrikes,
  isTransientGraphFailure,
  marketplaceGraphPaused,
  noteGraphAnswer,
  noteServerStrike,
  bdNoteCall,
  pickBdCaller,
  recordPoolUsage,
  ytBlocked,
  ytMarkQuotaSpent,
  ytNoteUnits,
  ytUnitsLeft,
  youtubeQuotaRefusal,
  type StaffInstagramCaller,
} from "./graph-governor";

/**
 * Post results (creator marketplace F3, 2026-12-14): the views / likes / comments of each live
 * campaign post, kept in `campaign_item_stats` (one row per booking item, latest numbers only).
 *
 * Covered: creator pages (Instagram / Facebook through the creator's own grant; Instagram pages
 * added by link through business discovery), YouTube posts (creator channels and ours), and our
 * own Instagram accounts / Facebook Pages (their staff connection — the Meta posts sync reaches a
 * busy page's campaign post only while it is near the top of the feed, so it freezes at ~day 1).
 *
 * ⚠️ THE RULES THIS FILE EXISTS TO KEEP:
 *  • NULL, never 0, for a number we don't have. `fetched_at` only on a success.
 *  • A post is found ONCE: its platform id goes into `remote_ref`. Hand-posted posts have only a
 *    link; Instagram is searched by shortcode in the 3 days before it was recorded, Facebook by the
 *    id in the link, the share redirect, or the Page's posts of those days. Never by caption or
 *    time alone. No unique match → "We couldn't find this post on the page — check the link",
 *    tried 3 times, 6 h apart.
 *  • Throttles, an exhausted budget and network errors never count against a post (C5): the post
 *    is simply read again later. A real failure retries after 6 h; 6 in a row and the job stops.
 *  • A connection or account a person can fix (reconnect, reinstate) pauses the post instead: no
 *    attempt counted, asked again every 6 h while it is within its 14 days, so it picks up again
 *    once fixed.
 *  • Per-run pools (creator tokens, our page tokens, business discovery, YouTube units), every
 *    Graph call `recordUsage: false` and ONE usage row per pool per run. The shared governor
 *    (graph-governor.ts) sees every answer; its pauses and caps are obeyed before every call.
 *  • Never writes `meta_*` tables (reads meta_posts / meta_assets only), never changes a creator
 *    connection's status (creator-metrics owns that), never throws out of the job.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SEED_WINDOW_DAYS = 30;
const MAX_REAL_FAILURES = 6;
const MAX_RESOLVE_ATTEMPTS = 3;
const RETRY_MS = 6 * HOUR;
/**
 * A post paused for a fixable problem is asked again until this age, so a problem fixed shortly
 * after day 14 still gets the 14-day read (the last successful read before day 14 always schedules
 * the next one past it).
 */
const PAUSE_GRACE_DAYS = 21;
const DUE_SCAN = 300;
const SCAN_PAGES = 2;
export const COULDNT_FIND = "We couldn't find this post on the page — check the link";

/** Staff-only note on a post whose numbers went with the creator's Meta data-deletion request. */
export const DELETED_ON_REQUEST = "The creator asked Meta to delete their data, so the numbers we read through their login were removed.";

/**
 * A creator's Meta data-deletion request (services/meta-platform-callbacks.service.ts): the numbers
 * we read through their login are that person's Platform Data, so they go with the request — and
 * reading stops for good. Every post booked on those pages gets a row with no numbers, no platform
 * id and no next read (also posts not measured or not live yet, so the job never seeds and reads
 * them later). The typical views frozen in those bookings at checkout are removed as well.
 * Disconnecting a page in the portal is NOT a deletion request: those numbers stay as the
 * campaign's record. Runs inside the caller's transaction; a missing table is a no-op.
 */
export async function clearCreatorPostNumbers(assetIds: string[], tx: Prisma.TransactionClient = prisma): Promise<number> {
  const ids = [...new Set(assetIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('campaign_item_stats') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return 0;
  const items = await tx.campaignBookingItem.findMany({ where: { targetType: "creator_asset", targetId: { in: ids } }, select: { id: true, bookingId: true } });
  if (items.length === 0) return 0;
  const cleared = { views: null, likes: null, comments: null, source: null, fetchedAt: null, nextFetchAt: null, remoteRef: null, resolvedAt: null, error: DELETED_ON_REQUEST };
  const updated = await tx.campaignItemStat.updateMany({ where: { itemId: { in: items.map((i) => i.id) } }, data: cleared });
  const created = await tx.campaignItemStat.createMany({
    data: items.map((i) => ({ itemId: i.id, bookingId: i.bookingId, ...cleared })),
    skipDuplicates: true,
  });
  // The typical views frozen at checkout for these posts were read through the same login: the
  // brand stops seeing "expected ~48K views" for them too.
  for (const i of items) {
    await tx.$executeRaw`UPDATE campaign_bookings SET pricing_snapshot = pricing_snapshot #- ARRAY['expectedViews', ${i.id}]::text[]
                          WHERE id = ${i.bookingId} AND pricing_snapshot IS NOT NULL AND jsonb_exists(pricing_snapshot -> 'expectedViews', ${i.id})`;
  }
  return updated.count + created.count;
}
/**
 * Same as creator-view's LIVE_CONNECTION_STATUSES (kept here so this job does not load the creator
 * view module and its dependencies).
 */
const LIVE_CONNECTION_STATUSES = ["ACTIVE", "PARTIAL_SCOPE", "NEEDS_REAUTH_SOON"] as const;
/** creator-metrics' text for a creator Page whose token Facebook stopped accepting. */
const LOST_PAGE_ACCESS = "Facebook no longer gives us access to this Page.";

const envInt = (name: string, fallback: number, min = 0) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};
const clip = (s: string) => scrubSecrets(s).slice(0, 300);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const numStr = (v: unknown): number | null => {
  if (typeof v === "number") return num(v);
  if (typeof v === "string" && /^\d+$/.test(v)) return num(Number(v));
  return null;
};

// ── Which posts the job can measure ─────────────────────────────────────────────────────────

const creatorPartOn = () => creatorConfig.enabled() && creatorConfig.cronsEnabled() && creatorMetaConfigured();
const youtubePartOn = () => Boolean((process.env.YOUTUBE_API_KEY ?? "").trim());

/**
 * Whether this kind of post gets measured at all right now (the brand's results say "Collecting…"
 * for these and "Stats aren't available for this page" for the rest — Snapchat, X, a creator part
 * that is switched off).
 */
export function itemStatsCovers(item: { targetType: string; platform: string }): boolean {
  const meta = item.platform === "instagram" || item.platform === "facebook";
  if (item.targetType === "meta_asset") return meta;
  if (item.platform === "youtube") return (item.targetType === "creator_asset" || item.targetType === "social_account") && youtubePartOn();
  if (item.targetType === "creator_asset") return meta && creatorPartOn();
  return false;
}

/** The post-results job is switched on (MARKETPLACE_CRONS_ENABLED / ITEM_STATS_ENABLED). */
export const itemStatsJobOn = () => process.env.MARKETPLACE_CRONS_ENABLED !== "0" && process.env.ITEM_STATS_ENABLED !== "0";

/**
 * Whether the job will ever bring numbers for this post: a kind it reads, the job switched on, and
 * a row already there or a post recent enough to get one (live within SEED_WINDOW_DAYS, or not
 * live yet). Otherwise the brand is told "Stats aren't available", never "Collecting…" for ever.
 */
export function itemStatsWillMeasure(item: { targetType: string; platform: string; postedAt: Date | null }, hasRow: boolean, now = new Date()): boolean {
  if (!itemStatsCovers(item) || !itemStatsJobOn()) return false;
  if (hasRow || item.postedAt == null) return true;
  return item.postedAt.getTime() >= now.getTime() - SEED_WINDOW_DAYS * DAY;
}

/**
 * A live post's link was corrected (by the creator or by staff): read its numbers again from the
 * new link — the old post id, its numbers and any "couldn't find" are dropped. A row cleared by a
 * Meta data-deletion request is never restarted. Never throws.
 */
export async function restartItemStats(itemId: string): Promise<void> {
  try {
    await prisma.campaignItemStat.updateMany({
      // ⚠️ the explicit `error: null` arm: `not` alone leaves out NULL rows in SQL.
      where: { itemId, OR: [{ error: null }, { error: { not: DELETED_ON_REQUEST } }] },
      data: { remoteRef: null, resolvedAt: null, resolveAttempts: 0, attempts: 0, error: null, views: null, likes: null, comments: null, source: null, fetchedAt: null, nextFetchAt: new Date(), relinkedAt: new Date() },
    });
  } catch (err) {
    console.warn(`[item-stats] restart after a link change failed: ${scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
  }
}

// ── Reading the stored numbers (fail-safe) ──────────────────────────────────────────────────

export interface ItemStatRow {
  itemId: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  source: string | null;
  fetchedAt: Date | null;
  nextFetchAt: Date | null;
  attempts: number;
  error: string | null;
}

export interface ItemStatView {
  views: number | null;
  likes: number | null;
  comments: number | null;
  measuredAt: Date;
  /** true once the job stopped re-reading after a success (the numbers have settled). */
  final: boolean;
}

let lastReadWarn = 0;

/** The stored numbers of these items. A failure (e.g. the table is missing) reads as none. */
export async function loadItemStats(itemIds: string[]): Promise<Map<string, ItemStatRow>> {
  const out = new Map<string, ItemStatRow>();
  if (!itemIds.length) return out;
  try {
    const rows = await prisma.campaignItemStat.findMany({
      where: { itemId: { in: [...new Set(itemIds)] } },
      select: { itemId: true, views: true, likes: true, comments: true, source: true, fetchedAt: true, nextFetchAt: true, attempts: true, error: true },
    });
    for (const r of rows) out.set(r.itemId, r);
  } catch (err) {
    if (Date.now() - lastReadWarn > 10 * MIN) {
      lastReadWarn = Date.now();
      console.warn(`[item-stats] read failed: ${scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    }
  }
  return out;
}

/** The numbers to show, or null until the first success. */
export function statsViewOf(row: ItemStatRow | null | undefined): ItemStatView | null {
  if (!row?.fetchedAt) return null;
  // Final = reading stopped right after a successful read (a pause or failure keeps its reason in `error`).
  return { views: row.views, likes: row.likes, comments: row.comments, measuredAt: row.fetchedAt, final: row.nextFetchAt == null && row.attempts === 0 && !row.error };
}

/** The job finished without ever measuring this post (it gave up). */
export const statsGaveUp = (row: ItemStatRow | null | undefined) => !!row && !row.fetchedAt && row.nextFetchAt == null;

export interface ExpectedViews {
  /** The typical views the account was bought on; null when it had none. */
  views: number | null;
  /** "format" | "feed" | "all" — which of its posts the figure came from. */
  basis: string | null;
  /** How many posts the figure is the typical of. */
  posts: number | null;
}

/**
 * The typical views an item was bought on, frozen at checkout into
 * `pricing_snapshot.expectedViews[itemId]` (payment.service). For the BRAND only (results and the
 * booking page) — never for a creator. null when the snapshot has none (bookings checked out
 * before it existed, or an account with no figure).
 */
export function expectedViewsOf(pricingSnapshot: unknown, itemId: string): ExpectedViews | null {
  const all = (pricingSnapshot as { expectedViews?: unknown } | null)?.expectedViews;
  if (!all || typeof all !== "object") return null;
  const e = (all as Record<string, unknown>)[itemId];
  if (!e || typeof e !== "object") return null;
  const r = e as { views?: unknown; basis?: unknown; posts?: unknown };
  const views = num(r.views);
  if (views == null) return null;
  return { views, basis: typeof r.basis === "string" ? r.basis.slice(0, 16) : null, posts: num(r.posts) };
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────

type Pool = "creator" | "staff" | "bd";

interface RunCtx {
  now: Date;
  budgets: Record<Pool, CallBudget>;
  ytUnits: number;
  ytUsed: number;
  throttledTokens: Set<string>;
  throttledAccounts: Set<string>;
  lapsed: Set<string>;
  bdCaller: StaffInstagramCaller | null | undefined;
}

type Outcome =
  /** views / likes / comments: null = the platform gives no such number; undefined = this read didn't ask (the stored one stays). */
  | { kind: "ok"; views?: number | null; likes?: number | null; comments?: number | null; source: string; ref?: string }
  /** stop: no point asking again (the post can't come back); the numbers already read stay. */
  | { kind: "failed"; error: string; ref?: string; stop?: true }
  /** The connection or account needs a person (reconnect, reinstate): no attempt counted. */
  | { kind: "paused"; error: string; ref?: string }
  | { kind: "transient"; regainMinutes: number | null; ref?: string }
  | { kind: "unresolved" }
  | { kind: "skip"; ref?: string };

type Refused = { refused: true };

interface CallKeys {
  label: string;
  appSecret?: string;
  tokenKey: string;
  accountKey: string;
  connectionKey?: string;
}

/** Every Graph call of the job: governor checks first, the pool budget, then the answer is noted. */
async function graph<T>(ctx: RunCtx, pool: Pool, path: string, params: Record<string, string | number | undefined>, token: string, k: CallKeys): Promise<OauthGraphResult<T> | Refused> {
  if (marketplaceGraphPaused()) return { refused: true };
  if (ctx.throttledTokens.has(k.tokenKey) || ctx.throttledAccounts.has(k.accountKey)) return { refused: true };
  const budget = ctx.budgets[pool];
  if (budget.used >= budget.max) return { refused: true };
  const r = await oauthGraphFetch<T>(path, params, token, { budget, label: k.label, appSecret: k.appSecret, recordUsage: false, timeoutMs: 10_000 });
  if (pool === "bd") bdNoteCall(r);
  else noteGraphAnswer(r);
  const kind = classifyGraph(r);
  if (kind === "token_throttle") ctx.throttledTokens.add(k.tokenKey);
  if (kind === "account_throttle") ctx.throttledAccounts.add(k.accountKey);
  if (kind === "auth" && k.connectionKey) ctx.lapsed.add(k.connectionKey);
  return r;
}

const isRefused = (r: unknown): r is Refused => !!r && typeof r === "object" && (r as Refused).refused === true;

/** The post itself is gone or can't be seen (asking again with fewer fields won't help). */
const objectMissing = (r: OauthGraphResult<unknown>) =>
  r.errorCode === 803 || (r.errorCode === 100 && /does not exist|unsupported get request|cannot be loaded/i.test(r.error ?? ""));

/**
 * After a richer field set failed: ask again with a poorer one? Yes for a refusal of the field set
 * (permission, unknown field, any other non-transient answer about it); never for the object being
 * gone, a dead token or a throttle. Meta's "retry later" is a hiccup until it has answered that way
 * SERVER_STRIKES_TO_STEP_DOWN times in a row for this token and field set — before that the read
 * simply happens again later (nothing stamped, no number touched, nothing remembered).
 */
function stepDown(r: OauthGraphResult<unknown>, strikeKey: string): boolean {
  const kind = classifyGraph(r);
  if (kind === "server") return noteServerStrike(strikeKey);
  return !isTransientGraphFailure(kind) && kind !== "auth" && !lostPageAccess(r) && !objectMissing(r);
}

/**
 * Meta 190/492: the person behind the Page token lost their Page role or turned off two-factor
 * sign-in. Every call with that token fails the same way until a person fixes it, so no poorer
 * field set is tried and the post is paused, not failed.
 */
const lostPageAccess = (r: OauthGraphResult<unknown>) => r.errorCode === 190 && r.errorSubcode === 492;

/** A failed Graph answer → what it means for the post. */
function failureOutcome(r: OauthGraphResult<unknown>, what: string, ref?: string): Outcome {
  const kind = classifyGraph(r);
  if (isTransientGraphFailure(kind)) return { kind: "transient", regainMinutes: r.usage?.regainMinutes ?? null, ref };
  if (kind === "auth") return { kind: "paused", error: "The page's connection needs reconnecting.", ref };
  if (lostPageAccess(r)) return { kind: "paused", error: "Facebook no longer gives us access to this Page (its admin needs the Page role and two-factor sign-in).", ref };
  return { kind: "failed", error: clip(`${what}: ${r.error ?? `HTTP ${r.status}`}`), ref };
}

/** `insights: { data: [{ name, values: [{ value }] }] }` → the metric's number, else null. */
function inlineMetric(raw: unknown, name: string): number | null {
  const ins = (raw as { insights?: { data?: Array<{ name?: string; values?: Array<{ value?: unknown }> }> } } | null)?.insights;
  return num(ins?.data?.find((d) => d?.name === name)?.values?.[0]?.value);
}
const summaryCount = (raw: unknown, field: "likes" | "comments"): number | null =>
  num((raw as Record<string, { summary?: { total_count?: unknown } }> | null)?.[field]?.summary?.total_count);

function shortcodeOf(permalink: string | null | undefined): string | null {
  const key = canonicalKey(permalink);
  return key.startsWith("ig:") ? key.slice(3) : null;
}

const unix = (ms: number) => Math.floor(ms / 1000);

// ── Targets ─────────────────────────────────────────────────────────────────────────────────

interface DueItem {
  id: string;
  bookingId: string;
  targetType: string;
  targetId: string;
  platform: string;
  format: string;
  permalink: string | null;
  remotePostId: string | null;
  postedAt: Date | null;
}

interface DueRow {
  itemId: string;
  remoteRef: string | null;
  attempts: number;
  resolveAttempts: number;
  fetchedAt: Date | null;
  views: number | null;
  relinkedAt: Date | null;
  createdAt: Date;
  /** As read at the start of the run: every write is conditional on it (a link correction meanwhile wins). */
  updatedAt: Date;
}

/**
 * The time a hand-recorded post is looked for around: when its link was last corrected (the new
 * post was made then, or shortly before), else when it went live.
 */
const findAnchor = (item: DueItem, row: DueRow): Date | null =>
  row.relinkedAt && (!item.postedAt || row.relinkedAt > item.postedAt) ? row.relinkedAt : item.postedAt;

/**
 * Where and how one post is read. `error` set = it can't be read at all (a real failure);
 * `pause` set = not now, until a person fixes the connection or the account.
 */
interface MetaTarget {
  platform: "instagram" | "facebook";
  pool: Pool;
  /** Instagram user id / Facebook Page id. */
  metaId: string;
  token: string | null;
  appSecret?: string;
  source: "creator_grant" | "staff_graph";
  assetId: string;
  connectionKey: string;
  /** Instagram page added by link: read through business discovery. */
  bdUsername?: string | null;
  error?: string;
  pause?: string;
}

async function loadTargets(items: DueItem[]): Promise<Map<string, MetaTarget>> {
  const out = new Map<string, MetaTarget>();
  const metaIds = [...new Set(items.filter((i) => i.targetType === "meta_asset").map((i) => i.targetId))];
  const creatorIds = [...new Set(items.filter((i) => i.targetType === "creator_asset" && i.platform !== "youtube").map((i) => i.targetId))];
  if (metaIds.length) {
    const rows = await prisma.metaAsset.findMany({
      where: { id: { in: metaIds } },
      select: { id: true, kind: true, metaId: true, pageTokenEnc: true, disconnectedAt: true, connection: { select: { id: true, userTokenEnc: true, revokedAt: true, status: true } } },
    });
    for (const a of rows) {
      const platform = a.kind === "INSTAGRAM_ACCOUNT" ? "instagram" : "facebook";
      const t: MetaTarget = { platform, pool: "staff", metaId: a.metaId, token: null, source: "staff_graph", assetId: a.id, connectionKey: `meta:${a.connection?.id ?? a.id}` };
      const enc = platform === "instagram" ? a.connection?.userTokenEnc : a.pageTokenEnc;
      // Each of these is fixed by reconnecting the page: paused, not failed.
      if (a.disconnectedAt || !a.connection || a.connection.revokedAt || a.connection.status === "REVOKED") t.pause = "Our connection to this page is no longer live.";
      // A Page token keeps working when the login behind it needs reconnecting; the Instagram user token does not.
      else if (platform === "instagram" && a.connection.status === "NEEDS_REAUTH") t.pause = "Our Instagram connection needs reconnecting.";
      else if (!enc) t.pause = "No token stored for this page.";
      else {
        try {
          t.token = decryptToken(enc);
        } catch {
          t.pause = "The page's stored token could not be read.";
        }
      }
      out.set(`meta_asset:${a.id}`, t);
    }
  }
  if (creatorIds.length) {
    const rows = await prisma.creatorAsset.findMany({
      where: { id: { in: creatorIds } },
      select: {
        id: true, kind: true, source: true, metaId: true, username: true, pageTokenEnc: true, metricsError: true, disconnectedAt: true,
        creator: { select: { status: true } },
        connection: { select: { id: true, userTokenEnc: true, revokedAt: true, status: true } },
      },
    });
    const live = LIVE_CONNECTION_STATUSES as readonly string[];
    for (const a of rows) {
      const platform = a.kind === "instagram_account" ? "instagram" : "facebook";
      const t: MetaTarget = { platform, pool: "creator", metaId: a.metaId, token: null, appSecret: creatorMetaAppSecret(), source: "creator_grant", assetId: a.id, connectionKey: `creator:${a.connection?.id ?? a.id}` };
      // A suspended creator can be reinstated, a page reconnected: paused, not failed.
      if (["rejected", "suspended", "closed"].includes(a.creator.status)) t.pause = "The creator's account isn't active.";
      else if (a.disconnectedAt) t.pause = "The creator disconnected this page.";
      else if (a.source === "link") {
        if (platform === "instagram") t.bdUsername = (a.username ?? "").trim().toLowerCase() || null;
        else t.error = "This page can't be read.";
      } else if (!a.connection || a.connection.revokedAt || !live.includes(a.connection.status)) t.pause = "The creator's Facebook connection needs reconnecting.";
      else if (platform === "facebook" && a.metricsError === LOST_PAGE_ACCESS) t.pause = LOST_PAGE_ACCESS;
      else {
        const enc = platform === "instagram" ? a.connection.userTokenEnc : a.pageTokenEnc;
        if (!enc) t.pause = "No token stored for this page.";
        else {
          try {
            t.token = decryptToken(enc);
          } catch {
            t.pause = "The page's stored token could not be read.";
          }
        }
      }
      out.set(`creator_asset:${a.id}`, t);
    }
  }
  return out;
}

const keysOf = (t: MetaTarget, label: string): CallKeys => ({
  label,
  appSecret: t.appSecret,
  tokenKey: `${t.connectionKey}:${t.platform === "facebook" ? `page:${t.assetId}` : "user"}`,
  accountKey: `${t.platform}:${t.metaId}`,
  connectionKey: t.connectionKey,
});

// ── Instagram ───────────────────────────────────────────────────────────────────────────────

/** Our own page: the media id from the posts we already synced (permalink / matchId), if any. */
async function igMediaIdFromMetaPosts(item: DueItem): Promise<string | null> {
  const code = shortcodeOf(item.permalink);
  const or = [...(code ? [{ matchId: code }] : []), ...(item.remotePostId ? [{ metaPostId: item.remotePostId }] : [])];
  if (!or.length) return null;
  const p = await prisma.metaPost.findFirst({ where: { assetId: item.targetId, OR: or }, select: { metaPostId: true }, orderBy: { updatedAt: "desc" } });
  return p?.metaPostId ?? null;
}

async function resolveIg(ctx: RunCtx, t: MetaTarget, item: DueItem, anchor: Date | null): Promise<{ ref: string } | Outcome> {
  if (item.remotePostId) return { ref: item.remotePostId };
  if (t.source === "staff_graph") {
    const id = await igMediaIdFromMetaPosts(item);
    if (id) return { ref: id };
  }
  const code = shortcodeOf(item.permalink);
  if (!code || !anchor) return { kind: "unresolved" };
  let path = `${t.metaId}/media`;
  let params: Record<string, string | number | undefined> = {
    fields: "id,shortcode,timestamp",
    since: unix(anchor.getTime() - 3 * DAY),
    until: unix(anchor.getTime() + HOUR),
    limit: 50,
  };
  const found: string[] = [];
  for (let page = 0; page < SCAN_PAGES; page++) {
    const r = await graph<{ data?: Array<{ id?: string; shortcode?: string }>; paging?: { next?: string } }>(ctx, t.pool, path, params, t.token!, keysOf(t, "item-stats-ig-find"));
    if (isRefused(r)) return { kind: "skip" };
    if (!r.ok) return failureOutcome(r, "Instagram didn't list the account's posts");
    for (const m of r.data?.data ?? []) if (m.id && m.shortcode === code) found.push(m.id);
    const next = r.data?.paging?.next;
    if (found.length || !next) break;
    path = next;
    params = {};
  }
  return found.length === 1 ? { ref: found[0] } : { kind: "unresolved" };
}

async function readIg(ctx: RunCtx, t: MetaTarget, mediaId: string): Promise<Outcome> {
  const keys = keysOf(t, "item-stats-ig");
  const strikeKey = `${keys.tokenKey}:ig-views`;
  let r = await graph(ctx, t.pool, mediaId, { fields: "like_count,comments_count,insights.metric(views)" }, t.token!, keys);
  if (isRefused(r)) return { kind: "skip", ref: mediaId };
  let withViews = true;
  if (r.ok) clearServerStrikes(strikeKey);
  else if (stepDown(r, strikeKey)) {
    // Views not available for this media (or the metric was refused): once more without them.
    const again = await graph(ctx, t.pool, mediaId, { fields: "like_count,comments_count" }, t.token!, keys);
    if (isRefused(again)) return { kind: "skip", ref: mediaId };
    r = again;
    withViews = false;
  }
  if (!r.ok) return failureOutcome(r, "Instagram didn't return the post's numbers", mediaId);
  const d = r.data as Record<string, unknown> | undefined;
  return {
    kind: "ok",
    views: withViews ? inlineMetric(d, "views") : undefined,
    likes: num(d?.like_count),
    comments: num(d?.comments_count),
    source: t.source,
    ref: mediaId,
  };
}

/** An Instagram page added by link: find the post among its recent posts through one of our accounts. */
async function readViaBusinessDiscovery(ctx: RunCtx, t: MetaTarget, item: DueItem, row: DueRow): Promise<Outcome> {
  const username = t.bdUsername ?? "";
  if (!/^[a-z0-9._]{1,30}$/.test(username)) return { kind: "failed", error: "No Instagram username for this page." };
  const code = shortcodeOf(item.permalink);
  if (!code) return { kind: "unresolved" };
  if (!bdCanCall().ok) return { kind: "skip" };
  if (ctx.bdCaller === undefined) ctx.bdCaller = await pickBdCaller();
  const caller = ctx.bdCaller;
  if (!caller) return { kind: "skip" };
  const keys: CallKeys = { label: "item-stats-bd", tokenKey: `bd:${caller.assetId}`, accountKey: `bd:${username}` };
  const fields = (views: boolean) =>
    `business_discovery.username(${username}){media.limit(50){id,permalink,like_count,comments_count,${views ? "view_count," : ""}media_product_type}}`;
  type BdMedia = { id?: string; permalink?: string; like_count?: number; comments_count?: number; view_count?: number; media_product_type?: string };
  const strikeKey = `${keys.tokenKey}:bd-views`;
  let r = await graph<{ business_discovery?: { media?: { data?: BdMedia[] } } }>(ctx, "bd", caller.igId, { fields: fields(true) }, caller.token, keys);
  if (isRefused(r)) return { kind: "skip" };
  let withViews = true;
  if (r.ok) clearServerStrikes(strikeKey);
  else if (r.errorCode !== 110 && r.errorSubcode !== 2207013 && bdCanCall().ok && stepDown(r, strikeKey)) {
    const again = await graph<{ business_discovery?: { media?: { data?: BdMedia[] } } }>(ctx, "bd", caller.igId, { fields: fields(false) }, caller.token, keys);
    if (isRefused(again)) return { kind: "skip" };
    r = again;
    withViews = false;
  }
  if (!r.ok) {
    if (r.errorCode === 110 || r.errorSubcode === 2207013) return { kind: "failed", error: "Instagram no longer shows this account publicly." };
    // A refusal of OUR caller token says nothing about the creator's post.
    if (classifyGraph(r) === "auth") return { kind: "skip" };
    return failureOutcome(r, "Instagram didn't return the account's posts");
  }
  const m = (r.data?.business_discovery?.media?.data ?? []).find((x) => shortcodeOf(x.permalink) === code);
  // Business discovery lists only the newest posts: one that has dropped out never comes back.
  if (!m) return row.fetchedAt ? { kind: "failed", error: "The post is no longer among the account's recent posts.", stop: true } : { kind: "unresolved" };
  return {
    kind: "ok",
    // Business discovery counts views for reels only (null for the rest); not asked → the stored figure stays.
    views: !withViews ? undefined : m.media_product_type === "REELS" ? num(m.view_count) : null,
    likes: num(m.like_count),
    comments: num(m.comments_count),
    source: "business_discovery",
    ref: m.id,
  };
}

// ── Facebook ────────────────────────────────────────────────────────────────────────────────

/** The ids a Facebook post link carries: a video id (reel / video / watch) or a post id. */
export function facebookIdsFromUrl(raw: string | null | undefined): { video?: string; post?: string } | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.|web\.)/, "");
  if (host !== "facebook.com" && !host.endsWith(".facebook.com") && host !== "fb.watch") return null;
  const v = url.searchParams.get("v");
  if (v && /^\d+$/.test(v)) return { video: v };
  const video = url.pathname.match(/\/(?:reel|reels|videos|video)\/(\d+)(?:\/|$)/i);
  if (video) return { video: video[1] };
  for (const key of ["story_fbid", "fbid"]) {
    const p = url.searchParams.get(key);
    if (p && /^\d+$/.test(p)) return { post: p };
  }
  const post = url.pathname.match(/\/(?:posts|permalink)\/(\d+)(?:\/|$)/i);
  if (post) return { post: post[1] };
  return null;
}

/** host + path, lower-cased host, no trailing slash: how two links to one post are compared. */
function samePostLink(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined) => {
    if (!s) return null;
    try {
      const u = new URL(s.trim());
      return `${u.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.|web\.)/, "")}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return null;
    }
  };
  const x = norm(a);
  return x != null && x === norm(b);
}

async function resolveFb(ctx: RunCtx, t: MetaTarget, item: DueItem, anchor: Date | null): Promise<{ ref: string } | Outcome> {
  const page = t.metaId;
  const fromUrl = facebookIdsFromUrl(item.permalink);
  if (item.remotePostId?.includes("_")) return { ref: item.remotePostId };
  if (t.source === "staff_graph") {
    // Our own Page: the post id from the posts we already synced (matchId = the link's id, or the
    // reel / video id we published). Looked up BEFORE a bare video id is used: a video id reads
    // no views (post_media_view needs the post id), so a reel read by it would show "—" for good.
    const key = canonicalKey(item.permalink);
    const ids = [...new Set([key.startsWith("fb:") ? key.slice(3) : null, fromUrl?.post, fromUrl?.video, item.remotePostId].filter((x): x is string => !!x))];
    if (ids.length) {
      const p = await prisma.metaPost.findFirst({
        where: { assetId: item.targetId, OR: [{ matchId: { in: ids } }, { metaPostId: { in: ids.map((id) => `${page}_${id}`) } }] },
        select: { metaPostId: true },
        orderBy: { updatedAt: "desc" },
      });
      if (p) return { ref: p.metaPostId };
    }
  }
  if (item.remotePostId) {
    if (fromUrl?.video || item.format === "reel") return { ref: item.remotePostId };
    return { ref: `${page}_${item.remotePostId}` };
  }
  if (fromUrl?.video) return { ref: fromUrl.video };
  if (fromUrl?.post) return { ref: `${page}_${fromUrl.post}` };
  if (item.permalink && /\/share\//i.test(item.permalink)) {
    const video = await resolveOpaqueFacebookUrl(item.permalink);
    if (video) return { ref: video };
  }
  if (!anchor) return { kind: "unresolved" };
  // The Page's own posts around the time the link was recorded, matched on the link itself.
  const r = await graph<{ data?: Array<{ id?: string; permalink_url?: string }> }>(ctx, t.pool, `${page}/published_posts`, {
    fields: "id,permalink_url,created_time",
    since: unix(anchor.getTime() - 3 * DAY),
    until: unix(anchor.getTime() + HOUR),
    limit: 50,
  }, t.token!, keysOf(t, "item-stats-fb-find"));
  if (isRefused(r)) return { kind: "skip" };
  if (!r.ok) return failureOutcome(r, "Facebook didn't list the Page's posts");
  const tail = (item.permalink?.match(/(\d{5,})\/?$/) ?? [])[1] ?? null;
  const found = (r.data?.data ?? []).filter((p) => p.id && (samePostLink(p.permalink_url, item.permalink) || (tail != null && p.id.split("_")[1] === tail)));
  return found.length === 1 ? { ref: found[0].id! } : { kind: "unresolved" };
}

/**
 * Facebook field ladder: insights (views) → without them → without comments → bare. The tier that
 * worked is remembered per Page token for 6 hours, so a token that can't read insights doesn't pay
 * for the failed try on every post. A post that is gone stops the ladder at once (one call).
 * Video ids (reels, /videos/ links) have no inline views here: views null.
 * ⚠️ The inline insights expansion on a single post GET is used in
 * production by link analytics for OUR pages; for creator Page tokens it is not live-probed —
 * the ladder keeps it safe.
 */
const FB_POST_LADDER = [
  "likes.summary(true).limit(0),comments.summary(true).limit(0),insights.metric(post_media_view)",
  "likes.summary(true).limit(0),comments.summary(true).limit(0)",
  "likes.summary(true).limit(0)",
  "id",
];
const FB_VIDEO_LADDER = ["likes.summary(true).limit(0),comments.summary(true).limit(0)", "likes.summary(true).limit(0)", "id"];
/** Per Page token (what one token can read says nothing about another's), bounded. */
const fbTierMemo = new Map<string, { tier: number; until: number }>();
const FB_TIER_MEMO_MAX = 2000;

async function readFb(ctx: RunCtx, t: MetaTarget, ref: string): Promise<Outcome> {
  const isPost = ref.includes("_");
  const ladder = isPost ? FB_POST_LADDER : FB_VIDEO_LADDER;
  const keys = keysOf(t, "item-stats-fb");
  const memoKey = `${keys.tokenKey}:${isPost ? "post" : "video"}`;
  const memo = fbTierMemo.get(memoKey);
  const start = memo && memo.until > Date.now() ? memo.tier : 0;
  let last: OauthGraphResult<unknown> | null = null;
  for (let tier = start; tier < ladder.length; tier++) {
    const r = await graph(ctx, t.pool, ref, { fields: ladder[tier] }, t.token!, keys);
    if (isRefused(r)) return { kind: "skip", ref };
    if (r.ok) {
      clearServerStrikes(`${memoKey}:${tier}`);
      if (tier !== start || !memo) {
        if (fbTierMemo.size >= FB_TIER_MEMO_MAX) fbTierMemo.clear();
        fbTierMemo.set(memoKey, { tier, until: Date.now() + 6 * HOUR });
      }
      const fields = ladder[tier];
      // A field this tier didn't ask for stays as stored (undefined), never overwritten with null.
      return {
        kind: "ok",
        views: fields.includes("insights") ? inlineMetric(r.data, "post_media_view") : undefined,
        likes: fields.includes("likes") ? summaryCount(r.data, "likes") : undefined,
        comments: fields.includes("comments") ? summaryCount(r.data, "comments") : undefined,
        source: t.source,
        ref,
      };
    }
    // The last tier has nothing poorer to try: its failure is the answer.
    if (tier === ladder.length - 1 || !stepDown(r, `${memoKey}:${tier}`)) return failureOutcome(r, "Facebook didn't return the post's numbers", ref);
    last = r;
  }
  return failureOutcome(last!, "Facebook didn't return the post's numbers", ref);
}

// ── YouTube ─────────────────────────────────────────────────────────────────────────────────

function youtubeIdOf(item: DueItem, row: DueRow): string | null {
  if (row.remoteRef) return row.remoteRef;
  const key = canonicalKey(item.permalink);
  if (key.startsWith("yt:")) return key.slice(3);
  return item.remotePostId && /^[\w-]{11}$/.test(item.remotePostId) ? item.remotePostId : null;
}

type YtVideoStats = { views: number | null; likes: number | null; comments: number | null; channelId: string | null };
type YtAnswer =
  | { ok: true; stats: Map<string, YtVideoStats> }
  /** refused: the key or its settings were refused (400/401/403) — about our setup, not the videos. */
  | { ok: false; quota: boolean; transient: boolean; refused?: boolean; error: string };

async function ytVideos(ids: string[], key: string): Promise<YtAnswer> {
  try {
    const res = await fetch(
      // snippet (same 1 unit) carries the channel, checked against the booked one.
      `https://www.googleapis.com/youtube/v3/videos?part=statistics,snippet&id=${encodeURIComponent(ids.join(","))}&key=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    type VideosBody = { items?: Array<{ id?: string; statistics?: Record<string, unknown>; snippet?: { channelId?: unknown } }>; error?: unknown };
    let body: VideosBody | null = null;
    try {
      body = (await res.json()) as VideosBody | null;
    } catch {
      body = null;
    }
    // Google sometimes reports a spent quota with HTTP 200: the body decides.
    if (youtubeQuotaRefusal(body)) return { ok: false, quota: true, transient: true, error: "YouTube quota spent" };
    if (!res.ok || body?.error) {
      const transient = res.status >= 500 || res.status === 429;
      // videos.list names our own ids: a 400/401/403 is about the key (invalid, restricted to
      // another IP) — never one video's fault, so it must not count against every post.
      return { ok: false, quota: false, transient, refused: !transient && [400, 401, 403].includes(res.status), error: `YouTube refused the request (HTTP ${res.status})` };
    }
    const stats = new Map<string, YtVideoStats>();
    for (const it of body?.items ?? []) {
      if (!it.id) continue;
      // likeCount / commentCount are absent when the channel hides them → null, never 0.
      const channelId = typeof it.snippet?.channelId === "string" ? it.snippet.channelId : null;
      stats.set(it.id, { views: numStr(it.statistics?.viewCount), likes: numStr(it.statistics?.likeCount), comments: numStr(it.statistics?.commentCount), channelId });
    }
    return { ok: true, stats };
  } catch (err) {
    return { ok: false, quota: false, transient: true, error: clip(err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * The channel each YouTube post was booked on (UC… id): a creator's channel page, or our own
 * channel's pinned id. null = not known (the numbers are then stored as before).
 */
async function bookedChannels(items: DueItem[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const creatorIds = [...new Set(items.filter((i) => i.targetType === "creator_asset").map((i) => i.targetId))];
  const socialIds = [...new Set(items.filter((i) => i.targetType === "social_account").map((i) => i.targetId))];
  const [pages, socials] = await Promise.all([
    creatorIds.length ? prisma.creatorAsset.findMany({ where: { id: { in: creatorIds }, kind: "youtube_channel" }, select: { id: true, metaId: true } }) : [],
    socialIds.length ? prisma.socialAccount.findMany({ where: { id: { in: socialIds } }, select: { id: true, handle: true, profileUrl: true } }) : [],
  ]);
  const byTarget = new Map<string, string | null>();
  for (const p of pages) byTarget.set(p.id, /^UC[\w-]{20,}$/.test(p.metaId) ? p.metaId : null);
  for (const a of socials) byTarget.set(a.id, channelIdFrom(a.handle, a.profileUrl));
  for (const i of items) out.set(i.id, byTarget.get(i.targetId) ?? null);
  return out;
}

async function measureYoutube(ctx: RunCtx, work: Array<{ item: DueItem; row: DueRow }>): Promise<Map<string, Outcome>> {
  const out = new Map<string, Outcome>();
  const key = (process.env.YOUTUBE_API_KEY ?? "").trim();
  const booked = await bookedChannels(work.map((w) => w.item));
  const withId: Array<{ itemId: string; videoId: string }> = [];
  for (const w of work) {
    const id = youtubeIdOf(w.item, w.row);
    if (id) withId.push({ itemId: w.item.id, videoId: id });
    else out.set(w.item.id, { kind: "unresolved" });
  }
  let keyRefused = false;
  for (let i = 0; i < withId.length; i += 50) {
    const chunk = withId.slice(i, i + 50);
    if (!key || keyRefused || ytBlocked() || ctx.ytUsed >= ctx.ytUnits || ytUnitsLeft() < 1) {
      for (const c of chunk) out.set(c.itemId, { kind: "skip" });
      continue;
    }
    const ans = await ytVideos([...new Set(chunk.map((c) => c.videoId))], key);
    ctx.ytUsed++;
    ytNoteUnits(1);
    if (!ans.ok) {
      if (ans.quota) ytMarkQuotaSpent();
      if (ans.refused) {
        keyRefused = true;
        console.warn(`[item-stats] ${ans.error}: YouTube posts are left for the next run (no attempt counted)`);
      }
      for (const c of chunk) {
        out.set(
          c.itemId,
          ans.quota || ans.refused ? { kind: "skip", ref: c.videoId } : ans.transient ? { kind: "transient", regainMinutes: null, ref: c.videoId } : { kind: "failed", error: ans.error, ref: c.videoId },
        );
      }
      continue;
    }
    for (const c of chunk) {
      const s = ans.stats.get(c.videoId);
      if (!s) {
        out.set(c.itemId, { kind: "failed", error: "YouTube doesn't show this video (it may be private or deleted).", ref: c.videoId });
        continue;
      }
      // A link to someone else's video (a mistake, or a creator recording a viral video as theirs)
      // must never bring its numbers into the brand's results or the payout desk.
      const want = booked.get(c.itemId) ?? null;
      if (want && s.channelId && s.channelId !== want) {
        out.set(c.itemId, { kind: "unresolved" });
        continue;
      }
      out.set(c.itemId, { kind: "ok", views: s.views, likes: s.likes, comments: s.comments, source: "youtube_api", ref: c.videoId });
    }
  }
  return out;
}

// ── One Meta post ───────────────────────────────────────────────────────────────────────────

async function measureMeta(ctx: RunCtx, item: DueItem, row: DueRow, t: MetaTarget | undefined): Promise<Outcome> {
  if (!t) return { kind: "failed", error: "This page no longer exists." };
  if (t.error) return { kind: "failed", error: t.error };
  if (t.pause) return { kind: "paused", error: t.pause };
  if (ctx.lapsed.has(t.connectionKey)) return { kind: "paused", error: "The page's connection needs reconnecting." };
  if (t.bdUsername !== undefined) return readViaBusinessDiscovery(ctx, t, item, row);
  if (!t.token) return { kind: "failed", error: "No token stored for this page." };
  // Our own Facebook Page read by a bare video id: look for the post id again (the posts sync may
  // have it by now) and never keep the video id, so a later run can still find it.
  const ourFbVideo = (ref: string | null) => t.source === "staff_graph" && t.platform === "facebook" && !!ref && !ref.includes("_");
  let ref = ourFbVideo(row.remoteRef) ? null : row.remoteRef;
  if (!ref) {
    const anchor = findAnchor(item, row);
    const resolved = t.platform === "instagram" ? await resolveIg(ctx, t, item, anchor) : await resolveFb(ctx, t, item, anchor);
    if (!("ref" in resolved) || "kind" in resolved) return resolved as Outcome;
    ref = resolved.ref;
  }
  const o = t.platform === "instagram" ? await readIg(ctx, t, ref) : await readFb(ctx, t, ref);
  return ourFbVideo(ref) && "ref" in o ? { ...o, ref: undefined } : o;
}

// ── Writing the result ──────────────────────────────────────────────────────────────────────

function nextAfterSuccess(postedAt: Date | null, now: Date): Date | null {
  const age = postedAt ? now.getTime() - postedAt.getTime() : 0;
  if (age < 2 * DAY) return new Date(now.getTime() + 6 * HOUR);
  if (age < 14 * DAY) return new Date(now.getTime() + 24 * HOUR);
  return null;
}

async function applyOutcome(row: DueRow, item: DueItem, o: Outcome, now: Date): Promise<keyof ItemStatsOutcome | null> {
  const refData = (ref?: string) => (ref && ref !== row.remoteRef ? { remoteRef: ref.slice(0, 80), resolvedAt: now } : {});
  // Only the row as this run read it: a link corrected meanwhile (restartItemStats) wins, and the
  // old post's id and numbers are not written over it.
  const where = { itemId: row.itemId, updatedAt: row.updatedAt };
  const age = now.getTime() - (item.postedAt ?? row.createdAt).getTime();
  const write = async (data: Prisma.CampaignItemStatUpdateManyMutationInput, k: keyof ItemStatsOutcome) =>
    (await prisma.campaignItemStat.updateMany({ where, data })).count === 1 ? k : null;
  switch (o.kind) {
    case "ok": {
      // A read that didn't ask for views (a step-down) keeps the stored views and their time:
      // it can't be the final read either, or older views would read as final. Asked again in
      // 6 h until the grace age; past it, they stay as they are, with the time they were read.
      const keptViews = o.views === undefined && row.views != null;
      let next = nextAfterSuccess(item.postedAt, now);
      if (keptViews && next == null && age < PAUSE_GRACE_DAYS * DAY) next = new Date(now.getTime() + RETRY_MS);
      return write(
        { views: o.views, likes: o.likes, comments: o.comments, source: o.source, ...(keptViews ? {} : { fetchedAt: now }), attempts: 0, error: null, nextFetchAt: next, ...refData(o.ref) },
        "measured",
      );
    }
    case "failed": {
      const attempts = row.attempts + 1;
      return write({ attempts, error: clip(o.error), nextFetchAt: o.stop || attempts >= MAX_REAL_FAILURES ? null : new Date(now.getTime() + RETRY_MS), ...refData(o.ref) }, "failed");
    }
    case "paused":
      // Asked again every 6 h until the grace age (past the 14-day read); then stopped with the
      // reason kept (so its last numbers never read as final).
      return write({ error: clip(o.error), nextFetchAt: age < PAUSE_GRACE_DAYS * DAY ? new Date(now.getTime() + RETRY_MS) : null, ...refData(o.ref) }, "paused");
    case "transient":
      return write({ nextFetchAt: new Date(now.getTime() + Math.max(30, o.regainMinutes ?? 0) * MIN), ...refData(o.ref) }, "transient");
    case "unresolved": {
      const tries = row.resolveAttempts + 1;
      return write({ resolveAttempts: tries, error: COULDNT_FIND, nextFetchAt: tries >= MAX_RESOLVE_ATTEMPTS ? null : new Date(now.getTime() + RETRY_MS) }, "unresolved");
    }
    case "skip":
      // Nothing was asked (a pause, a spent budget or quota): no attempt counted, nothing stored —
      // only moved behind the posts that are due, so it never holds the head of the queue.
      return write({ nextFetchAt: new Date(now.getTime() + 30 * MIN), ...refData(o.ref) }, "skipped");
  }
}

export interface ItemStatsOutcome {
  seeded: number;
  due: number;
  measured: number;
  failed: number;
  paused: number;
  transient: number;
  unresolved: number;
  skipped: number;
  deferred: number;
  calls: { creator: number; staff: number; bd: number; youtubeUnits: number };
}

/** Rows for live posts that have none yet (posted in the last 30 days, of a kind we measure). */
async function seedRows(now: Date): Promise<number> {
  const kinds: Array<Record<string, unknown>> = [{ targetType: "meta_asset", platform: { in: ["instagram", "facebook"] } }];
  if (creatorPartOn()) kinds.push({ targetType: "creator_asset", platform: { in: ["instagram", "facebook"] } });
  if (youtubePartOn()) kinds.push({ platform: "youtube", targetType: { in: ["creator_asset", "social_account"] } });
  const live = await prisma.campaignBookingItem.findMany({
    where: {
      status: { in: [...LIVE_ITEM_STATUSES] },
      postedAt: { gte: new Date(now.getTime() - SEED_WINDOW_DAYS * DAY) },
      OR: [{ permalink: { not: null } }, { remotePostId: { not: null } }],
      AND: [{ OR: kinds }],
    },
    select: { id: true, bookingId: true },
    orderBy: { postedAt: "desc" },
    take: 2000,
  });
  if (!live.length) return 0;
  const have = new Set((await prisma.campaignItemStat.findMany({ where: { itemId: { in: live.map((i) => i.id) } }, select: { itemId: true } })).map((r) => r.itemId));
  const missing = live.filter((i) => !have.has(i.id));
  if (!missing.length) return 0;
  const res = await prisma.campaignItemStat.createMany({ data: missing.map((i) => ({ itemId: i.id, bookingId: i.bookingId, nextFetchAt: now })), skipDuplicates: true });
  return res.count;
}

/**
 * One run: seed rows for new live posts, then read the due ones (oldest first, at most
 * ITEM_STATS_MAX_PER_RUN), within the per-run pools. Exported for tests (no timers there).
 */
export async function refreshItemStats(opts: { now?: Date } = {}): Promise<ItemStatsOutcome> {
  const now = opts.now ?? new Date();
  const ctx: RunCtx = {
    now,
    budgets: {
      creator: makeBudget(envInt("ITEM_STATS_CREATOR_CALLS", 40)),
      staff: makeBudget(envInt("ITEM_STATS_STAFF_CALLS", 30)),
      bd: makeBudget(envInt("ITEM_STATS_BD_CALLS", 5)),
    },
    ytUnits: envInt("ITEM_STATS_YT_UNITS", 10),
    ytUsed: 0,
    throttledTokens: new Set(),
    throttledAccounts: new Set(),
    lapsed: new Set(),
    bdCaller: undefined,
  };
  const out: ItemStatsOutcome = { seeded: 0, due: 0, measured: 0, failed: 0, paused: 0, transient: 0, unresolved: 0, skipped: 0, deferred: 0, calls: { creator: 0, staff: 0, bd: 0, youtubeUnits: 0 } };
  try {
    out.seeded = await seedRows(now);

    const dueRows = await prisma.campaignItemStat.findMany({
      where: { nextFetchAt: { lte: now } },
      orderBy: { nextFetchAt: "asc" },
      take: DUE_SCAN,
      select: { itemId: true, remoteRef: true, attempts: true, resolveAttempts: true, fetchedAt: true, views: true, relinkedAt: true, createdAt: true, updatedAt: true },
    });
    if (!dueRows.length) return out;
    const items = await prisma.campaignBookingItem.findMany({
      where: { id: { in: dueRows.map((r) => r.itemId) } },
      select: { id: true, bookingId: true, targetType: true, targetId: true, platform: true, format: true, permalink: true, remotePostId: true, postedAt: true },
    });
    const itemOf = new Map(items.map((i) => [i.id, i]));

    const work: Array<{ item: DueItem; row: DueRow }> = [];
    const gone: string[] = [];
    const deferred: string[] = [];
    const maxPerRun = envInt("ITEM_STATS_MAX_PER_RUN", 60, 1);
    for (const r of dueRows) {
      const item = itemOf.get(r.itemId);
      if (!item) gone.push(r.itemId);
      // A part switched off since the row was made (creator pages, YouTube): look again tomorrow.
      else if (!itemStatsCovers(item)) deferred.push(r.itemId);
      else if (work.length < maxPerRun) work.push({ item, row: r });
    }
    if (gone.length) await prisma.campaignItemStat.updateMany({ where: { itemId: { in: gone } }, data: { nextFetchAt: null, error: "This post is no longer in the campaign." } });
    if (deferred.length) await prisma.campaignItemStat.updateMany({ where: { itemId: { in: deferred } }, data: { nextFetchAt: new Date(now.getTime() + DAY) } });
    out.deferred = deferred.length;
    out.due = work.length;

    const tally = (k: keyof ItemStatsOutcome | null) => {
      if (k === "measured" || k === "failed" || k === "paused" || k === "transient" || k === "unresolved" || k === "skipped") out[k]++;
    };

    const yt = work.filter((w) => w.item.platform === "youtube");
    if (yt.length) {
      const results = await measureYoutube(ctx, yt);
      for (const w of yt) tally(await applyOutcome(w.row, w.item, results.get(w.item.id) ?? { kind: "skip" }, now));
    }

    const meta = work.filter((w) => w.item.platform !== "youtube");
    if (meta.length) {
      const targets = await loadTargets(meta.map((w) => w.item));
      for (const w of meta) {
        let o: Outcome;
        try {
          o = await measureMeta(ctx, w.item, w.row, targets.get(`${w.item.targetType}:${w.item.targetId}`));
        } catch (err) {
          o = { kind: "failed", error: err instanceof Error ? err.message : String(err) };
        }
        tally(await applyOutcome(w.row, w.item, o, now));
      }
    }
    return out;
  } finally {
    out.calls = { creator: ctx.budgets.creator.used, staff: ctx.budgets.staff.used, bd: ctx.budgets.bd.used, youtubeUnits: ctx.ytUsed };
    recordPoolUsage("meta", "item-stats-creator", ctx.budgets.creator.used);
    recordPoolUsage("meta", "item-stats-staff", ctx.budgets.staff.used);
    recordPoolUsage("meta", "item-stats-business-discovery", ctx.budgets.bd.used);
    recordPoolUsage("youtube", "item-stats-youtube", ctx.ytUsed, ctx.ytUsed);
  }
}

let running = false;

/** Cron entry (every 30 min, first +8 min). Overlap guard; ITEM_STATS_ENABLED=0 stops it. Never throws. */
export async function runItemStatsJob(): Promise<void> {
  if (process.env.ITEM_STATS_ENABLED === "0") return;
  if (running) return;
  running = true; // claimed before the first await
  try {
    const o = await refreshItemStats();
    console.log(
      `[item-stats] seeded=${o.seeded} due=${o.due} measured=${o.measured} failed=${o.failed} paused=${o.paused} transient=${o.transient} unresolved=${o.unresolved} skipped=${o.skipped} deferred=${o.deferred} calls creator=${o.calls.creator} staff=${o.calls.staff} bd=${o.calls.bd} youtubeUnits=${o.calls.youtubeUnits}`,
    );
  } catch (err) {
    console.error(`[item-stats] run failed: ${scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
  } finally {
    running = false;
  }
}

/** Tests only. */
export function __resetItemStatsForTesting(): void {
  fbTierMemo.clear();
  running = false;
  lastReadWarn = 0;
}
