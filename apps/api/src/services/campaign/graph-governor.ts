import { prisma } from "@dashmani/db";
import { decryptToken } from "../../utils/token-crypto";
import type { OauthGraphResult } from "../meta-oauth/oauth-graph";
import { recordApiUsage } from "../api-usage.service";
import { workerStatus as linkAnalyticsStatus } from "../link-analytics/worker";
import { discoveryStatus as outreachStatus } from "../outreach/discovery.worker";

/**
 * The brakes the two creator-marketplace jobs share (typical views every 3 h, post results every
 * 30 min). They spend three different allowances, each with its own owner:
 *
 *  - CREATOR tokens and OUR page tokens: Meta's per-account ("business use case") limits. A
 *    throttle on one account must skip that account, never stop everyone.
 *  - BUSINESS DISCOVERY (another account's public profile, read through one of OUR Instagram
 *    nodes): an app-wide pool shared with link analytics, outreach and the creator "add page by
 *    link" check, on an app that postautomation.co.in also uses. It is the scarcest allowance, so
 *    it gets hard hourly and daily caps here, pauses whenever the other workers are paused, and
 *    backs off at 50% usage.
 *  - The YouTube Data API key: 10,000 units a day shared with the follower sync. The marketplace
 *    jobs stop for the rest of the Pacific day once Google says the quota is spent.
 *
 * Everything here is in memory: the API runs as one process, and a restart simply starts fresh.
 * Nothing in this file throws.
 */

const MIN = 60_000;
const envInt = (name: string, fallback: number, min = 1) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

// ── Failure classes ──────────────────────────────────────────────────────────────────────────

export type GraphFailureKind =
  /** Code 4 (app limit) or an unexplained rate limit: both jobs stop for a while. */
  | "app_throttle"
  /** Code 17 (this user token's limit): skip that token for the rest of the run. */
  | "token_throttle"
  /** Codes 32, 613, 80000–80099 (this Page / Instagram account): skip that account only. */
  | "account_throttle"
  /** The run's call budget ran out (the fetcher refused): nothing was asked. */
  | "budget"
  /** The token no longer works (code 190 and friends). */
  | "auth"
  /** No permission for this object or field (10, 200–299, 190/492). */
  | "permission"
  /** The object does not exist or can't be seen (100, 803). */
  | "not_found"
  /** Network error, timeout or abort (status 0). */
  | "unreachable"
  /**
   * Meta's "retry later": HTTP 5xx (with or without a JSON body) and codes 1 and 2 ("An unknown /
   * unexpected error has occurred. Please retry your request later."). About 1% of calls. Says
   * nothing about the page or post — but a field set that keeps getting it for one token can be a
   * bad combination (repo history: a monetization metric batched with regular metrics answered
   * (#2) on every call), so the readers count strikes (noteServerStrike) before stepping down.
   */
  | "server"
  /** Any other refusal. */
  | "error";

/** What kind of failure a Graph answer is. null when it succeeded. */
export function classifyGraph(r: OauthGraphResult<unknown>): GraphFailureKind | null {
  if (r.ok) return null;
  if (r.error === "call budget exhausted") return "budget";
  const code = r.errorCode;
  if (code === 4) return "app_throttle";
  if (code === 17) return "token_throttle";
  if (code === 32 || code === 613 || (code != null && code >= 80000 && code < 80100)) return "account_throttle";
  if (r.rateLimited) return "app_throttle";
  if (code === 190 && r.errorSubcode === 492) return "permission";
  if (r.authInvalid) return "auth";
  if (code === 10 || (code != null && code >= 200 && code < 300)) return "permission";
  if (code === 100 || code === 803) return "not_found";
  if (r.status === 0) return "unreachable";
  if (r.status >= 500 || code === 1 || code === 2) return "server";
  return "error";
}

/**
 * A failure that says nothing about the page or post itself: the allowance or the network ran
 * out. ⚠️ These must never stamp a page "attempted", store an error on it, or count towards a
 * post's give-up limit — a day of throttling would otherwise end a post's results for good.
 */
export function isTransientGraphFailure(kind: GraphFailureKind | null): boolean {
  return kind === "app_throttle" || kind === "token_throttle" || kind === "account_throttle" || kind === "budget" || kind === "unreachable" || kind === "server";
}

// ── Field sets that keep answering "retry later" ─────────────────────────────────────────────

const serverStrikes = new Map<string, { n: number; at: number }>();
/** Consecutive "retry later" answers to one field set for one token before it counts as refused. */
export const SERVER_STRIKES_TO_STEP_DOWN = 3;
const SERVER_STRIKE_TTL_MS = 2 * 24 * 60 * MIN;
const SERVER_STRIKES_MAX_KEYS = 2000;

/**
 * Note one "retry later" answer to a field set (key = token + field set). Returns true once it has
 * happened SERVER_STRIKES_TO_STEP_DOWN times in a row (within 2 days): the reader then treats the
 * field set as refused and steps down. Before that the answer is a hiccup: nothing is stamped,
 * no number is touched and the read simply happens again next run.
 */
