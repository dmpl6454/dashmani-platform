import { type Prisma } from "@dashmani/db";
import { canonicalKey, LIVE_ITEM_STATUSES } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";

type Tx = Prisma.TransactionClient;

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

/**
 * Query values that are the only part of some links naming the post: Facebook's
 * permalink.php / story.php ?story_fbid=pfbid…&id=…, photo.php ?fbid=…, albums ?set=a.…, and
 * watch ?v=…. Kept in the key, with their case. Every other query value (share tokens, tracking)
 * is dropped.
 */
const NAMING_PARAMS = ["story_fbid", "fbid", "set", "v", "id"] as const;
/** Facebook paths that are one page under two names. */
const FB_PATH_ALIASES: Record<string, string> = { "/story.php": "/permalink.php", "/photo.php": "/photo" };

export interface PostLinkParts {
  /** The same for every spelling of one post's link (see postLinkKey). */
  key: string;
  /**
   * Text that every link with this key contains (compared ignoring case), used to read only the
   * candidate rows. null = no such text could be worked out: read them all.
   */
  fragment: string | null;
}

const SAFE_FRAGMENT = /^[A-Za-z0-9._-]{4,}$/;

/** postLinkKey, plus the fragment assertPostLinkFree narrows the rows by. Pure. */
export function postLinkParts(url: string | null | undefined): PostLinkParts {
  const done = (key: string, fragment: string | null): PostLinkParts => ({ key, fragment: fragment && SAFE_FRAGMENT.test(fragment) ? fragment : null });
  const canonical = canonicalKey(url);
  const prefixed = canonical.match(/^(?:ig|yt|fb|sc):(.+)$/);
  if (prefixed) return done(canonical, prefixed[1]);
  const fb = facebookIdsFromUrl(url);
  if (fb?.video) return done(`fb:${fb.video}`, fb.video);
  if (fb?.post) return done(`fbpost:${fb.post}`, fb.post);
  let u: URL;
  try {
    u = new URL((url ?? "").trim());
  } catch {
    return done(canonical, null);
  }
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.|web\.|mbasic\.)/, "");
  // YouTube Music plays the same videos: its watch link is the YouTube video.
  if (host === "music.youtube.com") {
    const v = u.searchParams.get("v");
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return done(`yt:${v}`, v);
  }
  const rawPath = u.pathname.replace(/\/+$/, "");
  const facebook = host === "facebook.com" || host.endsWith(".facebook.com");
  const alias = facebook ? FB_PATH_ALIASES[rawPath.toLowerCase()] : undefined;
  const path = alias ?? rawPath;
  const named = NAMING_PARAMS.flatMap((p) => {
    const v = u.searchParams.get(p);
    return v ? [[p, v] as const] : [];
  });
  if (named.length) return done(`${host}${path}?${named.map(([p, v]) => `${p}=${v}`).join("&")}`, named[0][1]);
  // An aliased path names the page, not the post: no fragment both spellings share.
  return done(`${host}${path}`, alias ? null : path.slice(path.lastIndexOf("/") + 1) || host);
}

/**
 * One key per post, however its link is written:
 *  • the shared canonical key for Instagram, YouTube, Facebook reels and Snapchat Spotlights;
 *  • a Facebook post or video by its numeric id (/posts/<id>, ?story_fbid=<id>, /videos/<id>);
 *  • a YouTube Music watch link as the YouTube video;
 *  • else host and path (no "www." / "m.", no trailing slash) plus the query values that name the
 *    post on some links (NAMING_PARAMS), kept with their case — two Facebook posts linked as
 *    permalink.php?story_fbid=pfbid… are two keys.
 * Two different posts never share a key. One post written two ways (a /share/ link and the post's
 * own link) may still get two: the payout desk also groups posts by the id the results job found.
 * Pure.
 */
export function postLinkKey(url: string | null | undefined): string {
  return postLinkParts(url).key;
}

/** Whether two links are the same post (see postLinkKey). Two empty links are not. */
export function samePost(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a?.trim() || !b?.trim()) return false;
  return postLinkKey(a) === postLinkKey(b);
}

/**
 * One post is the post of one booking only. A link already recorded on another live booking of
 * the same page — the same post, however its link is written (postLinkKey) — is refused: two
 * brands would each be told their own post is live, and a creator would be paid twice for one
 * post. Call it inside the transaction that records the link: the per-page lock makes two records
 * at the same moment wait for each other, so neither can slip past the check. Every live post of
 * the page whose link holds the key's fragment is compared (no cap: a busy page must not let a
 * duplicate through).
 */
export async function assertPostLinkFree(tx: Tx, item: { id: string; targetType: string; targetId: string }, url: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`post-link:${item.targetType}:${item.targetId}`}))`;
  const { key, fragment } = postLinkParts(url);
  const others = await tx.campaignBookingItem.findMany({
    where: {
      targetType: item.targetType,
      targetId: item.targetId,
      id: { not: item.id },
      status: { in: [...LIVE_ITEM_STATUSES] },
      permalink: fragment ? { contains: fragment, mode: "insensitive" } : { not: null },
    },
    select: { permalink: true, booking: { select: { brand: true } } },
  });
  const same = others.find((o) => postLinkKey(o.permalink) === key);
  if (same) {
    throw new AppError(
      409,
      "SAME_POST_LINK",
      `This link is already recorded for another booking on this page (${same.booking.brand}). Each booking needs its own post — paste the link of the post made for this one.`,
    );
  }
}

export interface SameLinkRow {
  id: string;
  targetType: string;
  targetId: string;
  permalink: string | null;
  /** The platform's own id for the post, when the results job found it. */
  ref?: string | null;
}

/**
 * Of these posts, the ones that are the same post as another one on the same page: the same link
 * (postLinkKey), or the same platform id found by the results job (a /share/ link and the post's
 * own link). A row may appear more than once (its current link and the link a payment was made
 * for): it is counted once, so a post never matches itself. Pure.
 */
export function sameLinkIds(rows: SameLinkRow[]): Set<string> {
  const groups = new Map<string, Set<string>>();
  const add = (k: string, id: string) => {
    const g = groups.get(k) ?? new Set<string>();
    g.add(id);
    groups.set(k, g);
  };
  for (const r of rows) {
    const page = `${r.targetType}|${r.targetId}`;
    if (r.permalink?.trim()) add(`${page}|link|${postLinkKey(r.permalink)}`, r.id);
    if (r.ref?.trim()) add(`${page}|ref|${r.ref.trim()}`, r.id);
  }
  const out = new Set<string>();
  for (const ids of groups.values()) if (ids.size > 1) for (const id of ids) out.add(id);
  return out;
}
