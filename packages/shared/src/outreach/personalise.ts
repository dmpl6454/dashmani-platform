// Outreach — the message personalisation engine (PRD §5). Pure and shared: the API decides with
// it, and the portal runs the SAME code while a person types, so the checks on screen are the
// checks the server applies at approval.
//
// THE RULES IT ENFORCES (the PRD's twelve, by number):
//  1  the real brand / company name is used only once a person has VERIFIED it;
//  2  otherwise the Instagram handle stands in ({greeting}, {brand_ref}, {celebrity_ref});
//  3  the first sentence is about the actual campaign ({campaign_date}, {brand_name} …);
//  4  a celebrity or creator is named only when their link to the campaign is VERIFIED;
//  5  one template family per recipient type (brand / celebrity / agency / production);
//  6  short and conversational (a word-count warning);
//  7  no generic opener ("Hope you are doing well") — a warning a person must acknowledge;
//  8  nothing invented: a variable resolves only from verified facts, and unsupportedFacts()
//     drops an AI variation that adds a handle, link or number that is not in the facts;
//  9  a message with an unresolved placeholder can never be approved (an error);
//  10 only approved audience claims (any other numeric claim is a warning);
//  11 several variations per recipient (every usable template, plus AI ones);
//  12 templates are data an admin edits (templatize() turns an edited draft back into one).
//
// ⚠️ Every scan is linear with bounded look-ahead, and there is no regex lookbehind.

import { extractMentions, parseCampaignUrl } from "./handles";
import {
  OUTREACH_LIMITS,
  type Channel,
  type LintIssue,
  type LintResult,
  type OutreachSettings,
  type OutreachTemplate,
  type PartyKind,
  type RecipientType,
  type Tone,
} from "./types";

/** The PRD's fifteen variables. */
export const VARIABLES = [
  "brand_name",
  "brand_handle",
  "contact_name",
  "celebrity_name",
  "celebrity_handle",
  "agency_name",
  "agency_handle",
  "production_house",
  "production_handle",
  "campaign_date",
  "campaign_name",
  "campaign_url",
  "product_name",
  "sender_name",
  "sender_phone",
] as const;
/** Helpers that apply rules 1, 2 and 10 for the writer. */
export const HELPER_VARIABLES = ["greeting", "brand_ref", "celebrity_ref", "network_reach"] as const;
export const ALL_VARIABLES = [...VARIABLES, ...HELPER_VARIABLES] as const;
export type VariableName = (typeof ALL_VARIABLES)[number];
const KNOWN = new Set<string>(ALL_VARIABLES);

export const VARIABLE_HELP: Record<VariableName, string> = {
  brand_name: "The brand's real name (Drools). Only once the name is verified.",
  brand_handle: "The brand's Instagram handle (@droolsindia).",
  contact_name: "The contact person's name, when one is chosen.",
  celebrity_name: "The celebrity's or creator's name. Only once their link to the campaign and the name are verified.",
  celebrity_handle: "The celebrity's or creator's Instagram handle. Only once their link to the campaign is verified.",
  agency_name: "The agency's name. Only once verified.",
  agency_handle: "The agency's Instagram handle.",
  production_house: "The production house's name. Only once verified.",
  production_handle: "The production house's Instagram handle.",
  campaign_date: "The day the campaign was posted, as “19 Nov”.",
  campaign_name: "The campaign's name, when known.",
  campaign_url: "The campaign's link.",
  product_name: "The product in the campaign, when known.",
  sender_name: "Who the message is from (Settings).",
  sender_phone: "The sender's phone number (Settings).",
  greeting: "“Hi Rahul,” with a contact, “Hi Drools Team,” with a verified name, “Hi Team @droolsindia,” with only a handle, else “Hi,”.",
  brand_ref: "The brand's verified name, or its @handle when the name isn't verified.",
  celebrity_ref: "The celebrity's verified name, or their @handle.",
  network_reach: "Our approved reach claim (Settings).",
};

export interface PartyFacts {
  kind: PartyKind;
  name: string | null;
  nameVerified: boolean;
  handle: string | null;
  /** A person confirmed this party's part in THIS campaign. */
  linkVerified: boolean;
}

export interface OutreachFacts {
  recipient: { kind: PartyKind; name: string | null; nameVerified: boolean; handle: string | null; contactName: string | null };
  brand: PartyFacts | null;
  celebrity: PartyFacts | null;
  agency: PartyFacts | null;
  production: PartyFacts | null;
  campaign: { date: string | null; name: string | null; url: string | null; product: string | null };
  sender: { name: string; phone: string };
  networkReach: string;
  /** Today in IST (YYYY-MM-DD): a campaign from another year prints its year. */
  today: string;
}

export interface ResolvedVariable {
  value: string | null;
  /** Why it has no value, in words a person can act on. */
  why: string | null;
}
export type ResolvedVariables = Record<VariableName, ResolvedVariable>;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-19" → "19 Nov" (with the year when it is not this year's). Null for anything else. */
export function formatCampaignDate(day: string | null | undefined, today: string): string | null {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [y, m, d] = day.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const sameYear = today.slice(0, 4) === String(y);
  return `${d} ${MONTHS[m - 1]}${sameYear ? "" : ` ${y}`}`;
}

/** Titles that come before a name and are never what a person is called by on their own. */
const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "prof", "sir", "madam", "shri", "shree", "sri", "smt", "shrimati", "sushri", "kumari", "sh"]);
/**
 * Titles that are given names too ("Shree Saini", "Sushri Das"). In a stored name they are a title
 * only when a fuller name follows ("Shree Rahul Sharma" → "Rahul"): "Shree Saini" was greeted
 * "Hi Saini," and "Hi Shree," was read as greeting nobody (review, 2026-12-03).
 */
const SOFT_TITLES = new Set(["shree", "sushri"]);
/** Is word `i` of a stored name a title: a title word, and for Shree / Sushri at least two words after it. */
const isTitleAt = (words: readonly string[], i: number): boolean => {
  const w = words[i].replace(/[.,;:]+$/, "").toLowerCase();
  return HONORIFICS.has(w) && !(SOFT_TITLES.has(w) && words.length - i - 1 < 2);
};

/**
 * The name to greet a person by: the first word that is not a title ("Mr. Rahul Sharma" → "Rahul").
 * When the name starts with initials ("R. K. Singh") the whole name is used, never "R". Empty when
 * nothing is left ("Mr.").
 */
function firstName(full: string): string {
  const words = full.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && isTitleAt(words, i)) i++;
  const rest = words.slice(i);
  if (!rest.length) return "";
  const head = rest[0];
  const initial = /^(?:[A-Za-z]\.?){1,3}$/.test(head) && (head.length === 1 || head.includes("."));
  if (initial) return rest.join(" ").replace(/[,;:]+$/, "");
  return head.replace(/[,.;:]+$/, "");
}

/** Rules 1 and 2 for the opening line. */
export function greetingFor(r: OutreachFacts["recipient"]): string {
  const contact = r.contactName?.trim() ? firstName(r.contactName) : "";
  if (contact) return `Hi ${contact},`;
  const name = r.nameVerified ? r.name?.trim() || null : null;
  if (r.kind === "creator") return name && firstName(name) ? `Hi ${firstName(name)},` : "Hi,";
  const team = (n: string) => (/\bteam$/i.test(n) ? `Hi ${n},` : `Hi ${n} Team,`);
  if (r.kind === "brand") return name ? team(name) : r.handle ? `Hi Team @${r.handle},` : "Hi,";
  return name ? team(name) : r.handle ? `Hi @${r.handle} Team,` : "Hi,";
}

const no = (why: string): ResolvedVariable => ({ value: null, why });
const yes = (value: string): ResolvedVariable => ({ value, why: null });

function nameOf(p: PartyFacts | null, what: string): ResolvedVariable {
  if (!p) return no(`No ${what} is linked to this campaign.`);
  if (!p.linkVerified) return no(`The ${what}'s link to this campaign isn't verified yet.`);
  if (!p.name?.trim()) return no(`The ${what} has no name on file.`);
  if (!p.nameVerified) return no(`The ${what}'s name isn't verified yet.`);
  return yes(p.name.trim());
}
function handleOf(p: PartyFacts | null, what: string): ResolvedVariable {
  if (!p) return no(`No ${what} is linked to this campaign.`);
  if (!p.linkVerified) return no(`The ${what}'s link to this campaign isn't verified yet.`);
  if (!p.handle) return no(`The ${what} has no Instagram handle on file.`);
  return yes(`@${p.handle}`);
}
function refOf(p: PartyFacts | null, what: string): ResolvedVariable {
  const n = nameOf(p, what);
  if (n.value) return n;
  const h = handleOf(p, what);
  if (h.value) return h;
  return !p || !p.linkVerified ? n : no(`The ${what} has no verified name and no Instagram handle on file.`);
}
const text = (v: string | null | undefined, why: string): ResolvedVariable => (v && v.trim() ? yes(v.trim()) : no(why));

/** Every variable for one recipient of one campaign. A variable WITHOUT a value says why. */
export function resolveVariables(f: OutreachFacts): ResolvedVariables {
  const date = formatCampaignDate(f.campaign.date, f.today);
  return {
    brand_name: nameOf(f.brand, "brand"),
    brand_handle: handleOf(f.brand, "brand"),
    contact_name: text(f.recipient.contactName, "No contact person is chosen."),
    celebrity_name: nameOf(f.celebrity, "celebrity"),
    celebrity_handle: handleOf(f.celebrity, "celebrity"),
    agency_name: nameOf(f.agency, "agency"),
    agency_handle: handleOf(f.agency, "agency"),
    production_house: nameOf(f.production, "production house"),
    production_handle: handleOf(f.production, "production house"),
    campaign_date: date ? yes(date) : no("The campaign's date isn't known."),
    campaign_name: text(f.campaign.name, "The campaign has no name on file."),
    campaign_url: text(f.campaign.url, "The campaign has no link on file."),
    product_name: text(f.campaign.product, "The product isn't on file."),
    sender_name: text(f.sender.name, "Add the sender's name in Settings."),
    sender_phone: text(f.sender.phone, "Add the sender's phone number in Settings."),
    greeting: yes(greetingFor(f.recipient)),
    brand_ref: refOf(f.brand, "brand"),
    celebrity_ref: refOf(f.celebrity, "celebrity"),
    network_reach: text(f.networkReach, "Add the approved reach claim in Settings."),
  };
}

const TOKEN = /\{([A-Za-z_][A-Za-z0-9_]{0,39})\}/g;
/** Any {…} on one line: a template holds nothing in braces but a variable. */
const BRACED = /\{([^{}\n]{0,60})\}/g;

