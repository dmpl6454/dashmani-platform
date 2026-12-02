// Outreach — public business contacts from a party's OWN website (PRD §4).
//
// What it does: reads robots.txt, then the home page and at most three pages that look like
// "contact", "about", "press", "advertise" or "partner" on the SAME site, and collects the email
// addresses and tel: numbers printed there. Every address keeps the page it was found on
// (source_url), arrives as a CANDIDATE a person verifies, and mailboxes that are not for business
// (careers, support, privacy, grievance, no-reply …) are left out.
//
// What it never does: follow links off the site, read anything robots.txt disallows, read a page
// behind a login, de-obfuscate an address its owner hid ("name [at] brand"), or guess a person's
// name or an address pattern. Instagram and LinkedIn are never scraped.
//
// ⚠️ Fetches go through utils/public-fetch (http/https on ports 80/443 only, every resolved address
// public, redirects re-checked, the body capped) — a website a brand lists is untrusted input.
// ⚠️ Extraction is a single pass with bounded look-ahead. No regex runs over a whole page: a
// super-linear regex over a multi-megabyte page is what hung the API on 2026-09-08.

import { BlockedUrlError, fetchPublicText } from "../../utils/public-fetch";

export type FetchText = typeof fetchPublicText;

const UA = "DigitalSukoonBot/1.0 (+https://digitalsukoon.com)";
const PAGE_BYTES = 300_000;
const ROBOTS_BYTES = 100_000;
const TIMEOUT_MS = 8_000;
const EXTRA_PAGES = 3;
const MAX_EMAILS = 12;
const MAX_PHONES = 2;
const PAUSE_MS = 600;

export interface FoundContact {
  email: string | null;
  phone: string | null;
  sourceUrl: string;
  role: string | null;
  decisionMaker: boolean;
  score: number;
}
export interface SiteScanResult {
  ok: boolean;
  pages: number;
  contacts: FoundContact[];
  /** Why nothing was read, in plain words (null when the scan ran). */
  note: string | null;
}

// ── robots.txt ────────────────────────────────────────────────────────────────────────────
/** The rules that apply to us: our own group when the site names one, else the "*" group. */
export function parseRobots(text: string, agent = "digitalsukoonbot"): { allows(path: string): boolean } {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
  let cur: { agents: string[]; rules: Array<{ allow: boolean; path: string }> } | null = null;
  let lastWasAgent = false;
  for (const raw of text.slice(0, ROBOTS_BYTES).split("\n")) {
    const hash = raw.indexOf("#");
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "disallow" || key === "allow") && cur) {
      lastWasAgent = false;
      // A wildcard rule is applied as its prefix up to the first "*": broader, so never less polite.
      const star = value.indexOf("*");
      const path = (star >= 0 ? value.slice(0, star) : value).replace(/\$$/, "");
      if (path) cur.rules.push({ allow: key === "allow", path });
      else if (key === "disallow") cur.rules.push({ allow: true, path: "/" }); // "Disallow:" = everything allowed
    } else lastWasAgent = false;
  }
  const mine = groups.filter((g) => g.agents.some((a) => a.length >= 3 && a !== "*" && agent.includes(a)));
  const rules = (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  return {
    allows(path: string): boolean {
      let best: { allow: boolean; path: string } | null = null;
      for (const r of rules) {
        if (!path.startsWith(r.path)) continue;
        if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
      }
      return best ? best.allow : true;
    },
  };
}

// ── Extraction ────────────────────────────────────────────────────────────────────────────
const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isLocal = (c: number) => isAlnum(c) || c === 46 || c === 95 || c === 43 || c === 45; // . _ + -
const isDomain = (c: number) => isAlnum(c) || c === 46 || c === 45;
const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

const FILE_TLDS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "css", "js", "mjs", "ico", "woff", "woff2", "ttf", "eot", "map", "json", "xml", "pdf", "mp4", "webm", "mov", "zip"]);
const JUNK_DOMAINS = new Set([
  "example.com", "example.org", "example.net", "domain.com", "yourdomain.com", "email.com", "mail.com", "test.com", "sentry.io", "wixpress.com",
  "sentry-next.wixpress.com", "sentry.wixpress.com", "godaddy.com", "schema.org", "w3.org", "placeholder.com",
]);

