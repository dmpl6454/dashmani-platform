/**
 * Outreach — public contacts from a party's own website (services/outreach/site-scan.ts) and the
 * mail-failure classifier (mailer.ts). Pure: no database rows, a fake fetch.
 */
import { describe, it, expect } from "vitest";
import { classifyMailbox, contactLinks, contactsInText, extractEmails, extractPhones, parseRobots, scanSite, type FetchText } from "../src/services/outreach/site-scan";
import { buildOutreachMail, classifySendFailure } from "../src/services/outreach/mailer";
import { BlockedUrlError } from "../src/utils/public-fetch";

type Page = { status?: number; text?: string; url?: string; location?: string } | Error;
/**
 * A site as a map of URL → page. Every request is recorded. Like the real fetcher, a redirect is
 * followed unless the caller asks for `followRedirects: false` (then it comes back with its location).
 */
function site(pages: Record<string, Page>, seen: string[] = []): FetchText {
  const get = async (raw: string, follow: boolean, hops: number): Promise<{ url: string; status: number; text: string; location?: string }> => {
    seen.push(raw);
    const p = pages[raw];
    if (p instanceof Error) throw p;
    if (!p) return { url: raw, status: 404, text: "" };
    const status = p.status ?? 200;
    if (status >= 300 && status < 400 && p.location) {
      if (!follow) return { url: raw, status, text: "", location: p.location };
      if (hops >= 3) throw new BlockedUrlError("Too many redirects");
      return get(new URL(p.location, raw).toString(), follow, hops + 1);
    }
    return { url: p.url ?? raw, status, text: p.text ?? "" };
  };
  return (async (raw: string, opts?: { followRedirects?: boolean }) => get(raw, opts?.followRedirects !== false, 0)) as FetchText;
}
const noSleep = async () => {};

