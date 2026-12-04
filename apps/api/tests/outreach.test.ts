/**
 * Outreach (sales portal /outreach) — routes, the approval rule, the email sender against a fake
 * mailer, the background reader against a fake Graph and a fake website, and the AI writer filter.
 * Spec: docs/superpowers/specs/2026-12-02-sales-outreach-design.md.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import app from "../src/app";
import { encryptToken } from "../src/utils/token-crypto";
import { runOutreachEmailTick, __resetOutreachEmailWorker, OUTREACH_EMAIL_BLOCK_KEY } from "../src/services/outreach/email.worker";
import { runOutreachDiscoveryTick, __resetOutreachDiscovery } from "../src/services/outreach/discovery.worker";
import { setOutreachMailer, type OutreachMail } from "../src/services/outreach/mailer";
import { setOutreachAiWriter } from "../src/services/outreach/ai";
import { __resetOutreachMeta, readMedia, readProfile, type GraphFn } from "../src/services/outreach/meta";
import { OUTREACH_SETTINGS_KEY } from "../src/services/outreach/settings";
import type { FetchText } from "../src/services/outreach/site-scan";
import { createTestRole, createTestUser, generateClientToken, generateToken } from "./helpers";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const BASE = "/v1/sales/outreach";
const IST = 330 * 60_000;
const YEAR = new Date(Date.now() + IST).getUTCFullYear();
const DAY = `${YEAR}-01-19`;
const REEL = "https://www.instagram.com/someactor/reel/ABC123xyz/";
const PRD_MESSAGE = "Hi Drools Team,\n\nWe saw your Drools placement on 19 Jan. We can put that same campaign in front of 300M+ views a day across our network.\n\nHappy to talk tomorrow if useful.\n\n+91 60001 89766\nKapil";

/** The next Mon–Fri at `hhmm` India time that is still ahead of the real clock. */
function nextWeekdayAt(hour: number, minute = 0): Date {
  const start = new Date(Date.now() + IST);
  for (let i = 0; i < 9; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + i, hour, minute));
    const at = new Date(d.getTime() - IST);
    if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && at.getTime() > Date.now() + 5_000) return at;
  }
  throw new Error("no weekday found");
}

type Call = { path: string; fields: string; label: string };
const recent = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const ACCOUNTS: Record<string, { id: string; name: string; bio: string; followers: number; website?: string; media: Array<Record<string, unknown>> }> = {
  droolsindia: { id: "IG-DROOLS", name: "Drools India 🐾", bio: "Real nutrition. Collabs: collabs@drools.test | support@drools.test", followers: 250_000, website: "https://www.drools.test/", media: [] },
  busyactor: {
    id: "IG-BUSY", name: "Busy Actor", bio: "Actor.", followers: 900_000,
    media: [
      { id: "b3", permalink: "https://www.instagram.com/reel/BUSYPAID003/", caption: "Third with @brandthree #ad", media_product_type: "REELS", timestamp: recent(1) },
      { id: "b2", permalink: "https://www.instagram.com/reel/BUSYPAID002/", caption: "Second with @brandtwo #ad", media_product_type: "REELS", timestamp: recent(2) },
      { id: "b1", permalink: "https://www.instagram.com/reel/BUSYPAID001/", caption: "First with @brandone #ad", media_product_type: "REELS", timestamp: recent(3) },
    ],
  },
  someactor: {
    id: "IG-ACTOR", name: "Some Actor", bio: "Actor.", followers: 4_000_000,
    media: [
      { id: "m3", permalink: "https://www.instagram.com/p/ORGANIC0001/", caption: "Sunday with the family", media_product_type: "FEED", timestamp: recent(1) },
      { id: "m2", permalink: "https://www.instagram.com/reel/PAID000001/", caption: "Treat time with @droolsindia 🐶 #ad", media_product_type: "REELS", timestamp: recent(2) },
      { id: "m1", permalink: "https://www.instagram.com/reel/ABC123xyz/", caption: "Shoot day with @droolsindia and @the.agency #sponsored", media_product_type: "REELS", timestamp: `${DAY}T06:00:00+0000` },
      { id: "m0", permalink: "https://www.instagram.com/reel/OLDPAID0001/", caption: "Throwback with @oldbrand #ad", media_product_type: "REELS", timestamp: recent(40) },
    ],
  },
};