function validEmail(local: string, domain: string): string | null {
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((l) => !l || l.startsWith("-") || l.endsWith("-"))) return null;
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || tld.length > 24 || FILE_TLDS.has(tld)) return null;
  for (let i = 0; i < tld.length; i++) {
    const c = tld.charCodeAt(i);
    if (!(c >= 97 && c <= 122)) return null;
  }
  if (JUNK_DOMAINS.has(domain) || [...JUNK_DOMAINS].some((j) => domain.endsWith(`.${j}`))) return null;
  return `${local}@${domain}`;
}

/** Email addresses printed in a text or a page, lowercased, in order, without duplicates. */
export function extractEmails(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const n = text.length;
  let from = 0;
  for (;;) {
    const at = text.indexOf("@", from);
    if (at < 0) break;
    from = at + 1;
    let a = at;
    while (a > 0 && at - a < 64 && isLocal(text.charCodeAt(a - 1))) a--;
    // "mailto:%20info@brand.com": the two hex digits belong to the escape, not the address.
    if (a >= 1 && text.charCodeAt(a - 1) === 37 && at - a >= 2 && isHex(text.charCodeAt(a)) && isHex(text.charCodeAt(a + 1))) a += 2;
    let b = at + 1;
    while (b < n && b - at - 1 < 255 && isDomain(text.charCodeAt(b))) b++;
    let local = text.slice(a, at).toLowerCase();
    let domain = text.slice(at + 1, b).toLowerCase();
    while (local.startsWith(".") || local.startsWith("-")) local = local.slice(1);
    while (domain.endsWith(".") || domain.endsWith("-")) domain = domain.slice(0, -1);
    const email = validEmail(local, domain);
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
      if (out.length >= 200) break;
    }
    from = Math.max(from, b);
  }
  return out;
}

/** Values of an attribute like href="…" / href='…', by indexOf (no regex over the page). */
function attrValues(html: string, needle: string, max: number): string[] {
  const out: string[] = [];
  const lower = html.toLowerCase();
  let from = 0;
  while (out.length < max) {
    const i = lower.indexOf(needle, from);
    if (i < 0) break;
    const start = i + needle.length;
    const quote = html[start - 1];
    const end = html.indexOf(quote, start);
    from = start;
    if (end < 0 || end - start > 600) continue;
    out.push(html.slice(start, end));
    from = end + 1;
  }
  return out;
}