describe("outreach site scan: extraction", () => {
  it("finds addresses in text and mailto links, and skips files, placeholders and junk", () => {
    const html = `
      <a href="mailto:Partnerships@Brand.com?subject=Hi">Write to us</a> or marketing@brand.co.in.
      <a href="mailto:%20press@brand.com">press</a>
      <img src="/logo@2x.png"> <script>var s="abc@sentry.io"; var t = "user@example.com"</script>
      firstname.lastname@brand.com, hello@brand.com. trailing-dot@brand.com.
      not@an-email, @handle, a@b, x@y.c`;
    expect(extractEmails(html)).toEqual(["partnerships@brand.com", "marketing@brand.co.in", "press@brand.com", "firstname.lastname@brand.com", "hello@brand.com", "trailing-dot@brand.com"]);
  });

  it("classifies a mailbox by its name and leaves out the ones that are not for business", () => {
    expect(classifyMailbox("marketing@brand.com")).toMatchObject({ role: "Marketing", decisionMaker: true });
    expect(classifyMailbox("brand.partnerships@brand.com")).toMatchObject({ role: "Marketing" });
    expect(classifyMailbox("collabs@brand.com")).toMatchObject({ role: "Business development", decisionMaker: true });
    expect(classifyMailbox("press@brand.com")).toMatchObject({ role: "PR", decisionMaker: false });
    expect(classifyMailbox("hello@brand.com")).toMatchObject({ role: "General enquiries" });
    expect(classifyMailbox("rahul.sharma@brand.com")).toMatchObject({ role: null, decisionMaker: false });
    // A talent / bookings desk: the hiring desk at a brand, the business contact at a talent manager.
    for (const who of ["talent@x.com", "bookings@x.com", "artist.management@x.com"]) {
      expect(classifyMailbox(who)).toBeNull();
      expect(classifyMailbox(who, "brand")).toBeNull();
      expect(classifyMailbox(who, "management")).toMatchObject({ role: "Talent bookings", decisionMaker: true });
      expect(classifyMailbox(who, "creator")).toMatchObject({ role: "Talent bookings" });
    }
    // …but a recruiting mailbox stays out whoever the party is.
    expect(classifyMailbox("careers@x.com", "management")).toBeNull();
    for (const no of ["careers@brand.com", "support@brand.com", "customer.care@brand.com", "privacy@brand.com", "grievance.officer@brand.com", "no-reply@brand.com", "hr@brand.com"]) {
      expect(classifyMailbox(no)).toBeNull();
    }
  });

  it("reads tel: links and same-site contact pages only", () => {
    const html = `<a href="tel:+91 22 4000 1234">call</a> <a href='tel:12'>x</a> <a href="tel:%2B919876543210">m</a>
      <a href="/contact-us">Contact</a> <a href="https://www.brand.com/about/team?x=1">About</a> <a href="https://other.com/contact">Other</a>
      <a href="/press-kit.pdf">kit</a> <a href="#contact">jump</a> <a href="mailto:a@brand.com">mail</a> <a href="/products">Products</a>`;
    expect(extractPhones(html)).toEqual(["+91 22 4000 1234", "+919876543210"]);
    expect(contactLinks(html, new URL("https://brand.com/"))).toEqual(["https://brand.com/contact-us", "https://www.brand.com/about/team"]);
  });

  it("reads an Instagram bio for a business address", () => {
    expect(contactsInText("Dog food 🐶 | Collabs: collabs@drools.com | support@drools.com", "https://www.instagram.com/droolsindia/")).toEqual([
      { email: "collabs@drools.com", phone: null, sourceUrl: "https://www.instagram.com/droolsindia/", role: "Business development", decisionMaker: true, score: 85 },
    ]);
    expect(contactsInText(null, "x")).toEqual([]);
  });

  it("stays fast on a hostile page (no regex runs over the page)", () => {
    const started = Date.now();
    const hostile = `${"a".repeat(100_000)}@${"b".repeat(100_000)}${"@a.".repeat(30_000)}${'href="'.repeat(20_000)}${"<a href='tel:".repeat(5_000)}`;
    extractEmails(hostile);
    extractPhones(hostile);
    contactLinks(hostile, new URL("https://brand.com/"));
    parseRobots(`${"User-agent: *\nDisallow: /x\n".repeat(3_000)}`).allows("/x/y");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("outreach site scan: robots.txt", () => {
  it("obeys the * group, the longest rule wins, and an empty Disallow allows everything", () => {
    const r = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/press\nDisallow: /tmp/*.html # comment\n\nUser-agent: Googlebot\nDisallow: /\n");
    expect(r.allows("/")).toBe(true);
    expect(r.allows("/contact")).toBe(true);
    expect(r.allows("/private/x")).toBe(false);
    expect(r.allows("/private/press/kit")).toBe(true);
    expect(r.allows("/tmp/a.html")).toBe(false);
    expect(parseRobots("User-agent: *\nDisallow:\n").allows("/anything")).toBe(true);
    expect(parseRobots("").allows("/anything")).toBe(true);
  });

  it("reads * and $ the way the standard does: an Allow pattern never opens more than it says", () => {
    // "Home page only" — the common form. Cutting "Allow: /$" down to "Allow: /" opened the whole site.
    const homeOnly = parseRobots("User-agent: *\nDisallow: /\nAllow: /$");
    expect(homeOnly.allows("/")).toBe(true);
    expect(homeOnly.allows("/contact")).toBe(false);
    const htmlOnly = parseRobots("User-agent: *\nDisallow: /\nAllow: /*.html");
    expect(htmlOnly.allows("/contact-us")).toBe(false);
    expect(htmlOnly.allows("/about.html")).toBe(true);
    const rules = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /private*/data");
    expect(rules.allows("/kit.pdf")).toBe(false);
    expect(rules.allows("/kit.pdf.html")).toBe(true);
    expect(rules.allows("/private-2024/data/x")).toBe(false);
    expect(rules.allows("/private-2024/info")).toBe(true);
    // An empty Allow or Disallow line says nothing either way.
    expect(parseRobots("User-agent: *\nDisallow:\nDisallow: /team").allows("/team")).toBe(false);
    expect(parseRobots("User-agent: *\nAllow:\nDisallow: /").allows("/contact")).toBe(false);
  });

  it("matches a hostile robots.txt in linear time", () => {
    const t = Date.now();
    const r = parseRobots(`User-agent: *\n${"Disallow: /a*a*a*a*a*a*a*a*a*a*b\n".repeat(2000)}`);
    expect(r.allows(`/${"a".repeat(2000)}`)).toBe(true);
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("obeys a group that names our own robot instead of the * group", () => {
    const r = parseRobots("User-agent: *\nAllow: /\n\nUser-agent: DigitalSukoonBot\nDisallow: /\n");
    expect(r.allows("/contact")).toBe(false);
  });
});

describe("outreach site scan: reading a site", () => {
  it("reads the home page and its contact pages, keeps where each address was found, and stays on the site", async () => {
    const seen: string[] = [];
    const r = await scanSite(
      "https://brand.com",
      site(
        {
          "https://brand.com/robots.txt": { text: "User-agent: *\nDisallow: /about\n" },
          "https://brand.com/": { text: `<a href="/contact">c</a> <a href="/about">a</a> <a href="https://elsewhere.com/contact">x</a> hello@brand.com` },
          "https://brand.com/contact": { text: `<a href="mailto:marketing@brand.com">m</a> <a href="tel:+91 22 4000 1234">t</a> careers@brand.com` },
        },
        seen,
      ),
      noSleep,
    );
    expect(r.ok).toBe(true);
    expect(r.pages).toBe(2);
    expect(r.contacts).toEqual([
      { email: "marketing@brand.com", phone: null, sourceUrl: "https://brand.com/contact", role: "Marketing", decisionMaker: true, score: 90 },
      { email: "hello@brand.com", phone: null, sourceUrl: "https://brand.com/", role: "General enquiries", decisionMaker: false, score: 50 },
      { email: null, phone: "+91 22 4000 1234", sourceUrl: "https://brand.com/contact", role: "Phone (website)", decisionMaker: false, score: 10 },
    ]);
    // /about is disallowed, the other site is never requested.
    expect(seen).toEqual(["https://brand.com/robots.txt", "https://brand.com/", "https://brand.com/contact"]);
  });

  it("leaves a site alone when robots.txt says so, can't be read, or the address isn't public", async () => {
    const all = await scanSite("https://brand.com", site({ "https://brand.com/robots.txt": { text: "User-agent: *\nDisallow: /\n" } }), noSleep);
    expect(all).toMatchObject({ ok: false, pages: 0 });
    expect(all.note).toMatch(/robots\.txt asks robots to stay out/);
    const down = await scanSite("https://brand.com", site({ "https://brand.com/robots.txt": { status: 503 } }), noSleep);
    expect(down.note).toMatch(/robots\.txt couldn't be read/);
    const blocked = await scanSite("http://10.0.0.5", site({ "http://10.0.0.5/robots.txt": new BlockedUrlError("private") }), noSleep);
    expect(blocked.note).toMatch(/isn't a public website/);
    const seen: string[] = [];
    await scanSite("https://brand.com", site({ "https://brand.com/robots.txt": { status: 503 } }, seen), noSleep);
    expect(seen).toEqual(["https://brand.com/robots.txt"]);
  });

  it("checks robots.txt for every redirect, and never follows one off the site", async () => {
    const seen: string[] = [];
    const r = await scanSite(
      "https://brand.com",
      site(
        {
          "https://brand.com/robots.txt": { text: "User-agent: *\nDisallow: /members/" },
          "https://brand.com/": { text: `<a href="/contact">Contact</a> <a href="/about">About</a> <a href="/press">Press</a> hello@brand.com` },
          "https://brand.com/contact": { status: 301, location: "/members/contact" },
          "https://brand.com/members/contact": { text: "secret@brand.com" },
          "https://brand.com/about": { status: 302, location: "https://partner-site.com/team" },
          "https://partner-site.com/team": { text: "bd@partner-site.com" },
          "https://brand.com/press": { status: 301, location: "https://www.brand.com/press-room" },
          "https://www.brand.com/press-room": { text: "press@brand.com" },
        },
        seen,
      ),
      noSleep,
    );
    expect(seen).not.toContain("https://brand.com/members/contact");
    expect(seen).not.toContain("https://partner-site.com/team");
    // A redirect inside the same site that robots.txt allows is followed.
    expect(r.contacts.map((c) => c.email)).toEqual(["press@brand.com", "hello@brand.com"]);
  });

  it("on a link-in-bio or marketplace page, reads only that page's part of the site and keeps none of the host's own mailboxes", async () => {
    const seen: string[] = [];
    const r = await scanSite(
      "https://beacons.ai/creatorx",
      site(
        {
          "https://beacons.ai/robots.txt": { text: "" },
          "https://beacons.ai/creatorx": { text: `Business: creatorx.collabs@gmail.com <a href="/about">About Beacons</a> <a href="/creatorx/contact">Contact me</a> partnerships@beacons.ai` },
          "https://beacons.ai/creatorx/contact": { text: "Management: talent@creatorxmgmt.in" },
          "https://beacons.ai/about": { text: "partnerships@beacons.ai" },
        },
        seen,
      ),
      noSleep,
      "creator",
    );
    expect(seen).not.toContain("https://beacons.ai/about");
    expect(seen).toContain("https://beacons.ai/creatorx/contact");
    expect(r.contacts.map((c) => c.email).sort()).toEqual(["creatorx.collabs@gmail.com", "talent@creatorxmgmt.in"]);
    // The marketplace itself, as a brand's own site, is read normally.
    const nykaa = await scanSite("https://nykaa.com", site({ "https://nykaa.com/": { text: "partnerships@nykaa.com" } }), noSleep);
    expect(nykaa.contacts.map((c) => c.email)).toEqual(["partnerships@nykaa.com"]);
  });

  it("keeps the query when it follows a redirect, and a page it never read is not counted", async () => {
    const seen: string[] = [];
    const r = await scanSite(
      "https://brand.com",
      site({ "https://brand.com/robots.txt": { text: "" }, "https://brand.com/": { status: 302, location: "/?lang=en" }, "https://brand.com/?lang=en": { text: "marketing@brand.com" } }, seen),
      noSleep,
    );
    expect(r.contacts.map((c) => c.email)).toEqual(["marketing@brand.com"]);
    // robots.txt matches the query too.
    const blocked = await scanSite(
      "https://brand.com",
      site({ "https://brand.com/robots.txt": { text: "User-agent: *\nDisallow: /*?" }, "https://brand.com/": { status: 302, location: "/?lang=en" }, "https://brand.com/?lang=en": { text: "marketing@brand.com" } }),
      noSleep,
    );
    expect(blocked.contacts).toEqual([]);
    // A redirect loop never reads a page: the site "couldn't be reached", it was not read.
    const loop = await scanSite("https://brand.com", site({ "https://brand.com/robots.txt": { text: "" }, "https://brand.com/": { status: 302, location: "/" } }), noSleep);
    expect(loop).toMatchObject({ ok: false, pages: 0 });
  });

  it("ignores a page that redirected to another site (a parked domain, a link-in-bio page)", async () => {
    const r = await scanSite("https://brand.com", site({ "https://brand.com/": { url: "https://parking.example/landing", text: "sales@parking.example" } }), noSleep);
    expect(r.contacts).toEqual([]);
    expect(r.pages).toBe(1);
  });
});

describe("outreach mailer", () => {
  it("decides whether a failed send could have gone out", () => {
    const e = (o: Record<string, unknown>) => Object.assign(new Error(String(o.message ?? "x")), o);
    // Before the message was handed over: safe to retry.
    expect(classifySendFailure(e({ code: "EAUTH", message: "Invalid login" }))).toMatchObject({ kind: "transport", outage: "auth" });
    expect(classifySendFailure(e({ code: "EDNS" }))).toMatchObject({ kind: "transport" });
    expect(classifySendFailure(e({ code: "ETIMEDOUT", message: "Connection timeout" }))).toMatchObject({ kind: "transport" });
    expect(classifySendFailure(e({ code: "ESOCKET", message: "connect ECONNREFUSED 1.2.3.4:587" }))).toMatchObject({ kind: "transport" });
    expect(classifySendFailure(e({ code: "EENVELOPE", command: "MAIL FROM", responseCode: 550, message: "5.7.1 sender blocked" }))).toMatchObject({ kind: "transport", outage: "account" });
    expect(classifySendFailure(e({ code: "EENVELOPE", command: "RCPT TO", responseCode: 421, message: "4.7.0 try later" }))).toMatchObject({ kind: "transport", outage: "account" });
    expect(classifySendFailure(e({ code: "EMESSAGE", responseCode: 550, response: "550 5.4.5 Daily user sending limit exceeded", message: "limit" }))).toMatchObject({ kind: "transport", outage: "limit" });
    // The address itself was refused: final for that address.
    expect(classifySendFailure(e({ code: "EENVELOPE", command: "RCPT TO", responseCode: 550, message: "5.1.1 no such user" }))).toMatchObject({ kind: "recipient" });
    // The server answered and did not accept the message.
    expect(classifySendFailure(e({ code: "EMESSAGE", command: "DATA", responseCode: 552, message: "message too large" }))).toMatchObject({ kind: "message", permanent: true });
    expect(classifySendFailure(e({ code: "EMESSAGE", command: "DATA", responseCode: 451, message: "temporary" }))).toMatchObject({ kind: "message", permanent: false });
    // Nobody knows: never retried automatically.
    expect(classifySendFailure(e({ code: "ETIMEDOUT", message: "Timeout" }))).toMatchObject({ kind: "ambiguous" });
    expect(classifySendFailure(e({ code: "ESOCKET", message: "Connection closed unexpectedly" }))).toMatchObject({ kind: "ambiguous" });
    expect(classifySendFailure(e({ code: "EOUTREACHTIMEOUT" }))).toMatchObject({ kind: "ambiguous" });
    expect(classifySendFailure(new Error("something odd"))).toMatchObject({ kind: "ambiguous" });
  });

  it("builds a plain email with the footer, the postal address and an unsubscribe header", () => {
    process.env.OUTREACH_SMTP_USER = "outreach@digitalsukoon.com";
    try {
      const m = buildOutreachMail(
        { to: "marketing@brand.com", subject: "Your Drools placement\r\nBcc: x@y.com", body: "Hi <b>Team</b>,\n\nKapil" },
        { senderName: 'Kapil "K"\r\n', footer: "Reply “no” and we won't write again.", postalAddress: "Digital Sukoon, Mumbai", replyTo: null },
      );
      expect(m.from).toBe('"Kapil K" <outreach@digitalsukoon.com>');
      expect(m.subject).toBe("Your Drools placement Bcc: x@y.com");
      expect(m.text).toBe("Hi <b>Team</b>,\n\nKapil\n\n--\nReply “no” and we won't write again.\nDigital Sukoon, Mumbai");
      expect(m.html).toContain("Hi &lt;b&gt;Team&lt;/b&gt;,<br><br>Kapil");
      expect(m.replyTo).toBe("outreach@digitalsukoon.com");
      expect(m.headers).toEqual({ "List-Unsubscribe": "<mailto:outreach@digitalsukoon.com?subject=unsubscribe>" });
    } finally {
      delete process.env.OUTREACH_SMTP_USER;
    }
  });
});
