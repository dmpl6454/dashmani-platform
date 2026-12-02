// Outreach — Instagram handles, caption tags and campaign links. Pure and shared, so the portal
// shows while typing exactly what the API will store.
//
// ⚠️ Every scan here is a single left-to-right pass with bounded look-ahead (no regex over a whole
// caption with nested quantifiers, no lookbehind — older iOS Safari fails to PARSE a lookbehind).

import { parseLink } from "../link-analytics/parse";
import { canonicalKey } from "../utils/canonical-url";

/** First path segments on instagram.com that are never a username. */
const IG_RESERVED = new Set([
  "p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about", "legal", "developer", "s", "web", "challenge", "emails", "session",
]);

const HANDLE_RE = /^[a-z0-9._]{1,30}$/;
const isHandleChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95; // 0-9 A-Z a-z . _
const isTagChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/**
 * "@droolsindia", "droolsindia", "https://www.instagram.com/droolsindia/?igsh=…" → "droolsindia".
 * Null when it is not a possible Instagram username (or is a post link).
 */
export function normalizeIgHandle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || s.length > 300) return null;
  if (/^https?:\/\//i.test(s) || /^(www\.)?(instagram\.com|instagr\.am)\//i.test(s)) {
    let u: URL;
    try {
      u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
      return null;
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "instagram.com" && host !== "instagr.am") return null;
    const segs = u.pathname.split("/").filter(Boolean);
    // A profile link has exactly one segment; /<user>/reel/<code> is a post, not a handle.
    if (segs.length !== 1) return null;
    s = segs[0];
  }
  s = s.replace(/^@+/, "").toLowerCase();
  // Instagram never ends a username with a dot; a pasted "@name." is the sentence's full stop.
  while (s.endsWith(".")) s = s.slice(0, -1);
  if (!HANDLE_RE.test(s) || IG_RESERVED.has(s)) return null;
  return s;
}

