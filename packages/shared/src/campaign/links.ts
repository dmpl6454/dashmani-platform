/**
 * Tracked campaign links: every account in a campaign gets its own short link
 * (<base>/go/<code>) that sends people to the brand's page with UTM tags, so the brand can see
 * in its own analytics — and we can count — which account sent each visit.
 *
 * Pure rules shared by the API (validation, the redirect) and the portals (hints, previews).
 * No regex lookbehind (packages/shared ships to old iOS Safari); every scan here is linear.
 */

/** Letters and digits that cannot be misread for one another (no 0/o, 1/l/i). */
export const LINK_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const LINK_CODE_LENGTH = 8;
/** What /go/:code accepts before touching the database. */
export const LINK_CODE_RE = /^[a-hj-km-np-z2-9]{6,12}$/;

export const LANDING_URL_MAX = 600;
export const COUPON_MIN = 3;
export const COUPON_MAX = 40;

/** A code from random bytes (the caller supplies them; this file stays pure). */
export function linkCodeFrom(bytes: ArrayLike<number>): string {
  let out = "";
  for (let i = 0; i < LINK_CODE_LENGTH; i++) out += LINK_CODE_ALPHABET[(bytes[i] ?? 0) % LINK_CODE_ALPHABET.length];
  return out;
}

const isIpv4 = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/**
 * Hosts a brand's landing link may never point at: our own domains. A tracked link there could
 * loop through /go (multiplying the click count) or lend our name to a fake sign-in page. The API
 * also refuses the configured tracked-link host (TRACKED_LINK_BASE_URL), which shared code can't read.
 */
export const OWN_HOSTS = ["digitalsukoon.com", "dashmani.com"] as const;
export const isOwnHost = (host: string) => OWN_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

/**
 * Why a landing link can't be used, in words for the person typing it. null = fine.
 * Only a public web address: http(s), a real host name, no sign-in details inside the link.
 */
export function landingUrlProblem(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter the link people should open.";
  if (value.length > LANDING_URL_MAX) return `Keep the link under ${LANDING_URL_MAX} characters.`;
  if (/\s/.test(value)) return "A link can't contain spaces.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter the full link, starting with https://";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Enter a web link that starts with https://";
  if (url.username || url.password) return "Remove the sign-in details from the link.";
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".") || host.startsWith("[") || isIpv4(host) || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return "Use your website's address, like https://yourbrand.com/offer";
  }
  if (isOwnHost(host)) return "Use your own website's address, not ours.";
  // Stored as the parser writes it: Hindi or other non-English letters, spaces and quotes become
  // %XX codes, so a link can grow a lot. The stored form must fit too.
  if (url.toString().length > LANDING_URL_MAX) return `Keep the link under ${LANDING_URL_MAX} characters — letters outside English count as several.`;
  return null;
}

/** The host a landing link opens ("yourbrand.com"), shown to creators before they accept. null if unusable. */
export function landingHost(raw: string | null | undefined): string | null {
  if (!raw || landingUrlProblem(raw)) return null;
  return new URL(raw.trim()).hostname.toLowerCase().replace(/^www\./, "");
}

/** The link as stored: trimmed and normalised by the URL parser. Call landingUrlProblem first. */
export function normalizeLandingUrl(raw: string): string {
  return new URL(raw.trim()).toString();
}

/** Why a coupon code can't be used. null = fine. Stored exactly as typed (codes can be case-sensitive). */
export function couponProblem(raw: string): string | null {
  const value = raw.trim();
  if (value.length < COUPON_MIN) return `A coupon code has at least ${COUPON_MIN} characters.`;
  if (value.length > COUPON_MAX) return `Keep the coupon code under ${COUPON_MAX} characters.`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) return "Use letters, numbers, - or _ only (no spaces).";
  return null;
}

/** A UTM value from free text: lower case, words joined by "-", at most 60 characters. */
export function utmSlug(text: string | null | undefined, fallback = "campaign"): string {
  let out = "";
  let dash = false;
  for (const ch of (text ?? "").normalize("NFKD").toLowerCase()) {
    const ok = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    // NFKD splits "é" into "e" + a combining accent: drop the accent, keep the word whole.
    if (ch >= "\u0300" && ch <= "\u036f") continue;
    if (ok) {
      if (dash && out) out += "-";
      dash = false;
      out += ch;
      if (out.length >= 60) break;
    } else dash = true;
  }
  return out || fallback;
}

