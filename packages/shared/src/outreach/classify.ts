// Outreach — the campaign classifier. Pure, rule-based, and it always says WHY: every signal it
// used comes back as an evidence row with the exact text that matched.
//
// What can be confirmed and what cannot:
//  - "Confirmed paid partnership" needs Meta's own word: its branded content search listed the post,
//    or a person saw Instagram's "Paid partnership" label on it. A caption can never confirm.
//  - "Confirmed active advertisement" needs the ad's Meta Ad Library link (pasted by a person: the
//    Ad Library API does not return ordinary commercial ads that ran only outside the EU).
//  - A caption gives "Likely paid campaign" (disclosure tags, partnership wording, a tagged account)
//    or "Organic brand mention"; with nothing to go on the answer is "Insufficient evidence".

import { extractHashtags, extractMentions } from "./handles";
import type { Classification, Evidence } from "./types";

export interface ClassifyInput {
  caption: string | null | undefined;
  /** The account that published the post (never counted as a tagged brand). */
  ownerHandle?: string | null;
  campaignUrl?: string | null;
  paidLabelSeen?: boolean;
  adLibraryUrl?: string | null;
  /** Set when Meta's branded content search returned this post. */
  brandedContent?: { partners: string[] } | null;
}

export interface Classified {
  classification: Classification;
  /** 0–100: how sure the rules are of the label. */
  confidence: number;
  evidence: Evidence[];
  mentions: string[];
  hashtags: string[];
}

/** Hashtags that are a paid-content disclosure in themselves. */
const STRONG_TAGS = new Set([
  "ad", "ads", "advert", "advertisement", "sponsored", "sponsoredpost", "sponsoredcontent", "sponsoredby", "paidpartnership", "paidpartnershipwith",
  "paidpromotion", "paidcollab", "paidcollaboration", "paid", "partnership", "brandpartner", "brandpartnership",
]);
const MEDIUM_TAGS = new Set([
  "collab", "collaboration", "collabpost", "gifted", "barter", "ambassador", "brandambassador", "affiliate", "promotion", "promo", "partner", "sp",
]);

const STRONG_PHRASES = [
  "paid partnership", "in partnership with", "partnered with", "sponsored by", "in association with", "brought to you by", "this is an ad",
];
/** Paid wording only when an account is tagged right after it ("powered by @brand"); "powered by coffee" is not. */
const TAGGED_PHRASES = ["powered by"];
const MEDIUM_PHRASES = [
  "in collaboration with", "collaboration with", "collab with", "teamed up with", "brand ambassador", "proud to be the face of",
];
const PROMO_PHRASES = [
  "use code", "use my code", "coupon code", "promo code", "link in bio", "link in my bio", "shop now", "buy now", "order now", "book now", "download now",
  "download the app", "now available", "available now", "available on", "available at", "% off", "flat off", "discount", "limited offer", "limited edition",
  "new launch", "launching", "just launched", "new collection", "swipe up", "grab yours", "get yours",
];

const STRONG = 70;
const MEDIUM = 40;
const PROMO = 15;
const MENTION = 15;
const LIKELY_AT = 55;

/** Lowercase, straight apostrophes, single spaces — so a phrase matches across a line break. */
function squash(text: string): string {
  let out = "";
  let space = false;
  const n = Math.min(text.length, 20_000);
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === " ") {
      space = true;
      continue;
    }
    if (space && out) out += " ";
    space = false;
    out += ch === "’" || ch === "‘" ? "'" : ch.toLowerCase();
  }
  return out;
}

const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);

/** Words that turn the phrase after them around: "not sponsored by", "non-sponsored", "wasn't sponsored by". */
const NEGATIONS = new Set([
  "not", "no", "non", "never", "without", "nobody", "zero", "nor", "neither",
  "isn't", "isnt", "wasn't", "wasnt", "aren't", "arent", "weren't", "werent", "doesn't", "doesnt", "didn't", "didnt", "don't", "dont", "ain't", "aint", "won't", "wont",
]);
/**
 * Small words a negation reaches over: "not a paid partnership", "not at all sponsored by", "not in any way".
 * ⚠️ Never "just", "only", "merely" or "simply": "not just a collaboration with @x" CONFIRMS it ("not
 * only … but also"), and reading it as a denial dropped real paid posts from the watchlist (review,
 * 2026-12-02). A word not listed here ends the look-back, so those read as not negated.
 */
const FILLERS = new Set(["a", "an", "the", "at", "all", "even", "really", "actually", "is", "was", "be", "been", "in", "any", "way", "officially"]);

/** Is the phrase at `i` negated? Looks back over at most four words, past small filler words. */
function negatedAt(hay: string, i: number): boolean {
  let end = i;
  for (let n = 0; n < 4; n++) {
    while (end > 0 && (hay[end - 1] === " " || hay[end - 1] === "-")) end--;
    let start = end;
    while (start > 0 && start > end - 12 && (isWordChar(hay.charCodeAt(start - 1)) || hay[start - 1] === "'")) start--;
    if (start === end) return false;
    const word = hay.slice(start, end);
    if (NEGATIONS.has(word)) return true;
    if (!FILLERS.has(word)) return false;
    end = start;
  }
  return false;
}

