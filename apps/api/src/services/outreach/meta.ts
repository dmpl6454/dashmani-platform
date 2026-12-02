// Outreach — what it reads from Meta. OFFICIAL GRAPH API ONLY, through the connected account
// (the same OAuth connection and call shapes Link Analytics uses); nothing here scrapes Instagram.
//
//   Profile   GET /{our-ig}?fields=business_discovery.username(h){id,username,name,biography,followers_count,website}
//   Posts     … business_discovery.username(h){…,media.limit(n){id,permalink,caption,media_type,media_product_type,timestamp}}
//   Branded   GET /branded_content_search?ig_username=h&creation_date_min=…&creation_date_max=…   (DARK, see below)
//
// ⚠️ Business discovery only describes PROFESSIONAL (business / creator) accounts. A personal or
// private account, or a wrong handle, answers "(#110) Cannot find User" → not_found, never a guess.
// ⚠️ `shortcode` is NOT requested inside media: business_discovery rejects it (live, 2026-11-25).
// ⚠️ `website` is documented as a public field but has not been live-probed with our token: if Meta
// refuses the field, the profile is read again without it and the field is dropped for the process.
// ⚠️ branded_content_search is documented (creator, partners, url, creation_date, type) but its
// access requirements are not, and it has never been called with our token. It runs only with
// OUTREACH_BRANDED_CONTENT_ENABLED=1, its failure never fails a scan, and its entities are read
// defensively. Live-probe it on prod before switching it on.

import { prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { decryptToken, scrubSecrets } from "../../utils/token-crypto";
import { isTransientGraphFailure, oauthGraphFetch, type OauthGraphResult } from "../meta-oauth/oauth-graph";

export type GraphFn = <T = unknown>(path: string, params: Record<string, string | number | undefined>, token: string, label: string) => Promise<OauthGraphResult<T>>;
export const defaultGraph: GraphFn = (path, params, token, label) => oauthGraphFetch(path, params, token, { label, recordUsage: false, timeoutMs: 15_000 });

const LIVE_STATUSES = ["ACTIVE", "PARTIAL_SCOPE", "NEEDS_REAUTH_SOON", "RATE_LIMITED"] as const;

export interface MetaCaller {
  /** One of OUR connected Instagram business accounts: business discovery is asked "as" it. */
  igId: string;
  token: string;
}

/** A connected Instagram account whose token still decrypts, or null when none is connected. */
export async function metaCaller(): Promise<MetaCaller | null> {
  const rows = await prisma.metaAsset.findMany({
    where: { kind: "INSTAGRAM_ACCOUNT", disconnectedAt: null, connection: { revokedAt: null, status: { in: [...LIVE_STATUSES] } } },
    select: { metaId: true, connection: { select: { userTokenEnc: true } } },
    orderBy: [{ selected: "desc" }, { updatedAt: "desc" }],
    take: 20,
  });
  for (const r of rows) {
    if (!r.connection.userTokenEnc) continue;
    try {
      return { igId: r.metaId, token: decryptToken(r.connection.userTokenEnc) };
    } catch {
      /* try the next connection */
    }
  }
  return null;
}

export interface ReadContext {
  graph: GraphFn;
  caller: MetaCaller;
  /** Calls made / allowed this tick, and what Meta said about throttling. */
  usage: { calls: number; max: number; maxPct: number; regainMinutes: number | null; rateLimited: boolean };
}

export type ReadFailure =
  | { kind: "not_found"; message: string }
  | { kind: "transient"; message: string }
  | { kind: "failed"; message: string };

async function call<T>(ctx: ReadContext, path: string, params: Record<string, string | number | undefined>, label: string): Promise<OauthGraphResult<T>> {
  if (ctx.usage.calls >= ctx.usage.max) return { ok: false, rateLimited: false, authInvalid: false, status: 0, usage: null, error: "call budget exhausted" };
  ctx.usage.calls++;
  const res = await ctx.graph<T>(path, params, ctx.caller.token, label);
  if (res.usage) {
    ctx.usage.maxPct = Math.max(ctx.usage.maxPct, res.usage.usagePct);
    if (res.usage.regainMinutes) ctx.usage.regainMinutes = Math.max(ctx.usage.regainMinutes ?? 0, res.usage.regainMinutes);
  }
  if (res.rateLimited) ctx.usage.rateLimited = true;
  return res;
}

const NOT_PUBLIC = "Meta can't see this account: it is a personal or private account, or the handle is wrong. Only business and creator accounts can be read.";

function failure(res: OauthGraphResult): ReadFailure {
  if (res.rateLimited) return { kind: "transient", message: "Meta asked us to slow down; this will be tried again." };
  if (res.authInvalid) return { kind: "failed", message: "The Meta connection needs reconnecting (staff portal → Account Growth)." };
  if (res.status === 0) return { kind: "transient", message: res.error === "call budget exhausted" ? "This hour's lookups are used; it will continue by itself." : "Meta couldn't be reached; this will be tried again." };
  if (res.status >= 500 || isTransientGraphFailure(res)) return { kind: "transient", message: `Meta had a problem (${res.status}); this will be tried again.` };
  if (res.errorCode === 110 || res.errorSubcode === 2207013 || /cannot find user|invalid user id|not.*business/i.test(res.error ?? "")) return { kind: "not_found", message: NOT_PUBLIC };
  return { kind: "failed", message: scrubSecrets(res.error ?? `Meta error ${res.status}`).slice(0, 300) };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const date = (v: unknown): Date | null => {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export interface IgProfile {
  igId: string | null;
  username: string;
  name: string | null;
  bio: string | null;
  followers: number | null;
  website: string | null;
}
type BdProfile = { id?: string; username?: string; name?: string; biography?: string; followers_count?: number; website?: string };
type BdMedia = { id?: string; permalink?: string; caption?: string; media_type?: string; media_product_type?: string; timestamp?: string };
type BdResponse = { business_discovery?: BdProfile & { media?: { data?: BdMedia[]; paging?: { cursors?: { after?: string } } } } };

/** Dropped for the process the first time Meta refuses it (see the header). */
let websiteField = true;
export function __resetOutreachMeta(): void {
  websiteField = true;
}
const fieldRefused = (res: OauthGraphResult) => !res.ok && res.status === 400 && res.errorCode === 100 && /nonexisting field|supported fields|website/i.test(res.error ?? "");

const profileOf = (d: BdProfile, handle: string): IgProfile => ({
  igId: d.id ? String(d.id) : null,
  username: text(d.username, 30)?.toLowerCase() ?? handle,
  name: text(d.name, 160),
  bio: text(d.biography, 2000),
  followers: num(d.followers_count),
  website: O.normalizeWebsite(d.website),
});

/**
 * ⚠️ A handle is written into Graph's FIELD syntax (`username(h){…}`), so only Instagram's own
 * characters may reach it. Every writer already normalises handles; this refuses anything else.
 */
const safeHandle = (h: string): boolean => /^[a-z0-9._]{1,30}$/.test(h);

export async function readProfile(handle: string, ctx: ReadContext): Promise<{ kind: "ok"; profile: IgProfile } | ReadFailure> {
  if (!safeHandle(handle)) return { kind: "not_found", message: NOT_PUBLIC };
  for (let attempt = 0; attempt < 2; attempt++) {
    const fields = `business_discovery.username(${handle}){id,username,name,biography,followers_count${websiteField ? ",website" : ""}}`;
    const res = await call<BdResponse>(ctx, ctx.caller.igId, { fields }, "outreach-profile");
    if (websiteField && fieldRefused(res)) {
      websiteField = false;
      console.warn("[outreach] Meta refused the website field in business discovery; reading profiles without it from now on.");
      continue;
    }
    if (!res.ok) return failure(res);
    const d = res.data?.business_discovery;
    if (!d?.id && !d?.username) return { kind: "not_found", message: NOT_PUBLIC };
    return { kind: "ok", profile: profileOf(d, handle) };
  }
  return { kind: "transient", message: "Meta had a problem; this will be tried again." };
}

export interface IgMedia {
  id: string | null;
  permalink: string | null;
  shortcode: string | null;
  caption: string | null;
  postedAt: Date | null;
  isReel: boolean;
}
const codeOf = (permalink: string | undefined): string | null => permalink?.match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([^/?#]+)/i)?.[1] ?? null;

/**
 * The newest posts of a professional account (newest first). `until` stops paging early (the post
 * being looked for was found). At most `pages` × `limit` posts are ever read.
 */
export async function readMedia(
  handle: string,
  ctx: ReadContext,
  opts: { pages: number; limit: number; until?: (m: IgMedia) => boolean },
): Promise<{ kind: "ok"; profile: IgProfile; media: IgMedia[] } | ReadFailure> {
  if (!safeHandle(handle)) return { kind: "not_found", message: NOT_PUBLIC };
  const media: IgMedia[] = [];
  let profile: IgProfile | null = null;
  let after: string | undefined;
  for (let page = 0; page < opts.pages; page++) {
    const edge = `media.limit(${opts.limit})${after ? `.after(${after})` : ""}{id,permalink,caption,media_type,media_product_type,timestamp}`;
    const res = await call<BdResponse>(ctx, ctx.caller.igId, { fields: `business_discovery.username(${handle}){id,username,name,followers_count,${edge}}` }, "outreach-media");
    if (!res.ok) return profile && media.length ? { kind: "ok", profile, media } : failure(res);
    const d = res.data?.business_discovery;
    if (!d) return { kind: "not_found", message: NOT_PUBLIC };
    profile ??= profileOf(d, handle);
    const items = d.media?.data ?? [];
    let found = false;
    for (const m of items) {
      const row: IgMedia = {
        id: m.id ?? null,
        permalink: text(m.permalink, 500),
        shortcode: codeOf(m.permalink),
        caption: text(m.caption, O.OUTREACH_LIMITS.captionMax),
        postedAt: date(m.timestamp),
        isReel: String(m.media_product_type ?? "").toUpperCase() === "REELS",
      };
      media.push(row);
      if (opts.until?.(row)) found = true;
    }
    after = d.media?.paging?.cursors?.after;
    // A cursor is echoed into the next request's field string: only Meta's own cursor alphabet goes back.
    if (found || !after || !items.length || !/^[A-Za-z0-9_\-=]{1,400}$/.test(after)) break;
  }
  if (!profile) return { kind: "not_found", message: NOT_PUBLIC };
  return { kind: "ok", profile, media };
}

export interface BrandedItem {
  url: string;
  createdAt: Date | null;
  type: string | null;
  partners: Array<{ name: string | null; handle: string | null }>;
}

/** An entity of the branded content search, whatever shape Meta gives it (a string, or an object with a name / username). */
function entity(e: unknown): { name: string | null; handle: string | null } | null {
  if (typeof e === "string") return e.trim() ? { name: e.trim().slice(0, 160), handle: null } : null;
  if (!e || typeof e !== "object") return null;
  const o = e as Record<string, unknown>;
  const handle = O.normalizeIgHandle((o.ig_username ?? o.username ?? o.instagram_username) as string | undefined);
  const name = text(o.name ?? o.title ?? o.page_name, 160);
  return name || handle ? { name, handle } : null;
}

/** Meta's branded content search for one Instagram account, between two days (inclusive). DARK by default. */
export async function brandedContent(handle: string, fromDay: string, toDay: string, ctx: ReadContext): Promise<{ kind: "ok"; items: BrandedItem[] } | ReadFailure> {
  const res = await call<{ data?: Array<{ url?: string; creation_date?: string; type?: string; partners?: unknown }> }>(
    ctx,
    "branded_content_search",
    { ig_username: handle, creation_date_min: fromDay, creation_date_max: toDay, fields: "creation_date,creator,partners,type,url", limit: 50 },
    "outreach-branded-content",
  );
  if (!res.ok) return failure(res);
  const items: BrandedItem[] = [];
  for (const d of res.data?.data ?? []) {
    const url = text(d.url, 2000);
    if (!url) continue;
    const partners = (Array.isArray(d.partners) ? d.partners : d.partners ? [d.partners] : []).map(entity).filter((p): p is { name: string | null; handle: string | null } => p !== null);
    items.push({ url, createdAt: date(d.creation_date), type: text(d.type, 40), partners: partners.slice(0, 5) });
  }
  return { kind: "ok", items };
}