export interface UtmTags {
  source: string;
  medium: string;
  campaign: string;
  content?: string | null;
}

/**
 * The landing link with our UTM tags added. A tag the brand already put in its own link is kept
 * as it is (their analytics set-up wins); the path, other parameters and the #fragment are untouched.
 */
export function withUtm(landingUrl: string, tags: UtmTags): string {
  const url = new URL(landingUrl);
  const have = new Set([...url.searchParams.keys()].map((k) => k.toLowerCase()));
  const add = (key: string, value: string | null | undefined) => {
    if (value && !have.has(key)) url.searchParams.append(key, value);
  };
  add("utm_source", tags.source);
  add("utm_medium", tags.medium);
  add("utm_campaign", tags.campaign);
  add("utm_content", tags.content);
  return url.toString();
}

/** utm_medium for every tracked campaign link. */
export const UTM_MEDIUM = "creator";

/**
 * Link-preview fetchers and crawlers, by User-Agent. Their requests are redirected like anyone's
 * but not counted as clicks: Instagram, WhatsApp and Facebook fetch a link once to draw its
 * preview card, which is not a person opening it.
 * ⚠️ The in-app browsers of Instagram / Facebook ("Instagram 300.0…", "FBAN/…") are real people
 * and must NOT match — only the named preview agents and generic bot words do.
 */
const BOT_MARKERS = [
  "facebookexternalhit", "facebot", "whatsapp/", "twitterbot", "slackbot", "telegrambot", "discordbot", "linkedinbot",
  "googlebot", "bingbot", "yandex", "baiduspider", "duckduckbot", "applebot", "ahrefs", "semrush", "mj12bot", "petalbot",
  "bot/", "crawler", "spider", "preview", "headlesschrome", "curl/", "wget/", "python-requests", "go-http-client",
  "okhttp", "axios/", "node-fetch", "postmanruntime", "uptime", "pingdom",
];

export function isLikelyBot(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? "").toLowerCase();
  // No User-Agent at all is a script, not a browser.
  if (!ua.trim()) return true;
  return BOT_MARKERS.some((m) => ua.includes(m));
}

// ── The line added under a post's text ─────────────────────────────────────────────────────

/**
 * Where a link in a post's text can be tapped: Facebook feed posts and YouTube videos. Not in
 * Instagram captions, not in YouTube Shorts descriptions (since August 2023), and Facebook reels
 * are treated as not tappable. Everywhere else the coupon code is the proof a post worked.
 */
export function linkTappable(platform: string, format: string): boolean {
  return (platform === "facebook" && (format === "post" || format === "carousel")) || (platform === "youtube" && format === "post");
}

/** Shown to a creator in place of the link until they accept (the link works only after). */
export const TRACKED_LINK_PLACEHOLDER = "[your tracked link]";

export interface TrackingText {
  /** The tracked link (or TRACKED_LINK_PLACEHOLDER), or null when the brand set no landing link. */
  link?: string | null;
  /** The coupon code for this account, or null. */
  coupon?: string | null;
}

/** Instagram's limit on a caption. One limit on every platform keeps the posted text, the creator's copy and the brand's preview the same. */
export const POST_TEXT_MAX = 2200;

const RE_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * Whether the caption already tells people to use this code: "code NYKAA20", "Coupon: nykaa20",
 * "promo code – NYKAA20". Only such an instruction counts. A caption that merely holds the same
 * word ("Shop the Nykaa sale" for the code NYKAA, "This Diwali…" for DIWALI) still gets the line,
 * and so does a longer code that starts with this one: RIYA100 or RIYA10-APP is not RIYA10
 * (codes may hold "-" and "_"), and neither is "codeword" for the code WORD.
 */