export function noteServerStrike(key: string, now = Date.now()): boolean {
  const cur = serverStrikes.get(key);
  const n = cur && now - cur.at < SERVER_STRIKE_TTL_MS ? cur.n + 1 : 1;
  serverStrikes.delete(key);
  serverStrikes.set(key, { n, at: now });
  if (serverStrikes.size > SERVER_STRIKES_MAX_KEYS) {
    const oldest = serverStrikes.keys().next().value;
    if (oldest !== undefined) serverStrikes.delete(oldest);
  }
  return n >= SERVER_STRIKES_TO_STEP_DOWN;
}

/** The field set answered: its strikes are forgotten. */
export function clearServerStrikes(key: string): void {
  serverStrikes.delete(key);
}

// ── App-wide pause (both marketplace jobs) ───────────────────────────────────────────────────

let appPausedUntil = 0;
let appPauseReason: string | null = null;

/** True while both jobs must not call Meta at all. */
export function marketplaceGraphPaused(now = Date.now()): boolean {
  return appPausedUntil > now;
}

export function marketplaceGraphPauseInfo(now = Date.now()): { until: Date; reason: string | null } | null {
  return appPausedUntil > now ? { until: new Date(appPausedUntil), reason: appPauseReason } : null;
}

export function pauseMarketplaceGraph(minutes: number, reason: string, now = Date.now()): void {
  const until = now + Math.max(1, minutes) * MIN;
  if (until > appPausedUntil) {
    appPausedUntil = until;
    appPauseReason = reason;
    console.warn(`[marketplace-graph] paused for ${Math.round((until - now) / MIN)} min: ${reason}`);
  }
}

/**
 * Look at every Graph answer (success or not): an app-level limit or app usage at 75%+ pauses
 * both jobs for max(15 min, Meta's estimate).
 */
export function noteGraphAnswer(r: OauthGraphResult<unknown>, now = Date.now()): void {
  const kind = classifyGraph(r);
  const regain = r.usage?.regainMinutes ?? 0;
  if (kind === "app_throttle") pauseMarketplaceGraph(Math.max(15, regain), `Meta app limit (${r.errorCode ?? "rate limited"})`, now);
  else if (r.usage?.source === "app" && r.usage.usagePct >= 75) pauseMarketplaceGraph(Math.max(15, regain), `Meta app usage at ${r.usage.usagePct}%`, now);
}

// ── Business discovery ───────────────────────────────────────────────────────────────────────

const bdCalls: number[] = [];
let bdPausedUntil = 0;

const bdHourlyCap = () => envInt("MARKETPLACE_BD_HOURLY", 60);
const bdDailyCap = () => envInt("MARKETPLACE_BD_DAILY", 300);

function pruneBd(now: number) {
  while (bdCalls.length && bdCalls[0] <= now - 24 * 60 * MIN) bdCalls.shift();
}

/**
 * May one of the marketplace jobs make a business-discovery call now? No while either job is
 * paused, while link analytics or outreach is throttled (they share the pool), after a recent
 * warning, or over the hourly / daily caps.
 */
export function bdCanCall(now = Date.now()): { ok: true } | { ok: false; reason: string } {
  if (marketplaceGraphPaused(now)) return { ok: false, reason: "paused" };
  if (bdPausedUntil > now) return { ok: false, reason: "business discovery is backing off" };
  try {
    if (linkAnalyticsStatus(now).throttledUntil) return { ok: false, reason: "link analytics is throttled" };
    if (outreachStatus(now).pausedUntil) return { ok: false, reason: "outreach is throttled" };
  } catch {
    // Their status readers are pure; if one ever throws, stay on the safe side.
    return { ok: false, reason: "could not read the other workers' state" };
  }
  pruneBd(now);
  if (bdCalls.filter((t) => t > now - 60 * MIN).length >= bdHourlyCap()) return { ok: false, reason: "hourly cap reached" };
  if (bdCalls.length >= bdDailyCap()) return { ok: false, reason: "daily cap reached" };
  return { ok: true };
}

/** Count one business-discovery call and back off for 30+ min on any warning in its answer. */
export function bdNoteCall(r: OauthGraphResult<unknown>, now = Date.now()): void {
  bdCalls.push(now);
  if (bdCalls.length > 10_000) bdCalls.splice(0, bdCalls.length - 10_000);
  noteGraphAnswer(r, now);
  const usage = r.usage;
  const warn =
    r.rateLimited ||
    r.errorCode === 4 ||
    r.errorCode === 17 ||
    r.errorCode === 613 ||
    (usage != null && (usage.usagePct >= 50 || (usage.regainMinutes ?? 0) > 0));
  if (warn) {
    const minutes = Math.max(30, usage?.regainMinutes ?? 0);
    bdPausedUntil = Math.max(bdPausedUntil, now + minutes * MIN);
    console.warn(`[marketplace-graph] business discovery backs off for ${minutes} min`);
  }
}