/** tel: numbers linked on a page. */
export function extractPhones(html: string): string[] {
  const out: string[] = [];
  for (const q of ['href="', "href='"]) {
    for (const v of attrValues(html, q, 400)) {
      if (!v.toLowerCase().startsWith("tel:")) continue;
      let p = v.slice(4).trim();
      try {
        p = decodeURIComponent(p);
      } catch {
        /* keep as written */
      }
      p = p.replace(/\s+/g, " ").trim();
      const digits = p.replace(/\D/g, "").length;
      if (digits >= 8 && digits <= 15 && /^[+0-9][0-9 ()\-.]{6,24}$/.test(p) && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

const WANTED_PATH = ["contact", "about", "press", "media", "advertis", "partner", "reach", "connect", "team"];

/** Same-site links that look like a contact / about / press page, in page order. */
export function contactLinks(html: string, base: URL): string[] {
  const out: string[] = [];
  const host = base.hostname.replace(/^www\./, "");
  for (const q of ['href="', "href='"]) {
    for (const v of attrValues(html, q, 800)) {
      if (!v || v.startsWith("#") || /^(mailto|tel|javascript|data):/i.test(v)) continue;
      let u: URL;
      try {
        u = new URL(v, base);
      } catch {
        continue;
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.hostname.replace(/^www\./, "") !== host) continue;
      const path = u.pathname.toLowerCase();
      if (!WANTED_PATH.some((w) => path.includes(w))) continue;
      if (/\.(pdf|jpg|jpeg|png|gif|zip|mp4)$/i.test(path)) continue;
      const clean = `${u.protocol}//${u.host}${u.pathname}`;
      if (!out.includes(clean)) out.push(clean);
    }
  }
  return out;
}

const NOT_FOR_OUTREACH = new Set([
  "careers", "career", "jobs", "job", "hr", "recruit", "recruitment", "recruiting", "hiring", "support", "help", "helpdesk", "customercare", "customerservice",
  "customersupport", "customer", "care", "service", "services", "privacy", "legal", "abuse", "noreply", "no-reply", "donotreply", "do-not-reply", "billing", "accounts",
  "account", "invoice", "invoices", "orders", "order", "returns", "refunds", "webmaster", "postmaster", "hostmaster", "security", "dpo", "grievance", "grievances",
  "compliance", "unsubscribe", "newsletter", "notifications", "alerts", "feedback", "complaints", "admin", "administrator", "it", "tech", "dev", "developers",
  "investors", "investor", "ir", "cs", "shop", "store", "warranty", "nodal",
]);
const MARKETING = new Set(["marketing", "mktg", "brand", "brands", "branding", "influencer", "influencers", "creators", "creator", "social", "digital", "growth", "campaign", "campaigns"]);
const PARTNERSHIP = new Set(["partnerships", "partnership", "partner", "partners", "collab", "collabs", "collaboration", "collaborations", "alliances", "bd", "bizdev", "business", "sales", "advertise", "advertising", "ads", "sponsorship", "sponsorships"]);
const PR = new Set(["pr", "press", "media", "communications", "communication", "comms", "publicity"]);
/**
 * "talent@", "bookings@", "artists@": at a brand that is the hiring desk; at a talent manager, an
 * agency or a production house it is exactly who books the celebrity. So it depends on the party.
 */
const TALENT_DESK = new Set(["talent", "talents", "booking", "bookings", "artist", "artists", "management", "mgmt", "manager"]);
/** The party kinds whose talent / bookings mailbox is the business contact. */
export const TALENT_DESK_KINDS: ReadonlySet<string> = new Set(["creator", "management", "agency", "pr_agency", "production_house"]);
const GENERAL = new Set(["info", "hello", "hi", "hey", "contact", "contactus", "connect", "enquiry", "enquiries", "inquiry", "inquiries", "query", "queries", "reach", "reachus", "team", "office", "mail", "email", "write", "talk", "namaste"]);

/**
 * What a mailbox is for, from its name. Null = not for outreach (support, careers, privacy,
 * grievance …): those are never stored.
 */
export function classifyMailbox(email: string, partyKind?: string | null): { role: string | null; decisionMaker: boolean; score: number } | null {
  const local = email.slice(0, email.indexOf("@")).toLowerCase();
  const parts = local.split(/[._+\-]/).filter(Boolean);
  const all = [local, ...parts];
  if (all.some((p) => NOT_FOR_OUTREACH.has(p))) return null;
  if (all.some((p) => TALENT_DESK.has(p))) return partyKind && TALENT_DESK_KINDS.has(partyKind) ? { role: "Talent bookings", decisionMaker: true, score: 88 } : null;
  if (all.some((p) => MARKETING.has(p))) return { role: "Marketing", decisionMaker: true, score: 90 };
  if (all.some((p) => PARTNERSHIP.has(p))) return { role: "Business development", decisionMaker: true, score: 85 };
  if (all.some((p) => PR.has(p))) return { role: "PR", decisionMaker: false, score: 70 };
  if (all.some((p) => GENERAL.has(p))) return { role: "General enquiries", decisionMaker: false, score: 50 };
  // Anything else reads like a person's own mailbox: kept, with no role and no name guessed.
  return { role: null, decisionMaker: false, score: 40 };
}

/** Contacts found in a text that Meta gave us (an Instagram bio). */
export function contactsInText(text: string | null | undefined, sourceUrl: string, partyKind?: string | null): FoundContact[] {
  if (!text) return [];
  const out: FoundContact[] = [];
  for (const email of extractEmails(text.slice(0, 5000))) {
    const c = classifyMailbox(email, partyKind);
    if (c) out.push({ email, phone: null, sourceUrl, role: c.role, decisionMaker: c.decisionMaker, score: c.score });
  }
  return out.slice(0, 5);
}

const sleepFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Read a party's own website for public business contacts. Never throws. */
export async function scanSite(website: string, fetchText: FetchText = fetchPublicText, sleep: (ms: number) => Promise<void> = sleepFor, partyKind?: string | null): Promise<SiteScanResult> {
  let base: URL;
  try {
    base = new URL(website);
  } catch {
    return { ok: false, pages: 0, contacts: [], note: "That isn't a website address." };
  }
  const headers = { "User-Agent": UA, Accept: "text/html,text/plain;q=0.8,*/*;q=0.1" };
  let robots = { allows: (_p: string) => true };
  try {
    const r = await fetchText(`${base.protocol}//${base.host}/robots.txt`, { timeoutMs: TIMEOUT_MS, maxBytes: ROBOTS_BYTES, headers });
    if (r.status >= 200 && r.status < 300) robots = parseRobots(r.text);
    // 4xx = the site has no robots.txt: nothing is disallowed. 5xx = it can't tell us: stay out.
    else if (r.status >= 500) return { ok: false, pages: 0, contacts: [], note: "The site's robots.txt couldn't be read, so the site was left alone. Try again later." };
  } catch (e) {
    if (e instanceof BlockedUrlError) return { ok: false, pages: 0, contacts: [], note: "That address can't be read (it isn't a public website)." };
    return { ok: false, pages: 0, contacts: [], note: "The website couldn't be reached." };
  }

  const queue: string[] = [`${base.protocol}//${base.host}${base.pathname || "/"}`];
  const visited = new Set<string>();
  const found = new Map<string, FoundContact>();
  const phones: FoundContact[] = [];
  let pages = 0;
  let blocked = 0;
  while (queue.length && pages < 1 + EXTRA_PAGES) {
    const url = queue.shift()!;
    if (visited.has(url)) continue;
    visited.add(url);
    let path = "/";
    try {
      path = new URL(url).pathname || "/";
    } catch {
      continue;
    }
    if (!robots.allows(path)) {
      blocked++;
      continue;
    }
    if (pages > 0) await sleep(PAUSE_MS);
    let page: { url: string; status: number; text: string };
    try {
      page = await fetchText(url, { timeoutMs: TIMEOUT_MS, maxBytes: PAGE_BYTES, headers });
    } catch {
      continue;
    }
    pages++;
    if (page.status < 200 || page.status >= 300 || !page.text) continue;
    // A redirect to another site (a parked domain, a link-in-bio page) is not this party's website.
    let landed: URL;
    try {
      landed = new URL(page.url);
    } catch {
      continue;
    }
    if (landed.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "")) continue;
    for (const email of extractEmails(page.text)) {
      if (found.has(email)) continue;
      const c = classifyMailbox(email, partyKind);
      if (c) found.set(email, { email, phone: null, sourceUrl: page.url, role: c.role, decisionMaker: c.decisionMaker, score: c.score });
    }
    for (const p of extractPhones(page.text)) {
      if (phones.length < MAX_PHONES && !phones.some((x) => x.phone === p)) phones.push({ email: null, phone: p, sourceUrl: page.url, role: "Phone (website)", decisionMaker: false, score: 10 });
    }
    if (pages === 1) for (const l of contactLinks(page.text, landed).slice(0, EXTRA_PAGES * 2)) if (!visited.has(l)) queue.push(l);
  }
  const contacts = [...[...found.values()].sort((a, b) => b.score - a.score).slice(0, MAX_EMAILS), ...phones];
  if (!pages) return { ok: false, pages: 0, contacts: [], note: blocked ? "The site's robots.txt asks robots to stay out, so it was left alone." : "The website couldn't be reached." };
  return { ok: true, pages, contacts, note: null };
}