export function captionHasCode(caption: string | null | undefined, code: string | null | undefined): boolean {
  const text = caption ?? "";
  if (!code || !text) return false;
  // Coupon codes are letters, digits, - and _ (couponProblem); escaped anyway. Linear: a fixed
  // word, one to three marks, then the code, tried once per position. After the code: not a
  // letter, digit or "_", and not a "-" that carries on into a longer code (no lookbehind used).
  const re = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])(?:code|coupon|couponcode|promo|promocode|voucher)[^\\p{L}\\p{N}_]{1,3}${code.replace(RE_SPECIAL, "\\$&")}(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}_])`,
    "iu",
  );
  return re.test(text);
}

/**
 * The line we add under a post's caption when the brand set a coupon or a landing link:
 * "Use code RIYA10" on every platform; the link only where it can be tapped. null when there is
 * nothing to add. What the caption already says is not repeated.
 */
export function trackingLine(caption: string | null | undefined, platform: string, format: string, t: TrackingText): string | null {
  const text = caption ?? "";
  const parts: string[] = [];
  if (t.coupon && !captionHasCode(text, t.coupon)) parts.push(`Use code ${t.coupon}`);
  if (t.link && linkTappable(platform, format) && !text.includes(t.link)) parts.push(t.link);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * `text` cut to at most `max` characters, ending "…": at a space within reach so a word isn't
 * split, and never between the two halves of an emoji. Unchanged when it already fits.
 */
export function fitPostText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < 1) return "";
  let end = max - 1; // room for "…"
  for (let i = end; i > 0 && i >= end - 30; i--) {
    const ch = text[i];
    if (ch === " " || ch === "\n" || ch === "\t") {
      end = i;
      break;
    }
  }
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1; // the first half of an emoji: leave it out too
  return `${text.slice(0, end).trimEnd()}…`;
}

export interface PostCaption {
  /** The caption as posted, with the line on its own paragraph. */
  text: string;
  /** The line added under it, or null when nothing is added. */
  line: string | null;
  /** The caption was shortened ("…") to leave room for the line. */
  shortened: boolean;
}

/**
 * The caption with the tracking line added on its own paragraph. The line is never cut: when the
 * two don't fit in POST_TEXT_MAX characters, the caption is shortened to make room. A cut code or
 * link would send people nowhere, and a post can't be fixed once it is up.
 */
export function postCaption(caption: string | null | undefined, platform: string, format: string, t: TrackingText): PostCaption {
  const text = (caption ?? "").trimEnd();
  const needsCode = (s: string) => !!t.coupon && !captionHasCode(s, t.coupon);
  const needsLink = (s: string) => !!t.link && linkTappable(platform, format) && !s.includes(t.link);
  const lineOf = (code: boolean, link: boolean) => [code ? `Use code ${t.coupon}` : null, link ? t.link : null].filter(Boolean).join(" · ");
  let code = needsCode(text);
  let link = needsLink(text);
  if (!code && !link) return { text, line: null, shortened: false };
  let line = lineOf(code, link);
  if (!text) return { text: line, line, shortened: false };
  if (text.length + 2 + line.length <= POST_TEXT_MAX) return { text: `${text}\n\n${line}`, line, shortened: false };
  // The cut can take away a code or link the caption held near its end: then the line carries it
  // too. A part is only ever added, never dropped — the "…" after a cut can make a longer code
  // ("RIYA100" cut to "RIYA10…") look like the coupon. Two parts at most, so this settles at once.
  let body = fitPostText(text, POST_TEXT_MAX - 2 - line.length);
  for (let i = 0; i < 2; i++) {
    const more = { code: code || needsCode(body), link: link || needsLink(body) };
    if (more.code === code && more.link === link) break;
    ({ code, link } = more);
    line = lineOf(code, link);
    body = fitPostText(text, POST_TEXT_MAX - 2 - line.length);
  }
  return { text: `${body}\n\n${line}`, line, shortened: true };
}

/** The caption with the tracking line added on its own paragraph (or unchanged). See postCaption. */
export function withTrackingLine(caption: string | null | undefined, platform: string, format: string, t: TrackingText): string {
  return postCaption(caption, platform, format, t).text;
}

/**
 * The text we post: the caption (with its tracking line), then the hashtags it doesn't already
 * hold, as many whole tags as fit in POST_TEXT_MAX characters (a tag is never cut). A caption
 * longer than that on its own (older data) is shortened with "…".
 */
export function postText(caption: string | null | undefined, hashtags: readonly string[]): string {
  const base = fitPostText((caption ?? "").trim(), POST_TEXT_MAX);
  const have = new Set([...base.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1].toLowerCase()));
  let out = base;
  let tags = 0;
  for (const h of hashtags) {
    if (!h || have.has(h.toLowerCase())) continue;
    const next = !out ? `#${h}` : tags === 0 ? `${out}\n\n#${h}` : `${out} #${h}`;
    if (next.length > POST_TEXT_MAX) break;
    out = next;
    tags++;
    have.add(h.toLowerCase());
  }
  return out;
}