function fakeGraph(calls: Call[], opts: { rateLimit?: boolean; refuseWebsite?: boolean; usagePct?: number; branded?: unknown } = {}): GraphFn {
  return (async (path: string, params: Record<string, string | number | undefined>, _token: string, label: string) => {
    const fields = String(params.fields ?? "");
    calls.push({ path, fields, label });
    if (opts.rateLimit) return { ok: false, rateLimited: true, authInvalid: false, status: 400, usage: null, error: "(#4) Application request limit reached", errorCode: 4 };
    const ok = (data: unknown) => ({ ok: true, rateLimited: false, authInvalid: false, status: 200, usage: { source: "buc" as const, callCountPct: 5, usagePct: opts.usagePct ?? 5, regainMinutes: null }, data });
    const err = (code: number, error: string) => ({ ok: false, rateLimited: false, authInvalid: false, status: 400, usage: null, error, errorCode: code });
    if (path === "branded_content_search") return opts.branded === undefined ? err(10, "(#10) Application does not have permission for this action") : ok(opts.branded);
    if (path !== "IGBIZ") return err(100, `unexpected ${path}`);
    // Meta rejects `shortcode` inside business_discovery media (live, 2026-11-25): mirror that.
    if (/media[^{]*\{[^}]*\bshortcode\b/.test(fields)) return err(100, "(#100) Please read documentation for supported fields.");
    if (opts.refuseWebsite && fields.includes(",website")) return err(100, "(#100) Tried accessing nonexisting field (website) on node type (IGUser)");
    const handle = fields.match(/username\(([a-z0-9._]+)\)/)?.[1] ?? "";
    const a = ACCOUNTS[handle];
    if (!a) return err(110, "(#110) Cannot find User");
    const bd: Record<string, unknown> = { id: a.id, username: handle, name: a.name, biography: a.bio, followers_count: a.followers };
    if (fields.includes(",website") && a.website) bd.website = a.website;
    if (fields.includes("media.limit")) bd.media = { data: a.media };
    return ok({ business_discovery: bd });
  }) as GraphFn;
}

const SITE: Record<string, { status?: number; text?: string }> = {
  "https://www.drools.test/robots.txt": { status: 404 },
  "https://www.drools.test/": { text: `<a href="/contact-us">Contact</a> hello@drools.test` },
  "https://www.drools.test/contact-us": { text: `<a href="mailto:marketing@drools.test">Marketing</a> careers@drools.test <a href="tel:+91 22 4000 1234">call</a>` },
};
const fakeSite = (seen: string[]): FetchText =>
  (async (raw: string) => {
    seen.push(raw);
    const p = SITE[raw];
    return { url: raw, status: p?.status ?? (p ? 200 : 404), text: p?.text ?? "" };
  }) as FetchText;

describe("outreach", () => {
  let salesToken: string;
  let adminToken: string;
  let employeeToken: string;
  let clientToken: string;
  let salesId: string;
  const calls: Call[] = [];
  const mails: OutreachMail[] = [];
  let mailMode: "ok" | "refused" | "auth" | "ambiguous" | "temporary" | "content" | "rcptPolicy" | "rcptPolicyLater" | "tooBig" | "closing" = "ok";

  const get = (path: string, t = salesToken) => request(app).get(`${BASE}${path}`).set(auth(t));
  const post = (path: string, body: unknown = {}, t = salesToken) => request(app).post(`${BASE}${path}`).set(auth(t)).send(body as object);
  const put = (path: string, body: unknown = {}, t = salesToken) => request(app).put(`${BASE}${path}`).set(auth(t)).send(body as object);
  const patch = (path: string, body: unknown = {}, t = salesToken) => request(app).patch(`${BASE}${path}`).set(auth(t)).send(body as object);
  const del = (path: string, t = salesToken) => request(app).delete(`${BASE}${path}`).set(auth(t));
  /** What an approver's screen shows for a message right now (its updatedAt). */
  const seenOf = async (id: string) => (await prisma.outreachMessage.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt.toISOString();
  /** Approve as someone who has the message open as it is now. */
  const approve = async (id: string, body: Record<string, unknown> = {}, t = salesToken) => post(`/messages/${id}/approve`, { seen: await seenOf(id), ...body }, t);
  const tick = (opts: Parameters<typeof fakeGraph>[1] = {}, seen: string[] = []) => runOutreachDiscoveryTick({ graph: fakeGraph(calls, opts), fetchText: fakeSite(seen), sleep: async () => {} });

  beforeEach(async () => {
    __resetOutreachDiscovery();
    __resetOutreachEmailWorker();
    __resetOutreachMeta();
    calls.length = 0;
    mails.length = 0;
    mailMode = "ok";
    await prisma.systemSetting.deleteMany({ where: { key: { in: [OUTREACH_SETTINGS_KEY, OUTREACH_EMAIL_BLOCK_KEY] } } });
    await createTestRole("Sales", ["view", "manage"].map((action) => ({ resource: "sales", action, scope: "global" })));
    await createTestRole("Admin", ["view", "manage", "approve"].map((action) => ({ resource: "sales", action, scope: "global" })));
    await createTestRole("Employee", [{ resource: "tasks", action: "view", scope: "own" }]);
    const s = await createTestUser({ roleNames: ["Sales"], name: "Sales Person" });
    const a = await createTestUser({ roleNames: ["Admin"], name: "Admin Person" });
    const e = await createTestUser({ roleNames: ["Employee"] });
    salesId = s.id;
    salesToken = generateToken(s.id, s.email, ["Sales"]);
    adminToken = generateToken(a.id, a.email, ["Admin"]);
    employeeToken = generateToken(e.id, e.email, ["Employee"]);
    clientToken = generateClientToken("00000000-0000-4000-8000-000000000001", "client@example.com");
    const conn = await prisma.metaConnection.create({ data: { metaUserId: "fbuser1", connectedById: s.id, userTokenEnc: encryptToken("USER-TOKEN") } });
    await prisma.metaAsset.create({ data: { connectionId: conn.id, kind: "INSTAGRAM_ACCOUNT", metaId: "IGBIZ", name: "Our Page", username: "ourpage", followerCount: 50_000 } });
    setOutreachMailer({
      sendMail: async (m) => {
        if (mailMode === "refused") throw Object.assign(new Error("550 5.1.1 The email account does not exist"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 550 });
        if (mailMode === "auth") throw Object.assign(new Error("Invalid login: 535 5.7.8"), { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 });
        if (mailMode === "ambiguous") throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
        if (mailMode === "temporary") throw Object.assign(new Error("451 4.3.0 try again"), { code: "EMESSAGE", command: "DATA", responseCode: 451 });
        // Gmail's content block, and a recipient domain's policy refusal: about THIS message, not the mailbox.
        if (mailMode === "content") throw Object.assign(new Error("Message failed: 552-5.7.0 This message was blocked because its content presents a potential security issue"), { code: "EMESSAGE", command: "DATA", responseCode: 552, response: "552-5.7.0 This message was blocked because its content presents a potential security issue" });
        if (mailMode === "tooBig") throw Object.assign(new Error("Message failed: 552 5.3.4 Message size exceeds fixed limit"), { code: "EMESSAGE", command: "DATA", responseCode: 552, response: "552 5.3.4 Message size exceeds fixed limit" });
        if (mailMode === "rcptPolicyLater") throw Object.assign(new Error("Recipient command failed: 451 4.7.1 Try again later"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 451, response: "451 4.7.1 Try again later" });
        // 421: the server is closing the connection — an outage of the mailbox, not of this email.
        if (mailMode === "closing") throw Object.assign(new Error("Message failed: 421 4.7.0 Try again later, closing connection."), { code: "EMESSAGE", command: "DATA", responseCode: 421, response: "421 4.7.0 Try again later, closing connection." });
        if (mailMode === "rcptPolicy") throw Object.assign(new Error("Recipient command failed: 550 5.7.1 Recipient address rejected: Access denied"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 550, response: "550 5.7.1 Recipient address rejected: Access denied" });
        mails.push(m);
        return { messageId: `<${mails.length}@outreach.test>` };
      },
    });
  });
  afterEach(() => {
    setOutreachMailer(null);
    setOutreachAiWriter(null);
    vi.unstubAllEnvs();
    __resetOutreachDiscovery();
    __resetOutreachEmailWorker();
  });

  const emailOn = () => {
    vi.stubEnv("OUTREACH_SMTP_USER", "outreach@digitalsukoon.test");
    vi.stubEnv("OUTREACH_SMTP_PASS", "app-password");
  };

  async function newLead(extra: Record<string, unknown> = {}): Promise<O.OutreachLead> {
    const r = await post("/leads", { url: REEL, brandName: "Drools", brandNameVerified: true, brandHandle: "@droolsindia", postedOn: DAY, ...extra });
    expect(r.status).toBe(201);
    return (await get(`/leads/${r.body.data.id}`)).body.data;
  }
  const brandOf = (l: O.OutreachLead) => l.links.find((x) => x.role === "brand")!;
  async function withContact(l: O.OutreachLead, email = "marketing@drools.test"): Promise<string> {
    const r = await post(`/parties/${brandOf(l).party.id}/contacts`, { name: "Rahul Sharma", role: "Marketing head", email, isDecisionMaker: true });
    expect(r.status).toBe(201);
    return (r.body.data as O.OutreachPartyPage).party.contacts.find((c) => c.email === email)!.id;
  }
  /** A lead with a verified brand contact and an approved email to it. */
  async function approvedEmail(email = "marketing@drools.test", leadExtra: Record<string, unknown> = {}): Promise<{ lead: O.OutreachLead; messageId: string; contactId: string }> {
    const lead = await newLead(leadExtra);
    const contactId = await withContact(lead, email);
    const m = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil" });
    expect(m.status).toBe(201);
    const ok = await approve(m.body.data.id, {}, adminToken);
    expect(ok.status).toBe(200);
    return { lead, messageId: m.body.data.id, contactId };
  }

  // ── Gates ─────────────────────────────────────────────────────────────────────────────
  it("is for the sales team: no token 401, an employee without the Sales role and a client 403", async () => {
    expect((await request(app).get(`${BASE}/leads`)).status).toBe(401);
    expect((await get("/leads", employeeToken)).status).toBe(403);
    expect((await get("/leads", clientToken)).status).toBe(403);
    expect((await post("/leads", { brandName: "X" }, employeeToken)).status).toBe(403);
    expect((await get("/leads")).status).toBe(200);
    expect((await get("/settings")).body.data.capabilities).toMatchObject({ canManage: true, canApprove: false, canAdmin: false, emailConfigured: false, metaConnected: true, aiConfigured: false });
    expect((await get("/settings", adminToken)).body.data.capabilities).toMatchObject({ canApprove: true, canAdmin: true });
  });

  // ── Leads ─────────────────────────────────────────────────────────────────────────────
  it("adds a lead from a campaign link: one lead per post, the brand and the creator linked as verified", async () => {
    const lead = await newLead({ caption: "Shoot day with @droolsindia and @the.agency #sponsored", paidLabelSeen: false });
    expect(lead).toMatchObject({ platform: "instagram", url: "https://www.instagram.com/reel/ABC123xyz/", postedOn: DAY, classification: "likely_paid", status: "new", source: "manual", ownerHandle: "someactor" });
    expect(lead.brand).toMatchObject({ name: "Drools", handle: "droolsindia" });
    expect(lead.creator).toMatchObject({ handle: "someactor" });
    expect(lead.links.map((l) => [l.role, l.verified, l.party.igHandle])).toEqual([["brand", true, "droolsindia"], ["creator", true, "someactor"], ["mentioned", false, "the.agency"]]);
    expect(brandOf(lead).party.nameVerified).toBe(true);
    expect(lead.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining(["#sponsored"]));

    // The same post again (another tracking token, no username in the link): the same lead, not a second one.
    const again = await post("/leads", { url: "https://instagram.com/reel/ABC123xyz/?igsh=zzz", brandName: "Drools" });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ id: lead.id, created: false });
    expect(await prisma.outreachCampaign.count()).toBe(1);
    expect(await prisma.outreachParty.count()).toBe(3);

    const list = (await get("/leads?q=drools")).body.data as O.Paged<O.OutreachLeadRow>;
    expect(list.total).toBe(1);
    expect(list.rows[0]).toMatchObject({ id: lead.id, brand: { name: "Drools" }, messageCount: 0, owner: "Sales Person" });
    expect(((await get("/leads?status=won")).body.data as O.Paged<O.OutreachLeadRow>).total).toBe(0);
  });

  it("an account only seen tagged in a caption is 'not classified' until a person says what it is", async () => {
    const lead = await newLead({ caption: "Shoot day with @the.agency and @later.brand #ad" });
    const tagged = (l: O.OutreachLead, h: string) => l.links.find((x) => x.party.igHandle === h)!;
    // The brand and the creator were named by a person; the tags are placeholders, not facts.
    expect(lead.links.map((l) => `${l.party.igHandle}:${l.party.kindConfirmed}`).sort()).toEqual(["droolsindia:true", "later.brand:false", "someactor:true", "the.agency:false"]);
    // Tags made in one go share a timestamp: their order must still be the same on every read.
    const orderOf = async () => ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).links.map((l) => l.party.igHandle).join();
    expect(new Set(await Promise.all([orderOf(), orderOf(), orderOf(), orderOf()])).size).toBe(1);
    const dir = async (kind: string) => ((await get(`/parties?kind=${kind}`)).body.data as O.Paged<O.OutreachPartyRow>).rows.map((r) => r.igHandle).sort();
    expect(await dir("brand")).toEqual(["droolsindia"]);
    expect(await dir("unclassified")).toEqual(["later.brand", "the.agency"]);

    // Editing another field leaves it unclassified: nothing confirms a placeholder by accident.
    const page = (await patch(`/parties/${tagged(lead, "the.agency").party.id}`, { website: "https://agency.example" })).body.data as O.OutreachPartyPage;
    expect(page.party).toMatchObject({ kindConfirmed: false, website: "https://agency.example" });

    // Saying what it is on the lead settles the party's kind.
    const after = (await patch(`/leads/${lead.id}/parties/${tagged(lead, "the.agency").id}`, { role: "agency" })).body.data as O.OutreachLead;
    expect(tagged(after, "the.agency").party).toMatchObject({ kind: "agency", kindConfirmed: true });
    expect(await dir("agency")).toEqual(["the.agency"]);

    // Naming a so-far-tagged account as the brand of another campaign settles it too.
    const second = await post("/leads", { url: "https://www.instagram.com/someactor/reel/SECOND12345/", brandHandle: "@later.brand" });
    expect(second.status).toBe(201);
    expect(await dir("unclassified")).toEqual([]);
    expect(await dir("brand")).toEqual(["droolsindia", "later.brand"]);
    // …and a later tag never un-settles it or changes what it is.
    await post("/leads", { url: "https://www.instagram.com/someactor/reel/THIRD123456/", caption: "With @the.agency again #ad" });
    expect(await dir("agency")).toEqual(["the.agency"]);
  });

  it("refuses a profile link as a campaign, and adds several links at once", async () => {
    const bad = await post("/leads", { url: "https://www.instagram.com/droolsindia/" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/profile link/);
    const bulk = await post("/leads/bulk", { text: `${REEL} @someactor\nhttps://www.instagram.com/p/XYZ98765/\nnot a link\nhttps://www.instagram.com/reel/ABC123xyz/` });
    expect(bulk.status).toBe(201);
    expect(bulk.body.data).toMatchObject({ created: 2, existing: 1 });
    expect(bulk.body.data.invalid).toHaveLength(1);
  });

  it("a person's own classification is kept; handing it back returns the rules' answer", async () => {
    const lead = await newLead({ caption: "Dinner with @droolsindia" });
    expect(lead.classification).toBe("organic");
    const seen = (await patch(`/leads/${lead.id}`, { paidLabelSeen: true })).body.data as O.OutreachLead;
    expect(seen).toMatchObject({ classification: "confirmed_partnership", classificationBy: "rules", confidence: 95 });
    const hand = (await patch(`/leads/${lead.id}`, { classification: "confirmed_ad" })).body.data as O.OutreachLead;
    expect(hand).toMatchObject({ classification: "confirmed_ad", classificationBy: "staff" });
    // New signals refresh the evidence but not a person's label.
    expect(((await patch(`/leads/${lead.id}`, { paidLabelSeen: false })).body.data as O.OutreachLead).classification).toBe("confirmed_ad");
    expect(((await patch(`/leads/${lead.id}`, { classification: null })).body.data as O.OutreachLead)).toMatchObject({ classification: "organic", classificationBy: "rules" });
  });

  // ── Variations and the approval rule ─────────────────────────────────────────────────
  it("offers the PRD's message for a verified brand, and the handle greeting when the name isn't verified", async () => {
    const lead = await newLead();
    const v = (await post(`/leads/${lead.id}/variants`, { partyId: brandOf(lead).party.id, channel: "instagram_dm" })).body.data as O.VariantsResponse;
    expect(v.variants[0]).toMatchObject({ origin: "template", templateKey: "brand-placement", body: PRD_MESSAGE, subject: null });
    expect(v.variants[0].lint).toEqual({ errors: [], warnings: [] });
    expect(v.variables.brand_name).toEqual({ value: "Drools", why: null });
    expect(v.to).toEqual({ address: null, handle: "droolsindia" });
    expect(v.ai).toEqual({ status: "none", note: null });

    await patch(`/parties/${brandOf(lead).party.id}`, { nameVerified: false });
    const h = (await post(`/leads/${lead.id}/variants`, { partyId: brandOf(lead).party.id, channel: "instagram_dm" })).body.data as O.VariantsResponse;
    // The creator who posted it is a verified part of the campaign, so the "celebrity campaign" wording is offered too.
    expect(h.variants.map((x) => x.templateKey)).toEqual(["brand-amplify", "brand-celebrity-campaign", "brand-campaign"]);
    expect(h.variants[0].body.startsWith("Hi Team @droolsindia,\n\nWe saw your recent placement on 19 Jan.")).toBe(true);
    expect(h.unusable.find((u) => u.templateKey === "brand-placement")?.why).toEqual(["The brand's name isn't verified yet."]);
    // A party that isn't on the lead can't be written to.
    expect((await post(`/leads/${lead.id}/variants`, { partyId: "00000000-0000-4000-8000-000000000009", channel: "email" })).status).toBe(400);
  });

  it("nothing is approved with an error, by someone who may not approve, or with an unread warning", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contactId = await withContact(lead);
    const draft = await post(`/leads/${lead.id}/messages`, { partyId, contactId, channel: "email", subject: "Your Drools placement", body: "Hi {contact_name},\n\nHope you are doing well. We reach 900M views a day.\n\nKapil" });
    expect(draft.status).toBe(201);
    const id = draft.body.data.id as string;
    expect(draft.body.data).toMatchObject({ status: "draft", toAddress: "marketing@drools.test", recipientType: "brand" });
    expect((draft.body.data as O.OutreachMessageView).lint.errors.map((e) => e.code)).toEqual(["UNRESOLVED"]);

    // The Sales role drafts; by default only an admin approves.
    const noRight = await approve(id, {});
    expect(noRight.status).toBe(403);
    expect(noRight.body.error.code).toBe("CANNOT_APPROVE");
    // An admin can't approve a message with an unresolved placeholder either.
    const notReady = await approve(id, {}, adminToken);
    expect(notReady.status).toBe(422);
    expect(notReady.body.error).toMatchObject({ code: "MESSAGE_NOT_READY" });
    expect(notReady.body.error.message).toContain("{contact_name}");

    const fixed = (await patch(`/messages/${id}`, { body: "Hi Rahul,\n\nHope you are doing well. We reach 900M views a day and 2 crore followers.\n\nKapil" })).body.data as O.OutreachMessageView;
    expect(fixed.lint.errors).toEqual([]);
    expect(fixed.lint.warnings.map((w) => w.code).sort()).toEqual(["GENERIC_OPENER", "UNAPPROVED_CLAIM", "UNAPPROVED_CLAIM"]);
    // Each warning is ticked on its own: ticking one claim doesn't tick the other, and a code alone ticks nothing.
    const keys = fixed.lint.warnings.map(O.warningKey);
    const oneClaim = keys.filter((k) => !k.startsWith("UNAPPROVED_CLAIM:") || k.includes("900M"));
    for (const ack of [["GENERIC_OPENER", "UNAPPROVED_CLAIM"], oneClaim]) {
      const unread = await approve(id, { ack }, adminToken);
      expect(unread.status).toBe(409);
      expect(unread.body.error.code).toBe("WARNINGS_NOT_ACKNOWLEDGED");
    }
    const ok = await approve(id, { ack: keys }, adminToken);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: "approved", approvedBy: "Admin Person" });

    // Approved text is locked; taking the approval back unlocks it.
    expect((await patch(`/messages/${id}`, { body: "changed" })).status).toBe(409);
    expect((await del(`/messages/${id}`)).status).toBe(409);
    expect(((await post(`/messages/${id}/unapprove`)).body.data as O.OutreachMessageView)).toMatchObject({ status: "draft", approvedBy: null });
    expect((await patch(`/messages/${id}`, { body: "Hi Rahul,\n\nKapil" })).status).toBe(200);

    // With the setting changed, the Sales role may approve.
    const settings = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect((await put("/settings", { ...settings, approver: "sales" })).status).toBe(403);
    expect((await put("/settings", { ...settings, approver: "sales" }, adminToken)).status).toBe(200);
    expect((await approve(id, {})).status).toBe(200);
  });

  it("approval is of the text the approver read: a draft edited since they opened it is refused, one by one and in bulk", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const draft = (await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    // The approver has the draft open. A colleague then rewrites it — clean text, so every check still passes.
    const edited = (await patch(`/messages/${draft.id}`, { body: PRD_MESSAGE.replace("Happy to talk tomorrow if useful.", "Call me today.") })).body.data as O.OutreachMessageView;
    expect(edited.lint).toEqual({ errors: [], warnings: [] });
    expect(edited.updatedAt).not.toBe(draft.updatedAt);

    const stale = await post(`/messages/${draft.id}/approve`, { seen: draft.updatedAt }, adminToken);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("MESSAGE_CHANGED");
    const bulk = (await post("/messages/approve", { items: [{ id: draft.id, seen: draft.updatedAt }] }, adminToken)).body.data;
    expect(bulk.approved).toEqual([]);
    expect(bulk.skipped[0].reason).toMatch(/changed after you opened it/);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("draft");
    // A caller that doesn't say what it read can't approve at all.
    expect((await post(`/messages/${draft.id}/approve`, {}, adminToken)).status).toBe(400);
    // Having read the new text, the approver approves it.
    expect((await post(`/messages/${draft.id}/approve`, { seen: edited.updatedAt }, adminToken)).status).toBe(200);
  });

  it("a message to a recipient whose part in the campaign is not verified, or with no address, can't be approved", async () => {
    const lead = await newLead({ caption: "With @droolsindia and @the.agency #ad" });
    const agency = lead.links.find((l) => l.party.igHandle === "the.agency")!;
    const dm = await post(`/leads/${lead.id}/messages`, { partyId: agency.party.id, channel: "instagram_dm", body: "Hi,\n\nWe came across your recent campaign.\n\nKapil" });
    expect((dm.body.data as O.OutreachMessageView).lint.errors.map((e) => e.code)).toEqual(["RECIPIENT_UNVERIFIED"]);
    expect((await approve(dm.body.data.id, {}, adminToken)).status).toBe(422);
    // A person says what the tagged account is and verifies it: the same message now passes.
    const linked = (await patch(`/leads/${lead.id}/parties/${agency.id}`, { role: "agency", verified: true })).body.data as O.OutreachLead;
    expect(linked.links.find((l) => l.id === agency.id)).toMatchObject({ role: "agency", verified: true });
    expect(linked.links.find((l) => l.id === agency.id)!.party.kind).toBe("agency");
    expect((await approve(dm.body.data.id, {}, adminToken)).status).toBe(200);

    const email = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, channel: "email", subject: "Hello", body: "Hi Drools Team,\n\nKapil" });
    expect((email.body.data as O.OutreachMessageView).lint.errors.map((e) => e.code)).toEqual(["NO_ADDRESS"]);
    expect((await approve(email.body.data.id, {}, adminToken)).status).toBe(422);
  });

  // ── The email sender ──────────────────────────────────────────────────────────────────
  it("sends nothing without the dedicated outreach mailbox", async () => {
    await approvedEmail();
    const r = await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(r.sent).toBe(0);
    expect(r.hold).toMatch(/isn't set up/);
    expect(mails).toEqual([]);
    expect((await get("/summary")).body.data).toMatchObject({ queuedEmails: 1, emailHold: expect.stringMatching(/isn't set up/) });
  });

  it("sends an approved email once, with the footer, and moves the lead to contacted", async () => {
    emailOn();
    const { lead, messageId } = await approvedEmail();
    const now = nextWeekdayAt(12);
    expect(await runOutreachEmailTick({ now: () => now })).toEqual({ sent: 1, hold: null });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: "marketing@drools.test", subject: "Your Drools placement on 19 Jan", from: '"Kapil" <outreach@digitalsukoon.test>' });
    expect(mails[0].text).toContain("We saw your Drools placement on 19 Jan.");
    expect(mails[0].text).toContain("Digital Sukoon Private Limited, 702, Parinee I");
    const after = (await get(`/leads/${lead.id}`)).body.data as O.OutreachLead;
    expect(after.status).toBe("contacted");
    expect(after.messages[0]).toMatchObject({ id: messageId, status: "sent", sentByHand: false });
    // Nothing left to send, and the same email never goes twice.
    expect((await runOutreachEmailTick({ now: () => new Date(now.getTime() + 10 * 60_000) })).sent).toBe(0);
    expect(mails).toHaveLength(1);
  });

  it("keeps to the hours, the gap between emails and the daily cap", async () => {
    emailOn();
    await approvedEmail("a@drools.test");
    await approvedEmail("b@drools.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    await approvedEmail("c@drools.test", { url: "https://www.instagram.com/reel/THIRD000001/" });
    const night = await runOutreachEmailTick({ now: () => nextWeekdayAt(22) });
    expect(night.sent).toBe(0);
    expect(night.hold).toMatch(/10:00–18:00 India time/);
    const noon = nextWeekdayAt(12);
    expect((await runOutreachEmailTick({ now: () => noon })).sent).toBe(1);
    // 30 seconds later: inside the 120-second gap.
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 30_000) })).sent).toBe(0);
    const settings = (await get("/settings")).body.data.settings as O.OutreachSettings;
    await put("/settings", { ...settings, email: { ...settings.email, dailyCap: 2 } }, adminToken);
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 5 * 60_000) })).sent).toBe(1);
    const capped = await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 10 * 60_000) });
    expect(capped.sent).toBe(0);
    expect(capped.hold).toMatch(/limit of 2 emails/);
    expect(mails.map((m) => m.to)).toEqual(["a@drools.test", "b@drools.test"]);
  });

  it("two emails to one address never both go out unseen: flagged at approval, held back at send time", async () => {
    emailOn();
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contactId = await withContact(lead, "rahul@drools.test");
    const write = async (body: string) => (await post(`/leads/${lead.id}/messages`, { partyId, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body })).body.data as O.OutreachMessageView;
    const a = await write("Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil");
    const b = await write("Hi Rahul,\n\nWe saw your Drools placement on 19 Jan, and liked it.\n\nKapil");
    // Bulk approve: the first goes through; the second now carries a warning a person has to read.
    const bulk = (await post("/messages/approve", { items: [a, b].map((m) => ({ id: m.id, seen: m.updatedAt })) }, adminToken)).body.data;
    expect(bulk.approved).toEqual([a.id]);
    expect(bulk.skipped[0].reason).toMatch(/already waiting to go out/);
    // Two approvers at the same moment could still approve both unseen (simulated straight in the database).
    await prisma.outreachMessage.update({ where: { id: b.id }, data: { status: "approved", approvedAt: new Date(Date.now() + 1000), ackWarnings: [] } });
    const noon = nextWeekdayAt(12);
    expect((await runOutreachEmailTick({ now: () => noon })).sent).toBe(1);
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 5 * 60_000) })).sent).toBe(0);
    const held = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: b.id } });
    expect(held).toMatchObject({ status: "draft" });
    expect(held.lastError).toMatch(/already got an email from us/);
    expect(mails.map((m) => m.text.slice(0, 60))).toHaveLength(1);
    // A person reads it, still wants it sent, and ticks the warning: then it goes.
    const bView = ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((m) => m.id === b.id)!;
    expect(bView.lint.warnings.map((w) => w.code)).toContain("RECENTLY_CONTACTED");
    expect((await post(`/messages/${b.id}/approve`, { seen: bView.updatedAt, ack: bView.lint.warnings.map(O.warningKey) }, adminToken)).status).toBe(200);
    // The sender's clock here is a test noon: the re-approval (and its check) happened after that email went out.
    const reApproved = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: b.id }, select: { ackWarnings: true } });
    const later = new Date(noon.getTime() + 6 * 60_000);
    await prisma.outreachMessage.update({ where: { id: b.id }, data: { approvedAt: later, ackWarnings: { ...(reApproved.ackWarnings as object), checkedAt: later.toISOString() } } });
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 10 * 60_000) })).sent).toBe(1);
    expect(mails).toHaveLength(2);
  });

  it("an approved email whose contact changed can't go out; one whose contact was removed goes back to a draft", async () => {
    emailOn();
    const { lead, messageId, contactId } = await approvedEmail("old@drools.test");
    const mine = async () => ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((m) => m.id === messageId)!;
    // The address changed: the approved email goes back to a draft to the new address, to be read again.
    expect((await patch(`/contacts/${contactId}`, { email: "new@drools.test" })).status).toBe(200);
    const moved = await mine();
    expect(moved).toMatchObject({ status: "draft", toAddress: "new@drools.test" });
    expect(moved.lastError).toMatch(/address changed/);
    // An approval that still holds an old address (it raced the change) fails its checks, and the sender holds it back.
    await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "approved", approvedAt: new Date(), nextAttemptAt: new Date(), toAddress: "old@drools.test" } });
    expect((await mine()).lint.errors.map((e) => e.code)).toContain("CONTACT_CHANGED");
    expect((await runOutreachEmailTick({ now: () => nextWeekdayAt(12) })).sent).toBe(0);
    expect((await mine()).status).toBe("draft");
    // Its address removed: an approved email to it can't go out either.
    await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "approved", approvedAt: new Date(), nextAttemptAt: new Date(), toAddress: "new@drools.test" } });
    await prisma.outreachContact.update({ where: { id: contactId }, data: { email: null } });
    expect((await mine()).lint.errors.map((e) => e.code)).toContain("CONTACT_CHANGED");
    __resetOutreachEmailWorker();
    expect((await runOutreachEmailTick({ now: () => nextWeekdayAt(12) })).sent).toBe(0);
    expect((await mine()).status).toBe("draft");
    // Clearing the address through the API takes an approval back by itself.
    await prisma.outreachContact.update({ where: { id: contactId }, data: { email: "new@drools.test" } });
    await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "approved", approvedAt: new Date(), nextAttemptAt: new Date(), toAddress: "new@drools.test" } });
    expect((await patch(`/contacts/${contactId}`, { email: null })).status).toBe(200);
    expect(await mine()).toMatchObject({ status: "draft", toAddress: null });
    // The contact is removed: the approval is taken back and nothing is sent.
    await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "approved", approvedAt: new Date(), nextAttemptAt: new Date(), toAddress: "old@drools.test" } });
    expect((await del(`/contacts/${contactId}`)).status).toBe(200);
    const after = await mine();
    expect(after).toMatchObject({ status: "draft", toAddress: null, contactId: null });
    expect(after.lastError).toMatch(/contact was removed/);
    expect((await runOutreachEmailTick({ now: () => nextWeekdayAt(12) })).sent).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it("never writes a handle outside Instagram's characters into a Graph request", async () => {
    const seen: unknown[] = [];
    const graph = (async (...args: unknown[]) => {
      seen.push(args);
      return { ok: true, status: 200, data: {} };
    }) as unknown as GraphFn;
    const ctx = { graph, caller: { igId: "IGBIZ", token: "T" }, usage: { calls: 0, max: 10, maxPct: 0, regainMinutes: null, rateLimited: false } };
    expect(await readProfile("x){id}", ctx)).toMatchObject({ kind: "not_found" });
    expect(await readMedia("Bad Handle", ctx, { pages: 1, limit: 5 })).toMatchObject({ kind: "not_found" });
    expect(seen).toHaveLength(0);
  });

  it("re-checks at send time: a do-not-contact address or a closed lead is cancelled, never sent", async () => {
    emailOn();
    const one = await approvedEmail("a@drools.test");
    const two = await approvedEmail("b@other.test", { url: "https://www.instagram.com/reel/SECOND00001/", brandHandle: "otherbrand", brandName: "Other" });
    expect((await post("/suppressions", { kind: "domain", value: "drools.test", reason: "Asked us to stop" })).status).toBe(201);
    await put(`/leads/${two.lead.id}/status`, { status: "lost", note: "Not a fit" });
    const noon = nextWeekdayAt(12);
    await runOutreachEmailTick({ now: () => noon });
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 5 * 60_000) });
    expect(mails).toEqual([]);
    const a = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: one.messageId } });
    const b = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: two.messageId } });
    expect(a).toMatchObject({ status: "cancelled", lastError: "a@drools.test was put on the do-not-contact list." });
    expect(b.status).toBe("cancelled");
    expect(b.lastError).toMatch(/marked Lost/);
  });

  it("a link un-verified after approval sends the email back to draft instead of out", async () => {
    emailOn();
    const { lead, messageId } = await approvedEmail();
    await patch(`/leads/${lead.id}/parties/${brandOf(lead).id}`, { verified: false });
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toEqual([]);
    const m = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(m).toMatchObject({ status: "draft", approvedById: null });
    expect(m.lastError).toMatch(/no longer passes the checks/);
  });

  it("failures: a refused address is final, a login failure pauses and keeps the email, an unclear one is never retried", async () => {
    emailOn();
    const { messageId, contactId } = await approvedEmail();
    const noon = nextWeekdayAt(12);

    mailMode = "auth";
    const paused = await runOutreachEmailTick({ now: () => noon });
    expect(paused.hold).toMatch(/refused the login/);
    const kept = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(kept).toMatchObject({ status: "approved", attempts: 0 });
    // It is due again when the pause ends (15 minutes for a login failure).
    expect(kept.nextAttemptAt!.getTime()).toBe(noon.getTime() + 15 * 60_000);
    mailMode = "ok";
    // Still paused 5 minutes later; it resumes after the pause.
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 5 * 60_000) })).sent).toBe(0);

    __resetOutreachEmailWorker();
    const later = new Date(noon.getTime() + 16 * 60_000);
    mailMode = "temporary";
    await runOutreachEmailTick({ now: () => later });
    const retry = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(retry).toMatchObject({ status: "approved", attempts: 1 });
    expect(retry.nextAttemptAt!.getTime()).toBe(later.getTime() + 5 * 60_000);
    // Not yet due.
    expect((await runOutreachEmailTick({ now: () => new Date(later.getTime() + 60_000) })).sent).toBe(0);

    mailMode = "refused";
    await runOutreachEmailTick({ now: () => new Date(later.getTime() + 6 * 60_000) });
    const refused = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(refused.status).toBe("failed");
    expect(refused.lastError).toMatch(/refused this address/);
    expect((await prisma.outreachContact.findUniqueOrThrow({ where: { id: contactId } })).status).toBe("invalid");
    // Sending it again is refused while the address is marked invalid.
    expect((await post(`/messages/${messageId}/retry`, {}, adminToken)).status).toBe(422);
  });

  it("a mail server refusing one message never holds back the rest of the queue", async () => {
    emailOn();
    const first = await approvedEmail();
    const second = await approvedEmail("b@other.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    const noon = nextWeekdayAt(12);
    // 552 5.7.0 at DATA is a refusal of THIS email: it fails, and the mailbox is not paused.
    mailMode = "content";
    const r = await runOutreachEmailTick({ now: () => noon });
    expect(r.hold).toBeNull();
    const refused = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: first.messageId } });
    expect(refused.status).toBe("failed");
    expect(refused.lastError).toMatch(/didn't accept it: .*5\.7\.0/);
    // The contact is fine: only the message was refused.
    expect((await prisma.outreachContact.findUniqueOrThrow({ where: { id: first.contactId } })).status).not.toBe("invalid");
    mailMode = "ok";
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 5 * 60_000) })).sent).toBe(1);
    expect(mails.map((m) => m.to)).toEqual(["b@other.test"]);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: second.messageId } })).status).toBe("sent");

    // A recipient domain's 550 5.7.1 at RCPT TO fails that email without calling the address invalid.
    const third = await approvedEmail("c@third.test", { url: "https://www.instagram.com/reel/THIRD000001/" });
    mailMode = "rcptPolicy";
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 10 * 60_000) });
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: third.messageId } })).status).toBe("failed");
    expect((await prisma.outreachContact.findUniqueOrThrow({ where: { id: third.contactId } })).status).not.toBe("invalid");
  });

  it("three policy refusals in a row pause sending instead of failing the whole queue", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    mailMode = "content";
    for (let i = 0; i < 3; i++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + i * 5 * 60_000) });
    const after = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    const status = (id: string) => after.find((m) => m.id === id)!.status;
    expect([status(ids[0]), status(ids[1])]).toEqual(["failed", "failed"]);
    // The third went back to waiting, and the fourth was never tried.
    expect([status(ids[2]), status(ids[3])]).toEqual(["approved", "approved"]);
    const held = await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 15 * 60_000) });
    expect(held.hold).toMatch(/refused 3 different emails in a row/);
    expect(held.sent).toBe(0);
  });

  it("one email refused again and again uses its tries and fails; it never pauses the mailbox", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    mailMode = "rcptPolicyLater";
    // Tries at 12:00, then after 5, 20 and 60 minutes.
    for (const at of [0, 6, 27, 88]) {
      const r = await runOutreachEmailTick({ now: () => new Date(noon.getTime() + at * 60_000) });
      expect(r.hold).toBeNull();
    }
    const m = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(m.status).toBe("failed");
    expect(m.lastError).toMatch(/4\.7\.1/);
  });

  it("while the mail server keeps refusing for policy, approved emails wait instead of failing", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001", "FIV00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    mailMode = "content";
    for (let i = 0; i < 3; i++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + i * 5 * 60_000) });
    // The block goes on: each hour one email is tried, refused, and goes back to waiting.
    for (let h = 1; h <= 3; h++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + (10 + h * 61) * 60_000) });
    const rows = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    expect(ids.map((id) => rows.find((r) => r.id === id)!.status)).toEqual(["failed", "failed", "approved", "approved", "approved"]);
    // The mailbox is let through again: an email goes out.
    mailMode = "ok";
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + (10 + 4 * 61) * 60_000) })).sent).toBe(1);
  });

  it("during a block, the same email refused again is that email's problem: it fails instead of waiting for ever", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    mailMode = "content";
    for (let i = 0; i < 3; i++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + i * 5 * 60_000) });
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: ids[2] } })).status).toBe("approved");
    // An hour later it is the only email left and it is refused again: nothing else was refused in
    // between, so it is not the mailbox. It fails, and sending is not paused again.
    const r = await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 71 * 60_000) });
    expect(r.hold).toBeNull();
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: ids[2] } })).status).toBe("failed");
  });

  it("a block that lasts a day stops holding emails back: refused emails fail, so they show under Failed", async () => {
    emailOn();
    const settings = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect((await put("/settings", { ...settings, email: { ...settings.email, sendDays: [0, 1, 2, 3, 4, 5, 6], windowStart: "00:00", windowEnd: "23:59" } }, adminToken)).status).toBe(200);
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    mailMode = "content";
    for (let i = 0; i < 3; i++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + i * 5 * 60_000) });
    // The two left take turns: refused, back to waiting, an hour's pause.
    for (let h = 1; h <= 12; h++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + (10 + h * 61) * 60_000) });
    const status = async () => (await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } })).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map((m) => m.status);
    expect(await status()).toEqual(["failed", "failed", "approved", "approved"]);
    // A day after the block began, they stop waiting.
    for (let h = 13; h <= 26; h++) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + (10 + h * 61) * 60_000) });
    expect(await status()).toEqual(["failed", "failed", "failed", "failed"]);
  });

  it("an outage in the middle of a block doesn't end it: the emails held back keep waiting", async () => {
    emailOn();
    const settings = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect((await put("/settings", { ...settings, email: { ...settings.email, sendDays: [0, 1, 2, 3, 4, 5, 6], windowStart: "00:00", windowEnd: "23:59" } }, adminToken)).status).toBe(200);
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    mailMode = "content";
    for (const min of [0, 5, 10, 71]) await at(min); // two fail, two are held
    // One of the held emails meets the server closing the connection, then the block goes on.
    mailMode = "closing";
    await at(132);
    mailMode = "content";
    for (const min of [148, 209, 270, 331]) await at(min);
    const rows = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    expect(ids.map((id) => rows.find((r) => r.id === id)!.status)).toEqual(["failed", "failed", "approved", "approved"]);
  });

  it("an email's own outage right before its policy refusal doesn't end a block", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    mailMode = "content";
    await at(0);
    await at(5);
    // The third meets the server closing the connection, then (after the pause) is refused for policy:
    // it is the third different email refused, so it waits.
    mailMode = "closing";
    await at(10);
    mailMode = "content";
    const held = await at(26);
    expect(held.hold).toMatch(/refused 3 different emails in a row/);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: ids[2] } })).status).toBe("approved");
  });

  it("a restart in the middle of a block doesn't forget it: the pause holds and the next refused email waits", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001", "FIV00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    mailMode = "content";
    for (const min of [0, 5, 10]) await at(min); // two fail, the third is held for an hour
    // A deploy restarts the API.
    __resetOutreachEmailWorker();
    const paused = await at(30);
    expect(paused.hold).toMatch(/paused/);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: ids[3] } })).attempts).toBe(0);
    await at(71);
    const rows = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    expect(ids.map((id) => rows.find((r) => r.id === id)!.status)).toEqual(["failed", "failed", "approved", "approved", "approved"]);
    // An email going out ends the block, and the saved copy with it.
    mailMode = "ok";
    expect((await at(140)).sent).toBe(1);
    expect(JSON.parse((await prisma.systemSetting.findUniqueOrThrow({ where: { key: OUTREACH_EMAIL_BLOCK_KEY } })).value)).toMatchObject({ policyIds: [], blockSince: null });
  });

  it("another email tried between a held email's refusals keeps the block on, even after the held email's own outage", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    mailMode = "content";
    for (const min of [0, 5, 10]) await at(min); // two fail, the third is held
    mailMode = "tooBig";
    await at(71); // the fourth is tried, and fails for its own reason
    mailMode = "closing";
    await at(72); // the held one meets an outage (a 15-minute pause)
    mailMode = "content";
    const r = await at(88); // and is refused again: another email was tried in between, so it still waits
    expect(r.hold).toMatch(/refused 3 different emails in a row/);
    const rows = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    expect(ids.map((id) => rows.find((r) => r.id === id)!.status)).toEqual(["failed", "failed", "approved", "failed"]);
  });

  it("a database error in the check before sending puts the email back, never “may have gone out”", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    // ⚠️ Not vi.spyOn: restoring a spy on a Prisma delegate leaves the method undefined for the tests after.
    const campaigns = prisma.outreachCampaign as unknown as Record<string, unknown>;
    const original = campaigns.findUnique;
    campaigns.findUnique = () => Promise.reject(new Error("Timed out fetching a new connection from the connection pool"));
    try {
      await runOutreachEmailTick({ now: () => noon });
    } finally {
      campaigns.findUnique = original;
    }
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(back).toMatchObject({ status: "approved", attempts: 0, sentAt: null });
    expect(mails).toHaveLength(0);
    const r = await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 6 * 60_000) });
    expect(r.sent).toBe(1);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("sent");
  });

  /**
   * Replace one method of a Prisma delegate (or of the client) while `run` runs. `make` gets the
   * original. ⚠️ Not vi.spyOn: restoring a spy on a Prisma delegate leaves the method undefined
   * for the tests after.
   */
  async function withPatched<T>(target: object, name: string, make: (original: (...a: any[]) => any) => (...a: any[]) => any, run: () => Promise<T>): Promise<T> {
    const t = target as Record<string, unknown>;
    const original = t[name] as (...a: any[]) => any;
    t[name] = make((...a) => original.apply(target, a));
    try {
      return await run();
    } finally {
      t[name] = original;
    }
  }
  const dbDown = () => Promise.reject(new Error("Can't reach database server at `localhost:5432`"));

  it("when putting an email back fails too, the write is tried again and it is never marked “may have gone out”", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const row = () => prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    // The database goes away during the re-check: its read fails, and so does the write that puts the email back.
    const noPutBack = (original: (...a: any[]) => any) => (args: { data?: { status?: string } }) => (args?.data?.status === "approved" ? dbDown() : original(args));
    await withPatched(prisma.outreachCampaign, "findUnique", () => dbDown, () => withPatched(prisma.outreachMessage, "updateMany", noPutBack, () => at(0)));
    expect(await row()).toMatchObject({ status: "sending", sentAt: null });
    // Past its lock, with the write still failing: the mail server was never asked, so it is not swept.
    await withPatched(prisma.outreachMessage, "updateMany", noPutBack, () => at(6));
    expect(await row()).toMatchObject({ status: "sending", sentAt: null, lastError: null });
    expect(mails).toHaveLength(0);
    // The database is back: it is put back, without having used a try, and goes out.
    expect((await at(7)).sent).toBe(1);
    expect(await row()).toMatchObject({ status: "sent", attempts: 1 });
    expect(mails).toHaveLength(1);
  });

  it("when the write that stops an email fails, it is tried again: the email goes back to a draft, never “may have gone out”", async () => {
    emailOn();
    const { messageId, contactId } = await approvedEmail();
    // The contact's address changed behind the approval (straight in the database, as no screen can).
    await prisma.outreachContact.update({ where: { id: contactId }, data: { email: "new@drools.test" } });
    const noon = nextWeekdayAt(12);
    // The write that stops it (one transaction, with its trail row) fails once.
    let calls = 0;
    const failOnce = (original: (...a: any[]) => any) => (...a: any[]) => (calls++ === 0 ? dbDown() : original(...a));
    await withPatched(prisma, "$transaction", failOnce, () => runOutreachEmailTick({ now: () => noon }));
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("sending");
    expect(await prisma.outreachEvent.count({ where: { messageId, action: "message_returned" } })).toBe(0);
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 6 * 60_000) });
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(back).toMatchObject({ status: "draft", sentAt: null, attempts: 0 });
    expect(back.lastError).toMatch(/address changed/);
    expect(await prisma.outreachEvent.count({ where: { messageId, action: "message_returned" } })).toBe(1);
    expect(mails).toHaveLength(0);
  });

  it("an email that went out is never put back or sent twice when recording it fails", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    let calls = 0;
    // The mail server accepts it, then the database refuses the connection for the write that records it.
    const refuseOnce = (original: (...a: any[]) => any) => (...a: any[]) =>
      calls++ === 0 ? Promise.reject(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" })) : original(...a);
    const first = await withPatched(prisma, "$transaction", refuseOnce, () => runOutreachEmailTick({ now: () => noon }));
    expect(first.sent).toBe(1);
    expect(mails).toHaveLength(1);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("sending");
    // The next tick records it. It is not sent again, now or once its lock and any pause have run out.
    for (const min of [1, 10, 30]) await runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    expect(await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).toMatchObject({ status: "sent", lastError: null });
    expect(mails).toHaveLength(1);
    expect(await prisma.outreachEvent.count({ where: { messageId, action: "message_sent" } })).toBe(1);
  });

  it("an email that went out but can't be recorded yet holds the next one: the gap and the daily cap still count it", async () => {
    emailOn();
    const a = await approvedEmail("a@drools.test");
    const b = await approvedEmail("b@drools.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    const settings = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect((await put("/settings", { ...settings, email: { ...settings.email, dailyCap: 1 } }, adminToken)).status).toBe(200);
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const row = (id: string) => prisma.outreachMessage.findUniqueOrThrow({ where: { id } });
    // A busy pool: a transaction can't get a connection in time (P2028) while plain statements still can.
    const busy = () => () => Promise.reject(Object.assign(new Error("Transaction API error: Unable to start a transaction in the given time."), { code: "P2028" }));
    await withPatched(prisma, "$transaction", busy, async () => {
      expect((await at(0)).sent).toBe(1);
      expect(await row(a.messageId)).toMatchObject({ status: "sending", sentAt: null });
      // The record still can't be written. Until it is, the email that went out has no sent time for
      // the gap and the day's limit to count, so nothing else is claimed.
      for (const min of [1, 3, 5]) {
        const r = await at(min);
        expect(r.sent).toBe(0);
        expect(r.hold).toMatch(/still being recorded/);
      }
      expect(await row(b.messageId)).toMatchObject({ status: "approved", attempts: 0 });
    });
    expect(mails.map((m) => m.to)).toEqual(["a@drools.test"]);
    // The pool is free again: it is recorded with the time it went out, and it is the day's one email.
    const after = await at(6);
    expect(after.sent).toBe(0);
    expect(after.hold).toMatch(/limit of 1 emails/);
    const sent = await row(a.messageId);
    expect(sent.status).toBe("sent");
    expect(sent.sentAt!.getTime()).toBe(noon.getTime());
    expect(mails).toHaveLength(1);
    expect(await prisma.outreachEvent.count({ where: { messageId: a.messageId, action: "message_sent" } })).toBe(1);
  });

  it("an email that may have gone out but can't be recorded yet holds the next one too", async () => {
    emailOn();
    const a = await approvedEmail("a@drools.test");
    const b = await approvedEmail("b@drools.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    const noon = nextWeekdayAt(12);
    const at = (sec: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + sec * 1000) });
    const row = (id: string) => prisma.outreachMessage.findUniqueOrThrow({ where: { id } });
    // The record that it failed can't be written, as a transaction or as a plain statement.
    const noFailed = (original: (...a: any[]) => any) => (args: { where?: { id?: unknown }; data?: { status?: string } }) =>
      args?.where?.id === a.messageId && args?.data?.status === "failed" ? dbDown() : original(args);
    await withPatched(prisma, "$transaction", () => dbDown, () =>
      withPatched(prisma.outreachMessage, "updateMany", noFailed, async () => {
        // The connection drops mid-send: it may have gone out, and that isn't written down yet.
        mailMode = "ambiguous";
        await at(0);
        expect(await row(a.messageId)).toMatchObject({ status: "sending", sentAt: null });
        mailMode = "ok";
        const r = await at(60);
        expect(r.sent).toBe(0);
        expect(r.hold).toMatch(/still being recorded/);
      }),
    );
    expect(mails).toHaveLength(0);
    // Written down 90 seconds after it may have gone out: the two-minute gap counts from when it may have gone.
    expect((await at(90)).sent).toBe(0);
    const failed = await row(a.messageId);
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toMatch(/may have gone out/);
    expect(failed.sentAt!.getTime()).toBe(noon.getTime());
    expect(await row(b.messageId)).toMatchObject({ status: "approved", attempts: 0 });
    expect((await at(121)).sent).toBe(1);
    expect(mails.map((m) => m.to)).toEqual(["b@drools.test"]);
  });

  it("the writes that settle an email wait for a connection as long as a plain statement does", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const seen: Array<{ maxWait?: number; timeout?: number }> = [];
    const spy = (original: (...a: any[]) => any) => (fn: unknown, opts?: { maxWait?: number; timeout?: number }) => {
      seen.push(opts ?? {});
      return original(fn, opts);
    };
    expect((await withPatched(prisma, "$transaction", spy, () => runOutreachEmailTick({ now: () => nextWeekdayAt(12) }))).sent).toBe(1);
    expect(await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).toMatchObject({ status: "sent" });
    // A plain statement waits the pool's pool_timeout for a connection (20 s unless the database URL says otherwise).
    const poolWaitMs = Number(new URLSearchParams((process.env.DATABASE_URL ?? "").split("?")[1] ?? "").get("pool_timeout") ?? "20") * 1000;
    expect(seen.length).toBeGreaterThan(0);
    for (const o of seen) {
      expect(o.maxWait).toBeGreaterThan(poolWaitMs);
      expect(o.timeout).toBeGreaterThanOrEqual(60_000);
    }
  });

  it("a record that was written although its answer was lost isn't written twice", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    let calls = 0;
    // The transaction commits, then the connection drops before its answer arrives.
    const lostAnswer = (original: (...a: any[]) => any) => async (...a: any[]) => {
      const r = await original(...a);
      if (calls++ === 0) throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
      return r;
    };
    expect((await withPatched(prisma, "$transaction", lostAnswer, () => runOutreachEmailTick({ now: () => noon }))).sent).toBe(1);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("sent");
    // The next tick tries the write again, finds it done, and adds no second trail row.
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 60_000) });
    expect(await prisma.outreachEvent.count({ where: { messageId, action: "message_sent" } })).toBe(1);
    expect(mails).toHaveLength(1);
  });

  it("an email whose check before sending keeps failing says so on its card, and goes out once the check works", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const row = () => prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    await withPatched(prisma.outreachCampaign, "findUnique", () => dbDown, async () => {
      await at(0);
      await at(6);
      // Twice is a blip: nothing on the card yet.
      expect(await row()).toMatchObject({ status: "approved", attempts: 0, lastError: null });
      await at(27);
    });
    const stuck = await row();
    expect(stuck).toMatchObject({ status: "approved", attempts: 0, sentAt: null });
    expect(stuck.lastError).toMatch(/keep failing/);
    // It is tried hourly from then on.
    expect(stuck.nextAttemptAt!.getTime()).toBe(noon.getTime() + (27 + 60) * 60_000);
    expect((await at(88)).sent).toBe(1);
    expect(await row()).toMatchObject({ status: "sent", lastError: null });
  });

  it("the note that the checks keep failing goes once they pass, even when the mail server is down by then", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const row = () => prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    await withPatched(prisma.outreachCampaign, "findUnique", () => dbDown, async () => {
      for (const min of [0, 6, 27]) await at(min);
    });
    expect((await row()).lastError).toMatch(/keep failing/);
    // The checks pass now, but the mail server closes the connection: the email waits for that, not for the checks.
    mailMode = "closing";
    const r = await at(88);
    expect(r).toMatchObject({ sent: 0, hold: expect.stringMatching(/Sending resumes by itself/) });
    expect(await row()).toMatchObject({ status: "approved", attempts: 0, lastError: null });
  });

  it("that note goes when the approval is taken back or the email is cancelled, and a new approval starts a fresh count", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const row = () => prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    const failing = (mins: number[]) =>
      withPatched(prisma.outreachCampaign, "findUnique", () => dbDown, async () => {
        for (const min of mins) await at(min);
      });
    await failing([0, 6, 27]);
    expect((await row()).lastError).toMatch(/keep failing/);
    // Taken back: a draft is not "waiting", and nothing is "tried again every hour".
    expect((await post(`/messages/${messageId}/unapprove`)).status).toBe(200);
    expect(await row()).toMatchObject({ status: "draft", lastError: null });
    // Approved again: one failed check is a blip again, not the fourth in a row.
    expect((await approve(messageId, {}, adminToken)).status).toBe(200);
    await failing([30]);
    const again = await row();
    expect(again).toMatchObject({ status: "approved", attempts: 0, lastError: null });
    expect(again.nextAttemptAt!.getTime()).toBe(noon.getTime() + 35 * 60_000);
    await failing([36, 57]);
    expect((await row()).lastError).toMatch(/keep failing/);
    // Cancelled: the note goes too.
    expect((await post(`/messages/${messageId}/cancel`)).status).toBe(200);
    expect(await row()).toMatchObject({ status: "cancelled", lastError: null });
  });

  it("a failed read of the saved block is made again before anything is sent, and a failed save is made again", async () => {
    emailOn();
    const ids: string[] = [];
    for (const [i, url] of ["ONE00000001", "TWO00000001", "THR00000001", "FOU00000001", "FIV00000001"].entries()) {
      ids.push((await approvedEmail(`p${i}@x${i}.test`, { url: `https://www.instagram.com/reel/${url}/` })).messageId);
    }
    const noon = nextWeekdayAt(12);
    const at = (min: number) => runOutreachEmailTick({ now: () => new Date(noon.getTime() + min * 60_000) });
    const saved = async () => JSON.parse((await prisma.systemSetting.findUniqueOrThrow({ where: { key: OUTREACH_EMAIL_BLOCK_KEY } })).value) as { policyIds: string[] };
    const blockKeyOnly = (original: (...a: any[]) => any) => (args: { where?: { key?: string } }) => (args?.where?.key === OUTREACH_EMAIL_BLOCK_KEY ? dbDown() : original(args));
    mailMode = "content";
    for (const min of [0, 5, 10]) await at(min); // two fail, the third is held for an hour
    // A deploy restarts the API, and the first read of the saved block fails.
    __resetOutreachEmailWorker();
    await withPatched(prisma.systemSetting, "findUnique", blockKeyOnly, () => at(30));
    // Nothing was tried with the block unknown: the fourth email has not been handed to the mail server.
    expect(await prisma.outreachMessage.findUniqueOrThrow({ where: { id: ids[3] } })).toMatchObject({ status: "approved", attempts: 0 });
    expect((await at(31)).hold).toMatch(/paused/);
    await at(71);
    const rows = await prisma.outreachMessage.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    expect(ids.map((id) => rows.find((r) => r.id === id)!.status)).toEqual(["failed", "failed", "approved", "approved", "approved"]);
    // An email goes out and ends the block, but the write that clears the saved copy fails…
    mailMode = "ok";
    const sent = await withPatched(prisma.systemSetting, "upsert", blockKeyOnly, () => at(140));
    expect(sent.sent).toBe(1);
    expect((await saved()).policyIds.length).toBeGreaterThan(0);
    // …so it is cleared on the next tick, and the next restart finds no block.
    await at(141);
    expect(await saved()).toMatchObject({ policyIds: [], blockSince: null });
  });

  /** Another lead (another brand) with a contact at `email` and a draft email to it. */
  async function draftTo(email: string, brand: string, reel: string): Promise<{ lead: O.OutreachLead; messageId: string }> {
    const lead = await newLead({ url: `https://www.instagram.com/someactor/reel/${reel}/`, brandName: brand, brandHandle: `@${brand.toLowerCase()}india` });
    const contactId = await withContact(lead, email);
    const m = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, contactId, channel: "email", subject: `Your ${brand} placement on 19 Jan`, body: `Hi Rahul,\n\nWe saw your ${brand} placement on 19 Jan.\n\nKapil` });
    expect(m.status).toBe(201);
    return { lead, messageId: m.body.data.id };
  }
  const warningsOf = async (leadId: string, messageId: string): Promise<string[]> =>
    ((await get(`/leads/${leadId}`)).body.data as O.OutreachLead).messages.find((x) => x.id === messageId)!.lint.warnings.map(O.warningKey);

  it("Send again asks again about the email now queued to the same address", async () => {
    emailOn();
    const z = await approvedEmail("info@agency.test");
    const yesterday = new Date(Date.now() - 86_400_000);
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { approvedAt: yesterday, nextAttemptAt: yesterday } });
    const p = await draftTo("info@agency.test", "Pedigree", "PPP00000001");
    const pAck = await warningsOf(p.lead.id, p.messageId);
    expect(pAck.some((k) => k.startsWith("ALREADY_QUEUED:"))).toBe(true);
    expect((await approve(p.messageId, { ack: pAck }, adminToken)).status).toBe(200);
    // Z is cancelled, then P is refused for good.
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { status: "cancelled" } });
    mailMode = "tooBig";
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } })).status).toBe("failed");
    // Q, another email to the same address, is approved and waits.
    const q = await draftTo("info@agency.test", "Whiskas", "QQQ00000001");
    expect((await approve(q.messageId, {}, adminToken)).status).toBe(200);
    // Sending P again: what was ticked about Z does not cover Q.
    expect((await post(`/messages/${p.messageId}/retry`, { ack: [] }, adminToken)).status).toBe(409);
    expect((await post(`/messages/${p.messageId}/retry`, { ack: pAck }, adminToken)).status).toBe(409);
    const now = await warningsOf(p.lead.id, p.messageId);
    expect((await post(`/messages/${p.messageId}/retry`, { ack: now }, adminToken)).status).toBe(200);
  });

  it("an approval that knew of one queued email still stops for another email that reached the address after it", async () => {
    emailOn();
    const z = await approvedEmail("info@agency.test");
    const yesterday = new Date(Date.now() - 86_400_000);
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { approvedAt: yesterday, nextAttemptAt: yesterday } });
    const p = await draftTo("info@agency.test", "Pedigree", "PPP00000001");
    expect((await approve(p.messageId, { ack: await warningsOf(p.lead.id, p.messageId) }, adminToken)).status).toBe(200);
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { status: "cancelled" } });
    // W was approved after P and went out first (sent by hand).
    const w = await draftTo("info@agency.test", "Whiskas", "WWW00000001");
    expect((await approve(w.messageId, { ack: await warningsOf(w.lead.id, w.messageId) }, adminToken)).status).toBe(200);
    const pRow = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } });
    await prisma.outreachMessage.update({ where: { id: w.messageId }, data: { status: "sent", sentAt: new Date(), approvedAt: new Date(pRow.approvedAt!.getTime() + 60_000) } });
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toHaveLength(0);
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } });
    expect(back.status).toBe("draft");
    expect(back.lastError).toMatch(/already got an email/);
    // A draft holds no ticks: the next approver ticks the warnings again.
    expect(back.ackWarnings).toBeNull();
  });

  it("an approval covers only what its check saw: an email approved while it was being checked still stops it", async () => {
    emailOn();
    const z = await approvedEmail("info@agency.test");
    const yesterday = new Date(Date.now() - 86_400_000);
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { approvedAt: yesterday, nextAttemptAt: yesterday } });
    const p = await draftTo("info@agency.test", "Pedigree", "PPP00000001");
    const ack = await warningsOf(p.lead.id, p.messageId);
    expect(ack.some((k) => k.startsWith("ALREADY_QUEUED:"))).toBe(true);
    expect((await approve(p.messageId, { ack }, adminToken)).status).toBe(200);
    await prisma.outreachMessage.update({ where: { id: z.messageId }, data: { status: "cancelled" } });
    // W was approved by someone else after P's check read the queue but a moment before P's approval
    // was written, so its approval time is earlier than P's, and it went out first.
    const w = await draftTo("info@agency.test", "Whiskas", "WWW00000001");
    const pRow = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } });
    await prisma.outreachMessage.update({ where: { id: w.messageId }, data: { status: "sent", sentAt: new Date(), approvedAt: new Date(pRow.approvedAt!.getTime() - 1) } });
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toHaveLength(0);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } })).status).toBe("draft");
  });

  it("an approval that ticked an earlier email still stops for one sent while it was being checked", async () => {
    emailOn();
    const y = await approvedEmail("info@agency.test");
    await prisma.outreachMessage.update({ where: { id: y.messageId }, data: { status: "sent", sentAt: new Date(Date.now() - 86_400_000) } });
    const p = await draftTo("info@agency.test", "Pedigree", "PPP00000001");
    const ack = await warningsOf(p.lead.id, p.messageId);
    expect(ack.some((k) => k.startsWith("RECENTLY_CONTACTED:"))).toBe(true);
    expect((await approve(p.messageId, { ack }, adminToken)).status).toBe(200);
    // W went out after P's check read the sent emails, a moment before P's approval was written.
    const w = await draftTo("info@agency.test", "Whiskas", "WWW00000001");
    const pRow = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } });
    await prisma.outreachMessage.update({ where: { id: w.messageId }, data: { status: "sent", sentAt: new Date(pRow.approvedAt!.getTime() - 1) } });
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toHaveLength(0);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: p.messageId } })).status).toBe("draft");
  });

  it("renaming a party stops an approval of a draft that still uses the old name", async () => {
    const lead = await newLead();
    const creator = lead.links.find((l) => l.role === "creator")!;
    const m = await post(`/leads/${lead.id}/messages`, { partyId: creator.party.id, channel: "instagram_dm", body: "Hi @someactor,\n\nLoved your reel with Drools.\n\nKapil" });
    expect(m.status).toBe(201);
    // The approver has the draft open; meanwhile a teammate corrects the brand's name.
    const seen = await seenOf(m.body.data.id);
    expect((await patch(`/parties/${brandOf(lead).party.id}`, { displayName: "Pedigree" })).status).toBe(200);
    const ack = await warningsOf(lead.id, m.body.data.id);
    const r = await post(`/messages/${m.body.data.id}/approve`, { seen, ack }, adminToken);
    expect(r.status).toBe(409);
    const draft = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: m.body.data.id } });
    expect(draft.status).toBe("draft");
    expect(draft.lastError).toMatch(/Drools/);
  });

  it("an email that greets another of the party's contacts can't be approved, and is stopped at send time", async () => {
    emailOn();
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const rahul = await withContact(lead, "rahul@drools.test");
    const priya = (await post(`/parties/${partyId}/contacts`, { name: "Priya Shah", role: "PR", email: "priya@drools.test" })).body.data.party.contacts.find((c: O.OutreachContactView) => c.email === "priya@drools.test").id as string;
    const wrong = await post(`/leads/${lead.id}/messages`, { partyId, contactId: priya, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil" });
    expect(wrong.status).toBe(201);
    const refused = await approve(wrong.body.data.id, {}, adminToken);
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toMatch(/greets Rahul Sharma, but it goes to Priya Shah/);
    // Approved to Rahul; then (an edit that kept a teammate's new recipient) it goes to Priya with "Hi Rahul,".
    const right = await post(`/leads/${lead.id}/messages`, { partyId, contactId: rahul, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement, and liked it.\n\nKapil" });
    expect((await approve(right.body.data.id, {}, adminToken)).status).toBe(200);
    await prisma.outreachMessage.update({ where: { id: right.body.data.id }, data: { contactId: priya, toAddress: "priya@drools.test" } });
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toHaveLength(0);
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: right.body.data.id } });
    expect(back.status).toBe("draft");
    expect(back.lastError).toMatch(/greets Rahul Sharma/);
  });

  it("a correction of a name and a handle in one save notes each message with what it names", async () => {
    const lead = await newLead({ brandName: "Drool", brandNameVerified: true, brandHandle: "@droolofficial" });
    const creator = lead.links.find((l) => l.role === "creator")!;
    const byName = await post(`/leads/${lead.id}/messages`, { partyId: creator.party.id, channel: "instagram_dm", body: "Hi @someactor,\n\nLoved your reel with Drool.\n\nKapil" });
    const byHandle = await post(`/leads/${lead.id}/messages`, { partyId: creator.party.id, channel: "instagram_dm", body: "Hi @someactor,\n\nLoved your reel with @droolofficial.\n\nKapil" });
    expect((await patch(`/parties/${brandOf(lead).party.id}`, { displayName: "Drools", igHandle: "@droolsindia" })).status).toBe(200);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: byName.body.data.id } })).lastError).toMatch(/names “Drool”, a name this party no longer has/);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: byHandle.body.data.id } })).lastError).toMatch(/names @droolofficial, a handle this party no longer has/);
  });

  it("a correction reaches approved messages however many drafts the party's leads hold", async () => {
    await newLead();
    const busy = await newLead({ url: "https://www.instagram.com/someactor/reel/BUSY0000001/" });
    const creator = busy.links.find((l) => l.role === "creator")!;
    const base = { campaignId: busy.id, partyId: creator.party.id, recipientType: "creator", channel: "instagram_dm", origin: "manual", createdById: salesId };
    await prisma.outreachMessage.createMany({ data: Array.from({ length: 2050 }, (_, i) => ({ ...base, body: `Draft ${i} about Drools.` })) });
    // Written after the drafts, as the newest row of the lead.
    const approved = await prisma.outreachMessage.create({ data: { ...base, status: "approved", approvedAt: new Date(), toHandle: "someactor", body: "Hi @someactor,\n\nLoved your reel with Drools.\n\nKapil" } });
    expect((await patch(`/parties/${brandOf(busy).party.id}`, { displayName: "Pedigree" })).status).toBe(200);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: approved.id } })).status).toBe("draft");
  });

  it("removing a party from a lead takes back approved messages that name it", async () => {
    const lead = await newLead();
    const creator = lead.links.find((l) => l.role === "creator")!;
    const m = await post(`/leads/${lead.id}/messages`, { partyId: creator.party.id, channel: "instagram_dm", body: "Hi @someactor,\n\nLoved your reel with Drools.\n\nKapil" });
    expect(m.status).toBe(201);
    expect((await approve(m.body.data.id, { ack: await warningsOf(lead.id, m.body.data.id) }, adminToken)).status).toBe(200);
    expect((await del(`/leads/${lead.id}/parties/${brandOf(lead).id}`)).status).toBe(200);
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: m.body.data.id } });
    expect(back.status).toBe("draft");
    expect(back.lastError).toMatch(/Drools/);
  });

  it("a two-letter name corrected on the party takes back approved messages that use it", async () => {
    const lead = await newLead({ brandName: "BT", brandNameVerified: true, brandHandle: "@btindia" });
    const creator = lead.links.find((l) => l.role === "creator")!;
    const m = await post(`/leads/${lead.id}/messages`, { partyId: creator.party.id, channel: "instagram_dm", body: "Hi @someactor,\n\nLoved your reel with BT.\n\nKapil" });
    expect(m.status).toBe(201);
    expect((await approve(m.body.data.id, { ack: await warningsOf(lead.id, m.body.data.id) }, adminToken)).status).toBe(200);
    expect((await patch(`/parties/${brandOf(lead).party.id}`, { displayName: "boAt" })).status).toBe(200);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: m.body.data.id } })).status).toBe("draft");
  });

  it("deleting a do-not-contact party needs an admin, like lifting the flag", async () => {
    const created = await post("/parties", { kind: "brand", displayName: "Acme", igHandle: "acmeindia" });
    expect(created.status).toBe(201);
    const id = (created.body.data as O.OutreachPartyPage).party.id;
    expect((await patch(`/parties/${id}`, { doNotContact: true })).status).toBe(200);
    expect((await del(`/parties/${id}`)).status).toBe(403);
    expect((await del(`/parties/${id}`, adminToken)).status).toBe(200);
  });

  it("an outage pauses sending, and the email that met it waits behind the others", async () => {
    emailOn();
    const a = await approvedEmail();
    const b = await approvedEmail("b@other.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    const noon = nextWeekdayAt(12);
    mailMode = "auth";
    await runOutreachEmailTick({ now: () => noon });
    expect(await prisma.outreachMessage.findUniqueOrThrow({ where: { id: a.messageId } })).toMatchObject({ status: "approved", attempts: 0 });
    mailMode = "ok";
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 16 * 60_000) })).sent).toBe(1);
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 21 * 60_000) })).sent).toBe(1);
    // The other approved email went first; the one that met the outage went next.
    expect(mails.map((m) => m.to)).toEqual(["b@other.test", "marketing@drools.test"]);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: b.messageId } })).status).toBe("sent");
  });

  it("an email that may have gone out is never sent again by itself", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    const noon = nextWeekdayAt(12);
    mailMode = "ambiguous";
    await runOutreachEmailTick({ now: () => noon });
    const m = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(m.status).toBe("failed");
    expect(m.lastError).toMatch(/may have gone out/);
    mailMode = "ok";
    expect((await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 60 * 60_000) })).sent).toBe(0);
    expect(mails).toEqual([]);

    // A send interrupted by a restart is treated the same way.
    const two = await approvedEmail("b@other.test", { url: "https://www.instagram.com/reel/SECOND00001/" });
    await prisma.outreachMessage.update({ where: { id: two.messageId }, data: { status: "sending", lockedUntil: new Date(noon.getTime() - 60_000) } });
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 2 * 60 * 60_000) });
    const stale = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: two.messageId } });
    expect(stale.status).toBe("failed");
    expect(stale.lastError).toMatch(/server restarted/);
    expect(mails).toEqual([]);
    // A person checks, then sends it again on purpose.
    expect((await post(`/messages/${two.messageId}/retry`, {})).status).toBe(403);
    expect(((await post(`/messages/${two.messageId}/retry`, {}, adminToken)).body.data as O.OutreachMessageView).status).toBe("approved");
  });

  it("an email that may have gone out counts as sent for every duplicate check, and its lead can't be deleted", async () => {
    emailOn();
    const { lead, messageId, contactId } = await approvedEmail("rahul@drools.test");
    const noon = nextWeekdayAt(12);
    mailMode = "ambiguous";
    await runOutreachEmailTick({ now: () => noon });
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("failed");
    // The lead keeps the only record that this address may have been written to.
    expect((await del(`/leads/${lead.id}`)).status).toBe(409);
    // A second email to the address carries the "already emailed" warning…
    const m = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan, and liked it.\n\nKapil" });
    const view = m.body.data as O.OutreachMessageView;
    expect(view.lint.warnings.map((w) => w.code)).toContain("RECENTLY_CONTACTED");
    // …and if it is approved past that unseen, the sender holds it back for a person to read again.
    await prisma.outreachMessage.update({ where: { id: view.id }, data: { status: "approved", approvedAt: new Date(), nextAttemptAt: new Date(), ackWarnings: [] } });
    mailMode = "ok";
    await runOutreachEmailTick({ now: () => new Date(noon.getTime() + 10 * 60_000) });
    expect(mails).toHaveLength(0);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: view.id } })).status).toBe("draft");
  });

  it("an email that may have gone out stays a record whatever is done with it next", async () => {
    emailOn();
    const { lead, messageId, contactId } = await approvedEmail("rahul@drools.test");
    const noon = nextWeekdayAt(12);
    mailMode = "ambiguous";
    await runOutreachEmailTick({ now: () => noon });
    const row = () => prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(await row()).toMatchObject({ status: "failed", toAddress: "rahul@drools.test" });
    // Moving it back to a draft (where its address could be edited) is refused.
    expect((await post(`/messages/${messageId}/unapprove`)).status).toBe(409);
    // Changing the contact's address leaves it alone: it keeps the address it may have reached, and its note.
    expect((await patch(`/contacts/${contactId}`, { email: "rahul.sharma@drools.test" })).status).toBe(200);
    expect(await row()).toMatchObject({ status: "failed", toAddress: "rahul@drools.test" });
    expect((await row()).lastError).toMatch(/may have gone out/);
    // Cancelled, it still counts as sent: a new email to that address carries the warning…
    expect((await post(`/messages/${messageId}/cancel`)).status).toBe(200);
    await patch(`/contacts/${contactId}`, { email: "rahul@drools.test" });
    const m = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan, and liked it.\n\nKapil" });
    expect((m.body.data as O.OutreachMessageView).lint.warnings.map((w) => w.code)).toContain("RECENTLY_CONTACTED");
    // …and neither it nor its lead can be deleted.
    expect((await del(`/messages/${messageId}`)).status).toBe(409);
    expect((await del(`/leads/${lead.id}`)).status).toBe(409);
  });

  it("a person who checked the Sent folder records that it went out, and the contact's removal never readdresses it", async () => {
    emailOn();
    const { messageId, contactId } = await approvedEmail("rahul@drools.test");
    const noon = nextWeekdayAt(12);
    mailMode = "ambiguous";
    await runOutreachEmailTick({ now: () => noon });
    const sentAt = (await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).sentAt;
    expect(sentAt).not.toBeNull();
    // The contact is removed: the row keeps its address, and it can't be sent again to a removed contact.
    expect((await del(`/contacts/${contactId}`)).status).toBe(200);
    const after = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(after).toMatchObject({ status: "failed", toAddress: "rahul@drools.test", contactId: null });
    expect((await post(`/messages/${messageId}/retry`, {}, adminToken)).status).toBe(422);
    // "It went out": it becomes sent, at the time it was handed to the mail server.
    const went = await post(`/messages/${messageId}/went-out`);
    expect(went.status).toBe(200);
    const done = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(done.status).toBe("sent");
    expect(done.sentAt!.getTime()).toBe(sentAt!.getTime());
    expect(done.sentById).toBeNull();
  });

  it("an email stuck in sending is settled even while sending is switched off", async () => {
    const { messageId } = await approvedEmail("rahul@drools.test");
    await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "sending", lockedUntil: new Date(Date.now() - 60_000) } });
    // No outreach mailbox (or the kill switch on): the tick still settles what a restart left behind.
    await runOutreachEmailTick({ now: () => new Date() });
    const m = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(m.status).toBe("failed");
    expect(m.lastError).toMatch(/server restarted/);
  });

  // ── Instagram DMs, replies, opt-outs ──────────────────────────────────────────────────
  it("an Instagram DM is never sent by the system: it is approved, sent by a person and marked", async () => {
    emailOn();
    const lead = await newLead();
    const dm = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, channel: "instagram_dm", body: PRD_MESSAGE, origin: "template", templateKey: "brand-placement" });
    const id = dm.body.data.id as string;
    expect(dm.body.data).toMatchObject({ toHandle: "droolsindia", toAddress: null, subject: null });
    const early = await post(`/messages/${id}/mark-sent`, {});
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("NOT_APPROVED");
    await approve(id, {}, adminToken);
    // The email sender leaves it alone.
    expect((await runOutreachEmailTick({ now: () => nextWeekdayAt(12) })).sent).toBe(0);
    const sent = (await post(`/messages/${id}/mark-sent`, { note: "Sent from the brand account" })).body.data as O.OutreachMessageView;
    expect(sent).toMatchObject({ status: "sent", sentByHand: true, sentBy: "Sales Person" });
    expect(((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).status).toBe("contacted");
    expect((await post(`/messages/${id}/mark-sent`, {})).status).toBe(409);
  });

  it("an Instagram DM goes to the account: a contact's name never greets it and no contact is stored", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contact = { id: await withContact(lead, "rahul@drools.test") };
    // By email the contact is greeted by name…
    const email = (await post(`/leads/${lead.id}/variants`, { partyId, contactId: contact.id, channel: "email" })).body.data as O.VariantsResponse;
    expect(email.variants[0].body.startsWith("Hi Rahul,\n\n")).toBe(true);
    expect(email.to).toEqual({ address: "rahul@drools.test", handle: "droolsindia" });
    // …but the same request for Instagram greets the brand: whoever runs @droolsindia reads it.
    const dm = (await post(`/leads/${lead.id}/variants`, { partyId, contactId: contact.id, channel: "instagram_dm" })).body.data as O.VariantsResponse;
    expect(dm.variants[0].body).toBe(PRD_MESSAGE);
    expect(dm.variables.contact_name.value).toBeNull();
    const saved = (await post(`/leads/${lead.id}/messages`, { partyId, contactId: contact.id, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    expect(saved).toMatchObject({ contactId: null, contactName: null, toHandle: "droolsindia", toAddress: null });
    const edited = (await patch(`/messages/${saved.id}`, { contactId: contact.id })).body.data as O.OutreachMessageView;
    expect(edited.contactId).toBeNull();
  });

  it("a closed lead stops its messages: nothing on it can be approved, copied or opened until it is reopened", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const dm = (await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    expect((await approve(dm.id, {}, adminToken)).status).toBe(200);
    const draft = (await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    expect((await put(`/leads/${lead.id}/status`, { status: "lost" })).status).toBe(200);
    const view = (await get(`/leads/${lead.id}`)).body.data as O.OutreachLead;
    expect(view.messages.find((m) => m.id === dm.id)!.lint.errors.map((e) => e.code)).toContain("LEAD_CLOSED");
    expect((await approve(draft.id, {}, adminToken)).status).toBe(422);
    // Reopened, the messages are live again.
    expect((await put(`/leads/${lead.id}/status`, { status: "contacted" })).status).toBe(200);
    const again = (await get(`/leads/${lead.id}`)).body.data as O.OutreachLead;
    expect(again.messages.find((m) => m.id === dm.id)!.lint.errors).toEqual([]);
    expect((await approve(draft.id, {}, adminToken)).status).toBe(200);
  });

  it("a warning that appears after approval stops the message until a person reads it again", async () => {
    emailOn();
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contactId = await withContact(lead, "rahul@drools.test");
    const m = await post(`/leads/${lead.id}/messages`, { partyId, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your @droolsindia placement on 19 Jan.\n\nKapil" });
    expect((await approve(m.body.data.id, {}, adminToken)).status).toBe(200);
    // The handle is corrected straight in the database (no take-back ran): the old one is now unknown.
    await prisma.outreachParty.update({ where: { id: partyId }, data: { igHandle: "droolsofficial" } });
    const view = ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((x) => x.id === m.body.data.id)!;
    expect(view.lint.errors.map((e) => e.code)).toContain("NEW_WARNING");
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect(mails).toHaveLength(0);
    const back = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: m.body.data.id } });
    expect(back.status).toBe("draft");
    expect(back.lastError).toMatch(/new warning/);
  });

  it("renaming a party or correcting its handle takes back every approved message that names the old one", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contactId = await withContact(lead, "rahul@drools.test");
    const write = async (body: string) => (await post(`/leads/${lead.id}/messages`, { partyId, contactId, channel: "email", subject: "Hello", body })).body.data as O.OutreachMessageView;
    const byName = await write("Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil");
    const byHandle = await write("Hi Rahul,\n\nWe saw the @droolsindia placement on 19 Jan.\n\nKapil");
    const neither = await write("Hi Rahul,\n\nWe saw your placement on 19 Jan.\n\nKapil");
    // All three go to one address, so the later ones carry ALREADY_QUEUED: read and tick it.
    for (const x of [byName, byHandle, neither]) {
      const v = ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((y) => y.id === x.id)!;
      expect((await approve(x.id, { ack: v.lint.warnings.map(O.warningKey) }, adminToken)).status).toBe(200);
    }
    const status = async (id: string) => (await prisma.outreachMessage.findUniqueOrThrow({ where: { id } })).status;
    expect((await patch(`/parties/${partyId}`, { displayName: "Drools Pet Food", nameVerified: true })).status).toBe(200);
    expect([await status(byName.id), await status(byHandle.id), await status(neither.id)]).toEqual(["draft", "approved", "approved"]);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: byName.id } })).lastError).toMatch(/name/);
    expect((await patch(`/parties/${partyId}`, { igHandle: "droolsofficial" })).status).toBe(200);
    expect([await status(byHandle.id), await status(neither.id)]).toEqual(["draft", "approved"]);
  });

  it("correcting a logged reply keeps when it came, unless its day is changed", async () => {
    emailOn();
    const { messageId } = await approvedEmail();
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("sent");
    // Logged as it arrives (today, at this moment).
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    expect((await post(`/messages/${messageId}/reply`, { note: "Not for us thsi year.", outcome: "not_interested" })).status).toBe(200);
    const first = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    await new Promise((r) => setTimeout(r, 20));
    // The same day, a corrected note: the time and the outcome stay as they were.
    expect((await post(`/messages/${messageId}/reply`, { note: "Not for us this year.", outcome: "not_interested", repliedOn: today })).status).toBe(200);
    const fixed = await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(fixed.repliedAt!.getTime()).toBe(first.repliedAt!.getTime());
    expect(fixed).toMatchObject({ replyNote: "Not for us this year.", replyOutcome: "not_interested" });
    // A different day moves it.
    expect((await post(`/messages/${messageId}/reply`, { note: "Not for us this year.", outcome: "not_interested", repliedOn: "2026-11-20" })).status).toBe(200);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).repliedAt!.getTime()).not.toBe(first.repliedAt!.getTime());
  });

  it("a partial update to a contact keeps every field it didn't send", async () => {
    const lead = await newLead();
    const r = await post(`/parties/${brandOf(lead).party.id}/contacts`, { name: "Rahul Sharma", role: "Marketing head", email: "rahul@drools.test", phone: "+91 98200 00000", sourceUrl: "https://drools.test/contact", status: "candidate" });
    const id = (r.body.data as O.OutreachPartyPage).party.contacts[0].id;
    // The portal's Verify, Wrong and ★ buttons send one field each.
    for (const body of [{ status: "verified" }, { isDecisionMaker: true }, { status: "invalid" }]) expect((await patch(`/contacts/${id}`, body)).status).toBe(200);
    expect(await prisma.outreachContact.findUniqueOrThrow({ where: { id } })).toMatchObject({
      name: "Rahul Sharma", role: "Marketing head", email: "rahul@drools.test", phone: "+91 98200 00000", sourceUrl: "https://drools.test/contact", status: "invalid", isDecisionMaker: true,
    });
    // Clearing a field is still possible by sending null.
    expect((await patch(`/contacts/${id}`, { phone: null })).status).toBe(200);
    expect((await prisma.outreachContact.findUniqueOrThrow({ where: { id } })).phone).toBeNull();
  });

  it("a DM follows its party's handle: drafts take the new one, an approved DM goes back to a draft", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const draft = (await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    const sent = (await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: PRD_MESSAGE })).body.data as O.OutreachMessageView;
    expect((await approve(sent.id, {}, adminToken)).status).toBe(200);
    const mine = async (id: string) => ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((m) => m.id === id)!;
    // An approval that still points at the old account (it raced the change) can't be copied or opened.
    await prisma.outreachParty.update({ where: { id: partyId }, data: { igHandle: "droolsofficial" } });
    expect((await mine(sent.id)).lint.errors.map((e) => e.code)).toContain("HANDLE_CHANGED");
    await prisma.outreachParty.update({ where: { id: partyId }, data: { igHandle: "droolsindia" } });
    // Changed through the API: the draft follows, and the approved DM goes back to be read again.
    expect((await patch(`/parties/${partyId}`, { igHandle: "droolsofficial" })).status).toBe(200);
    expect((await mine(draft.id)).toHandle).toBe("droolsofficial");
    const back = await mine(sent.id);
    expect(back).toMatchObject({ status: "draft", toHandle: "droolsofficial" });
    expect(back.lastError).toMatch(/handle changed/);
  });

  it("a handle on the do-not-contact list stops every message to that party, emails included", async () => {
    emailOn();
    const { lead, messageId } = await approvedEmail();
    expect((await post("/suppressions", { kind: "handle", value: "droolsindia", reason: "Their agent asked us to stop" })).status).toBe(201);
    const view = ((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).messages.find((m) => m.id === messageId)!;
    expect(view.lint.errors.map((e) => e.code)).toContain("DO_NOT_CONTACT");
    expect((await runOutreachEmailTick({ now: () => nextWeekdayAt(12) })).sent).toBe(0);
    expect(mails).toHaveLength(0);
    expect((await prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } })).status).toBe("cancelled");
    // A new email to another contact of the same party can't be approved.
    const other = await withContact(lead, "pr@drools.test");
    const m = await post(`/leads/${lead.id}/messages`, { partyId: brandOf(lead).party.id, contactId: other, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil" });
    expect((await approve(m.body.data.id, {}, adminToken)).status).toBe(422);
  });

  it("only an approver can take a party off the do-not-contact list", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    expect((await patch(`/parties/${partyId}`, { doNotContact: true, doNotContactReason: "Asked not to be contacted" })).status).toBe(200);
    const lift = await patch(`/parties/${partyId}`, { doNotContact: false });
    expect(lift.status).toBe(403);
    expect((await prisma.outreachParty.findUniqueOrThrow({ where: { id: partyId } })).doNotContact).toBe(true);
    expect((await patch(`/parties/${partyId}`, { doNotContact: false }, adminToken)).status).toBe(200);
    expect((await prisma.outreachParty.findUniqueOrThrow({ where: { id: partyId } })).doNotContact).toBe(false);
    // A party closed by its handle on the list can't be reopened by changing the handle, either.
    expect((await post("/suppressions", { kind: "handle", value: "droolsindia" })).status).toBe(201);
    expect((await patch(`/parties/${partyId}`, { igHandle: "droolsofficial" })).status).toBe(403);
    expect((await patch(`/parties/${partyId}`, { igHandle: null })).status).toBe(403);
    expect((await prisma.outreachParty.findUniqueOrThrow({ where: { id: partyId } })).igHandle).toBe("droolsindia");
    expect((await patch(`/parties/${partyId}`, { igHandle: "droolsofficial" }, adminToken)).status).toBe(200);
  });

  it("logging a reply moves the lead on; an opt-out closes the address, the handle and the party", async () => {
    emailOn();
    const { lead, messageId } = await approvedEmail();
    const partyId = brandOf(lead).party.id;
    const other = await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: "Hi Drools Team,\n\nKapil" });
    expect((await post(`/messages/${messageId}/reply`, { note: "Too early" })).status).toBe(409);
    await runOutreachEmailTick({ now: () => nextWeekdayAt(12) });
    const r = await post(`/messages/${messageId}/reply`, { note: "Please remove us from your list.", outcome: "not_interested", optOut: true });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ replyOutcome: "not_interested", replyNote: "Please remove us from your list." });
    const after = (await get(`/leads/${lead.id}`)).body.data as O.OutreachLead;
    expect(after.status).toBe("replied");
    expect(brandOf(after).party).toMatchObject({ doNotContact: true });
    expect(after.messages.find((m) => m.id === other.body.data.id)!.status).toBe("cancelled");
    expect(((await get("/suppressions")).body.data as O.OutreachSuppressionRow[]).map((s) => `${s.kind}:${s.value}`).sort()).toEqual(["email:marketing@drools.test"]);
    // Nothing new can be approved for that party.
    const again = await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: "Hi Drools Team,\n\nKapil" });
    expect((again.body.data as O.OutreachMessageView).lint.errors.map((e) => e.code)).toContain("DO_NOT_CONTACT");
    // Only an admin takes someone off the list.
    const row = ((await get("/suppressions")).body.data as O.OutreachSuppressionRow[])[0];
    expect((await del(`/suppressions/${row.id}`)).status).toBe(403);
    expect((await del(`/suppressions/${row.id}`, adminToken)).status).toBe(200);
  });

  it("a lead with sent messages can't be deleted, and a party on a lead can't be either", async () => {
    emailOn();
    const { lead } = await approvedEmail();
    expect((await del(`/leads/${lead.id}`)).status).toBe(409);
    expect((await del(`/parties/${brandOf(lead).party.id}`)).status).toBe(409);
    const fresh = await newLead({ url: "https://www.instagram.com/reel/SECOND00001/" });
    expect((await del(`/leads/${fresh.id}`)).status).toBe(200);
    expect((await get(`/leads/${fresh.id}`)).status).toBe(404);
    // Two parties can't share an Instagram handle.
    const other = await post("/parties", { kind: "agency", displayName: "Agency One", igHandle: "agencyone" });
    const clash = await patch(`/parties/${other.body.data.party.id}`, { igHandle: "droolsindia" });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("HANDLE_TAKEN");
  });

  // ── The background reader ─────────────────────────────────────────────────────────────
  it("reads the post and the profiles through Meta, then the brand's own website, without a request ever waiting", async () => {
    const lead = await newLead({ postedOn: null, brandName: null, brandNameVerified: false });
    expect(lead.postRead).toMatchObject({ state: "queued" });
    expect(calls).toEqual([]);
    const seen: string[] = [];
    // Two profiles and the post through Meta, then the website scan the brand's profile queued.
    expect(await tick({}, seen)).toMatchObject({ jobs: 4 });
    const after = (await get(`/leads/${lead.id}`)).body.data as O.OutreachLead;
    // The post: caption and date from Meta, re-classified, the tagged agency linked (unverified).
    expect(after).toMatchObject({ caption: "Shoot day with @droolsindia and @the.agency #sponsored", postedOn: DAY, classification: "likely_paid", postRead: { state: "done" } });
    expect(after.links.find((l) => l.party.igHandle === "the.agency")).toMatchObject({ role: "mentioned", verified: false });
    // The brand's profile: Instagram's own name is only a suggestion, the bio's business address a candidate.
    const b = brandOf(after).party;
    expect(b).toMatchObject({ displayName: "Drools India 🐾", nameVerified: false, followers: 250_000, website: "https://www.drools.test", bio: expect.stringContaining("Real nutrition") });
    expect(b.contacts.filter((c) => c.source === "instagram_bio").map((c) => [c.email, c.status])).toEqual([["collabs@drools.test", "candidate"]]);
    expect(calls.every((c) => c.path === "IGBIZ")).toBe(true);

    // Later ticks read the newly tagged account's profile and never scan the site a second time.
    await tick({}, seen);
    await tick({}, seen);
    expect(seen).toEqual(["https://www.drools.test/robots.txt", "https://www.drools.test/", "https://www.drools.test/contact-us"]);
    const scanned = (await get(`/parties/${b.id}`)).body.data as O.OutreachPartyPage;
    expect(scanned.party.siteScan).toMatchObject({ state: "done" });
    expect(scanned.party.contacts.map((c) => c.email ?? c.phone).sort()).toEqual(["+91 22 4000 1234", "collabs@drools.test", "hello@drools.test", "marketing@drools.test"]);
    expect(scanned.party.contacts.find((c) => c.email === "marketing@drools.test")).toMatchObject({ source: "website", sourceUrl: "https://www.drools.test/contact-us", status: "candidate", isDecisionMaker: true, role: "Marketing" });
    // The relationship map: who else appears with this brand.
    expect(scanned.related.map((r) => r.handle).sort()).toEqual(["someactor", "the.agency"]);
    expect(scanned.campaigns).toHaveLength(1);
  });

  it("an account Meta can't see fails with the reason; a rate limit pauses the reader without using up a try", async () => {
    const lead = await newLead({ brandHandle: "privateperson", brandName: "Private", postedOn: DAY, caption: "x" });
    await tick();
    const p = brandOf((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).party;
    expect(p.lookup).toMatchObject({ state: "failed", error: expect.stringMatching(/personal or private account/) });

    const two = await newLead({ url: "https://www.instagram.com/reel/SECOND00001/", brandHandle: "droolsindia", postedOn: DAY, caption: "x" });
    await prisma.outreachJob.updateMany({ where: { state: "queued" }, data: { nextAttemptAt: null } });
    calls.length = 0;
    await tick({ rateLimit: true });
    const job = await prisma.outreachJob.findFirstOrThrow({ where: { kind: "profile", refId: brandOf(two).party.id } });
    expect(job).toMatchObject({ state: "queued", attempts: 0 });
    expect((await get("/summary")).body.data.reader).toMatchObject({ pauseReason: "Meta asked us to slow down" });
    // Paused: the next tick makes no Meta call at all.
    const before = calls.length;
    await tick();
    expect(calls.length).toBe(before);
  });

  it("reads profiles without the website field once Meta refuses it", async () => {
    const lead = await newLead({ postedOn: DAY, caption: "x" });
    await tick({ refuseWebsite: true });
    const p = brandOf((await get(`/leads/${lead.id}`)).body.data as O.OutreachLead).party;
    expect(p).toMatchObject({ followers: 250_000, website: null, lookup: { state: "done" } });
    // Asked once with the field, refused, asked again without — and never with it again in this process.
    expect(calls.filter((c) => c.label === "outreach-profile").map((c) => c.fields.includes(",website"))).toEqual([true, false, false]);
  });

  it("the watchlist turns only new, paid-looking posts into leads", async () => {
    expect((await post("/watch", { igHandle: "https://www.instagram.com/SomeActor/", label: "Actor" })).status).toBe(201);
    expect((await post("/watch", { igHandle: "someactor" })).status).toBe(409);
    expect((await post("/watch", { igHandle: "nobodyhere" })).status).toBe(201);
    expect(await tick()).toMatchObject({ watches: 2 });
    const rows = ((await get("/watch")).body.data.rows as O.OutreachWatchRow[]).sort((a, b) => a.igHandle.localeCompare(b.igHandle));
    expect(rows[0]).toMatchObject({ igHandle: "nobodyhere", lastScanStatus: "not_found" });
    expect(rows[1]).toMatchObject({ igHandle: "someactor", lastScanStatus: "ok", leadsFound: 1 });
    // The organic post and the 40-day-old paid post are not leads.
    const leads = (await get("/leads")).body.data as O.Paged<O.OutreachLeadRow>;
    expect(leads.rows.map((r) => [r.url, r.source, r.classification])).toEqual([["https://www.instagram.com/reel/PAID000001/", "watch", "likely_paid"]]);
    const lead = (await get(`/leads/${leads.rows[0].id}`)).body.data as O.OutreachLead;
    // Who posted it is a fact; the tagged account is only "mentioned" until a person says what it is.
    expect(lead.links.map((l) => [l.role, l.verified, l.party.igHandle, l.source])).toEqual([["creator", true, "someactor", "post_owner"], ["mentioned", false, "droolsindia", "caption_mention"]]);
    // The next scan (forced) finds nothing new.
    await post(`/watch/${rows[1].id}/scan`);
    await tick();
    expect(((await get("/leads")).body.data as O.Paged<O.OutreachLeadRow>).total).toBe(1);
  });

  it("the watchlist never skips a post: past the per-scan cap, the next scan carries on where it stopped", async () => {
    vi.stubEnv("OUTREACH_WATCH_MAX_LEADS", "1");
    expect((await post("/watch", { igHandle: "busyactor" })).status).toBe(201);
    const total = async () => ((await get("/leads")).body.data as O.Paged<O.OutreachLeadRow>).total;
    await tick();
    expect(await total()).toBe(1);
    const id = ((await get("/watch")).body.data.rows as O.OutreachWatchRow[])[0].id;
    for (let i = 0; i < 3; i++) {
      await post(`/watch/${id}/scan`);
      await tick();
    }
    const urls = ((await get("/leads")).body.data as O.Paged<O.OutreachLeadRow>).rows.map((r) => r.url).sort();
    expect(urls).toEqual(["https://www.instagram.com/reel/BUSYPAID001/", "https://www.instagram.com/reel/BUSYPAID002/", "https://www.instagram.com/reel/BUSYPAID003/"]);
  });

  it("a lookup that finishes after the handle changed writes nothing about the old account, and the new one is read", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const inner = fakeGraph(calls);
    let changed = false;
    // While Meta is answering for @droolsindia, a person corrects the handle to @busyactor.
    const graph = (async (...args: Parameters<GraphFn>) => {
      const r = await inner(...args);
      if (!changed && String(args[1].fields ?? "").includes("username(droolsindia)") && !String(args[1].fields ?? "").includes("media.limit")) {
        changed = true;
        expect((await patch(`/parties/${partyId}`, { igHandle: "busyactor" })).status).toBe(200);
      }
      return r;
    }) as GraphFn;
    await runOutreachDiscoveryTick({ graph, fetchText: fakeSite([]), sleep: async () => {} });
    expect(changed).toBe(true);
    const after = await prisma.outreachParty.findUniqueOrThrow({ where: { id: partyId }, include: { contacts: true } });
    // Nothing from @droolsindia's profile landed on the party that is now @busyactor…
    expect(after.followers).not.toBe(250_000);
    expect(after.contacts.map((c) => c.email)).not.toContain("collabs@drools.test");
    // …and the new handle is still waiting to be read: the old run did not mark it done.
    expect((await prisma.outreachJob.findUniqueOrThrow({ where: { kind_refId: { kind: "profile", refId: partyId } } })).state).toBe("queued");
    await runOutreachDiscoveryTick({ graph: inner, fetchText: fakeSite([]), sleep: async () => {} });
    expect((await prisma.outreachParty.findUniqueOrThrow({ where: { id: partyId } })).followers).toBe(900_000);
  });

  it("Meta's branded content search confirms a partnership, only when switched on", async () => {
    await post("/watch", { igHandle: "someactor" });
    await tick();
    expect(calls.some((c) => c.path === "branded_content_search")).toBe(false);

    vi.stubEnv("OUTREACH_BRANDED_CONTENT_ENABLED", "1");
    const w = ((await get("/watch")).body.data.rows as O.OutreachWatchRow[])[0];
    await post(`/watch/${w.id}/scan`);
    await tick({ branded: { data: [{ url: "https://www.instagram.com/reel/PAID000001/", creation_date: recent(2), type: "INSTAGRAM_REEL", partners: [{ name: "Drools", username: "droolsindia" }] }] } });
    const leads = (await get("/leads")).body.data as O.Paged<O.OutreachLeadRow>;
    expect(leads.rows).toHaveLength(1);
    expect(leads.rows[0]).toMatchObject({ classification: "confirmed_partnership", confidence: 98 });
    const lead = (await get(`/leads/${leads.rows[0].id}`)).body.data as O.OutreachLead;
    expect(lead.evidence[0]).toMatchObject({ kind: "branded_content_api", detail: "Brand partner: Drools" });

    // A refusal from Meta never fails the scan: the watch still reports ok, with the reason.
    await post(`/watch/${w.id}/scan`);
    await tick();
    const row = ((await get("/watch")).body.data.rows as O.OutreachWatchRow[])[0];
    expect(row).toMatchObject({ lastScanStatus: "ok", lastError: expect.stringMatching(/^Branded content search:/) });
  });

  it("does nothing at all when switched off", async () => {
    vi.stubEnv("OUTREACH_DISCOVERY_ENABLED", "0");
    const lead = await newLead();
    expect(lead.postRead).toBeNull();
    expect(await tick()).toEqual({ jobs: 0, watches: 0 });
    expect(calls).toEqual([]);
    expect((await post(`/leads/${lead.id}/refresh`)).status).toBe(409);
    expect((await get("/settings")).body.data.capabilities.discoveryEnabled).toBe(false);
  });

  // ── AI variations ─────────────────────────────────────────────────────────────────────
  it("keeps only AI variations that pass every check and add nothing to the facts", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const off = (await post(`/leads/${lead.id}/variants`, { partyId, channel: "instagram_dm", ai: true })).body.data as O.VariantsResponse;
    expect(off.ai.status).toBe("off");
    expect(off.variants.length).toBeGreaterThan(0);

    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    let asked: Record<string, string> = {};
    setOutreachAiWriter(async (req) => {
      asked = req.facts;
      return {
        status: "ok",
        variants: [
          { subject: null, body: "Hi Drools Team,\n\nYour Drools placement on 19 Jan caught our eye. We can take it to 300M+ views a day across our network.\n\nKapil\n+91 60001 89766" },
          { subject: null, body: "Hi Drools Team,\n\nLoved your film with @viratkohli on 19 Jan.\n\nKapil\n+91 60001 89766" },
          { subject: null, body: "Hi Drools Team,\n\nHope you are doing well. We saw your placement on 19 Jan.\n\nKapil\n+91 60001 89766" },
          { subject: null, body: "Hi Drools Team,\n\nYour 19 Jan placement can reach 900M views a day with us.\n\nKapil\n+91 60001 89766" },
          { subject: null, body: "Hi Drools Team,\n\nAfter your 19 Jan placement, we work with 500 brands like you.\n\nKapil\n+91 60001 89766" },
          { subject: null, body: "Hi {brand_name} Team,\n\nKapil" },
        ],
      };
    });
    const v = (await post(`/leads/${lead.id}/variants`, { partyId, channel: "instagram_dm", ai: true })).body.data as O.VariantsResponse;
    const ai = v.variants.filter((x) => x.origin === "ai");
    expect(ai.map((x) => x.name)).toEqual(["AI variation 1"]);
    expect(ai[0].body).toContain("caught our eye");
    expect(v.ai).toEqual({ status: "ok", note: null });
    // The model is given verified facts only: never a caption or a bio.
    expect(Object.keys(asked).sort()).toEqual(["brand_handle", "brand_name", "brand_ref", "campaign_date", "campaign_url", "celebrity_handle", "celebrity_ref", "greeting", "sender_name", "sender_phone"]);

    setOutreachAiWriter(async () => {
      throw new Error("network down");
    });
    const failed = (await post(`/leads/${lead.id}/variants`, { partyId, channel: "instagram_dm", ai: true })).body.data as O.VariantsResponse;
    expect(failed.ai.status).toBe("failed");
    expect(failed.variants.every((x) => x.origin === "template")).toBe(true);
  });

  // ── Settings, queue, client link ──────────────────────────────────────────────────────
  it("settings: defaults, admin-only saving, a broken template refused, a damaged document salvaged", async () => {
    const d = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect(d).toMatchObject({ senderName: "Kapil", senderPhone: "+91 60001 89766", approver: "admin", networkReach: "300M+ views a day" });
    expect(d.templates.map((t) => t.recipientType)).toEqual(expect.arrayContaining(["brand", "celebrity", "agency", "production"]));
    expect((await put("/settings", d)).status).toBe(403);
    const bad = await put("/settings", { ...d, templates: [{ ...d.templates[0], body: "{greeting}\n\nAbout {brand_nam}\n\n{sender_name}" }] }, adminToken);
    expect(bad.status).toBe(400);
    const saved = await put("/settings", { ...d, senderName: "Kapil Jain", tone: "professional" }, adminToken);
    expect(saved.body.data.settings).toMatchObject({ senderName: "Kapil Jain", tone: "professional" });

    // One template stored with a variable that no longer exists: that template is dropped, the rest survives.
    const row = await prisma.systemSetting.findUniqueOrThrow({ where: { key: OUTREACH_SETTINGS_KEY } });
    const doc = JSON.parse(row.value);
    doc.templates[0].body = "{greeting} {removed_variable}";
    await prisma.systemSetting.update({ where: { key: OUTREACH_SETTINGS_KEY }, data: { value: JSON.stringify(doc) } });
    const salvaged = (await get("/settings")).body.data.settings as O.OutreachSettings;
    expect(salvaged.senderName).toBe("Kapil Jain");
    expect(salvaged.templates).toHaveLength(d.templates.length - 1);
  });

  it("the queue lists what is waiting, approves clean drafts in bulk, and the summary counts", async () => {
    const lead = await newLead();
    const partyId = brandOf(lead).party.id;
    const contactId = await withContact(lead);
    const clean = await post(`/leads/${lead.id}/messages`, { partyId, contactId, channel: "email", subject: "Your Drools placement on 19 Jan", body: "Hi Rahul,\n\nWe saw your Drools placement on 19 Jan.\n\nKapil" });
    const warn = await post(`/leads/${lead.id}/messages`, { partyId, channel: "instagram_dm", body: "Hi Drools Team,\n\nHope you are doing well.\n\nKapil" });
    const queue = (await get("/messages?status=draft")).body.data as O.OutreachQueueRow[];
    expect(queue.map((q) => q.id)).toEqual([clean.body.data.id, warn.body.data.id]);
    expect(queue[0].lead).toMatchObject({ id: lead.id, brand: { name: "Drools" } });
    const items = [{ id: clean.body.data.id as string, seen: clean.body.data.updatedAt as string }, { id: warn.body.data.id as string, seen: warn.body.data.updatedAt as string }];
    expect((await post("/messages/approve", { items })).status).toBe(403);
    const bulk = (await post("/messages/approve", { items }, adminToken)).body.data;
    expect(bulk.approved).toEqual([clean.body.data.id]);
    expect(bulk.skipped).toEqual([{ id: warn.body.data.id, reason: expect.stringMatching(/Read and tick each warning/) }]);
    expect((await get("/summary")).body.data).toMatchObject({ drafts: 1, queuedEmails: 1, queuedDms: 0, leads: { new: 1 }, dailyCap: 30 });
    expect(((await get("/messages?status=approved")).body.data as O.OutreachQueueRow[]).map((q) => q.id)).toEqual([clean.body.data.id]);
  });

  it("links a lead to a sales client and records every step on the lead's trail", async () => {
    const lead = await newLead();
    const client = await prisma.client.create({ data: { companyName: "Drools Pet Food", contactName: "Rahul", email: "rahul@drools.test", passwordHash: "x" } });
    expect((await put(`/leads/${lead.id}/client`, { clientId: "00000000-0000-4000-8000-000000000009" })).status).toBe(400);
    const linked = (await put(`/leads/${lead.id}/client`, { clientId: client.id })).body.data as O.OutreachLead;
    expect(linked.client).toEqual({ id: client.id, companyName: "Drools Pet Food" });
    const won = (await put(`/leads/${lead.id}/status`, { status: "won", note: "Signed for December" })).body.data as O.OutreachLead;
    expect(won.status).toBe("won");
    expect(won.events.map((e) => e.action)).toEqual(expect.arrayContaining(["lead_created", "client_linked", "status_changed"]));
    expect(won.events.find((e) => e.action === "status_changed")).toMatchObject({ actor: "Sales Person", note: "New → Won — Signed for December" });
    expect(salesId).toBeTruthy();
  });
});