/**
 * Does `hay` contain `phrase` as whole words, not negated ("not sponsored by anyone" is not a
 * disclosure)? No regex: the phrase list is fixed and the scan is indexOf. A boundary is only
 * required on a side where the phrase itself starts or ends with a letter or digit, so "% off"
 * still matches inside "20% off". `tagAfter`: an @account must follow the phrase.
 */
function hasPhrase(hay: string, phrase: string, tagAfter = false): boolean {
  const needBefore = isWordChar(phrase.charCodeAt(0));
  const needAfter = isWordChar(phrase.charCodeAt(phrase.length - 1));
  let from = 0;
  for (;;) {
    const i = hay.indexOf(phrase, from);
    if (i < 0) return false;
    const end = i + phrase.length;
    const before = !needBefore || i === 0 || !isWordChar(hay.charCodeAt(i - 1));
    const after = !needAfter || end >= hay.length || !isWordChar(hay.charCodeAt(end));
    const negated = negatedAt(hay, i);
    const tagged = !tagAfter || hay.slice(end, end + 3).trimStart().startsWith("@");
    if (before && after && !negated && tagged) return true;
    from = i + 1;
  }
}

export function classifyCampaign(input: ClassifyInput): Classified {
  const caption = (input.caption ?? "").slice(0, 20_000);
  const owner = input.ownerHandle ? [input.ownerHandle] : [];
  const mentions = extractMentions(caption, owner);
  const hashtags = extractHashtags(caption);
  const text = squash(caption);
  const evidence: Evidence[] = [];
  const url = input.campaignUrl ?? null;

  let strong = 0;
  let medium = 0;
  let promo = 0;
  for (const t of hashtags) {
    if (STRONG_TAGS.has(t)) {
      strong++;
      evidence.push({ kind: "disclosure", label: "Disclosure hashtag in the caption", detail: `#${t}`, url, weight: STRONG });
    } else if (MEDIUM_TAGS.has(t)) {
      medium++;
      evidence.push({ kind: "partnership_phrase", label: "Collaboration hashtag in the caption", detail: `#${t}`, url, weight: MEDIUM });
    }
  }
  for (const p of STRONG_PHRASES) {
    if (hasPhrase(text, p)) {
      strong++;
      evidence.push({ kind: "disclosure", label: "Partnership wording in the caption", detail: p, url, weight: STRONG });
    }
  }
  for (const p of TAGGED_PHRASES) {
    if (hasPhrase(text, p, true)) {
      strong++;
      evidence.push({ kind: "disclosure", label: "Partnership wording in the caption", detail: `${p} @…`, url, weight: STRONG });
    }
  }
  for (const p of MEDIUM_PHRASES) {
    if (hasPhrase(text, p)) {
      medium++;
      evidence.push({ kind: "partnership_phrase", label: "Collaboration wording in the caption", detail: p, url, weight: MEDIUM });
    }
  }
  for (const p of PROMO_PHRASES) {
    if (hasPhrase(text, p)) {
      promo++;
      evidence.push({ kind: "promo", label: "Promotional wording in the caption", detail: p, url, weight: PROMO });
    }
  }
  if (mentions.length) {
    evidence.push({
      kind: "mention",
      label: mentions.length === 1 ? "Another account is tagged in the caption" : `${mentions.length} other accounts are tagged in the caption`,
      detail: mentions.slice(0, 8).map((m) => `@${m}`).join(" "),
      url,
      weight: MENTION,
    });
  }

  const score = Math.min(90, strong * STRONG) + Math.min(60, medium * MEDIUM) + Math.min(30, promo * PROMO) + (mentions.length ? MENTION : 0);

  // Confirming evidence first: it does not come from the caption.
  const confirming: Evidence[] = [];
  if (input.brandedContent) {
    confirming.push({
      kind: "branded_content_api",
      label: "Listed by Meta's branded content search",
      detail: input.brandedContent.partners.length ? `Brand partner: ${input.brandedContent.partners.slice(0, 5).join(", ")}` : null,
      url,
      weight: 0,
    });
  }
  if (input.paidLabelSeen) {
    confirming.push({ kind: "paid_label", label: "A team member saw Instagram's “Paid partnership” label on the post", detail: null, url, weight: 0 });
  }
  const adUrl = (input.adLibraryUrl ?? "").trim();
  if (adUrl) {
    confirming.push({ kind: "ad_library", label: "The ad is in Meta's Ad Library", detail: null, url: adUrl, weight: 0 });
  }

  const all = [...confirming, ...evidence];
  if (input.brandedContent) return { classification: "confirmed_partnership", confidence: 98, evidence: all, mentions, hashtags };
  if (input.paidLabelSeen) return { classification: "confirmed_partnership", confidence: 95, evidence: all, mentions, hashtags };
  if (adUrl) return { classification: "confirmed_ad", confidence: 95, evidence: all, mentions, hashtags };

  if (score >= LIKELY_AT) return { classification: "likely_paid", confidence: Math.min(90, score), evidence: all, mentions, hashtags };
  if (mentions.length || promo > 0 || medium > 0) {
    // A tagged account or selling words, but no disclosure: an ordinary mention as far as anyone can tell.
    return { classification: "organic", confidence: Math.max(40, 80 - score), evidence: all, mentions, hashtags };
  }
  return { classification: "insufficient", confidence: 0, evidence: all, mentions, hashtags };
}