/** YouTube's limit on a description: 5,000 BYTES, not characters (a Hindi letter is 3). */
export const YOUTUBE_DESCRIPTION_MAX_BYTES = 5000;

/** The UTF-8 length of a string (what YouTube counts). Linear. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * A YouTube description as we post it: YouTube refuses "<" and ">", so they are taken out, and a
 * Short gets "#Shorts" at the end when it isn't there yet. YouTube allows 5,000 bytes: a longer
 * text has its caption shortened ("…") before `keep` (the tracking line) — never the line, nor the
 * hashtags after it. Every surface builds its text through postTextFor, so the preview shows what
 * is posted.
 */
export function youtubeDescriptionText(text: string, format: string, keep?: string | null): string {
  const d = (text ?? "").replace(/[<>]/g, "");
  const tag = format === "reel" && !/#shorts\b/i.test(d);
  const finish = (s: string) => (tag ? (s ? `${s}\n\n#Shorts` : "#Shorts") : s);
  const whole = finish(d);
  if (utf8Length(whole) <= YOUTUBE_DESCRIPTION_MAX_BYTES) return whole;
  const k = (keep ?? "").replace(/[<>]/g, "");
  const at = k ? d.lastIndexOf(k) : -1;
  const head = (at >= 0 ? d.slice(0, at) : d).trimEnd();
  const tail = at >= 0 ? d.slice(at) : "";
  const join = (h: string) => finish(h && tail ? `${h}\n\n${tail}` : h || tail);
  // The longest shortened caption that fits (bytes grow with the characters kept).
  let lo = 0;
  let hi = head.length;
  let best = join("");
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = join(fitPostText(head, mid));
    if (utf8Length(cand) <= YOUTUBE_DESCRIPTION_MAX_BYTES) {
      best = cand;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

/** Stands in for a link while a text is fitted: one byte per character like a real link, never in a caption. */
const LINK_STAND_IN = "\u0001";

export interface PostTextFor {
  /** The caption with its tracking line (see postCaption). */
  caption: string;
  /** The tracking line added under the caption, or null. */
  line: string | null;
  /** The caption was shortened ("…") to keep the line whole within the platform's limit. */
  shortened: boolean;
  /** Everything the post carries: the caption, the hashtags it doesn't hold, and YouTube's rules. */
  text: string;
}

/**
 * One account's post exactly as it is published. The publisher, the brand's preview and the
 * staff's and creator's copy all build it here, so they can't drift. `linkLength`: how long the
 * real link will be while `t.link` only shows TRACKED_LINK_PLACEHOLDER (which is shorter) — the
 * text is fitted as if the real link were there, so it is shortened where the post will be, and
 * the placeholder is put back in its place.
 */
export function postTextFor(
  caption: string | null | undefined,
  hashtags: readonly string[],
  platform: string,
  format: string,
  t: TrackingText | null | undefined,
  linkLength?: number | null,
): PostTextFor {
  const shownLink = t?.link ?? null;
  const fitLink = shownLink && linkLength && linkLength > shownLink.length ? LINK_STAND_IN.repeat(linkLength) : shownLink;
  const fit = postCaption(caption, platform, format, { link: fitLink, coupon: t?.coupon ?? null });
  const plain = postText(fit.text, hashtags);
  const text = platform === "youtube" ? youtubeDescriptionText(plain, format, fit.line) : plain;
  const cut = platform === "youtube" && !text.startsWith(plain.replace(/[<>]/g, ""));
  const back = (s: string) => (fitLink && shownLink && fitLink !== shownLink ? s.split(fitLink).join(shownLink) : s);
  return { caption: back(fit.text), line: fit.line == null ? null : back(fit.line), shortened: fit.shortened || cut, text: back(text) };
}