/** Accounts tagged in a caption, lowercased, in order, without duplicates. Email addresses are skipped. */
export function extractMentions(text: string | null | undefined, exclude: readonly string[] = []): string[] {
  if (!text) return [];
  const skip = new Set(exclude.map((e) => e.toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  const n = Math.min(text.length, 20_000);
  for (let i = 0; i < n; i++) {
    if (text.charCodeAt(i) !== 64) continue; // "@"
    // "name@domain.com": the character before "@" is part of a word, so this is an email.
    if (i > 0 && isHandleChar(text.charCodeAt(i - 1))) continue;
    let j = i + 1;
    while (j < n && j - i - 1 < 30 && isHandleChar(text.charCodeAt(j))) j++;
    let h = text.slice(i + 1, j).toLowerCase();
    while (h.endsWith(".")) h = h.slice(0, -1);
    if (h.length >= 2 && !seen.has(h) && !skip.has(h) && !IG_RESERVED.has(h)) {
      seen.add(h);
      out.push(h);
    }
    i = j - 1;
  }
  return out;
}

/** Hashtags in a caption (ASCII letters, digits, underscore), lowercased, without duplicates. */
export function extractHashtags(text: string | null | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const n = Math.min(text.length, 20_000);
  for (let i = 0; i < n; i++) {
    if (text.charCodeAt(i) !== 35) continue; // "#"
    let j = i + 1;
    while (j < n && j - i - 1 < 60 && isTagChar(text.charCodeAt(j))) j++;
    const t = text.slice(i + 1, j).toLowerCase();
    if (t.length >= 1 && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
    i = j - 1;
  }
  return out;
}

export type CampaignPlatform = "instagram" | "facebook" | "youtube" | "other";

export interface ParsedCampaignUrl {
  ok: boolean;
  platform: CampaignPlatform | null;
  /** The link as stored (tracking parameters removed for Instagram / Facebook). */
  url: string | null;
  /** One key per post, so the same campaign is never added twice. */
  postKey: string | null;
  /** The Instagram username in the link itself (/<user>/reel/<code>), when it has one. */
  ownerHandle: string | null;
  reason: string | null;
}

const bad = (reason: string): ParsedCampaignUrl => ({ ok: false, platform: null, url: null, postKey: null, ownerHandle: null, reason });

/**
 * A campaign link: an Instagram / Facebook post, a YouTube video, or any public page that shows
 * the campaign (a press release, an agency's case study). A profile link is refused — that is a
 * handle, not a campaign.
 */
export function parseCampaignUrl(raw: string | null | undefined): ParsedCampaignUrl {
  const s = (raw ?? "").trim();
  if (!s) return bad("Paste the campaign's link");
  if (s.length > 2000) return bad("That link is too long");
  const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return bad("That doesn't look like a link");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return bad("Only http and https links can be added");
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|web)\./, "");
  if (!host.includes(".")) return bad("That doesn't look like a link");

  if (host === "instagram.com" || host === "instagr.am" || host === "facebook.com" || host === "fb.com" || host === "fb.watch") {
    const p = parseLink(withScheme);
    if (p.ok && p.postKey && p.normalizedUrl) {
      const owner = p.platform === "instagram" ? normalizeIgHandle(p.accountHint) : null;
      return { ok: true, platform: p.platform, url: p.normalizedUrl, postKey: p.postKey, ownerHandle: owner, reason: null };
    }
    if ((host === "instagram.com" || host === "instagr.am") && normalizeIgHandle(withScheme)) {
      return bad("That is a profile link. Add the campaign's post or reel link here, and the profile as a handle.");
    }
    return bad(p.reason ?? "That link doesn't point at a post");
  }

  if (host === "youtube.com" || host === "youtu.be" || host === "music.youtube.com") {
    const key = canonicalKey(withScheme);
    if (!key.startsWith("yt:")) return bad("That YouTube link doesn't point at a video");
    return { ok: true, platform: "youtube", url: withScheme.slice(0, 2000), postKey: key.slice(0, 512), ownerHandle: null, reason: null };
  }

  // Any other public page (press release, case study): keyed by host + path, so a tracking
  // parameter or a trailing slash never makes a second lead.
  const path = u.pathname.replace(/\/+$/, "");
  const key = `web:${host}${path}`.toLowerCase();
  if (key.length > 512) return bad("That link is too long");
  return { ok: true, platform: "other", url: `${u.protocol}//${u.host}${u.pathname}${u.search}`.slice(0, 2000), postKey: key, ownerHandle: null, reason: null };
}

/** Hosts that are a profile on someone else's network, never a party's own website. */
const NOT_A_WEBSITE = [
  "instagram.com", "facebook.com", "fb.com", "fb.me", "linktr.ee", "youtube.com", "youtu.be", "x.com", "twitter.com", "wa.me", "whatsapp.com", "t.me", "bit.ly",
  "linkedin.com", "lnkd.in", "tiktok.com", "threads.net", "snapchat.com", "pinterest.com", "pin.it",
];

/** A website as typed ("drools.com", "https://www.drools.com/in/") → "https://www.drools.com/in". Null when it isn't one. */
export function normalizeWebsite(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".")) return null;
  // A social profile is not the party's own website — and LinkedIn and Instagram are never read
  // (subdomains too: m.facebook.com, in.linkedin.com).
  const bare = host.replace(/^www\./, "");
  if (NOT_A_WEBSITE.some((d) => bare === d || bare.endsWith(`.${d}`))) return null;
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}${path}`.slice(0, 300);
}

/** The Instagram profile of a handle. */
export const igProfileUrl = (handle: string) => `https://www.instagram.com/${handle}/`;
/** Instagram's own link that opens a direct message to a username. */
export const igDmUrl = (handle: string) => `https://ig.me/m/${handle}`;
/** A search of Meta's Ad Library for a brand, for a person to open (there is no API for Indian commercial ads). */
export const adLibrarySearchUrl = (query: string, country = "IN") =>
  `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(country)}&q=${encodeURIComponent(query)}&search_type=keyword_unordered`;

/** True for a link into Meta's Ad Library (the evidence a person pastes for "confirmed active advertisement"). */
export function isAdLibraryUrl(raw: string | null | undefined): boolean {
  const s = (raw ?? "").trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    return u.protocol === "https:" && host === "facebook.com" && u.pathname.startsWith("/ads/library");
  } catch {
    return false;
  }
}