/** The variable names a text uses (known or not), in order, without duplicates. */
export function tokensIn(textIn: string | null | undefined): string[] {
  const out: string[] = [];
  if (!textIn) return out;
  for (const m of textIn.matchAll(TOKEN)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

export interface RenderResult {
  subject: string;
  body: string;
  /** Known variables the template needs that have no value. */
  missing: VariableName[];
  /** Tokens that are not variables at all (a typo in the template). */
  unknown: string[];
}

function fill(textIn: string, vars: ResolvedVariables, missing: Set<VariableName>, unknown: Set<string>): string {
  return textIn.replace(TOKEN, (whole, name: string) => {
    if (!KNOWN.has(name)) {
      unknown.add(name);
      return whole;
    }
    const v = vars[name as VariableName];
    if (v.value == null) {
      missing.add(name as VariableName);
      return whole;
    }
    return v.value;
  });
}

/**
 * Fill a template. A variable without a value stays in the text as {name} and is listed in
 * `missing` — such a template is not offered, and lint refuses the text if it is used anyway.
 */
export function renderTemplate(t: Pick<OutreachTemplate, "subject" | "body" | "requires">, vars: ResolvedVariables): RenderResult {
  const missing = new Set<VariableName>();
  const unknown = new Set<string>();
  const subject = fill(t.subject ?? "", vars, missing, unknown);
  const body = fill(t.body ?? "", vars, missing, unknown);
  for (const r of t.requires ?? []) {
    if (!KNOWN.has(r)) unknown.add(r);
    else if (vars[r as VariableName].value == null) missing.add(r as VariableName);
  }
  return { subject, body, missing: [...missing], unknown: [...unknown] };
}

/** What is wrong with a template as written (for the settings editor and the save check). */
export function templateProblems(t: Pick<OutreachTemplate, "subject" | "body" | "requires" | "channel" | "name">): string[] {
  const out: string[] = [];
  if (!t.name.trim()) out.push("Give the template a name.");
  if (!t.body.trim()) out.push("The message is empty.");
  if (t.body.length > OUTREACH_LIMITS.emailBodyMax) out.push(`The message is longer than ${OUTREACH_LIMITS.emailBodyMax} characters.`);
  if (t.channel === "instagram_dm" && t.body.length > OUTREACH_LIMITS.dmMax) out.push(`An Instagram message can be at most ${OUTREACH_LIMITS.dmMax} characters.`);
  if (t.channel !== "instagram_dm" && !t.subject.trim()) out.push("Add a subject line (used when this goes by email).");
  if (t.subject.length > OUTREACH_LIMITS.subjectMax) out.push(`The subject is longer than ${OUTREACH_LIMITS.subjectMax} characters.`);
  // Every {…} that is not exactly a variable, whatever is inside it ({brand-name}, {{name}}).
  const both = `${t.subject}\n${t.body}`.slice(0, 20_000);
  const braced = [...both.matchAll(BRACED)].map((m) => m[1]);
  const unknown = [...braced, ...(t.requires ?? [])].filter((n) => !KNOWN.has(n));
  for (const u of [...new Set(unknown)]) out.push(`{${u}} is not a variable.`);
  // "{{brand_name}}" holds a real variable inside a second pair of braces, and "{brand_name}}" has one too many.
  if (/[{}]/.test(both.replace(BRACED, ""))) out.push("There is a stray { or }: a variable is written with one brace on each side, like {brand_name}.");
  const opener = genericOpener(t.body);
  if (opener) out.push(`It opens with “${opener}” — start with the campaign instead.`);
  return out;
}

export interface TemplateChoice {
  template: OutreachTemplate;
  subject: string;
  body: string;
}
export interface TemplateRefusal {
  template: OutreachTemplate;
  missing: VariableName[];
  why: string[];
}

/**
 * Every template that can be sent to this recipient right now (most specific first, the chosen
 * tone first), and the ones that can't with what each still needs.
 */
export function chooseTemplates(
  templates: readonly OutreachTemplate[],
  recipientType: RecipientType,
  channel: Channel,
  vars: ResolvedVariables,
  tone: Tone | null = null,
): { usable: TemplateChoice[]; unusable: TemplateRefusal[] } {
  const usable: Array<TemplateChoice & { score: number; order: number }> = [];
  const unusable: TemplateRefusal[] = [];
  templates.forEach((template, order) => {
    if (!template.active || template.recipientType !== recipientType) return;
    if (template.channel !== "any" && template.channel !== channel) return;
    const r = renderTemplate(template, vars);
    if (r.unknown.length) return; // a broken template is never offered
    if (channel === "instagram_dm" && r.body.length > OUTREACH_LIMITS.dmMax) return;
    if (r.missing.length) {
      unusable.push({ template, missing: r.missing, why: r.missing.map((m) => vars[m].why ?? `{${m}} has no value.`) });
      return;
    }
    // More variables = more about THIS campaign (rule 3). Helpers count for less than real facts.
    const used = new Set([...tokensIn(template.subject), ...tokensIn(template.body), ...template.requires]);
    let score = 0;
    for (const u of used) score += (HELPER_VARIABLES as readonly string[]).includes(u) || u.startsWith("sender_") ? 1 : 3;
    if (tone && template.tone === tone) score += 2;
    usable.push({ template, subject: r.subject, body: r.body, score, order });
  });
  usable.sort((a, b) => b.score - a.score || a.order - b.order);
  return { usable: usable.map(({ template, subject, body }) => ({ template, subject, body })), unusable };
}

/**
 * Turn an edited message back into a template (rule 12): every value a variable printed is
 * replaced by the variable, longest value first so "@droolsindia" is never cut by "Drools".
 */
export function templatize(textIn: string, vars: ResolvedVariables): string {
  const pairs: Array<[string, string]> = [];
  // Order matters when two variables print the same text: the PRD's own names win over helpers.
  for (const name of ALL_VARIABLES) {
    const v = vars[name].value;
    if (!v || v.length < 3 || name === "greeting") continue;
    if (!pairs.some(([value]) => value === v)) pairs.push([v, name]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = textIn;
  const greeting = vars.greeting.value;
  if (greeting && out.startsWith(greeting)) out = `{greeting}${out.slice(greeting.length)}`;
  for (const [value, name] of pairs) out = out.split(value).join(`{${name}}`);
  return out;
}

// ── Lint ──────────────────────────────────────────────────────────────────────────────────

const GENERIC_OPENERS = [
  "hope you are doing well",
  "hope you're doing well",
  "hope you are well",
  "hope you're well",
  "hope this email finds you",
  "hope this mail finds you",
  "hope this message finds you",
  "hope this finds you",
  "hope all is well",
  "hope you had a great",
  "hope you are having a great",
  "hope you're having a great",
  "trust you are well",
  "trust you are doing well",
  "trust this email finds you",
  "greetings of the day",
  "greetings for the day",
  "i am writing to",
  "i'm writing to",
  "my name is",
  "allow me to introduce",
  "let me introduce",
  "dear sir",
  "dear madam",
  "to whom it may concern",
];

function normalise(textIn: string): string {
  return textIn.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
}

/** The generic opener a message starts with (rule 7), or null. Only the opening is checked. */
export function genericOpener(body: string): string | null {
  const head = normalise(body.slice(0, 400));
  for (const g of GENERIC_OPENERS) if (head.includes(g)) return g;
  return null;
}

// A size ("300M+", "1 million", "25,000"), the words that describe the audience ("monthly",
// "organic", "new", "Gen Z"), what it counts, and the time frame when one is given: the time frame
// is part of the claim, so "300M+ views an hour" is not the approved "300M+ views a day" (review,
// 2026-12-02). Every part is a bounded alternation.
const CLAIM_SIZE = "\\d[\\d,.]{0,12}\\s?(?:\\+|k|m|b|mn|bn|cr|million|billion|lakhs?|crores?)?\\+?";
// The describing words read after ANY number, also one that can be a year ("2025 active followers").
const CLAIM_QUALIFIER = "monthly|daily|weekly|yearly|hourly|annual|organic|unique|total|active|engaged|combined|average|avg|loyal|real|genuine|verified|potential|estimated|video|reel|reels|story|page|network|social|instagram|youtube|facebook|plus";
const LISTED_QUALIFIER = new Set(CLAIM_QUALIFIER.split("|"));
/**
 * Growth words are read after a number that can be a year too, when nothing stands between them:
 * "2000 new followers", "2025 more followers" — not "By 2026, more people will watch reels".
 */
const GROWTH_WORD = new Set(["new", "more", "extra", "additional"]);
/**
 * Any word, for the describing words after a number that cannot be a year: "5M+ happy users",
 * "50,000 new followers", "10 lakh+ Gen Z viewers", "3M+ Instagram and Facebook followers". With
 * only the listed words, any other word hid the claim (review, 2026-12-03).
 */
const CLAIM_WORD = "[A-Za-z][A-Za-z'’-]{0,23}";
/**
 * Words that are never part of what describes an audience. They start another phrase, so the
 * number before them counts something else: "we charge 50,000 for story views", "₹50,000 + GST".
 */
const CLAIM_BREAK = new Set([
  "for", "to", "per", "with", "from", "by", "at", "on", "as", "than", "that", "who", "which", "where", "when", "while", "because", "if", "but", "so",
  "is", "are", "was", "were", "be", "has", "have", "had", "will", "would", "can", "could", "we", "you", "they", "it", "i", "gst", "tax", "taxes",
]);
/** Written right before a number, these make it a price: "₹50,000 and real people see your reel". */
const PRICE_BEFORE = /(?:[₹$€£]|\b(?:rs|inr|usd|eur|gbp)\.?)\s?$/i;
/** What joins describing words: "Instagram and Facebook", "Instagram & Facebook", "IG/FB", "Instagram, Facebook". */
const CLAIM_JOINER = new Set(["and", "or", "&", "/", "+", ","]);
/** After a joiner these start another phrase: "₹1,50,000 and a reach of…", "₹75,000 and our reach". */
const CLAIM_DETERMINER = new Set(["a", "an", "the", "our", "your", "their", "my", "his", "her", "its", "this", "that", "these", "those"]);
/** The describing words of a claim and what joins them: "Instagram & Facebook" → ["Instagram", "&", "Facebook"]. */
const claimTokens = (raw: string): string[] => raw.replace(/\s*([,&/+])\s*/g, " $1 ").trim().split(/\s+/).filter(Boolean);
/**
 * Describing words that are not one phrase with the number: a joiner right before the audience word
 * ("₹50,000 and reach 500M+ a day", "₹1.5 lakh and reach…") or before "a" / "the" / "our" …
 * ("₹2,00,000 and the reach is…"), and a comma that doesn't follow a platform's name ("10M+
 * Instagram, Facebook and YouTube followers" is one claim). The number was a price (review,
 * 2026-12-03). ⚠️ A joiner right after the number is not enough: "a 10M+ and growing audience",
 * "1 lakh or more followers" and "12 crore and counting monthly viewers" are claims.
 */
function joinedApart(tokens: string[]): boolean {
  const low = tokens.map((t) => t.toLowerCase());
  for (let i = 0; i < low.length; i++) {
    if (!CLAIM_JOINER.has(low[i])) continue;
    const next = low[i + 1];
    if (next === undefined || CLAIM_DETERMINER.has(next) || CLAIM_JOINER.has(next)) return true;
    if (low[i] === "," && !PLATFORM_WORD.has(low[i - 1] ?? "")) return true;
  }
  return false;
}
/** Plurals that do describe an audience ("sports fans", "news readers"). */
const PLURAL_DESCRIBER = new Set(["sports", "news", "kids", "shorts", "series", "stories", "movies", "games", "its", "always", "yes"]);
/**
 * A plural between a number and the audience word is what the number counts, so the audience word
 * belongs to what follows: "200+ brands and reach", "1,200 stores and people", "50+ creators who
 * reach". Not "business", "bonus", "this" (no plural), nor a possessive ("women's", "creators'").
 */
function countedNoun(wordIn: string): boolean {
  const w = wordIn.toLowerCase();
  if (w.length < 3 || !w.endsWith("s") || /(?:ss|us|is|['’]s)$/.test(w)) return false;
  return !PLURAL_DESCRIBER.has(w);
}
// Plurals and "-ship" forms are listed: the word must end where the list ends ("audiences" once matched nothing).
const CLAIM_AUDIENCE = "views?|viewers?|viewership|followers?|reach|impressions?|audiences?|subscribers?|people|users?|fans?|readers?|readership|listeners?|visitors?|downloads?|streams?|plays?";
const CLAIM_UNIT = "seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|mths?|years?|yrs?|fortnights?|quarters?|annum|decades?";
const CLAIM_WEEKDAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|weekdays?";
/** What a rate can be "per" besides time: "300M+ views per post" is a claim of its own. */
const CLAIM_RATE_NOUN = "posts?|reels?|videos?|stor(?:y|ies)|campaigns?|pages?|creators?|influencers?|brands?|accounts?|uploads?|collabs?|collaborations?|briefs?|launch(?:es)?|events?|shoots?|clients?|placements?|episodes?|shows?|songs?|trailers?|releases?|platforms?|channels?|drops?";
/** How many units: digits, a number word, or a vague count ("a few", "a couple of", "half an"). */
const CLAIM_NUMBER_WORDS = "two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety";
const CLAIM_N = `\\d{1,4}|${CLAIM_NUMBER_WORDS}|(?:a\\s{1,2})?few|(?:a\\s{1,2})?couple(?:\\s{1,2}of)?|several|half\\s{1,2}an?|a\\s{1,2}half`;
/** A count glued to its unit: "2hrs", "24h", "30min", "3d". */
const CLAIM_GLUED = "\\d{1,4}(?:hrs?|h|mins?|days?|d|wks?|w|mos?|yrs?|y)";
/** A unit written plural with no count: "within hours", "in minutes". */
const CLAIM_PLURAL_UNIT = "seconds|secs|minutes|mins|hours|hrs|days|weeks|wks|months|years";
const CLAIM_HEDGE = "just|only|under|about|around|nearly|almost|roughly|less\\s{1,2}than|more\\s{1,2}than|over";
// ⚠️ A bare number of days is NOT a time frame: "300M+ views 365 days a year" and "24 hours a day"
// say how steady it is. A number counts only after in / within / per / every / this / last …
// (review, 2026-12-02: "365 days" turned the approved claim into an unapproved one). Spelled-out and
// vague counts ("in two hours", "every few hours", "in half an hour", "within hours", "in 2hrs",
// "overnight") are frames too: read as no frame, they passed as the approved "a day".
const CLAIM_FRAME =
  `\\s{0,2}/\\s{0,2}(?:${CLAIM_UNIT}|d|h|w|y|${CLAIM_RATE_NOUN})\\b` + //                                   /day, /wk, /d, /post
  `|\\s{1,2}(?:per|every|each)\\s{1,2}(?:${CLAIM_GLUED}|(?:(?:${CLAIM_N})\\s{1,2})?(?:${CLAIM_UNIT}|${CLAIM_WEEKDAY}|${CLAIM_RATE_NOUN}))\\b` + // every 2 hours, every two hours, each Sunday, per post
  `|\\s{1,2}(?:in|within|over|under)\\s{1,2}(?:(?:${CLAIM_HEDGE})\\s{1,2})?(?:${CLAIM_GLUED}|(?:a|an|one|${CLAIM_N})\\s{1,2}(?:${CLAIM_UNIT})|${CLAIM_PLURAL_UNIT})\\b` + // in 2 hours, in just 24 hours, in 2hrs, within hours
  `|\\s{1,2}(?:in|over|during)\\s{1,2}the\\s{1,2}(?:last|past|first|next)\\s{1,2}(?:(?:${CLAIM_N})\\s{1,2})?(?:${CLAIM_UNIT})\\b` + // in the last 30 days
  `|\\s{1,2}(?:a|an|one)\\s{1,2}(?:${CLAIM_UNIT})\\b` + //                                                     a day, an hour
  `|\\s{1,2}(?:this|last|past|next)\\s{1,2}(?:(?:${CLAIM_N})\\s{1,2})?(?:${CLAIM_UNIT})\\b` + //                     this month, last 30 days
  `|\\s{1,2}(?:daily|weekly|monthly|yearly|hourly|annually|nightly|everyday|overnight)\\b` + //                     daily, overnight
  `|\\s{1,2}p\\.\\s?[dwma]\\.`; //                                                                                     p.d., p.m.
// The describing words are up to two listed ones (the pattern before 2026-12-03, tried first, so
// every claim it found is found the same way), or one to four words of any kind after a space, as
// few as reach the audience word: "5M+ followers love our reach" is the claim "5M+ followers".
// Words may be joined by "&", "/", "+" or a comma ("3M+ Instagram & Facebook followers", "2M+
// IG/FB followers", "10M+ Instagram, Facebook and YouTube followers"): findClaims checks the joins.
const CLAIM_ITEM = `${CLAIM_WORD}(?:\\s{0,2}[&/+]\\s{0,2}|,\\s{1,2}|\\s{1,2})`;
const CLAIM = new RegExp(
  `(${CLAIM_SIZE})(\\s{0,2}(?:(?:${CLAIM_QUALIFIER})\\s{1,2}){0,2}|\\s{1,2}(?:${CLAIM_ITEM}){1,4}?)(${CLAIM_AUDIENCE})\\b(${CLAIM_FRAME})?`,
  "gi",
);
/**
 * A figure written AFTER what it counts: "Followers: 25M+", "Reach - 500M+ a day", "Reach—500M+",
 * "a reach of 500M+", "our reach is 500M+ a day", "we reach 500M+ every month", "follower base of 2
 * crore", "our followers have crossed 25M+", "our followers grew to 25M+", "they stand at 25M+".
 * The pattern above reads a number and then its words, so none of these was a claim (review,
 * 2026-12-03). ⚠️ The size must end there (no letter, digit or "%" after it, and no "+" left over):
 * "views at 1080p", "reach of 5 minutes", "plays at 60fps" and "reach is 10,000% up" are not sizes.
 */
const CLAIM_LINK =
  "\\s{0,2}[:=(]\\s{0,2}" + //                                   Followers: 25M+, Views = 1.2B, followers (25M+)
  "|\\s{1,2}-\\s{1,2}|\\s{0,2}[\u2013\u2014]\\s{0,2}" + //       Reach - 500M+ a day, Reach—500M+
  "|\\s{1,2}(?:(?:of|is|are|was|were|at|over|above|crossed|hit|hits|reached|passed|exceeded|touched|topped|surpassed|now\\s{1,2}at" +
  "|crosses|cross|touches|touch|exceeds|exceed|tops|averages|average|surpasses|surpass" +
  "|(?:stands?|stood|standing)\\s{1,2}at" +
  "|(?:is|are|was|were)\\s{1,2}(?:(?:now|currently|already|well)\\s{1,2})?(?:at|over|above)" +
  "|(?:has|have|had)(?:\\s{1,2}(?:now|already|just|recently|finally))?\\s{1,2}(?:crossed|reached|hit|passed|exceeded|touched|topped|surpassed|breached|clocked|(?:grown|risen|jumped|climbed|increased|doubled|tripled)\\s{1,2}to|grown\\s{1,2}(?:past|beyond)|gone\\s{1,2}(?:past|beyond|over))" +
  "|(?:grew|rose|jumped|climbed|increased|doubled|tripled)\\s{1,2}to|went\\s{1,2}(?:past|over|beyond)" +
  ")\\s{1,2})?"; // a reach of 500M+, reach is 500M+, reach 500M+, followers have crossed 25M+, grew to 25M+, views average 2,00,000
/** Where, written between a label and its figure: "Followers on Instagram: 25M+", "Followers across our pages: 25M+", "Views on reels: 2,00,000". */
const LABEL_PLACE =
  "instagram|insta|ig|youtube|yt|facebook|fb|meta|snapchat|linkedin|threads|twitter|all\\s{1,2}platforms|all\\s{1,2}pages|(?:all\\s{1,2})?our\\s{1,2}(?:pages|network|channels|platforms)" +
  "|(?:our\\s{1,2})?(?:reels?|posts?|stor(?:y|ies)|shorts|videos?)";
/** Between a label and its figure: a time frame ("Views per day: 300M+", "Views a day: 300M+", "Impressions/month: 1B+", "Views (daily): 300M+", "Views (last 30 days): 2,00,000") or where. */
const LABEL_BETWEEN =
  `${CLAIM_FRAME}|\\s{0,2}\\(\\s{0,2}(?:daily|weekly|monthly|yearly|hourly|annual|annually|(?:per|a|an)\\s{1,2}(?:${CLAIM_UNIT})|(?:this|last|past)\\s{1,2}(?:(?:${CLAIM_N})\\s{1,2})?(?:${CLAIM_UNIT}))\\s{0,2}\\)` +
  `|\\s{1,2}(?:on|across)\\s{1,2}(?:${LABEL_PLACE})\\b`;
/** Said before the figure: "over", "nearly", "now", "at least", "~", "approx.", "close to", "well over". */
const LABEL_HEDGE = `${CLAIM_HEDGE}|now|already|currently|at\\s{1,2}least|up\\s{1,2}to|close\\s{1,2}to|upwards\\s{1,2}of|north\\s{1,2}of|approx\\.?|approximately|well\\s{1,2}(?:over|above|beyond)`;
/** The low end of a range: "Reach: 2-3 crore a day", "Followers: 20 to 25M". The claim is its high end. */
const LABEL_RANGE = "\\d[\\d,.]{0,12}\\s{0,2}(?:k|m|b|mn|bn|cr|million|billion|lakhs?|crores?)?\\s{0,2}(?:-|\u2013|to)\\s{0,2}";
const LABEL = new RegExp(
  `\\b(?<quals>(?:(?:${CLAIM_QUALIFIER})\\s{1,2}){0,3})(?<aud>${CLAIM_AUDIENCE}|reach(?:es|ed|ing))\\b(?<count>(?:\\s{1,2}(?:counts?|base|size|total|numbers?|figures?|strength))?)(?<between>${LABEL_BETWEEN})?(?<link>${CLAIM_LINK})(?<hedge>(?:(?:${LABEL_HEDGE})\\s{1,2}|~\\s{0,2}){0,2})(?<low>${LABEL_RANGE})?(?<size>${CLAIM_SIZE})(?![A-Za-z\\d%+])(?<frame>${CLAIM_FRAME})?`,
  "gi",
);
const AUDIENCE_WORD = new RegExp(`^(?:${CLAIM_AUDIENCE})$`, "i");
/** What a figure after "reach" can count that is not people: "we reach 700+ Indian cities", "19,000 pin codes". */
const COUNTED_PLACE = new Set([
  "cities", "towns", "villages", "states", "districts", "countries", "nations", "pincodes", "codes", "locations", "regions", "zones", "markets",
  "stores", "outlets", "shops", "malls", "screens", "theatres", "theaters", "cinemas", "schools", "colleges", "campuses", "universities", "offices",
  "languages", "categories", "genres", "niches", "brands", "pages", "accounts", "channels", "platforms", "websites", "sites", "apps", "stations",
  "km", "kms", "kilometres", "kilometers", "miles",
]);
/** Up to `n` words right after `from`, stopping at a mark or at an audience word. */
function wordsAfter(text: string, from: number, n: number): string[] {
  const out: string[] = [];
  for (let pos = from; out.length < n; ) {
    const w = /^\s{1,2}([A-Za-z][A-Za-z'’-]{0,23})/.exec(text.slice(pos, pos + 32));
    if (!w) break;
    out.push(w[1]);
    if (AUDIENCE_WORD.test(w[1])) break;
    pos += w[0].length;
  }
  return out;
}
/** Lowercase words that describe an audience when written before its label: "paid views: 300M+", "female followers: 2M+". */
const LABEL_ADJECTIVE = new Set([
  "indian", "international", "global", "regional", "local", "urban", "rural", "metro", "domestic", "overseas", "nri", "male", "female", "women",
  "men", "young", "youth", "adult", "teen", "teenage", "kids", "paid", "repeat", "returning", "core", "target", "targeted", "premium", "fresh",
  "new", "hindi", "english", "tamil", "telugu", "bengali", "marathi", "kannada", "malayalam", "punjabi", "gujarati", "gen", "z", "millennial",
  "affluent", "highly", "pan-india", "south", "north", "east", "west", "cricket", "bollywood", "gaming", "fashion", "food", "travel", "tech",
  "finance", "beauty", "fitness", "pet", "parenting",
]);
/** Words that open a sentence as a verb, never as a description: "Get views: …", "Grow followers: …". */
const LABEL_VERB = new Set([
  "get", "gets", "got", "grow", "grows", "gain", "gains", "boost", "boosts", "buy", "drive", "drives", "increase", "see", "check", "track", "add",
  "earn", "win", "hit", "cross", "double", "triple", "more", "less", "want", "need", "reach", "attract", "engage", "convert", "build", "dm", "send",
  "hi", "hello", "hey", "dear", "thanks", "thank", "congrats", "also", "and", "plus", "total",
]);
/**
 * The words that describe an audience written BEFORE its label, as the number-first form has them
 * after the number: "Indian viewers: 50M+" is the claim "50M+ Indian viewers", which "50M+ viewers"
 * does not cover (review, 2026-12-03). Read only in a list of stats (a ":", "=", "(" or a dash before
 * the figure). At most `n` words, separated by spaces only; each one written with a capital (and not
 * a verb that opens a sentence) or listed. "Our", "the", "and", a plural or a possessive ends them.
 */
function wordsBefore(text: string, at: number, n: number): { words: string[]; from: number } {
  const out: string[] = [];
  let from = at;
  for (let pos = at; out.length < n; ) {
    let e = pos;
    while (e > 0 && (text[e - 1] === " " || text[e - 1] === "\t")) e--;
    if (e === pos && pos !== at) break;
    let s = e;
    while (s > 0 && e - s < 24 && /[A-Za-z'’-]/.test(text[s - 1])) s--;
    if (s === e || (s > 0 && /[A-Za-z0-9_@#.]/.test(text[s - 1]))) break;
    const w = text.slice(s, e).replace(/^['’-]+|['’-]+$/g, "");
    const lw = w.toLowerCase();
    if (!w || CLAIM_BREAK.has(lw) || CLAIM_JOINER.has(lw) || CLAIM_DETERMINER.has(lw) || countedNoun(w) || /['’]s$|s['’]$/.test(lw)) break;
    if (!(LABEL_ADJECTIVE.has(lw) || LISTED_QUALIFIER.has(lw) || (/^[A-Z]/.test(w) && !LABEL_VERB.has(lw)))) break;
    out.unshift(w);
    pos = s;
    from = s;
  }
  return { words: out, from };
}

/**
 * A size that can be a year ("2026"), not a count: 2001 to 2039. ⚠️ A FIXED window, never one that
 * moves with the clock: the sender re-checks an approved message, and a window that moved could
 * give it a new warning at a year boundary. Outside it a year-shaped number is always a count:
 * "In March 2000 followers joined our pages" and "Since 2000 people a day see our pages" passed
 * as dates (review, 2026-12-03). Widen it by hand before 2040.
 */
const YEAR_SIZE = /^20(?:0[1-9]|[1-3]\d)$/;
/** The audience word in the singular is a describing word after a year: "2026 fan fest", "2025 user meet". */
const SINGULAR_AUDIENCE = new Set(["view", "viewer", "follower", "impression", "audience", "subscriber", "user", "fan", "reader", "listener", "visitor", "download", "stream", "play"]);
/** A month or a fiscal label right before a year makes it a date: "March 2025", "FY 2025", "mid-2025", "late 2025". */
const DATE_WORDS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "fy", "cy", "fiscal", "calendar",
  "mid", "early", "late",
]);
/**
 * Prepositions that make a year a date when they open the clause: "In 2025 views per day doubled",
 * "Since 2019 users have loved us". ⚠️ Never by / from / after / until: "grows by 2000 followers a
 * day" and "from 2000 views a day to …" are counts, and so is a mid-clause "bring in 2000 users".
 */
const YEAR_PREP = new Set(["in", "since", "during"]);
/** Words that join a clause, so the preposition after them opens one: "but in 2025 views a day doubled". */
const CLAUSE_JOIN = new Set(["and", "but", "so", "then", "while", "yet", "or", "because", "when", "as"]);
/**
 * Words before the NAME in front of a year that make it a year when describing words follow and no
 * rate does: "your Holi 2026 reel views", "their IPL 2026 reel views", "her Holi 2026 reel views".
 * ⚠️ Right before the number only "your" does ("your 2026 reel views"): "her" is an object too ("we
 * got her 2025 organic followers"), and "its" / "their" / "his" can be our own page or creator
 * ("our pages and their 2025 loyal fans") — those are claims (review, 2026-12-03). Never "our",
 * "my", "the" or "last": "our 2000 active followers" and "the 2000 active users" are claims.
 */
const YEAR_DETERMINER = new Set(["your", "their", "his", "her", "its"]);
/** Capitalised for emphasis, never an event's name: "your TOP 2000 active fans". */
const COUNT_MODIFIER = new Set(["top", "over", "under", "about", "around", "nearly", "almost", "only", "just", "first", "last", "next", "best", "latest", "total", "all", "more", "least", "full"]);
/**
 * A platform or a page is not an event either: "got her Instagram 2025 real followers" and "our page
 * and its Instagram 2025 loyal fans" are counts (review, 2026-12-03).
 */
const PLATFORM_WORD = new Set([
  "instagram", "insta", "ig", "youtube", "yt", "facebook", "fb", "meta", "twitter", "snapchat", "linkedin", "tiktok", "threads", "whatsapp", "telegram",
  "reel", "reels", "shorts", "story", "stories", "page", "pages", "channel", "account", "profile", "handle", "post", "video",
]);

const CLOSING_MARK = /["'\u201D\u2019\u00BB)\]]/;
/**
 * Does the mark before a word (the character at `gap - 1`) open a clause? `glued`: nothing stands
 * between the mark and the word.
 * - , ; ( [ a dash or a hyphen standing alone, a bullet, an ellipsis or "|";
 * - an emoji, an arrow or a symbol used as a bullet: "👋 Since 2019 users…", "✅ In 2025 views…";
 * - an opening quote or emphasis mark: “In 2025 …”, "In 2025 …", _In 2025 …_ — when it starts a
 *   word of its own, never inside a handle ("@netflix_in 2025 followers" is a count);
 * - a closing quote or bracket after the end of a sentence, when the word has a capital (“Great
 *   reel!” In 2025 …): an aside closed inside a sentence opens nothing ("resulted (so far!) in 2025
 *   followers" is a count); after , ; : it does (“…,” in 2025 …); and a list number ("1) In 2025 …").
 * A hyphen inside a word never gets here: wordBefore reads "check-in" as one word, so "check-in 2025
 * users a day" has no "in" before the number (review, 2026-12-03).
 */
function opensClauseAfter(text: string, gap: number, glued: boolean, capital: boolean): boolean {
  const low = text.charCodeAt(gap - 1);
  // An emoji outside the basic plane is two UTF-16 units.
  const c = gap >= 2 && low >= 0xdc00 && low <= 0xdfff ? text.slice(gap - 2, gap) : text[gap - 1];
  if (/[-;,(\[\u2013\u2014\u2022\u2026*|\u201C\u2018\u00AB\u201E]/.test(c)) return true;
  if (glued && (c === '"' || c === "'" || c === "_")) return gap < 2 || !/[A-Za-z0-9]/.test(text[gap - 2]);
  if (CLOSING_MARK.test(c)) {
    let q = gap - 1;
    while (q > 0 && CLOSING_MARK.test(text[q - 1])) q--;
    if (q > 0 && /[;,:]/.test(text[q - 1])) return true;
    if (q > 0 && /[.!?]/.test(text[q - 1])) return capital;
    return c === ")" && /(?:^|[\s(])(?:\d{1,2}|[A-Za-z])\)$/.test(text.slice(Math.max(0, gap - 5), gap));
  }
  return /[\p{So}\u2190-\u21FF\uFE0F\u200D\u20E3\u{1F3FB}-\u{1F3FF}]/u.test(c);
}

/**
 * The word right before `at` ("Holi" in "Loved your Holi 2026 reel views"), whether it starts a
 * sentence, whether it opens a clause (a sentence, after a mark that opens one — see
 * opensClauseAfter — or after "and" / "but" …), and the word before it ("your").
 */
function wordBefore(text: string, at: number): { word: string; sentenceStart: boolean; opensClause: boolean; before: string } {
  const back = (from: number): { word: string; start: number; sentenceStart: boolean; clauseStart: boolean } => {
    let end = from;
    while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
    let start = end;
    // A hyphen inside a word is part of it ("check-in" is not the word "in"); two hyphens are a dash
    // typed on a keyboard, never part of a word ("grew fast--in 2025 views doubled").
    while (start > 0 && end - start < 24 && /[A-Za-z'-]/.test(text[start - 1]) && !(text[start - 1] === "-" && text[start - 2] === "-")) start--;
    // A quote or a dash in front is not ('In 2025 …', "-In 2025 …").
    while (start < end && (text[start] === "'" || text[start] === "-")) start++;
    let gap = start;
    while (gap > 0 && /\s/.test(text[gap - 1])) gap--;
    // A "." glued between letters is inside a handle or a site ("@mamaearth.in 2025 followers",
    // "amazon.in 2030 visitors"), not the end of a sentence; with a capital after it, it is a
    // missing space ("Great work last year.In 2025 views per day doubled").
    const inside = gap === start && gap >= 2 && text[gap - 1] === "." && /[A-Za-z0-9]/.test(text[gap - 2]) && !/[A-Z]/.test(text[start] ?? "");
    const sentenceStart = gap === 0 || (/[.!?:]/.test(text[gap - 1]) && !inside) || text.slice(gap, start).includes("\n");
    const clauseStart = sentenceStart || opensClauseAfter(text, gap, gap === start, /[A-Z]/.test(text[start] ?? ""));
    return { word: text.slice(start, end), start, sentenceStart, clauseStart };
  };
  const one = back(at);
  const two = one.word && !one.sentenceStart ? back(one.start) : { word: "" };
  const opensClause = one.word !== "" && (one.clauseStart || CLAUSE_JOIN.has(two.word.toLowerCase()));
  return { word: one.word, sentenceStart: one.sentenceStart, opensClause, before: two.word };
}

/**
 * A claim as found: where it starts, as it is written (what the approver is shown), and written
 * number first (what is compared with the approved claims: "reach is 500M+ a day" → "500M+ reach a day").
 */
type FoundClaim = { at: number; text: string; canon: string };

function findClaims(textIn: string): FoundClaim[] {
  const text = textIn.slice(0, 8000);
  const out: FoundClaim[] = [];
  /**
   * The number-first claims, by where their number starts. `tailFrom`–`end`: the words after its
   * number; `crossed`: they are read across a mark or a line break; `joined`: an "and" / "&" / ","
   * joins them, so they may be the next figure's ("Monthly reach 1B+ and daily views 300M+").
   */
  const numbered = new Map<number, { claim: FoundClaim; crossed: boolean; joined: boolean; tailFrom: number; end: number }>();
  for (const m of text.matchAll(CLAIM)) {
    if (PRICE_BEFORE.test(text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0))) continue;
    const size = m[1].trim();
    const digits = size.replace(/\D/g, "").length;
    // "+", "k", "M", "million", "crore": a size word makes it a claim; a bare number needs 4 digits.
    const sized = /[^\d,.\s]/.test(size);
    const bare = size.replace(/[.,]+$/, "");
    // "18+" is an age, not the size of an audience: "our 18+ audience", "our 18+ male audience".
    if (digits < 3 && !/[a-z]/i.test(size)) continue;
    // A line break between the number and its words: the number ends one line, its words start the next.
    const brokenLine = /\n/.test(m[1] + m[2]);
    // Describing words beyond the listed ones ("5M+ happy users", "100M+ monthly organic video
    // views") are read only when the number cannot be a year (1900 to 2099 written bare: "In 1999
    // our viewers…", "Diwali 2025 was huge and viewers…" are not claims; a growth word is read
    // after those too), nothing stands between the number and its words ("We paid 50,000. Happy
    // users…"), no word in between shows that the number counts something else ("200+ brands
    // and reach", "50,000 for story views"), and they are joined as one phrase (see joinedApart).
    const tokens = claimTokens(m[2]);
    const words = tokens.filter((w) => !CLAIM_JOINER.has(w.toLowerCase()));
    const free = words.filter((w) => !LISTED_QUALIFIER.has(w.toLowerCase()));
    if (free.length > 0 || words.length > 2 || tokens.length > words.length) {
      const yearLike = !sized && /^(?:19|20)\d\d$/.test(bare);
      const growthOnly = words.length <= 2 && tokens.length === words.length && free.every((w) => GROWTH_WORD.has(w.toLowerCase()));
      if ((yearLike && !growthOnly) || bare !== size || brokenLine || joinedApart(tokens) || free.some((w) => CLAIM_BREAK.has(w.toLowerCase()) || countedNoun(w))) continue;
    }
    // ⚠️ A year is not a count, and a count that looks like one still is (reviews, 2026-12-02 and
    // -03). When in doubt it stays a claim: a false warning costs the approver a tick, a missed one
    // lets an unapproved claim go out. It is a year only when it is 2001 to 2039 (YEAR_SIZE; the
    // mark that ends its sentence or phrase is not part of it: "on 19 Nov 2025. People loved it",
    // "Since 2019, people…") and
    // - a month or a fiscal label is right before it: "March 2025 views a day", "FY 2025 users";
    // - "in", "since" or "during" right before it opens the clause: "In 2025 views per day doubled",
    //   "but since 2019 users…" (not "grows by 2025 followers a day", "bring in 2025 users");
    // - no rate follows and the audience word is singular: "2026 fan fest", "2025 user meet";
    // - no rate follows, describing words do, and right before it is "your" ("your 2026 reel
    //   views"), or a name after your / their / his / her / its ("your Holi 2026 reel views", "their
    //   IPL 2026 reel views") — not "our 2025 active followers", "got her 2025 organic followers".
    if (!sized && YEAR_SIZE.test(bare)) {
      const { word, sentenceStart, opensClause, before } = wordBefore(text, m.index ?? 0);
      // "mid-2025", "FY-2025": the hyphen that joins the word to the year is not part of the word.
      const lead = word.replace(/-+$/, "").toLowerCase();
      const rate = Boolean(m[4]);
      const describing = m[2].trim() !== "";
      const aName = ((/^[A-Z][a-z]/.test(word) && !sentenceStart) || /^[A-Z]{2,5}$/.test(word)) && !COUNT_MODIFIER.has(lead) && !PLATFORM_WORD.has(lead);
      // A mark right after it ends the phrase, so "in 2025." is a date wherever it stands: "We worked with Drools in 2025. People loved it."
      const date = DATE_WORDS.has(lead.split("-").pop() ?? "") || (YEAR_PREP.has(lead) && (opensClause || bare !== size));
      // The next two read the year as describing the words after it, so nothing stands between them.
      const singular = !rate && bare === size && SINGULAR_AUDIENCE.has(m[3].toLowerCase());
      const event = !rate && bare === size && describing && (lead === "your" || (aName && YEAR_DETERMINER.has(before.toLowerCase())));
      if (date || singular || event) continue;
    }
    if (digits >= 4 || sized) {
      const claim = { at: m.index ?? 0, text: m[0].trim(), canon: m[0].trim() };
      numbered.set(claim.at, { claim, crossed: bare !== size || brokenLine, joined: tokens.length > words.length, tailFrom: claim.at + m[1].length, end: claim.at + m[0].length });
      out.push(claim);
    }
  }
  // A figure written after what it counts (see LABEL).
  const replaced: Array<{ claim: FoundClaim; crossed: boolean; tailFrom: number; end: number; label: FoundClaim }> = [];
  const label = new RegExp(LABEL.source, LABEL.flags);
  for (let m = label.exec(text); m; m = label.exec(text)) {
    const g = m.groups ?? {};
    const quals = g.quals ?? "";
    const aud = g.aud ?? "";
    const between = g.between ?? "";
    const link = g.link ?? "";
    const low = g.low ?? "";
    const sizeRaw = g.size ?? "";
    // A full stop or a comma glued to the figure ends it: a time frame after it opens the next
    // sentence, and is read again there ("Followers: 1,20,000. Monthly reach: 2,00,000": "Monthly" is
    // the reach's; review, 2026-12-03).
    const markAfter = /[.,]\s*$/.test(sizeRaw);
    const cut = markAfter && Boolean(g.frame);
    if (cut) label.lastIndex = (m.index ?? 0) + m[0].length - (g.frame ?? "").length;
    const frame = cut ? "" : g.frame ?? "";
    const whole = cut ? m[0].slice(0, m[0].length - (g.frame ?? "").length) : m[0];
    const bare = sizeRaw.trim().replace(/[.,]+$/, "");
    const digits = bare.replace(/\D/g, "").length;
    const unit = /[a-z]/i.test(bare);
    const plus = bare.includes("+");
    // An age or a small count is not the size of an audience: "our viewers are 18+", "reach 25 cities".
    if (!unit && digits < 4 && !(plus && digits >= 3)) continue;
    // A bare number that can be a year is one after a word ("the views of 2025", "our reach 2025
    // onwards"), unless a colon gives it as the value: "Followers: 2025". Two of them are years: "Reach: 2025-2026".
    const yearShaped = !unit && !plus && /^(?:19|20)\d\d$/.test(bare);
    if (yearShaped && (!/[:=]/.test(link) || /^(?:19|20)\d\d\b/.test(low.trim()))) continue;
    const start = m.index ?? 0;
    const at = start + quals.length + aud.length + (g.count ?? "").length + between.length + link.length + (g.hedge ?? "").length + low.length;
    const first = numbered.get(at);
    // The number has its own words after it: "reach over 5M+ followers" is the claim "5M+ followers".
    if (first && !first.crossed && !first.joined) continue;
    const after = at + sizeRaw.trimEnd().length;
    // Words after a full stop glued to the figure are the next sentence's ("Reach: 19,000. Cities…").
    const ahead = markAfter ? [] : wordsAfter(text, after, 3);
    // …or it counts something else: "we reach 700+ Indian cities", "Reach: 19,000 pin codes", "we
    // reach 100+ brands", "a reach of 500+ cities", "5M views 1.2M likes". After "reach", or a link
    // word, a number with a unit is an audience whatever it is called: "we reach 2 crore Indians",
    // "reach 5M+ pet lovers", "an audience of 2 crore Indians".
    if (ahead.some((w) => COUNTED_PLACE.has(w.toLowerCase()))) continue;
    if (!frame && !/[:=]/.test(link) && !(unit && (/^reach/i.test(aud) || /[a-z]/i.test(link)))) {
      if (ahead[0] && countedNoun(ahead[0]) && !AUDIENCE_WORD.test(ahead[0])) continue;
    }
    // “2025. View” read across the full stop gives way to “Followers: 2025” (see the end).
    const qualWords = quals.trim() ? quals.trim().split(/\s+/) : [];
    const verbForm = /^reach(?:es|ed|ing)$/i.test(aud);
    const bareReach = /^reach$/i.test(aud) && link.trim() === "" && !between;
    // The words before a label describe it only in a list of stats ("Indian viewers: 50M+", "Paid
    // views - 300M+ a day"); in a sentence they are often a verb ("Imagine views of 300M+ a day").
    const stats = /[:=(\u2013\u2014-]/.test(link);
    const before = verbForm || bareReach || !stats ? { words: [], from: start } : wordsBefore(text, start, 4 - qualWords.length);
    let shown = text.slice(before.from, start) + (frame ? whole : whole.replace(/[\s.,]+$/, ""));
    shown = shown.trim();
    if (link.includes("(") && !frame && text[after] === ")") shown += ")";
    let audience = aud.toLowerCase().replace(/^reach(?:es|ed|ing)$/, "reach");
    // "Follower base: 25M+", "view count: 5000" are the claims "25M+ followers", "5000 views".
    if (SINGULAR_AUDIENCE.has(audience) && audience !== "audience") audience += "s";
    // Before a verb its subject is not a describing word: "our network reaches 500M+ a month", "our
    // reels reach 5M+ a month" ("our network reach is 500M+" keeps it). A time frame still is:
    // "Daily reach 500M+" is not the approved "500M+ reach a month" (review, 2026-12-03).
    const subject = verbForm || (bareReach && qualWords.length > 0 && countedNoun(qualWords[qualWords.length - 1]));
    const describing = subject ? qualWords.filter((w) => FRAME_ADJ[w.toLowerCase()]) : [...before.words, ...qualWords];
    // A time frame between the label and its figure ("Views per day: 300M+"), when none follows it. "On Instagram" is where, as in "25M+ followers on Instagram".
    const when = frame || (/^\s{1,2}(?:on|across)\b/i.test(between) ? "" : between.replace(/[()]/g, " "));
    const canon = `${bare} ${describing.join(" ")} ${audience} ${when}`.replace(/\s+/g, " ").trim();
    const claim = { at: before.from, text: shown, canon };
    out.push(claim);
    if (first) replaced.push({ ...first, label: claim });
  }
  // A number-first claim read across a mark or a line break ("1,20,000. Views per reel") gave way to
  // the label before its number ("Followers: 1,20,000"). It goes only when the words after the mark
  // are read by another claim ("Views per reel: 2,00,000") or no figure that no claim reads follows on
  // that line: with such a figure, it is the only warning that line gets (review, 2026-12-03).
  // One whose words are joined by "and" / "&" / "," gives way only when those words start another
  // claim ("Monthly reach 1B+ and daily views 300M+"); otherwise it is the claim, and the label goes.
  const gone = new Set<FoundClaim>();
  if (replaced.length) {
    const loose = looseFigures(text, out);
    for (const r of replaced) {
      const inTail = out.some((c) => c !== r.claim && c !== r.label && c.at >= r.tailFrom && c.at < r.end);
      if (!r.crossed) {
        gone.add(inTail ? r.claim : r.label);
        continue;
      }
      const lineEnd = text.indexOf("\n", r.end);
      const next = firstAtOrAfter(loose, r.end);
      if (inTail || next === undefined || (lineEnd >= 0 && next >= lineEnd)) gone.add(r.claim);
    }
  }
  return out.filter((c) => !gone.has(c)).sort((a, b) => a.at - b.at);
}

/**
 * A figure that can be the size of an audience: with a unit or "+" ("5M+", "2 crore", "300+"), or
 * 4+ digits — never a year (1900 to 2099 written bare), a percentage, or digits inside a word.
 */
const FIGURE = new RegExp(`${CLAIM_SIZE}(?![A-Za-z\\d])`, "gi");
/** Where the figures are that no claim reads, in order. */
function looseFigures(text: string, claims: readonly FoundClaim[]): number[] {
  const out: number[] = [];
  for (const f of text.matchAll(FIGURE)) {
    const at = f.index ?? 0;
    if (at > 0 && /[A-Za-z\d_@#]/.test(text[at - 1])) continue;
    if (text[at + f[0].length] === "%") continue;
    const bare = f[0].trim().replace(/[.,]+$/, "");
    const digits = bare.replace(/\D/g, "").length;
    const unit = /[a-z]/i.test(bare);
    const plus = bare.includes("+");
    if (!unit && !plus && /^(?:19|20)\d\d$/.test(bare)) continue;
    if (!(unit || (plus && digits >= 3) || digits >= 4)) continue;
    if (!claims.some((c) => at >= c.at && at < c.at + c.text.length)) out.push(at);
  }
  return out;
}
/** The first of the sorted `list` at or after `at`. */
function firstAtOrAfter(list: readonly number[], at: number): number | undefined {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return list[lo];
}

/** Audience / performance claims in a text: a size and what it counts (with its time frame). */
export function claimsIn(textIn: string): string[] {
  return findClaims(textIn).map((c) => c.text);
}

const FRAME_ADJ: Record<string, string> = { daily: "day", everyday: "day", nightly: "day", overnight: "night", weekly: "week", monthly: "month", yearly: "year", hourly: "hour", annually: "year", annual: "year" };
const NUMBER_WORD: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
  fifteen: "15", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", ninety: "90", half: "0.5", few: "few", couple: "few", several: "few",
};
const UNIT_OF: Record<string, string> = {
  sec: "second", secs: "second", second: "second", seconds: "second", min: "minute", mins: "minute", minute: "minute", minutes: "minute",
  hr: "hour", hrs: "hour", hour: "hour", hours: "hour", h: "hour", day: "day", days: "day", d: "day", week: "week", weeks: "week", wk: "week", wks: "week", w: "week",
  month: "month", months: "month", mo: "month", mos: "month", mth: "month", mths: "month", year: "year", years: "year", yr: "year", yrs: "year", y: "year", annum: "year",
  fortnight: "fortnight", fortnights: "fortnight", quarter: "quarter", quarters: "quarter", decade: "decade", decades: "decade",
  weekday: "day", weekdays: "day", weekend: "week", weekends: "week",
};
const PER_ABBR: Record<string, string> = { d: "day", w: "week", m: "month", a: "year" };
/** Words a time frame starts with, before its number or unit ("in just the last 30 days"). */
const FRAME_LEAD = new Set(["per", "every", "each", "a", "an", "one", "in", "within", "over", "under", "during", "just", "only", "about", "around", "nearly", "almost", "roughly", "less", "more", "than", "the", "last", "past", "first", "next", "this"]);
const singularOf = (w: string): string => (w.endsWith("ies") ? `${w.slice(0, -3)}y` : /(?:ch|sh|x)es$/.test(w) ? w.slice(0, -2) : w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
/**
 * One spelling per time frame: "in an hour", "per hr", "/hour", "hourly" → "a hour"; "every 2
 * hours", "in 2 hours" → "2 hour"; "every Sunday" → "a week"; "per post", "/post" → "per post".
 */
function frameKey(raw: string): string {
  const t = raw.trim().toLowerCase().replace(/\s+/g, " ");
  const abbr = /^p\. ?([dwma])\.$/.exec(t);
  if (abbr) return `a ${PER_ABBR[abbr[1]]}`;
  if (FRAME_ADJ[t]) return `a ${FRAME_ADJ[t]}`;
  const words = t
    .replace(/^\/ ?/, "per ")
    .replace(/(\d)(hrs?|h|mins?|days?|d|wks?|w|mos?|yrs?|y)\b/g, "$1 $2")
    .split(" ")
    .filter(Boolean);
  let i = 0;
  while (i < words.length - 1 && FRAME_LEAD.has(words[i])) i++;
  let qty = "";
  if ((/^\d+$/.test(words[i]) || NUMBER_WORD[words[i]]) && i < words.length - 1) {
    qty = NUMBER_WORD[words[i]] ?? words[i];
    i++;
    // "a couple of hours", "half an hour"
    while (i < words.length - 1 && (words[i] === "of" || words[i] === "a" || words[i] === "an")) i++;
  }
  const word = words[i] ?? "";
  // "within hours": a plural unit with no count is a few of them.
  if (!qty && words.length > 1 && /s$/.test(word) && UNIT_OF[word] && !["per", "every", "each"].includes(words[0])) qty = "few";
  const day = /^(?:mon|tues|wednes|thurs|fri|satur|sun)days?$/.test(word);
  const unit = day ? "week" : UNIT_OF[word];
  if (unit) return qty && qty !== "1" ? `${qty} ${unit}` : `a ${unit}`;
  return `per ${qty ? `${qty} ` : ""}${singularOf(word)}`;
}
/**
 * One spelling per claim, on both sides of a comparison: the size, the describing words, what it
 * counts, then the time frame. "300M+ daily views", "300M+ views per day" and "300M+ views a day"
 * are the same claim; "300M+ views an hour" is not.
 */
function claimKey(textIn: string): string {
  return normalise(textIn).replace(CLAIM, (_all: string, size: string, quals: string, audience: string, frame: string | undefined) => {
    let when = frame ? frameKey(frame) : "";
    const keep: string[] = [];
    // "Instagram & Facebook", "Instagram and Facebook", "Instagram/Facebook", "Instagram, Facebook": the same words.
    for (const w of quals.replace(/[,&/+]/g, " ").trim().split(/\s+/).filter((x) => x && x !== "and" && x !== "or")) {
      if (FRAME_ADJ[w]) {
        if (!when) when = `a ${FRAME_ADJ[w]}`;
      } else keep.push(w);
    }
    return [size.replace(/\s+/g, ""), ...keep, audience, when].filter(Boolean).join(" ");
  });
}

const isDigitOrSep = (c: number) => (c >= 48 && c <= 57) || c === 44 || c === 46; // 0-9 , .
const isAlnumLower = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
/**
 * `claim` appears in `approved` as a whole claim: not the tail of a bigger number before it
 * ("50 million" inside "250 million", "5 million" inside "2.5 million") and not the start of a
 * longer word after it.
 */
function claimIn(approved: string, claim: string): boolean {
  if (!claim) return false;
  for (let from = 0; ; ) {
    const i = approved.indexOf(claim, from);
    if (i < 0) return false;
    const end = i + claim.length;
    if ((i === 0 || !isDigitOrSep(approved.charCodeAt(i - 1))) && (end >= approved.length || !isAlnumLower(approved.charCodeAt(end)))) return true;
    from = i + 1;
  }
}

/**
 * Rule 10: a claim is fine when it is (part of) a claim an admin approved in Settings.
 * ⚠️ Matched at number and word boundaries: a plain substring test passed "50 million followers"
 * because "250 million followers" was approved (review, 2026-12-02).
 */
export function unapprovedClaims(textIn: string, approved: readonly string[]): string[] {
  // An approved claim may be written either way round ("Followers: 25M+" as well as "25M+ followers").
  const ok = approved.flatMap((a) => [a, ...findClaims(a).map((c) => c.canon)]).map(claimKey).filter(Boolean);
  return findClaims(textIn)
    .filter((c) => !ok.some((a) => claimIn(a, claimKey(c.canon))))
    .map((c) => c.text);
}

const PLACEHOLDERS = [
  /\{[^{}\n]{1,60}\}/, //                             any {…}: {brand_name}, {{name}}, {brand-name}
  /\[[A-Za-z][A-Za-z0-9 _'’./-]{1,40}\]/, //        [Brand name], [Recipient's Name], [brand name/handle]
  /<[A-Za-z][A-Za-z0-9 _'’./-]{1,40}>/, //          <brand name>, <first-name>
];

/** The first unfilled placeholder in a text (rule 9), or null. */
export function unresolvedPlaceholder(textIn: string): string | null {
  for (const re of PLACEHOLDERS) {
    const m = textIn.match(re);
    if (m) return m[0];
  }
  return null;
}

const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
/** Whole-word containment of a lowercase needle in a lowercase text (no regex built from data). */
export function containsWord(hayLower: string, needleLower: string): boolean {
  let from = 0;
  for (;;) {
    const i = hayLower.indexOf(needleLower, from);
    if (i < 0) return false;
    const end = i + needleLower.length;
    const before = i === 0 || !isWord(hayLower.charCodeAt(i - 1));
    const after = end >= hayLower.length || !isWord(hayLower.charCodeAt(end));
    if (before && after) return true;
    from = i + 1;
  }
}

const isAnyWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
/**
 * Is a party's name used in the text? A whole word, ignoring case; a two-letter name ("LG", "Mi")
 * only as written, so "go" in a sentence is not the brand "Go". One letter is never checked.
 */
function nameIn(text: string, lower: string, name: string): boolean {
  if (name.length >= 3) return containsWord(lower, name.toLowerCase());
  if (name.length < 2) return false;
  for (let from = 0; ; ) {
    const i = text.indexOf(name, from);
    if (i < 0) return false;
    const end = i + name.length;
    if ((i === 0 || !isAnyWord(text.charCodeAt(i - 1))) && (end >= text.length || !isAnyWord(text.charCodeAt(end)))) return true;
    from = i + 1;
  }
}

/** Greeting words. Drawn-out and short spellings ("Hiii", "Heyy", "Helloo", "Hlo") are matched by shape in isGreeting. */
const GREETING_WORDS = new Set(["pranam", "pranaam", "pranaams", "adaab", "dear", "dearest", "namaste", "namaskar", "namaskaram", "vanakkam", "greetings", "hola", "howdy", "hiya", "salaam", "salam", "respected"]);
const isGreeting = (w: string): boolean =>
  GREETING_WORDS.has(w) || /^h+i+$/.test(w) || /^h+e+y+a?$/.test(w) || /^h+e+l+o+w?$/.test(w) || /^h+a+l+o+$/.test(w) || /^hl+[ow]+$/.test(w) || /^y+o+$/.test(w);
/** Greetings of two or three words ("Good morning" and "Happy <day>" are read on their own). */
const GREETING_PHRASES = new Set(["merry christmas", "merry xmas", "season's greetings", "seasons greetings", "jai jinendra", "hare krishna", "kem cho", "warm wishes", "warm greetings", "warmest greetings", "ram ram", "radhe radhe", "jai hind", "eid mubarak", "salaam alaikum", "salam alaikum", "assalamu alaikum", "assalam alaikum", "sat sri akal", "jai shri krishna", "jai shree krishna", "jai shri ram", "jai shree ram", "jai mata di"]);
/** The marks that end a greeting or a name ("Hi,", "Rahul!"). */
const SAL_MARK = /[,!.:;?]/;
/** Said before a greeting and skipped: "Oh hi Rahul!", "Ok Rahul, …". */
const LEAD_FILLERS = new Set(["oh", "ohh", "ok", "okay", "ah"]);
/**
 * "Happy <occasion>" is a greeting ("Happy Diwali", "Happy Monday", "Happy New Year"). ⚠️ Only an
 * occasion: "Happy to help Rahul's team" is not a greeting, and "Happy ji," greets a contact called
 * Happy (review, 2026-12-02). The list is for occasions written without a capital and for the ones
 * that are a person's name too; an occasion it doesn't have is still read (see happyLength).
 */
const OCCASIONS = new Set([
  "diwali", "deepavali", "holi", "eid", "navratri", "dussehra", "dasara", "durga", "pongal", "onam", "lohri", "baisakhi", "vaisakhi", "bihu", "ugadi",
  "rakhi", "raksha", "janmashtami", "ganesh", "ganpati", "christmas", "xmas", "easter", "new", "birthday", "bday", "b'day", "anniversary", "belated",
  "weekend", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "independence", "republic", "friendship", "teachers",
  "teacher's", "mothers", "mother's", "fathers", "father's", "womens", "women's", "valentines", "valentine's", "holidays", "holiday", "festive",
  "dhanteras", "chhath", "makar", "sankranti", "gurpurab", "ramadan", "ramzan", "hanukkah", "thanksgiving", "karwa", "karva", "teej", "shivratri",
  "mahashivratri", "basant", "vasant",
  "deepawali", "dipawali", "diwaali", "divali", "navaratri", "navratra", "dusshera", "dussera", "dashain", "vijayadashami", "vijayadasami", "rakshabandhan",
  "bakrid", "gudi", "ganeshotsav", "halloween", "muharram", "vishu", "ramazan", "shivaratri", "mahashivaratri", "sankranthi", "uttarayan", "janmastami",
  "gurupurab", "gurpurb", "chanukah", "nowruz", "bhogi", "teacher", "mother", "father", "women", "valentine", "children", "childrens",
]);
/** "Eid-ul-Fitr" → "eid", "Children's" → "children": an occasion's word as the lists have it. */
const occasionKey = (w: string | undefined): string => (w ?? "").split("-")[0].replace(/'s$|s'$/, "");
/** Words an occasion's name ends with: "Ram Navami", "Children's Day", "Guru Nanak Jayanti", "Bhai Dooj", "Gudi Padwa". */
const OCCASION_TAILS = new Set([
  "day", "eve", "week", "weekend", "month", "year", "season", "navami", "purnima", "poornima", "jayanti", "chaturthi", "ashtami", "dashami", "dasami", "ekadashi",
  "tritiya", "panchami", "saptami", "amavasya", "dooj", "duj", "beej", "phonta", "tika", "padwa", "padva", "bandhan", "chauth", "puja", "pooja", "pujo",
  "sankranti", "sankranthi", "utsav", "mahotsav", "parv", "parva", "parab", "diwas", "divas", "mubarak", "festival", "anniversary", "birthday", "bday", "holidays", "holiday",
  // Common spellings: an ending the list lacks fell through to the contact check ("Happy Ram Navmi!" greeted Ram; review, 2026-12-03).
  "navmi", "navmee", "jayanthi", "jayanthy", "jayenti", "pujan", "poojan", "purab", "purb", "panchmi", "ashtmi", "astami", "chaturti", "chathurthi",
  "chavithi", "chaviti", "ekadasi",
]);
/**
 * Two-word festivals whose second word is a person's name too ("Durga Puja", "Christmas Eve"): the
 * second word is part of the occasion. ⚠️ Only fixed phrases: "Happy Navratri Utsav!", "Happy Ganesh
 * Jayanti!" and "Happy Rakhi Purnima!" may greet a contact called Utsav, Jayanti or Purnima, and stay
 * read that way (review, 2026-12-03).
 */
const OCCASION_PAIRS: Record<string, ReadonlySet<string>> = {
  durga: new Set(["puja", "pooja", "pujo", "ashtami", "navami"]), chhath: new Set(["puja", "pooja"]), ganesh: new Set(["chaturthi", "puja", "pooja"]),
  ganpati: new Set(["puja", "pooja"]), eid: new Set(["mubarak"]), christmas: new Set(["eve", "day"]),
  women: new Set(["day"]), children: new Set(["day"]), mother: new Set(["day"]), father: new Set(["day"]), teacher: new Set(["day"]), valentine: new Set(["day"]),
};
/** After "Happy" these start a sentence, never an occasion: "Happy to help…", "Happy with…", "Happy we could…". */
const HAPPY_NOT_OCCASION = new Set([
  "to", "with", "for", "that", "about", "we", "i", "you", "if", "when", "as", "and", "or", "because", "the", "a", "an", "our", "your", "my", "this", "it", "is", "are", "was", "be",
  "so", "how", "working", "helping", "seeing", "hearing", "sharing", "connecting", "collaborating", "customers", "clients", "users", "news",
]);
/**
 * Thanks and congratulations used as a greeting ("Thanks Rahul!", "Thank you, Rahul!", "Congrats
 * Rahul!", "Well done Rahul"): the name must come right after, so "Thanks to Rahul's team" greets nobody.
 */
function openerLength(w: string[]): number {
  if (w[0] === "thank" && (w[1] === "you" || w[1] === "u")) return 2;
  if (/^(?:well done|great job|good job|great work|nice work)$/.test(`${w[0]} ${w[1]}`)) return 2;
  return w[0] && /^(?:thanks|thanx|thx|thanku|thankyou|congrats|congratulations|welcome|cheers|kudos)$/.test(w[0]) ? 1 : 0;
}
/** After a name, one of these may come before the greeting carries on ("Rahul ji kaise hain"). */
const NAME_SUFFIX = new Set([
  "ji", "jee", "bhai", "bhaiya", "bhaisaab", "saab", "sahab", "sahib", "madam", "maam", "ma'am", "da", "di", "didi", "bro", "bhaiyya", "bhaijaan", "paaji", "saheb", "sirji",
  // "Priya mam", "Rahul garu", "Rahul dada" (review, 2026-12-04). Not "anna": it is a given name too.
  "mam", "garu", "akka", "dada", "uncle", "aunty", "auntie", "bhabhi", "saar",
]);
/** "ji's", "sir's": the ji / sir after a name, with a possessive ("Priya ji's team"; review, 2026-12-04). */
const suffixPossessive = (core: string): boolean => core.endsWith("'s") && (NAME_SUFFIX.has(core.slice(0, -2)) || HONORIFICS.has(core.slice(0, -2)));
/** Words inside a name, between its capitalised words: "Zia ul Haq", "Rahul de Souza" (review, 2026-12-04). */
const NAME_PARTICLES = new Set(["ul", "ur", "al", "el", "de", "del", "della", "di", "da", "dos", "das", "du", "van", "von", "der", "den", "bin", "ibn", "binti"]);
/** Is toks[k] a particle inside a name: after a word of it and before a capitalised one ("Zia ul Haq")? */
const particleAt = (toks: WordTok[], k: number): boolean => NAME_PARTICLES.has(toks[k].core) && k > 0 && Boolean(toks[k - 1].core) && !SAL_MARK.test(toks[k - 1].tail) && Boolean(toks[k + 1]?.cap);
/** Words that carry a greeting on after a name: "Hi, Rahul hope you're well", "Rahul ji kaise hain". */
const GREETING_GOES_ON = new Set(["hope", "hoping", "how", "kaise", "kaisa", "kaisi", "aap", "good", "thanks", "thank", "congrats", "congratulations", "greetings", "trust", "wishing", "namaste", "namaskar", "hi", "hello", "hey"]);
/**
 * How many words a "Happy <occasion>" greeting takes at the start of a line (0 = it is not one).
 * `people`: the words of the party's contacts' names, lowercase.
 * ⚠️ No list holds every festival, and reading an unlisted one as no greeting let "Happy Deepawali
 * Rahul ji!" greet a contact unseen (review, 2026-12-03). So, in this order:
 *  - "Happy," / "Happy to help…" / "Happy with…": not a greeting;
 *  - a listed occasion, or one led by a number ("Happy Diwali", "Happy Eid-ul-Fitr", "Happy 2027");
 *  - an occasion named by how it ends, whatever its first word ("Happy Ram Navami", "Happy
 *    Children's Day", "Happy Guru Nanak Jayanti": "Ram" and "Guru" are people's names too);
 *  - "Happy ji," / "Happy bhai," / "Happy sir,": a contact called Happy, not a greeting;
 *  - a contact's name right after it: "Happy Singh," is that contact (not a greeting), and in
 *    "Happy Rahul!" the greeting is "Happy" and Rahul the name;
 *  - any other word written with a capital is an occasion ("Happy Deepawali", "Happy Gudi Padwa"),
 *    unless a contact is called Happy: then it is read as their name.
 */
function happyLength(toks: WordTok[], people: ReadonlySet<string>): number {
  const w = toks.map((t) => t.core);
  if (w[0] !== "happy" || !w[1] || SAL_MARK.test(toks[0].tail) || HAPPY_NOT_OCCASION.has(w[1])) return 0;
  /** The occasion's name runs on past word k: another word follows and no mark ends it. */
  const runsOn = (k: number): boolean => Boolean(w[k + 1]) && !SAL_MARK.test(toks[k].tail);
  if (OCCASIONS.has(w[1]) || OCCASIONS.has(occasionKey(w[1])) || /^\d/.test(w[1]))
    return (w[1] === "new" && w[2] === "year") || (w[1] === "belated" && w[2]) || (runsOn(1) && OCCASION_PAIRS[occasionKey(w[1])]?.has(w[2])) ? 3 : 2;
  /** Word k ends an occasion's name ("Navami", "Day") or is a listed occasion itself ("Krishna Janmashtami"). */
  const ends = (k: number): boolean => OCCASION_TAILS.has(occasionKey(w[k])) || OCCASIONS.has(occasionKey(w[k])) || OCCASIONS.has(w[k] ?? "");
  if (runsOn(1) && ends(2)) return 3;
  if (runsOn(1) && runsOn(2) && ends(3)) return 4;
  if (runsOn(1) && runsOn(2) && runsOn(3) && ends(4)) return 5; // "Happy Guru Gobind Singh Jayanti!"
  if (NAME_SUFFIX.has(w[1]) || HONORIFICS.has(w[1])) return 0;
  // ⚠️ Never "a contact's name and any word with a capital is an occasion": it let "Happy Puja Mam!"
  // and "Happy Rahul Garu!" greet a contact unseen (review, 2026-12-03). The spellings are listed instead.
  if (people.has(w[1])) return people.has("happy") ? 0 : 1;
  return toks[1].cap && !people.has("happy") ? 2 : 0;
}
/** How many words the greeting at the start of a line takes (0 = none). `people`: see happyLength. */
function greetingLength(toks: WordTok[], people: ReadonlySet<string>): number {
  const w = toks.map((t) => t.core);
  if (w[0] && isGreeting(w[0])) return 1;
  if (w[0] === "good" && /^(?:morning|afternoon|evening|day|night)$/.test(w[1] ?? "")) return 2;
  if (w[0] === "very" && w[1] === "good" && /^(?:morning|afternoon|evening|day|night)$/.test(w[2] ?? "")) return 3;
  const happy = happyLength(toks, people);
  if (happy) return happy;
  if (GREETING_PHRASES.has(`${w[0]} ${w[1]} ${w[2]}`)) return 3;
  if (GREETING_PHRASES.has(`${w[0]} ${w[1]}`)) return 2;
  return 0;
}
/**
 * Words that open a self-introduction, not a greeting: "Hi, this is Kapil", "Hi! I'm Kapil", "Hi my
 * name is Kapil", "Hello from Kapil and Priya at Digital Sukoon" (review, 2026-12-04).
 */
const SELF_INTRO = new Set(["this", "i", "i'm", "im", "it's", "its", "myself", "me", "my", "we", "we're", "our", "from"]);
/** After a greeting these start the sentence when a word without a capital follows: "Hope you're well", "Trust you're well". */
const SENTENCE_OPENERS = new Set(["hope", "hoping", "trust", "wishing"]);
/** When a contact is called Hope, "Hope" starts the sentence only before one of these: "Hope you're well", "Hope to see you". */
const OPENER_GOES_ON = new Set(["you", "you're", "youre", "your", "u", "ur", "ya", "all", "everyone", "everything", "this", "that", "the", "we", "it", "it's", "its", "things", "to", "so", "our", "they", "he", "she"]);
/** When a contact is called Happy, "Happy" starts the sentence only before one of these: "Happy to help", "Happy with the results". */
const HAPPY_PREDICATE = new Set(["to", "with", "that", "about", "working", "helping", "seeing", "hearing", "sharing", "connecting", "collaborating"]);
/**
 * Does the sentence start at toks[k], so that it is no name: "Happy to help…", "Hope you're well",
 * "Hope Priya is well" ("Hi Drools Team & Happy to help with your launch" beside a contact called
 * Happy Singh greets nobody by name; review, 2026-12-04). Not when a mark sets the word off ("Hi
 * Hope,"), a ji / bhai, a title, an initial or "and" follows it ("Hope ji", "Hope sir,", "Hope and
 * Priya"), nor before a capitalised word when a contact is called Hope ("Hi Hope Dsouza,"). `people`:
 * see happyLength.
 */
function startsSentence(toks: WordTok[], k: number, people: ReadonlySet<string>): boolean {
  const t = toks[k];
  const next = toks[k + 1];
  if (!t || SAL_MARK.test(t.tail) || !next?.core || NAME_SUFFIX.has(next.core) || HONORIFICS.has(next.core) || isInitials(next.core) || next.core === "and" || next.core === "or") return false;
  // A contact called Happy or Hope: only a sentence that can't be a name starts it ("Hi Happy how are
  // you?", "Thanks Happy for the collab!" and "Hi Priya and Hope how are you both?" greet them; review, 2026-12-04).
  if (t.core === "happy") return (people.has("happy") ? HAPPY_PREDICATE : HAPPY_NOT_OCCASION).has(next.core);
  return SENTENCE_OPENERS.has(t.core) && (!people.has(t.core) || (!next.cap && OPENER_GOES_ON.has(next.core)));
}
/**
 * The names that end the sentence a sentence opener at toks[k] starts: "Hi hope you're well Priya!"
 * and "Hope you're well Priya and Neha!" greet them, while "Hi hope you and Priya are well" only
 * mentions Priya (review, 2026-12-04). Words written with a capital (or a contact's word, a ji / bhai
 * after them, a title before them), ended by a mark, a dash or an emoji, or the end of the line,
 * within the four words a greeting reads; "and" / "&" may join more names (see joinedNames). After
 * "Happy to help…" a name right after the words is who is helped, so only a comma's count ("Happy to
 * help, Priya!"). `comma`: where a comma ends the sentence first, within those words ("Hope you're
 * well, Priya!"): the names set off after it are read as after any comma; -1 when there is none.
 */
function vocativeAfter(toks: WordTok[], k: number, people: ReadonlySet<string>): { names: string[]; comma: number; titled: boolean } {
  const none = { names: [], comma: -1, titled: false };
  const object = toks[k].core === "happy";
  let run: string[] = [];
  let titled = false;
  // The run started with a capital ("Priya", not a contact's word typed in lowercase).
  let runCap = false;
  // The run is what a word before it acts on ("Hoping to work with Priya!", "Hope you met Priya!"):
  // a mention, as after "Happy to help…" (review, 2026-12-04).
  let objectRun = false;
  // A festival is no name: "Hope you enjoyed Durga Puja!" beside a contact called Durga (review, 2026-12-04).
  const noName = () => {
    if (object || objectRun || !run.length) return true;
    const rest = withoutOccasion(run, people);
    return !rest.length || occasionRun(rest, people);
  };
  // "Hope you enjoyed Diwali Rahul!" and "…Durga Puja Rahul!" read Rahul: a festival in front is no part of the name.
  const found = (more: string[] = []) => (noName() ? none : { names: [nameKey(withoutOccasion(run, people)), ...more], comma: -1, titled });
  /** A mark at toks[j] ends the sentence's name. "Hope you're well Priya, Neha!": the names set off after its comma are greeted too. */
  const endsAt = (j: number) => {
    if (noName()) return toks[j].tail.startsWith(",") ? { names: [], comma: j, titled: false } : none;
    if (!toks[j].tail.startsWith(",")) return found();
    const more = joinedNames(toks, j, people);
    titled ||= more.titled;
    return found(more.names);
  };
  // A name starts within the four words, and the words of a wish in them besides ("Wishing you a Happy
  // Diwali Priya!"). Past them only a comma still counts: "Hope you are doing well, Priya!" (review, 2026-12-04).
  let lim = k + 4;
  for (let j = k + 1; j < toks.length; j++) {
    const t = toks[j];
    const join = t.core === "and" || (!t.core && /[&+]/.test(t.tail));
    if (join && run.length) {
      // "…well Priya and Neha!": the names joined to it must end the sentence too. "…well Priya and
      // hope to connect soon": the sentence goes on without a new subject, so Priya ends it; not
      // "Hope Priya and her team are well" (review, 2026-12-04).
      const more = joinedNames(toks, j, people);
      if (more.names.length) return found(more.names);
      const nx = toks[j + 1];
      return runCap && nx?.core && !nx.cap && !people.has(nx.core) && !GROUP_WORDS.has(nx.core) && !SUBJECT_STARTS.has(nx.core) && !HONORIFICS.has(nx.core) && !isInitials(nx.core) ? found() : none;
    }
    if (!t.core) return found();
    // A wish is no name: "Hope you had a Happy Diwali, Priya!" greets Priya, never a contact called
    // Happy, and "Wishing you a Happy Diwali!" greets nobody (review, 2026-12-04).
    const wish = run.length || j > lim ? 0 : greetingLength(toks.slice(j), people);
    if (wish) {
      j += wish - 1;
      lim += wish;
      if (SAL_MARK.test(toks[j].tail)) return toks[j].tail.startsWith(",") ? { names: [], comma: j, titled: false } : none;
      continue;
    }
    // A title before the name ("…well Dr. Priya!"): skipped, its period too. After it ("…well Priya
    // sir!", "…well Priya ma'am"), it ends the name.
    if (HONORIFICS.has(t.core) && (run.length || (j <= lim && !/[,!:;?]/.test(t.tail)))) {
      titled = true;
      // A mark after it ends the name, as any mark does: "Hope you met Rahul sir, Priya!" greets
      // Priya, and "…well Priya sir, Neha!" Neha too (review, 2026-12-04).
      if (run.length && SAL_MARK.test(t.tail)) return endsAt(j);
      // "Hope you're doing well Mr. Sharma": the name may follow a title in the fourth word.
      if (!run.length) lim++;
      continue;
    }
    const nameWord = t.cap || (people.has(t.core) && !WORD_NAMES.has(t.core)) || (run.length > 0 && (NAME_SUFFIX.has(t.core) || t.core === "dear"));
    if (nameWord && (run.length || j <= lim)) {
      // A name is three words at most.
      if (nameLength([...run, t.core]) > 3) return none;
      if (!run.length) {
        runCap = t.cap;
        let b = j - 1;
        while (b > k && HONORIFICS.has(toks[b].core)) b--;
        objectRun = b > k && OBJECT_BEFORE.has(toks[b].core) && !SAL_MARK.test(toks[b].tail);
      }
      run.push(t.core);
    } else {
      // "Hi hope you're well Rahul we loved your reel": a new sentence after the name ends it there.
      if (run.length && runCap && NEW_CLAUSE.has(t.core)) return found();
      run = [];
      titled = false;
      objectRun = false;
    }
    if (SAL_MARK.test(t.tail) && !(isInitials(t.core) && /^\.+$/.test(t.tail))) return endsAt(j);
  }
  return found();
}
/** Is a run of words a festival's name ("Durga Puja", "Raksha Bandhan", "Diwali")? A contact's single word is their name ("Hope you're well Durga!"). */
function occasionRun(run: readonly string[], people: ReadonlySet<string>): boolean {
  const last = occasionKey(run[run.length - 1]);
  if (run.length === 1) return (OCCASIONS.has(run[0]) || OCCASIONS.has(last)) && !people.has(run[0]);
  return Boolean(OCCASION_PAIRS[occasionKey(run[0])]?.has(run[1])) || OCCASION_TAILS.has(last) || OCCASIONS.has(last);
}
/**
 * A run without the festival in front of the name: "diwali rahul", "durga puja rahul" and "ram navami
 * rahul ji" are the name (review, 2026-12-04); empty when the run is only a festival ("durga puja").
 * A contact's word stays ("Hope you're well Durga!" beside a contact called Durga), and the last word
 * is left for occasionRun to judge ("diwali" alone is the festival).
 */
function withoutOccasion(run: readonly string[], people: ReadonlySet<string>): string[] {
  let i = 0;
  for (;;) {
    // A festival of two words: "Durga Puja", "Ram Navami", "Children's Day".
    if (i + 1 < run.length && (OCCASION_PAIRS[occasionKey(run[i])]?.has(run[i + 1]) || OCCASION_TAILS.has(occasionKey(run[i + 1])))) {
      i += 2;
      continue;
    }
    if (i < run.length - 1 && (OCCASIONS.has(run[i]) || OCCASIONS.has(occasionKey(run[i]))) && !people.has(run[i])) {
      i++;
      continue;
    }
    return run.slice(i);
  }
}
/** A name right after these is what they act on, not who is greeted: "Hoping to work with Priya!", "Hope you met Mr. Sharma!". */
const OBJECT_BEFORE = new Set([
  "with", "to", "for", "about", "from", "at", "by", "of", "meet", "met", "meeting", "remember", "see", "saw", "seen", "know", "knew", "tell", "told",
  "ask", "asked", "thank", "thanked", "join", "joined", "include", "cc", "introduce", "introduced", "contact", "call", "called", "hear", "heard",
  "like", "liked", "love", "loved", "help", "helped", "visit", "visited", "invite", "invited", "welcome", "welcomed", "congratulate", "wish", "wished",
]);
/** After a name that ends the sentence, these start the next one: "Hi hope you're well Rahul we loved your reel". */
const NEW_CLAUSE = new Set(["we", "i", "i'm", "im", "i've", "ive", "i'd", "wanted", "just", "our", "please"]);
/**
 * Contacts' names that are everyday words: written without a capital in a sentence they are the word
 * ("Wishing you joy!" beside a contact called Joy; review, 2026-12-04).
 */
const WORD_NAMES = new Set([
  "joy", "sunny", "lucky", "rose", "happy", "hope", "faith", "grace", "may", "june", "april", "will", "mark", "sandy", "honey", "rocky", "lovely",
  "pinky", "sweety", "summer", "dawn", "pearl", "ruby", "amber", "jade", "iris", "lily", "daisy", "angel", "bliss", "star", "sky", "rain", "rich",
  "bill", "pat", "buddy", "sweet", "cherry", "ginger", "candy", "champ", "prince", "king", "rani", "raja", "asha", "kiran", "sagar", "deep", "noor",
]);
/** Words that start a new subject after "and": "Hope Priya and her team are well". */
const SUBJECT_STARTS = new Set(["her", "his", "their", "your", "our", "my", "the", "a", "an", "its", "this", "that", "these", "those", "both", "every", "each", "you", "i", "we", "they", "he", "she"]);
/** Words between thanks and the name: "Thanks so much Rahul!", "Thank you very much, Rahul", "Thanks again Rahul", "Welcome back Rahul!". */
const OPENER_FILLERS = [["so", "much"], ["so", "very", "much"], ["very", "much"], ["a", "lot"], ["a", "ton"], ["again"], ["once", "again"], ["back"], ["aboard"], ["onboard"]];
/** How many filler words follow the thanks that ends at toks[at - 1] (0 when a mark ends it: "Thanks! Again…"). */
function fillerLength(toks: WordTok[], at: number): number {
  if (!toks[at - 1] || SAL_MARK.test(toks[at - 1].tail)) return 0;
  for (const f of OPENER_FILLERS) {
    if (f.every((w, j) => toks[at + j]?.core === w && (j === f.length - 1 || !SAL_MARK.test(toks[at + j].tail)))) return f.length;
  }
  return 0;
}

interface WordTok {
  /** The word, lowercase, without the marks around it ("singh" for "Singh,"). "" for a dash or an emoji. */
  core: string;
  /** The marks right after it ("," for "Singh,"). */
  tail: string;
  /** Written with a capital ("Priya"). */
  cap: boolean;
}
/** The words of a line, each without the marks around it. Dashes and ellipses are words of their own. */
function wordToks(line: string): WordTok[] {
  return line
    .slice(0, 300)
    // A phone's curly apostrophe is the same word ("I’m" is "I'm").
    .replace(/[‘’]/g, "'")
    // A title or an initial written onto the name is a word of its own: "Dr.Priya" is "Dr. Priya",
    // "A.Sharma" is "A. Sharma", "R.K.Singh" is "R.K. Singh" (review, 2026-12-04). Titles in a row
    // too ("Dr.Mrs.Priya", "Prof.Dr.Sharma"): the word before is checked, not consumed.
    .replace(/(\p{L}{2,8})\.(?=\p{Lu})/gu, (m, w: string, at: number, all: string) => (HONORIFICS.has(w.toLowerCase()) && !/[\p{L}\p{N}]/u.test(all[at - 1] ?? "") ? `${w}. ` : m))
    .replace(/(\p{Lu})\.(?=\p{Lu}\p{L})/gu, "$1. ")
    // "&" and "+" are words of their own, written onto the names or not: "Mr.&Mrs. Sharma" is "Mr. &
    // Mrs. Sharma", "Rahul&Priya" is "Rahul & Priya" (review, 2026-12-04).
    .replace(/[—–…&+]/g, " $& ")
    .replace(/([,!;:?])(?=[^\s\d])/g, "$1 ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 16)
    .map((w) => {
      const lw = w.toLowerCase();
      const tail = /[^\p{L}\p{N}]*$/u.exec(lw)?.[0] ?? "";
      // An @handle is written like a name ("Hi Team @droolsindia & Priya …"; review, 2026-12-04).
      return { core: lw.slice(0, lw.length - tail.length).replace(/^[^\p{L}\p{N}]+/u, ""), tail, cap: w.startsWith("@") || /^\p{Lu}/u.test(w.replace(/^[^\p{L}\p{N}]+/u, "")) };
    });
}
/** "r", "r.k", "j.p": initials, which a period does not end. */
const isInitials = (core: string): boolean => /^[a-z](?:\.[a-z]){0,3}$/.test(core);
/**
 * How long a name is, in words: initials together count as one ("R. K. Singh" is two), and a ji /
 * bhai after a name not at all ("Rahul Kumar Sharma ji" is three). A greeting reads a name of this
 * length whole however many words it is written in (review, 2026-12-04).
 */
function nameLength(words: readonly string[]): number {
  let n = 0;
  for (let j = 0; j < words.length; j++) {
    if (j > 0 && (NAME_SUFFIX.has(words[j]) || (j < words.length - 1 && NAME_PARTICLES.has(words[j])) || (isInitials(words[j]) && isInitials(words[j - 1])))) continue;
    n++;
  }
  return n;
}
/** A name's words as compared: initials joined ("R. K. Singh" and "R.K. Singh" are both "rk singh"). */
function nameKey(words: readonly string[]): string {
  const out: string[] = [];
  let initials = "";
  for (const w of words) {
    if (isInitials(w)) {
      initials += w.replace(/\./g, "");
      continue;
    }
    if (initials) out.push(initials);
    initials = "";
    out.push(w);
  }
  if (initials) out.push(initials);
  return out.join(" ");
}

/** One name an opening greets, as compared with a contact's name. */
interface Greeted {
  text: string;
  /** The name came from a phrase set off on its own ("Rahul, …", "Hi, Rahul!", "Thanks Rahul!"): it must OPEN it ("As Rahul mentioned," greets nobody). */
  atStart: boolean;
}
/** Who an opening greets: every name in it ("Hi Rahul & Priya," greets both), and whether a title came with them. */
interface Salutation {
  groups: Greeted[];
  titled: boolean;
}
/**
 * Is a set-off name written after toks[k] ("Dear Shree. Rahul Sharma,")? One to three capitalised
 * words (titles before them skipped; initials, and a ji / bhai after them, allowed), ended by a mark,
 * a dash or an emoji, the end of the line, or "and" followed by another such name. Not a sentence:
 * "Hi Shree. Rahul suggested we write", "Hi Shree. Rahul and I loved your reel". The recursion only
 * follows each "and" forward over a line of at most 16 words.
 */
function setOffNameAfter(toks: WordTok[], k: number): boolean {
  let n = 0;
  for (let j = k + 1; j < toks.length; j++) {
    const t = toks[j];
    if (!t.core) return n > 0;
    if (t.core === "and") return n > 0 && setOffNameAfter(toks, j);
    if (n === 0 && HONORIFICS.has(t.core)) continue;
    const suffix = n > 0 && NAME_SUFFIX.has(t.core);
    if (!t.cap && !suffix) return false;
    if (!suffix && ++n > 3) return false;
    if (SAL_MARK.test(t.tail) && !(isInitials(t.core) && /^\.+$/.test(t.tail))) return true;
  }
  return n > 0;
}
/**
 * "Hi Shree," / "Shree ji,": a title that is a given name too, with no name after it, is the name.
 * ⚠️ A full stop after it is a title's ("Dear Shree. Rahul Sharma," like "Dear Mr. Sharma,") when a
 * set-off name follows (see setOffNameAfter) and, if a contact is called Shree, that name starts with
 * a contact's word: read as the name, it hid the contact the line greets (review, 2026-12-03). "Hi
 * Shree. Hope you're well." and "Hi Shree. Rahul suggested we write." are Shree.
 */
const titleIsName = (toks: WordTok[], k: number, people: ReadonlySet<string>): boolean => {
  if (!SOFT_TITLES.has(toks[k].core)) return false;
  const next = toks[k + 1];
  const titlePeriod =
    /^\.+$/.test(toks[k].tail) && Boolean(next?.core) && !GREETING_GOES_ON.has(next.core) && setOffNameAfter(toks, k) && (people.has(next.core) || !people.has(toks[k].core));
  return (SAL_MARK.test(toks[k].tail) && !titlePeriod) || !next || !next.core || next.core === "and" || NAME_SUFFIX.has(next.core);
};

/**
 * The name written from toks[k] on, titles skipped: its words (at most three), where it stops, and
 * whether it is set off (by a mark, "&", "and", an emoji or the end of the line). `capsOnly`: every
 * word capitalised, as after a comma ("Hi Rahul, Priya," but not "Hi Rahul, hope you're well").
 * `sentenceEnds`: a name joined straight to the one a greeting word names ("Hi R. K. Singh and Priya
 * referred us."): a word without a capital ENDS it, when it starts with a capital itself.
 */
function nameAt(toks: WordTok[], k: number, capsOnly: boolean, people: ReadonlySet<string> = new Set(), sentenceEnds = false): { words: string[]; at: number; closed: boolean; titled: boolean } {
  const words: string[] = [];
  let titled = false;
  let firstCap = false;
  for (; k < toks.length; k++) {
    const t = toks[k];
    if (!t.core || t.core === "and") return { words, at: k, closed: true, titled };
    if (HONORIFICS.has(t.core) && !(words.length === 0 && titleIsName(toks, k, people))) {
      titled = true;
      // "Rahul sir, thanks Priya!": a mark after a title ends the name, as it does in salutationOf.
      if (words.length && /[,!:;?]/.test(t.tail)) return { words, at: k, closed: true, titled };
      continue;
    }
    // "Happy to help…", "Hope you're well": the sentence, not a name.
    if (!words.length && startsSentence(toks, k, people)) return { words: [], at: k, closed: false, titled };
    // A word without a capital after a name starts a sentence ("Rahul and Priya referred us.",
    // "Rahul & Priya sent us."), unless it is ji / bhai, an initial, "team" … or a contact's name.
    const sentence = words.length > 0 && !t.cap && !NAME_SUFFIX.has(t.core) && !suffixPossessive(t.core) && !isInitials(t.core) && !GROUP_WORDS.has(t.core) && !people.has(t.core) && !particleAt(toks, k);
    if (sentence && sentenceEnds && firstCap) return { words, at: k, closed: true, titled };
    // "Priya ji," after a comma: the ji / bhai after a name needs no capital. A name is three words at
    // most, counted as nameLength counts them ("Priya and R. K. Singh ji," reads R. K. Singh).
    if ((capsOnly && !t.cap && !(words.length && NAME_SUFFIX.has(t.core))) || nameLength([...words, t.core]) > 3 || sentence) return { words: [], at: k, closed: false, titled };
    if (!words.length) firstCap = t.cap;
    words.push(t.core);
    if (SAL_MARK.test(t.tail) && !(isInitials(t.core) && /^\.+$/.test(t.tail))) return { words, at: k, closed: true, titled };
  }
  return { words, at: k, closed: true, titled };
}

const DASH_TAIL = /[-–—]/;
/** Words after a name that keep it a greeting: "Rahul and team!", "Rahul and the whole team!". */
const GROUP_WORDS = new Set(["team", "all", "everyone", "everybody", "folks", "whole", "entire", "family", "crew", "gang", "co", "guys", "fam", "peeps", "squad", "people", "friends"]);
/**
 * The names joined to a greeted name from toks[from] on: by "&" / "and" ("Hi Rahul & Priya,", "Dear
 * Mr. Mehta and Ms. Shah,") or after a comma, written with a capital ("Hi Rahul, Priya,", "Hi
 * Rahul, Priya and Neha,"). A greeting word in front is skipped ("Hi Rahul, Hi Priya,") and a
 * second greeting is not a name ("Hi Drools Team, Happy Diwali!").
 * ⚠️ What follows a comma is usually the sentence. A name there joins the greeting only when it is
 * set off by a mark, an emoji or the end of the line — itself, or the last of the names joined to
 * it. "Hi Drools Team, Rahul and team asked us to DM you", "Hi team, Rahul and I spoke yesterday"
 * and "Hi Drools Team, Rahul — your brand manager — asked us to write" (a pair of dashes brackets
 * a description) greet nobody by name: read as greetings, they blocked ordinary messages (review,
 * 2026-12-03).
 * `straight`: the names follow a greeting word with no mark between ("Hi Rahul & Priya …"). A name
 * joined to them by "&" / "and" is then greeted up to the word that starts the sentence: "Hi R. K.
 * Singh and Priya referred us." and "Thanks Rahul & Priya for the collab!" greet Priya, as "Hi Rahul
 * and Priya referred us." always did (review, 2026-12-03).
 */
function joinedNames(toks: WordTok[], from: number, people: ReadonlySet<string>, straight = false): { names: string[]; titled: boolean } {
  const names: string[] = [];
  // Names after a comma whose own end doesn't settle it ("…, Rahul and …"): kept only if the names after them are set off.
  let pending: string[] = [];
  let afterComma = false;
  let titled = false;
  // The line is 16 words at most, so the chain ends by itself; the cap only bounds the result.
  for (let at = from; names.length + pending.length < 6 && at < toks.length; ) {
    const c = toks[at];
    const joined = (!c.core && /[&+]/.test(c.tail)) || c.core === "and";
    const comma = !joined && Boolean(c.core) && c.tail.startsWith(",");
    if (!joined && !comma) break;
    const rest = toks.slice(at + 1);
    const skip = greetingLength(rest, people) || openerLength(rest.map((t) => t.core));
    // A mark between the join and the name, on the join itself ("&, Priya …") or after a greeting
    // in front of the name ("& Happy Singh, Priya from your team …"), makes the name a comma's.
    if (!pending.length) afterComma = comma || (joined && SAL_MARK.test(c.tail.replace(/[&+]/g, ""))) || (skip > 0 && SAL_MARK.test(toks[at + skip].tail));
    const more = nameAt(toks, at + 1 + skip, comma, people, straight && !afterComma);
    if (!more.words.length || !more.closed || SELF_INTRO.has(more.words[0])) {
      pending = [];
      break;
    }
    titled ||= more.titled;
    pending.push(nameKey(more.words));
    // Joined by "&" / "and" straight to a greeted name, it is greeted whatever follows ("Hi Rahul & Priya and the whole team…").
    if (!afterComma) {
      names.push(...pending);
      pending = [];
    }
    const stop = toks[more.at];
    const softJoin = more.at < toks.length && (stop.core === "and" || (!stop.core && /[&+]/.test(stop.tail)));
    if (softJoin) {
      at = more.at;
      continue;
    }
    // A pair of dashes after a name that came after a comma: "Rahul — your brand manager — asked us…".
    const described = afterComma && more.at < toks.length && !stop.core && DASH_TAIL.test(stop.tail) && toks.slice(more.at + 1).some((t) => !t.core && DASH_TAIL.test(t.tail));
    if (!described) names.push(...pending);
    pending = [];
    // Another name may follow a comma ("Hi Rahul, Priya, Neha,").
    if (described || more.at >= toks.length || !stop.core || !stop.tail.startsWith(",")) break;
    at = more.at;
  }
  return { names, titled };
}

/**
 * Who the opening line greets, as compared with a contact's name: the name after the greeting
 * ("Hi", "Hiii", "Hello", "Dear Mr.", "Good morning", "Hey there", "Ram Ram", "Happy Diwali",
 * "Thanks"), or a name written first and set off by a mark ("Rahul, loved…", "Rahul! Loved…", or
 * the whole line), and the names joined to it ("Hi Rahul & Priya,", "Dear Mr. Mehta and Ms. Shah,",
 * "Hi Rahul, Priya,": see joinedNames). Emoji, dashes and "Oh" before the greeting are skipped
 * ("👋 Hi Rahul!"). Titles are skipped wherever they are (`titled` says one was there: "Dear Mr.
 * Sharma" greets a surname; "Hi Shree," is a name, see titleIsName) and initials stay part of the
 * name ("Hi R. K. Singh,"). No names when it greets nobody by name, or it is the sender
 * introducing themself ("Hi, this is Kapil", "Kapil here"). `people`: the words of the party's
 * contacts' names, which tell "Happy Singh," (a contact) from "Happy Deepawali" (see happyLength).
 * ⚠️ Only the greeting, never the rest of the line (reviews, 2026-12-02 and -03):
 *  - a mark right after the greeting ("Hi,", "Hi!", "Hi —", "Dear Sir,") ends it. What follows is a
 *    greeting only when it is set off within three words and opens with the name ("Hi, Rahul!"),
 *    or the greeting carries on right after the name ("Hi, Rahul hope you're well", "Rahul ji
 *    kaise hain") — never the next sentence ("Hi there! Rahul suggested we write", "Hi! As Rahul
 *    mentioned, …");
 *  - after a comma only capitalised names that are set off join the greeting: "Hi Rahul, Priya
 *    from your team suggested we write" greets Rahul alone, and "Hi Drools Team, Rahul and team
 *    asked us to DM you" greets nobody by name;
 *  - without a greeting word, only a name set off at the very start counts: "Rahul from your team
 *    asked us to write" greets nobody;
 *  - a greeting it can't read must not skip the check ("Dear Mr. Rahul," and the product's own
 *    "Hi R. K. Singh," once passed).
 */
function salutationOf(body: string, people: ReadonlySet<string>): Salutation {
  const none: Salutation = { groups: [], titled: false };
  const line = wordToks(body.trim().split("\n")[0] ?? "");
  let s = 0;
  while (s < line.length && s < 3 && (!line[s].core || LEAD_FILLERS.has(line[s].core))) s++;
  const toks = line.slice(s);
  const g = greetingLength(toks, people);
  let opener = g ? 0 : openerLength(toks.map((t) => t.core));
  if (opener) opener += fillerLength(toks, opener);
  let i = g || opener;
  const greeted = i > 0;
  let marked = greeted && SAL_MARK.test(toks[i - 1].tail);
  // "Hi —", "Hey there,", "Hi dear Rahul", "Hi again Rahul" (not "Thanks! Again Rahul").
  while (greeted && i < toks.length && (!toks[i].core || (i <= 2 && (toks[i].core === "there" || (toks[i].core === "again" && !marked) || isGreeting(toks[i].core))))) {
    if (!toks[i].core || SAL_MARK.test(toks[i].tail)) marked = true;
    i++;
  }
  // A second greeting after the first: "Hi, good morning Rahul!", "Hi! Happy Diwali Rahul ji!", "Hi,
  // thanks Rahul!". Read as the name, it hid the one that follows (review, 2026-12-03). And a third:
  // "Hi, Happy Diwali, Hi Priya," and "Hi, Happy Diwali, thanks Priya!" greet Priya. One that ends
  // the line greets nobody: "Hi, Happy Diwali!" beside a contact called Happy, "Hello, Ram Ram!".
  for (let more = 0; more < 3 && greeted && marked && i < toks.length; more++) {
    const rest = toks.slice(i);
    const g2 = greetingLength(rest, people);
    const o2 = g2 ? 0 : openerLength(rest.map((t) => t.core));
    if (!(g2 || o2)) break;
    i += g2 || o2;
    if (o2) i += fillerLength(toks, i);
    marked = SAL_MARK.test(toks[i - 1].tail);
    opener = o2;
  }
  const words: string[] = [];
  // Whether each word was written with a capital (see withoutPossessives).
  const caps: boolean[] = [];
  // Where the words start (see "from" below).
  const first = i;
  // Names joined to the first one because the greeting carries on right after them ("Rahul & Priya hope you're well").
  let carried = false;
  let titled = false;
  let cut = false;
  // Every word read so far could be part of a name (written with a capital, an initial, ji / bhai,
  // "team" … or a contact's word). Only then is a name joined by "and" / "&" read straight on: "Hi
  // Rahul hope you and Priya are well", "Thanks to you and Priya" and "Hello from Kapil & Priya" greet
  // nobody after the "and" (review, 2026-12-03).
  let nameLike = true;
  // Names that end the sentence a sentence opener starts (see vocativeAfter).
  let late: string[] = [];
  // How much has been read: a name counts as nameLength counts it ("Dear R. K. Singh ji and Priya ji,"
  // reaches Priya), anything else word by word.
  const size = () => (nameLike ? nameLength(words) : words.length);
  for (; i < toks.length && size() < 4; i++) {
    const t = toks[i];
    if (!t.core) {
      if (words.length) {
        // Without a greeting word, "&" sets the name off only when a name set off itself follows
        // ("Rahul & Priya, loved your reel"), or the greeting carries on after the names ("Rahul & Priya
        // hope you're well"): "Rahul & Priya referred us." is a sentence, as "Rahul and Priya referred
        // us." is (reviews, 2026-12-04).
        // After "Hi," too: "Hi, Rahul & Priya referred us." is a sentence, as with "and".
        if ((!greeted || marked) && /[&+]/.test(t.tail) && !SAL_MARK.test(t.tail)) {
          const ahead = nameAt(toks, i + 1, false, people);
          if (!(ahead.words.length && ahead.closed && !SELF_INTRO.has(ahead.words[0]) && chainSetOff(toks, ahead.at, people))) {
            if (nameLike && carriesOnAfter(toks, i, people)) {
              carried = true;
              cut = true;
              break;
            }
            words.push("and");
            caps.push(false);
            nameLike = false;
            continue;
          }
        }
        // After "Thanks" the name comes first: "Thanks to you & Priya!" greets nobody after the "&".
        if (opener && !nameLike) break;
        cut = true;
        break;
      }
      marked = true;
      continue;
    }
    // "I hope you're well, Priya!", "We trust you're well, Rahul": the sentence the opener starts (review, 2026-12-04).
    if (!words.length && (t.core === "i" || t.core === "we") && !SAL_MARK.test(t.tail) && SENTENCE_OPENERS.has(toks[i + 1]?.core ?? "") && startsSentence(toks, i + 1, people)) continue;
    // "Happy to help…", "Hope you're well": the sentence starts, and only a name that ends it follows
    // (see vocativeAfter). A carried-on greeting after a set-off name keeps it: "Hi, Rahul hope you're well".
    if (startsSentence(toks, i, people) && (!words.length || (greeted && !marked))) {
      const after = vocativeAfter(toks, i, people);
      if (after.names.length) late = after.names;
      else if (after.comma >= 0) {
        // "Hope you're well, Priya!": the names set off after the comma, as after any comma.
        const more = joinedNames(toks, after.comma, people);
        late = more.names;
        titled ||= more.titled;
      }
      titled ||= after.titled;
      break;
    }
    // A title, wherever it is ("Dear Mr. Mehta and Ms. Shah"): "Dear Sir," ends the greeting; the period of "Mr." does not.
    if (HONORIFICS.has(t.core) && !(words.length === 0 && titleIsName(toks, i, people))) {
      titled = true;
      if (/[,!:;?]/.test(t.tail)) {
        if (words.length) {
          cut = true;
          break;
        }
        marked = true;
      }
      continue;
    }
    // "and" joins another name when that name is set off too: "Hi, Rahul and Priya," (but "Hi, Rahul
    // and Priya from your team asked us to write" is a sentence). Straight after the greeting word, a
    // name written with a capital joins up to the sentence: "Hi R. K. Singh and Priya referred us."
    // greets Priya, as "Hi Rahul and Priya referred us." does (review, 2026-12-03).
    if (t.core === "and" && words.length) {
      // After "Thanks" the name comes first: "Thanks to you and Priya!" and "Thanks so much to you and
      // Priya!" greet nobody after the "and" (review, 2026-12-04).
      if (opener && !nameLike) break;
      const straight = greeted && !marked && nameLike && !SAL_MARK.test(t.tail);
      const ahead = nameAt(toks, i + 1, false, people, straight);
      // Not straight on, the last of the names joined must be set off: "Hi, Rahul and Priya and Neha
      // referred us." is a sentence (review, 2026-12-04).
      if (ahead.words.length && ahead.closed && !SELF_INTRO.has(ahead.words[0]) && (straight || chainSetOff(toks, ahead.at, people))) {
        cut = true;
        break;
      }
      // After "Hi," or without a greeting word, names the greeting carries on after: "Rahul and Priya
      // hope you're well", "Hi, Rahul and Priya hope you're well".
      if ((!greeted || marked) && nameLike && !SAL_MARK.test(t.tail) && carriesOnAfter(toks, i, people)) {
        carried = true;
        cut = true;
        break;
      }
    }
    words.push(t.core);
    caps.push(t.cap);
    if (!(t.cap || isInitials(t.core) || NAME_SUFFIX.has(t.core) || suffixPossessive(t.core) || GROUP_WORDS.has(t.core) || people.has(t.core) || particleAt(toks, i))) nameLike = false;
    // A period after an initial ("R.") is not the end of the name; any other mark is.
    if (SAL_MARK.test(t.tail) && !(isInitials(t.core) && /^\.+$/.test(t.tail))) {
      cut = true;
      break;
    }
  }
  // Set off: ended by a mark, a dash, an emoji or "and", or by the end of the line.
  const setOff = (cut || i >= toks.length) && size() <= 3;
  let named: string[] = [];
  let atStart = true;
  // A name with a possessive is a mention: "Hi Rahul's team!", "Thanks Priya Shah's team for the
  // collab!" (see withoutPossessives).
  const bare = withoutPossessives(words, caps, people);
  if (greeted && !marked) {
    named = bare;
    // After "Thanks" / "Congrats" the name comes first: "Thanks to Rahul's team" greets nobody.
    atStart = opener > 0;
  } else if (setOff) named = bare;
  else {
    // The greeting carries on right after the name ("Hi, Rahul hope you're well", "Hi, Rahul Sharma
    // hope you're well"), after at most one ji / bhai / madam. The name is as long as nameLength
    // counts it: "Hi, Rahul Kumar Sharma hope you're well" and "Hi, R. K. Singh hope you're well" read
    // as "Hi, R.K. Singh hope you're well" does (review, 2026-12-04).
    let k = 1;
    while (k < words.length && !GREETING_GOES_ON.has(words[k]) && (caps[k] || isInitials(words[k]) || people.has(words[k]) || (NAME_PARTICLES.has(words[k]) && Boolean(caps[k + 1]))) && nameLength(words.slice(0, k + 1)) <= 3) k++;
    if (NAME_SUFFIX.has(words[k] ?? "")) k++;
    if (words.length > k && GREETING_GOES_ON.has(words[k])) named = bare.slice(0, k);
  }
  // Names with a possessive are mentions there too ("…, Priya Shah's team"; see withoutPossessives).
  const later = late.filter((text) => !POSSESSIVE.test(text)).map((text) => ({ text, atStart: true }));
  if (!named.length && later.length) return { groups: later, titled };
  // "Greetings from Digital Sukoon, Rahul!", "Hi from Mumbai, Rahul!": the words after "from" are the
  // sender's, and only a name set off after their comma is greeted ("Hello from Kapil and Priya at
  // Digital Sukoon" greets nobody; review, 2026-12-04).
  if (named[0] === "from") {
    let j = first;
    while (j < toks.length && toks[j].core && !SAL_MARK.test(toks[j].tail)) j++;
    if (j >= toks.length || !toks[j].core || !toks[j].tail.startsWith(",")) return none;
    const more = joinedNames(toks, j, people);
    const after = more.names.filter((text) => !POSSESSIVE.test(text)).map((text) => ({ text, atStart: true }));
    return after.length ? { groups: after, titled: titled || more.titled } : none;
  }
  if (!named.length || SELF_INTRO.has(named[0])) return none;
  // "Kapil here", "Kapil Sharma here from …", "Kapil this side": the sender, not the reader.
  const here = named.indexOf("here");
  if (here >= 1 && here <= 2 && (here === named.length - 1 || named[here + 1] === "from")) return none;
  if (named[1] === "this" && named[2] === "side") return none;
  const groups: Greeted[] = [{ text: nameKey(named), atStart }, ...later];
  // More names joined by "&", "and" or a comma ("Hi Rahul & Priya,", "Hi Rahul, Priya,"): see joinedNames.
  if (cut) {
    // Straight after the greeting word, no mark between ("Hi Rahul & Priya …"), or before the words the
    // greeting carries on with ("Rahul & Priya hope you're well"): see joinedNames.
    const more = joinedNames(toks, i, people, carried || (greeted && !marked && nameLike));
    titled ||= more.titled;
    for (const text of more.names) if (!POSSESSIVE.test(text)) groups.push({ text, atStart: true });
  }
  return { groups, titled };
}

/**
 * Does this greeted name use the name `n` (a name key, lowercase)? ⚠️ Set off at the start it must BE
 * the name ("Rahul", "Rahul ji", "Rahul-ji"): "Rahul's team" and "Rahul's suggestion:" mention Rahul,
 * they don't greet him (review, 2026-12-03). salutationOf takes possessive names out of the groups.
 */
const greetsName = (g: Greeted, n: string): boolean =>
  g.atStart ? g.text === n || g.text.startsWith(`${n} `) || g.text.startsWith(`${n}-`) : containsWord(g.text, n);
/**
 * A possessive in a name makes it a mention: "Priya Shah's team", "Rahul Sharma's suggestion:"
 * (review, 2026-12-04). For a joined name, which is only a name; the first group, which can run on
 * into the sentence ("Thanks Rahul for today's call!"), goes through withoutPossessives.
 */
const POSSESSIVE = /'s(?: |$)/;
/** "it's", "what's", "let's": contractions, not possessives. */
const CONTRACTED = new Set(["it", "that", "this", "what", "who", "where", "when", "how", "he", "she", "there", "here", "let", "one", "everyone", "everybody", "someone", "somebody", "nobody"]);
/** What stands where a possessive name was: never part of a word, so the words around it never make a name. */
const GAP = "·";
/**
 * A greeting's words with every possessive name taken out (review, 2026-12-04): "Rahul's team" keeps
 * "· team", "to Rahul's team" keeps "to · team" and "Rahul Sharma's team" keeps "· · team" (the words
 * of the name before the possessive go with it: written with a capital, an initial or a contact's
 * word). A possessive is a name's when it is written with a capital or is a contact's word, and is no
 * contraction: "Thanks Rahul for today's call!" and "Hi Rahul what's up" greet Rahul.
 */
function withoutPossessives(words: readonly string[], caps: readonly boolean[], people: ReadonlySet<string>): string[] {
  const out = [...words];
  for (let j = 0; j < words.length; j++) {
    const stem = words[j].endsWith("'s") ? words[j].slice(0, -2) : "";
    // On the ji / sir after a name too: "Priya ji's team", "Rahul sir's team" (review, 2026-12-04).
    const after = j > 0 && (caps[j - 1] || isInitials(words[j - 1]) || people.has(words[j - 1])) && (NAME_SUFFIX.has(stem) || HONORIFICS.has(stem));
    if (stem.length < 2 || CONTRACTED.has(stem) || !(caps[j] || people.has(stem) || after)) continue;
    out[j] = GAP;
    for (let k = j - 1; k >= 0 && out[k] !== GAP && (caps[k] || isInitials(words[k]) || people.has(words[k])); k--) out[k] = GAP;
  }
  return out;
}
/**
 * Is the last of the names joined by "and" / "&" from where a name stopped (toks[at]) set off by a
 * mark, an emoji, a dash or the end of the line? "…Priya and Neha," yes; "…Priya and Neha referred
 * us." no. Follows at most six joins over a line of at most 16 words.
 */
function chainSetOff(toks: WordTok[], at: number, people: ReadonlySet<string>): boolean {
  for (let n = 0; n < 6 && at < toks.length; n++) {
    const c = toks[at];
    if (!(c.core === "and" || (!c.core && /[&+]/.test(c.tail) && !SAL_MARK.test(c.tail)))) return true;
    const more = nameAt(toks, at + 1, false, people);
    if (!more.words.length || !more.closed || SELF_INTRO.has(more.words[0])) return false;
    at = more.at;
  }
  return true;
}
/** The words a greeting carries on with after "Hope" / "Trust" / "Wishing" ("hope you're well", not "hope to see you"). */
const HOPE_YOU = new Set(["you", "you're", "youre", "your", "u", "ur", "ya", "all", "everyone", "everything"]);
/**
 * Without a greeting word, does the greeting carry on right after the name joined at toks[k] ("Rahul &
 * Priya hope you're well", "Rahul ji & Priya ji kaise hain")? Then both are greeted, as "Rahul ji kaise
 * hain" is; "Rahul & Priya referred us." and "Rahul and Priya hope to see you at the launch" are
 * sentences (review, 2026-12-04).
 */
function carriesOnAfter(toks: WordTok[], k: number, people: ReadonlySet<string>): boolean {
  const ahead = nameAt(toks, k + 1, false, people, true);
  const goesOn = toks[ahead.at];
  if (!ahead.words.length || !ahead.closed || SELF_INTRO.has(ahead.words[0]) || !goesOn?.core || SAL_MARK.test(toks[ahead.at - 1]?.tail ?? "")) return false;
  if (SENTENCE_OPENERS.has(goesOn.core)) return HOPE_YOU.has(toks[ahead.at + 1]?.core ?? "");
  return GREETING_GOES_ON.has(goesOn.core);
}

/**
 * Remembers a pure function's answers for the names the checks ask about again and again: the email
 * check reads every contact's name once per greeted name, and a party holds up to 40 contacts. The
 * answers are frozen, so a caller can never change what the next one gets.
 */
function remembered<T>(f: (key: string) => T): (key: string) => T {
  const seen = new Map<string, T>();
  return (key) => {
    let v = seen.get(key);
    if (v === undefined) {
      if (seen.size >= 2000) seen.clear();
      v = Object.freeze(f(key)) as T;
      seen.set(key, v);
    }
    return v;
  };
}
/** The words of a name as the reader sees them, lowercase. */
const coresOf = remembered((s: string): readonly string[] => wordToks(s).map((t) => t.core).filter(Boolean));
/** A name's words, lowercase, without titles ("Shree Saini" keeps "shree": see SOFT_TITLES). */
const nameWords = remembered((full: string): readonly string[] => {
  const ws = coresOf(full);
  return ws.filter((_, i) => !isTitleAt(ws, i));
});
/** The words of several people's names: what salutationOf needs to tell "Happy Singh," (a contact) from "Happy Diwali". */
const peopleWords = (names: readonly string[]): Set<string> => new Set(names.flatMap((full) => nameWords(full).filter((w) => w.length >= 3)));

/**
 * The words of a contact's name a greeting would use: the first name ("Rahul"; "R. K. Singh" whole),
 * and after a title the surname ("Dear Mr. Sharma"). Not a word that is part of the recipient
 * party's own name ("Hi Rahul Foods Team" is the brand).
 */
function greetedNames(full: string, titled: boolean, recipientName: string): string[] {
  const words = nameWords(full);
  const first = nameKey(coresOf(firstName(full)));
  const last = words.length > 1 && !isInitials(words[words.length - 1]) ? words[words.length - 1] : "";
  // Compared with the recipient's name as a name too: "A. R. Rahman" is "ar rahman", so a creator
  // greeted by their own name in a DM to their account is not one of their contacts (review, 2026-12-03).
  const recipientKey = recipientName ? nameKey(coresOf(recipientName)) : "";
  // Initials and the surname: "Mr. A. Sharma" is Amit Sharma, "R. K. Sharma" and "R. Sharma" are
  // Rahul Kumar Sharma (review, 2026-12-04). Not the recipient's own: "Dear Mr. A. Sharma," in a DM to
  // Amit Sharma's account is the account, whoever else is an A. Sharma.
  const initials = initialKeys(words);
  const own = recipientName ? initialKeys(nameWords(recipientName)) : [];
  return [first, titled ? last : "", ...initials].filter((n) => n.length >= 3 && !own.includes(n) && !(recipientName && (containsWord(recipientName, n) || containsWord(recipientKey, n))));
}

/**
 * A name written with initials and the surname: "Rahul Kumar Sharma" and "Rahul K. Sharma" are "rk
 * sharma" and "r sharma" (review, 2026-12-04). A name of initials and a surname already is one.
 */
function initialKeys(words: readonly string[]): string[] {
  const last = words.length > 1 && !isInitials(words[words.length - 1]) ? words[words.length - 1] : "";
  const given = last ? words.slice(0, -1) : [];
  if (!given.length || given.every(isInitials)) return [];
  const letters = given.map((w) => (isInitials(w) ? w.replace(/\./g, "") : w[0]));
  return [nameKey([...letters, last]), nameKey([letters[0][0], last])];
}

/** Does a text name this party: its name (by the same rule the checks use) or its @handle? */
export function namesParty(text: string, p: { name?: string | null; handle?: string | null }): boolean {
  const name = p.name?.trim();
  if (name && nameIn(text, text.toLowerCase(), name)) return true;
  const handle = p.handle?.trim().toLowerCase();
  return Boolean(handle && extractMentions(text).includes(handle));
}

export interface LintParty {
  name: string | null;
  nameVerified: boolean;
  handle: string | null;
  linkVerified: boolean;
  /** The party the message goes to. */
  isRecipient?: boolean;
}

export interface LintContext {
  approvedClaims: readonly string[];
  senderName: string;
  /** Every party linked to the campaign, whatever its role. */
  parties: readonly LintParty[];
  /** The campaign's own post. When given, a link to any OTHER Instagram / Facebook post is an error. */
  campaignUrl?: string | null;
  /** The recipient party's contacts (their names): a DM goes to the account, so it never greets one of them. */
  contactNames?: readonly string[];
  /** The contact an email goes to: it must not greet another of the party's contacts. */
  recipientContactName?: string | null;
}

// A link with a scheme or "www.", or a bare Instagram / Facebook link ("instagram.com/reel/…").
const URL_IN_TEXT = /(?:https?:\/\/|www\.|(?:m\.)?(?:instagram\.com|instagr\.am|facebook\.com|fb\.watch|fb\.com)\/)[^\s<>"']{3,300}/gi;

/**
 * Check a message as it would be sent. Errors block approval; each warning must be acknowledged
 * by the approver.
 */
export function lintMessage(m: { channel: Channel; subject?: string | null; body: string }, ctx: LintContext): LintResult {
  const errors: LintIssue[] = [];
  const warnings: LintIssue[] = [];
  const body = m.body ?? "";
  const subject = (m.subject ?? "").trim();
  const all = m.channel === "email" ? `${subject}\n${body}` : body;

  if (!body.trim()) errors.push({ code: "EMPTY", message: "The message is empty." });
  if (m.channel === "email") {
    if (!subject) errors.push({ code: "NO_SUBJECT", message: "An email needs a subject line." });
    if (subject.length > OUTREACH_LIMITS.subjectMax) errors.push({ code: "SUBJECT_TOO_LONG", message: `The subject is longer than ${OUTREACH_LIMITS.subjectMax} characters.` });
    if (/[\r\n]/.test(m.subject ?? "")) errors.push({ code: "SUBJECT_MULTILINE", message: "The subject must be one line." });
    if (body.length > OUTREACH_LIMITS.emailBodyMax) errors.push({ code: "TOO_LONG", message: `The message is longer than ${OUTREACH_LIMITS.emailBodyMax} characters.` });
  } else if (body.length > OUTREACH_LIMITS.dmMax) {
    errors.push({ code: "TOO_LONG", message: `Instagram accepts at most ${OUTREACH_LIMITS.dmMax} characters in a message; this is ${body.length}.` });
  }

  const hole = unresolvedPlaceholder(all);
  if (hole) errors.push({ code: "UNRESOLVED", message: `“${hole}” was never filled in.` });
  // A message never needs a brace: one left over is a variable written wrong ("Hi Drools} Team,").
  else if (/[{}]/.test(all)) errors.push({ code: "UNRESOLVED", message: "A { or } is left in the text." });

  const recipient = ctx.parties.find((p) => p.isRecipient);
  if (recipient && !recipient.linkVerified) {
    errors.push({ code: "RECIPIENT_UNVERIFIED", message: "Verify this recipient's part in the campaign before sending." });
  }

  const lower = all.toLowerCase();
  const known = new Set<string>();
  for (const p of ctx.parties) if (p.handle) known.add(p.handle.toLowerCase());
  const unverified = new Set(ctx.parties.filter((p) => !p.linkVerified && !p.isRecipient && p.handle).map((p) => p.handle!.toLowerCase()));
  for (const h of extractMentions(all)) {
    if (unverified.has(h)) errors.push({ code: "UNVERIFIED_HANDLE", message: `@${h} is named, but its link to this campaign isn't verified.` });
    else if (!known.has(h)) warnings.push({ code: "UNKNOWN_HANDLE", message: `@${h} isn't linked to this campaign.` });
  }
  // ⚠️ Verified facts only: a name is used once a person ticked "This is the real name". Typed by
  // hand before that, it is an ERROR (it was a warning an approver could tick past; review,
  // 2026-12-02). The fix is one click on the party: Verify name.
  for (const p of ctx.parties) {
    const name = p.name?.trim();
    if (!name || p.isRecipient || !nameIn(all, lower, name)) continue;
    if (!p.linkVerified) errors.push({ code: "UNVERIFIED_LINK", message: `${name} is named, but its link to this campaign isn't verified.` });
    else if (!p.nameVerified) errors.push({ code: "UNVERIFIED_NAME", message: `“${name}” is used as a name, but nobody has verified it. Verify the name on the party first.` });
  }
  if (recipient?.name && !recipient.nameVerified && nameIn(all, lower, recipient.name.trim())) {
    errors.push({ code: "UNVERIFIED_NAME", message: `“${recipient.name.trim()}” is used as a name, but nobody has verified it. Verify the name on the party first.` });
  }
  // ⚠️ A DM goes to the party's ACCOUNT and is read by whoever runs it: it never greets one of the
  // party's contacts by name (text written for an email, then switched to a DM, did exactly that).
  if (m.channel === "instagram_dm" && ctx.contactNames?.length) {
    const greeting = salutationOf(body, peopleWords(ctx.contactNames));
    const recipientName = (recipient?.name ?? "").toLowerCase();
    // ⚠️ The sender's own first name is no exemption: a contact can share it ("Hi Kapil," to the
    // brand's Kapil Khanna). Only a self-introduction is, and salutationOf already reads that as no
    // greeting (review, 2026-12-02). Every name in the greeting counts ("Hi Drools team & Rahul,").
    for (const full of greeting.groups.length ? ctx.contactNames : []) {
      const names = greetedNames(full, greeting.titled, recipientName);
      if (greeting.groups.some((g) => names.some((n) => greetsName(g, n)))) {
        errors.push({ code: "DM_GREETS_CONTACT", message: `A DM goes to the account, not to ${full.trim()}: greet the account instead.` });
        break;
      }
    }
  }
  // ⚠️ An email greets the contact it goes to. Text written for one contact and then sent to another
  // ("Hi Rahul," going to Priya) is an error: an edit could keep a teammate's new recipient with the
  // old greeting, and nothing else would catch it (review, 2026-12-02).
  // - Greeting both is fine: the recipient as one of the names in the greeting ("Hi Rahul & Priya,",
  //   "Dear Mr. Mehta and Ms. Shah,", "Hi Rahul, Priya,"). A name later in the line is not a greeting
  //   ("Hi Rahul, Priya from your team suggested we write" greets Rahul).
  // - A name the recipient shares with another contact is the recipient's ("Hi Ramesh," to S. Ramesh
  //   when Ramesh Kumar is a contact too), unless the greeting also has a word only the other's name
  //   has ("Dear Ramesh Kumar,", "Dear Prakash Mehta," to Om Prakash).
  const toName = ctx.recipientContactName?.trim();
  if (m.channel === "email" && toName && ctx.contactNames?.length) {
    const greeting = salutationOf(body, peopleWords([toName, ...ctx.contactNames]));
    if (greeting.groups.length) {
      const recipientName = (recipient?.name ?? "").toLowerCase();
      const wordsOf = (full: string) => nameWords(full).filter((w) => w.length >= 2 && !isInitials(w) && !(recipientName && containsWord(recipientName, w)));
      const toWords = wordsOf(toName);
      const firstAfterInitials = (() => {
        const ws = nameWords(toName);
        return ws.length > 1 && isInitials(ws[0]) ? ws.find((w) => !isInitials(w)) ?? "" : "";
      })();
      // The recipient's own names are the recipient's, even when the party is named after them: "Hi
      // Kusha and Priya," to Kusha, of the party Kusha Kapila (review, 2026-12-04). Another contact's
      // never are: "Hi Rahul Foods Team," greets the brand.
      const mine = [...greetedNames(toName, greeting.titled, ""), ...nameWords(toName).filter((w) => w.length >= 3 && !isInitials(w)), firstAfterInitials].filter((n) => n.length >= 3);
      const others = ctx.contactNames.filter((full) => nameKey(nameWords(full)) !== nameKey(nameWords(toName)));
      const hits = (g: Greeted, names: string[]) => names.some((n) => greetsName(g, n));
      const has = (g: Greeted, words: string[]) => words.some((w) => containsWord(g.text, w));
      /** Who a greeted name goes to: the recipient, another contact, or nobody. */
      const whose = (g: Greeted): string | null => {
        const toRecipient = hits(g, mine);
        for (const full of others) {
          if (!hits(g, greetedNames(full, greeting.titled, recipientName))) continue;
          if (!toRecipient) return full;
          // Their whole name, which the recipient's doesn't have: "Hi S. Ramesh," to Ramesh Kumar (review, 2026-12-04).
          const theirKey = nameKey(nameWords(full));
          if (theirKey.includes(" ") && containsWord(g.text, theirKey) && !containsWord(nameKey(nameWords(toName)), theirKey)) return full;
          const theirs = wordsOf(full).filter((w) => !toWords.includes(w));
          const ours = toWords.filter((w) => !wordsOf(full).includes(w));
          if (has(g, theirs) && !has(g, ours)) return full;
        }
        return toRecipient ? toName : null;
      };
      const greetedPeople = greeting.groups.map(whose);
      const other = greetedPeople.find((w) => w && w !== toName);
      if (other && !greetedPeople.includes(toName)) {
        errors.push({ code: "GREETS_OTHER_CONTACT", message: `It greets ${other.trim()}, but it goes to ${toName}. Change the greeting or who it goes to.` });
      }
    }
  }
  // A link to another Instagram / Facebook post is a different campaign (a pasted wrong link).
  // Other links (our own site, a profile) are left to the approver, who reads every message.
  if (ctx.campaignUrl !== undefined) {
    const own = ctx.campaignUrl ? parseCampaignUrl(ctx.campaignUrl).postKey : null;
    for (const m of all.slice(0, 8000).matchAll(URL_IN_TEXT)) {
      const raw = m[0].replace(/[).,;!?]+$/, "");
      const p = parseCampaignUrl(raw);
      if (p.ok && (p.platform === "instagram" || p.platform === "facebook") && p.postKey && p.postKey !== own) {
        errors.push({ code: "OTHER_POST", message: `It links to another post (${raw.slice(0, 80)}). Link only to this campaign's post.` });
      }
    }
  }

  const opener = genericOpener(body);
  if (opener) warnings.push({ code: "GENERIC_OPENER", message: `It opens with “${opener}”. Start with the campaign instead.` });
  for (const c of [...new Set(unapprovedClaims(all, ctx.approvedClaims))]) {
    warnings.push({ code: "UNAPPROVED_CLAIM", message: `“${c}” is not one of the approved claims.` });
  }
  const words = body.trim() ? body.trim().split(/\s+/).length : 0;
  if (words > OUTREACH_LIMITS.wordsWarn) warnings.push({ code: "LONG", message: `This is ${words} words. Keep it under ${OUTREACH_LIMITS.wordsWarn}.` });
  const sender = ctx.senderName.trim().toLowerCase();
  if (sender && body.trim() && !body.slice(-300).toLowerCase().includes(sender)) {
    warnings.push({ code: "NO_SIGNATURE", message: `It isn't signed “${ctx.senderName.trim()}”.` });
  }

  // One row per (code, message): a name used twice is one finding.
  const dedupe = (list: LintIssue[]) => list.filter((x, i) => list.findIndex((y) => y.code === x.code && y.message === x.message) === i);
  return { errors: dedupe(errors), warnings: dedupe(warnings) };
}

/** Warning codes of a result. */
export const warningCodes = (r: LintResult): string[] => [...new Set(r.warnings.map((w) => w.code))];

/**
 * What an approver ticks: ONE warning, by its code and its words. Ticking by code alone let one
 * tick cover every claim, or every unknown handle, in the message (review, 2026-12-02).
 */
export const warningKey = (w: LintIssue): string => `${w.code}:${w.message}`;

/**
 * Warnings about the ADDRESS rather than the words. The sender handles these itself (a repeat
 * email is held back; an unverified contact doesn't change). Every other warning is about the
 * text, and one that wasn't there at approval stops an approved message until it is read.
 */
export const ADDRESS_WARNING_CODES: ReadonlySet<string> = new Set(["RECENTLY_CONTACTED", "ALREADY_QUEUED", "CONTACT_UNVERIFIED"]);

/** Text warnings in `r` that the approver did not tick (by warningKey) when approving. */
export function unackedTextWarnings(r: LintResult, acked: readonly string[]): LintIssue[] {
  return r.warnings.filter((w) => !ADDRESS_WARNING_CODES.has(w.code) && !acked.includes(warningKey(w)));
}

/**
 * Rule 8 for machine-written text: everything concrete in it must come from the facts. Returns
 * what it added (an empty list = nothing invented).
 */
export function unsupportedFacts(textIn: string, allowed: { handles: readonly string[]; urls: readonly string[]; texts: readonly string[] }): string[] {
  const out: string[] = [];
  const t = textIn.slice(0, 8000);
  const handles = new Set(allowed.handles.map((h) => h.toLowerCase().replace(/^@/, "")));
  for (const h of extractMentions(t)) if (!handles.has(h)) out.push(`mentions @${h}`);

  const cleanUrl = (u: string) => u.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[).,;!?]+$/, "").replace(/\/+$/, "");
  const urls = new Set(allowed.urls.map(cleanUrl));
  for (const m of t.matchAll(/(?:https?:\/\/|www\.)[^\s<>"']{3,300}/gi)) if (!urls.has(cleanUrl(m[0]))) out.push(`links to ${m[0]}`);

  const digits = new Set<string>();
  for (const a of [...allowed.texts, ...allowed.urls]) for (const m of a.matchAll(/\d+/g)) digits.add(m[0]);
  for (const m of t.matchAll(/\d+/g)) if (!digits.has(m[0])) out.push(`uses the number ${m[0]}`);
  return [...new Set(out)];
}

// ── Defaults ──────────────────────────────────────────────────────────────────────────────

const SIGN_A = "{sender_phone}\n{sender_name}";
const SIGN_B = "{sender_name}\n{sender_phone}";
const tpl = (
  key: string,
  name: string,
  recipientType: RecipientType,
  subject: string,
  body: string,
  requires: string[] = [],
): OutreachTemplate => ({ key, name, recipientType, channel: "any", tone: "conversational", subject, body, requires, active: true });

/** The PRD's example messages, as templates. An admin edits these in Settings. */
export const DEFAULT_TEMPLATES: OutreachTemplate[] = [
  tpl(
    "brand-placement",
    "Brand — their placement, by name and date",
    "brand",
    "Your {brand_name} placement on {campaign_date}",
    `{greeting}\n\nWe saw your {brand_name} placement on {campaign_date}. We can put that same campaign in front of {network_reach} across our network.\n\nHappy to talk tomorrow if useful.\n\n${SIGN_A}`,
  ),
  tpl(
    "brand-amplify",
    "Brand — recent placement, by date",
    "brand",
    "Your placement on {campaign_date}",
    `{greeting}\n\nWe saw your recent placement on {campaign_date}. We can help amplify your campaigns across our entertainment network, with {network_reach}.\n\nHappy to talk tomorrow if useful.\n\n${SIGN_B}`,
  ),
  tpl(
    "brand-celebrity-campaign",
    "Brand — recent celebrity campaign",
    "brand",
    "Your recent celebrity campaign",
    `{greeting}\n\nWe came across your recent celebrity campaign. We work with a large entertainment-focused digital network and would love to explore amplification opportunities for your upcoming campaigns.\n\n${SIGN_B}`,
    ["celebrity_ref"],
  ),
  tpl(
    "brand-campaign",
    "Brand — recent campaign (handle only)",
    "brand",
    "Amplifying your campaigns",
    `{greeting}\n\nWe came across your recent campaign on Instagram. We work with a large entertainment-focused digital network and would love to explore amplification opportunities for your upcoming campaigns.\n\n${SIGN_B}`,
  ),
  tpl(
    "celebrity-collab",
    "Celebrity / talent management — a named collaboration",
    "celebrity",
    "Amplifying brand collaborations",
    `{greeting}\n\nWe noticed the recent collaboration between {brand_handle} and {celebrity_handle}. We can help amplify similar brand campaigns across our entertainment network, reaching {network_reach}.\n\nWould love to connect.\n\n${SIGN_B}`,
  ),
  tpl(
    "celebrity-brand-work",
    "Celebrity / talent management — recent brand work",
    "celebrity",
    "Amplifying brand collaborations",
    `{greeting}\n\nWe noticed {celebrity_ref}'s recent brand collaboration. We can help amplify similar brand campaigns across our entertainment network, reaching {network_reach}.\n\nWould love to connect.\n\n${SIGN_B}`,
  ),
  tpl(
    "agency-campaign",
    "Agency — a campaign they ran",
    "agency",
    "Extending the {brand_ref} campaign's reach",
    `{greeting}\n\nWe came across the recent campaign you executed for {brand_ref}. We can extend the campaign's reach through our entertainment and celebrity-focused digital network.\n\nHappy to explore a collaboration.\n\n${SIGN_B}`,
  ),
  tpl(
    "agency-general",
    "Agency — recent work",
    "agency",
    "Extending your campaigns' reach",
    `{greeting}\n\nWe came across a recent campaign of yours on Instagram. We can extend your campaigns' reach through our entertainment and celebrity-focused digital network.\n\nHappy to explore a collaboration.\n\n${SIGN_B}`,
  ),
  tpl(
    "production-project",
    "Production house — a project with a brand",
    "production",
    "Amplifying your upcoming projects",
    `{greeting}\n\nWe came across your recent project involving {brand_ref}. We work with a large entertainment network and can help amplify your upcoming projects, releases and promotional campaigns.\n\nHappy to connect.\n\n${SIGN_B}`,
  ),
  tpl(
    "production-general",
    "Production house — recent project",
    "production",
    "Amplifying your upcoming projects",
    `{greeting}\n\nWe came across your recent project on Instagram. We work with a large entertainment network and can help amplify your upcoming projects, releases and promotional campaigns.\n\nHappy to connect.\n\n${SIGN_B}`,
  ),
];

export const DEFAULT_OUTREACH_SETTINGS: OutreachSettings = {
  senderName: "Kapil",
  senderPhone: "+91 60001 89766",
  approvedClaims: ["300M+ views a day"],
  networkReach: "300M+ views a day",
  tone: "conversational",
  approver: "admin",
  email: {
    dailyCap: 30,
    minGapSeconds: 120,
    windowStart: "10:00",
    windowEnd: "18:00",
    sendDays: [1, 2, 3, 4, 5],
    repeatDays: 30,
    footer: "If this isn't relevant, reply “no” and we won't write again.",
    postalAddress: "Digital Sukoon Private Limited, 702, Parinee I, Andheri West, Mumbai 400053, India",
    replyTo: null,
  },
  watch: { everyHours: 12 },
  templates: DEFAULT_TEMPLATES,
};

/** The PRD's own example (Drools, 19 Nov), for previewing a template in Settings. */
export function sampleFacts(recipientKind: PartyKind, settings: Pick<OutreachSettings, "senderName" | "senderPhone" | "networkReach">, today: string): OutreachFacts {
  const brand: PartyFacts = { kind: "brand", name: "Drools", nameVerified: true, handle: "droolsindia", linkVerified: true };
  const celebrity: PartyFacts = { kind: "creator", name: null, nameVerified: false, handle: "celebrityhandle", linkVerified: true };
  const agency: PartyFacts = { kind: "agency", name: null, nameVerified: false, handle: "agencyhandle", linkVerified: true };
  const production: PartyFacts = { kind: "production_house", name: "Sample Productions", nameVerified: true, handle: "productionhandle", linkVerified: true };
  const me = recipientKind === "brand" ? brand : recipientKind === "creator" || recipientKind === "management" ? celebrity : recipientKind === "production_house" ? production : agency;
  return {
    recipient: { kind: recipientKind, name: me.name, nameVerified: me.nameVerified, handle: me.handle, contactName: null },
    brand,
    celebrity,
    agency,
    production,
    campaign: { date: `${today.slice(0, 4)}-11-19`, name: null, url: "https://www.instagram.com/reel/EXAMPLE/", product: null },
    sender: { name: settings.senderName, phone: settings.senderPhone },
    networkReach: settings.networkReach,
    today,
  };
}