export interface StaffInstagramCaller {
  assetId: string;
  igId: string;
  token: string;
}

let callerTurn = 0;

/**
 * One of OUR connected Instagram accounts to make a business-discovery call through. It prefers
 * one other than the first (the interactive paths — link analytics, the creator "add page by
 * link" check — use the first), rotating between calls. null when none is usable.
 */
export async function pickBdCaller(): Promise<StaffInstagramCaller | null> {
  try {
    const rows = await prisma.metaAsset.findMany({
      where: {
        kind: "INSTAGRAM_ACCOUNT",
        disconnectedAt: null,
        connection: { revokedAt: null, status: { in: ["ACTIVE", "PARTIAL_SCOPE", "NEEDS_REAUTH_SOON", "RATE_LIMITED"] } },
      },
      select: { id: true, metaId: true, connection: { select: { userTokenEnc: true } } },
      orderBy: [{ selected: "desc" }, { updatedAt: "desc" }],
      take: 20,
    });
    const seen = new Set<string>();
    const usable: StaffInstagramCaller[] = [];
    for (const r of rows) {
      if (seen.has(r.metaId) || !r.connection?.userTokenEnc) continue;
      seen.add(r.metaId);
      try {
        usable.push({ assetId: r.id, igId: r.metaId, token: decryptToken(r.connection.userTokenEnc) });
      } catch {
        /* unreadable token: skip this node */
      }
    }
    if (usable.length === 0) return null;
    if (usable.length === 1) return usable[0];
    const others = usable.slice(1);
    return others[callerTurn++ % others.length];
  } catch {
    return null;
  }
}

// ── YouTube Data API quota ───────────────────────────────────────────────────────────────────

let ytSpentUntil = 0;
let ytDay = "";
let ytUnitsToday = 0;

const ytDailyCap = () => envInt("MARKETPLACE_YT_DAILY_UNITS", 600);

/** The Pacific calendar day (YouTube's quota resets at midnight Pacific). */
function pacificDay(now: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

/** The next midnight in Los Angeles, plus 5 minutes of margin (DST days are close enough). */
export function nextPacificMidnight(now = Date.now()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(now));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const msIntoDay = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000 + (now % 1000);
  return now - msIntoDay + 24 * 60 * MIN + 5 * MIN;
}

function rollYtDay(now: number) {
  const d = pacificDay(now);
  if (d !== ytDay) {
    ytDay = d;
    ytUnitsToday = 0;
  }
}

/** True when the marketplace jobs must not call YouTube (quota spent, or our own daily ceiling reached). */
export function ytBlocked(now = Date.now()): boolean {
  rollYtDay(now);
  return ytSpentUntil > now || ytUnitsToday >= ytDailyCap();
}

/** Units we may still spend today under the marketplace jobs' own ceiling. */
export function ytUnitsLeft(now = Date.now()): number {
  rollYtDay(now);
  return ytSpentUntil > now ? 0 : Math.max(0, ytDailyCap() - ytUnitsToday);
}

export function ytNoteUnits(units: number, now = Date.now()): void {
  rollYtDay(now);
  ytUnitsToday += Math.max(0, units);
}

export function ytMarkQuotaSpent(now = Date.now()): void {
  ytSpentUntil = Math.max(ytSpentUntil, nextPacificMidnight(now));
  console.warn(`[marketplace-youtube] quota spent — no YouTube calls until ${new Date(ytSpentUntil).toISOString()}`);
}

/**
 * Is this YouTube answer a quota refusal? Google sends quotaExceeded / dailyLimitExceeded /
 * rateLimitExceeded in error.errors[].reason — sometimes with HTTP 200, so the body decides.
 */
export function youtubeQuotaRefusal(body: unknown): boolean {
  const errors = (body as { error?: { errors?: Array<{ reason?: unknown }> } } | null)?.error?.errors;
  if (!Array.isArray(errors)) return false;
  return errors.some((e) => e && typeof e.reason === "string" && /^(quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded)$/.test(e.reason));
}

// ── One usage row per pool per run ───────────────────────────────────────────────────────────

/**
 * api_usage is a disk hog: the jobs call with `recordUsage: false` and write ONE row per pool per
 * run here (nothing when no call was made).
 */
export function recordPoolUsage(provider: "meta" | "youtube", operation: string, calls: number, units?: number): void {
  if (calls <= 0) return;
  recordApiUsage({ provider, operation, calls, units: units ?? calls });
}

/** Tests only. */
export function __resetGraphGovernorForTesting(): void {
  serverStrikes.clear();
  appPausedUntil = 0;
  appPauseReason = null;
  bdCalls.length = 0;
  bdPausedUntil = 0;
  callerTurn = 0;
  ytSpentUntil = 0;
  ytDay = "";
  ytUnitsToday = 0;
}
