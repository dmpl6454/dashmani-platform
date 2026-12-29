/**
 * creator-whatsapp.test.ts — booking requests on WhatsApp (Meta WhatsApp Cloud API):
 *  • a number is only stored from a "LINK <code>" message that number sent (never typed in);
 *  • staff approval queues one request per offered post for creators who connected WhatsApp, and
 *    the worker sends it: a low-res copy of the file, the page / brand / caption / payout, and
 *    Approve / Decline buttons carrying the item id;
 *  • Approve on WhatsApp is the portal's accept (queued for auto-posting, or handed to the
 *    creator); Decline asks for a reason, and the next text is that reason;
 *  • a button for someone else's post does nothing; an unsigned delivery is refused; a
 *    redelivered message is handled once; strangers get no reply.
 * WhatsApp is a fake behind a stubbed fetch; ffmpeg is stubbed; Postgres is real.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from "vitest";
import request from "supertest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { prisma } from "@dashmani/db";
import "./setup";

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

// Pass-through spies: a test can make ONE call fail (a database blip) without changing the rest.
vi.mock("../src/services/creator/creator-offers.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/creator/creator-offers.service")>();
  return { ...actual, getOffer: vi.fn(actual.getOffer) };
});
vi.mock("../src/services/campaign/booking.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/campaign/booking.service")>();
  return { ...actual, logBookingEvent: vi.fn(actual.logBookingEvent) };
});

import app from "../src/app";
import { getOffer } from "../src/services/creator/creator-offers.service";
import { logBookingEvent } from "../src/services/campaign/booking.service";
import { resendToCreator } from "../src/services/campaign/creator-resend.service";
import { encryptToken } from "../src/utils/token-crypto";
import { invalidateCatalogueCache } from "../src/services/campaign/rate-card.service";
import { renderTools } from "../src/services/campaign/render.service";
import { buttonContradicts, lowResArgs, resetWhatsappStartForTests, runWhatsappTick, templateText } from "../src/services/creator/creator-whatsapp.service";
import { normaliseWhatsappNumber } from "../src/services/creator/creator-whatsapp-config";
import { generateToken, generateClientToken, generateCreatorToken } from "./helpers";

const PNID = "111222333444555";
const APP_SECRET = "wa-app-secret";
const NUMBER = "919812345678";

// ── Fake WhatsApp ────────────────────────────────────────────────────────────────────────────

interface Sent { path: string; json: any; isUpload: boolean; proof: string | null }
let sent: Sent[] = [];
let failNext: { status: number; body: unknown } | null = null;
/** The next message send gets no answer at all (a timeout or a dropped connection). */
let throwNext = false;
let wamidSeq = 0;
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "graph.facebook.com") return jsonRes({ error: { message: "unexpected host" } }, 500);
    const isUpload = url.pathname.endsWith("/media");
    if (throwNext && !isUpload) {
      throwNext = false;
      throw new TypeError("fetch failed");
    }
    sent.push({ path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : null, isUpload, proof: url.searchParams.get("appsecret_proof") });
    if (failNext && !isUpload) {
      const f = failNext;
      failNext = null;
      return jsonRes(f.body, f.status);
    }
    return isUpload ? jsonRes({ id: "media-1" }) : jsonRes({ messages: [{ id: `wamid.out.${++wamidSeq}` }] });
  }));
}

const messages = () => sent.filter((s) => !s.isUpload).map((s) => s.json);
const texts = () => messages().filter((m) => m.type === "text").map((m) => m.text.body as string);
const templates = () => messages().filter((m) => m.type === "template");

let inSeq = 0;
/** One signed webhook delivery, as Meta sends it. */
function deliver(message: Record<string, unknown>, opts: { sign?: boolean; pnid?: string; id?: string } = {}) {
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: opts.pnid ?? PNID }, messages: [{ id: opts.id ?? `wamid.in.${++inSeq}`, timestamp: "1", ...message }] } }] }],
  });
  const sig = `sha256=${crypto.createHmac("sha256", APP_SECRET).update(body).digest("hex")}`;
  const r = request(app).post("/v1/webhooks/whatsapp").set("Content-Type", "application/json");
  return (opts.sign === false ? r : r.set("X-Hub-Signature-256", sig)).send(body);
}
const text = (body: string, from = NUMBER, id?: string) => deliver({ from, type: "text", text: { body } }, { id });
/** A delivery receipt, as Meta sends it. */
function deliverStatus(status: Record<string, unknown>) {
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PNID }, statuses: [{ timestamp: "1", recipient_id: NUMBER, ...status }] } }] }],
  });
  const sig = `sha256=${crypto.createHmac("sha256", APP_SECRET).update(body).digest("hex")}`;
  return request(app).post("/v1/webhooks/whatsapp").set("Content-Type", "application/json").set("X-Hub-Signature-256", sig).send(body);
}
const tap = (payload: string, from = NUMBER) => deliver({ from, type: "button", button: { payload, text: payload.split(":")[0] } });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────

let n = 0;
let mediaDir: string;
let adminToken: string;
let clientId: string;
let creatorId: string;
let creatorToken: string;
let otherCreatorId: string;
let otherCreatorToken: string;
let pageId: string;
const realRun = renderTools.run;

async function seedCreator(name: string) {
  return prisma.creator.create({ data: { email: `wa-${++n}-${Date.now()}@creators.test`, passwordHash: "x", name, status: "approved", emailVerifiedAt: new Date(), termsAcceptedAt: new Date() } });
}

async function seed() {
  const staff = await prisma.user.create({ data: { name: "Staff", email: `staff-wa-${++n}@ds.test`, passwordHash: "x", status: "ACTIVE" } });
  adminToken = generateToken(staff.id, staff.email, ["Admin"]);
  const client = await prisma.client.create({ data: { companyName: "Secret Client Pvt", contactName: "Cara", email: `cara-wa-${++n}@brand.test`, passwordHash: "x" } });
  clientId = client.id;
  generateClientToken(client.id, client.email!);
  const c = await seedCreator("Asha Iyer");
  creatorId = c.id;
  creatorToken = generateCreatorToken(c.id, c.email);
  const o = await seedCreator("Other Creator");
  otherCreatorId = o.id;
  otherCreatorToken = generateCreatorToken(o.id, o.email);
  const conn = await prisma.creatorConnection.create({
    data: { creatorId, metaUserId: `cm-wa-${++n}`, status: "ACTIVE", userTokenEnc: encryptToken("U"), grantedScopes: "pages_show_list,pages_manage_posts,instagram_basic,instagram_content_publish" },
  });
  const page = await prisma.creatorAsset.create({
    data: { creatorId, connectionId: conn.id, kind: "facebook_page", metaId: `30000000000${++n}`, name: "Asha Eats", username: "ashaeats", pageTokenEnc: encryptToken("P"), tasks: ["CREATE_CONTENT"], canPublish: true, enabled: true, enabledAt: new Date(), followerCount: 42_000 },
  });
  pageId = page.id;
}

const asCreator = (token = creatorToken) => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${token}`),
  post: (p: string, body: object = {}) => request(app).post(`/v1${p}`).set("Authorization", `Bearer ${token}`).send(body),
  del: (p: string) => request(app).delete(`/v1${p}`).set("Authorization", `Bearer ${token}`),
});

/** Settings → Connect WhatsApp, then the creator sends the code from their phone. */
async function connect(token = creatorToken, from = NUMBER) {
  const r = await asCreator(token).post("/creator/me/whatsapp/link");
  expect(r.status).toBe(200);
  expect((await text(r.body.data.text, from)).status).toBe(200);
  return r.body.data as { code: string; text: string; url: string };
}

let keySeq = 0;
/** A paid booking for one image post on the creator page, waiting for staff review. */
async function paidBooking(caption = "Glow up this Diwali\n\nNew kit out now") {
  const card =
    (await prisma.campaignRateCard.findFirst({ where: { targetType: "creator_asset", targetId: pageId, format: "post" } })) ??
    (await prisma.campaignRateCard.create({
      data: { targetType: "creator_asset", targetId: pageId, platform: "facebook", format: "post", pricePaise: 450_000, creatorPayoutPaise: 300_000, active: true },
    }));
  const b = await prisma.campaignBooking.create({
    data: {
      clientId, name: "Diwali drop", brand: "Brand Q", status: "paid_pending_review", format: "post", caption, hashtags: ["diwali"], userTags: [], collaborators: [],
      launchFrom: new Date("2026-01-01T00:00:00Z"), launchTo: new Date("2099-01-01T00:00:00Z"), totalPaise: 590_000, submittedAt: new Date(),
    },
  });
  const renderKey = `warender${++keySeq}-${Date.now()}`;
  await prisma.campaignMedia.create({
    data: { clientId, bookingId: b.id, position: 0, kind: "image", role: "creative", originalName: "f.jpg", bytes: 10n, storageKey: `wakey${keySeq}-${Date.now()}`, ext: "jpg", uploadStatus: "complete", chunkSize: 1, totalChunks: 1, renderStatus: "done", renderKey },
  });
  fs.mkdirSync(path.join(mediaDir, "render"), { recursive: true });
  fs.writeFileSync(path.join(mediaDir, "render", `${renderKey}.jpg`), "full-size");
  const item = await prisma.campaignBookingItem.create({
    data: { bookingId: b.id, rateCardId: card.id, targetType: "creator_asset", targetId: pageId, platform: "facebook", format: "post", accountName: "Asha Eats", accountHandle: "ashaeats", pricePaise: 450_000, creatorPayoutPaise: 300_000 },
  });
  return { bookingId: b.id, itemId: item.id };
}

const approve = (bookingId: string) => request(app).post(`/v1/admin/campaigns/${bookingId}/approve`).set("Authorization", `Bearer ${adminToken}`);
const itemStatus = async (id: string) => (await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id } })).status;

/** Approval queues in the background (after commit): wait for the row, then run the worker. */
async function approveAndSend(bookingId: string, itemId: string) {
  expect((await approve(bookingId)).status).toBe(200);
  await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
  return runWhatsappTick();
}

describe("creator WhatsApp booking requests", () => {
  beforeAll(() => {
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-media-"));
  });
  beforeEach(async () => {
    vi.stubEnv("CREATORS_ENABLED", "1");
    vi.stubEnv("WHATSAPP_ENABLED", "1");
    // These tests drive the send tick themselves; the immediate send has its own test.
    vi.stubEnv("WHATSAPP_SEND_ON_QUEUE", "0");
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", PNID);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    vi.stubEnv("WHATSAPP_APP_SECRET", APP_SECRET);
    vi.stubEnv("WHATSAPP_VERIFY_TOKEN", "verify-me");
    vi.stubEnv("WHATSAPP_DISPLAY_NUMBER", "+91 99000 11000");
    vi.stubEnv("CAMPAIGN_MEDIA_DIR", mediaDir);
    vi.stubEnv("CAMPAIGN_RENDER_MAX_LOAD", "100000");
    sent = [];
    failNext = null;
    throwNext = false;
    resetWhatsappStartForTests();
    renderTools.run = async (args: string[]) => { fs.writeFileSync(args[args.length - 1], "small"); };
    installFetch();
    invalidateCatalogueCache();
    await seed();
  });
  afterEach(() => {
    renderTools.run = realRun;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(mediaDir, { recursive: true, force: true });
  });

  describe("pure helpers", () => {
    it("normalises numbers and refuses junk", () => {
      expect(normaliseWhatsappNumber("+91 98123-45678")).toBe("919812345678");
      expect(normaliseWhatsappNumber("12345")).toBeNull();
      expect(normaliseWhatsappNumber("1234567890123456")).toBeNull();
    });
    it("makes a template parameter WhatsApp accepts: one line, no long gaps, never empty, capped", () => {
      expect(templateText("a\n\nb\tc     d")).toBe("a b c d");
      expect(templateText("   ")).toBe("—");
      expect(templateText("x".repeat(50), 10)).toHaveLength(10);
    });
    it("keeps the video copy small and under WhatsApp's 16 MB limit", () => {
      const a = lowResArgs("/in.mp4", "/out.mp4", "video");
      expect(a.join(" ")).toContain("scale='min(480,iw)':-2");
      expect(a[a.indexOf("-fs") + 1]).toBe("15M");
      // No B-frames: Android WhatsApp cannot play them (Meta's media docs).
      expect(a[a.indexOf("-bf") + 1]).toBe("0");
      expect(a[a.length - 1]).toBe("/out.mp4");
    });
  });

  describe("webhook", () => {
    it("answers Meta's verification only with the right token", async () => {
      const ok = await request(app).get("/v1/webhooks/whatsapp").query({ "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "12345" });
      expect(ok.status).toBe(200);
      expect(ok.text).toBe("12345");
      const bad = await request(app).get("/v1/webhooks/whatsapp").query({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "12345" });
      expect(bad.status).toBe(403);
    });

    it("refuses an unsigned delivery and reads nothing from it", async () => {
      const link = (await asCreator().post("/creator/me/whatsapp/link")).body.data;
      const r = await deliver({ from: NUMBER, type: "text", text: { body: link.text } }, { sign: false });
      expect(r.status).toBe(400);
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappNumber).toBeNull();
    });

    it("is off (503) and queues nothing while WhatsApp is not configured", async () => {
      vi.stubEnv("WHATSAPP_ENABLED", "0");
      expect((await text("hello")).status).toBe(503);
      expect((await asCreator().post("/creator/me/whatsapp/link")).status).toBe(503);
      expect((await asCreator().get("/creator/me")).body.data.whatsapp.available).toBe(false);
    });
  });

  describe("connecting a number", () => {
    it("stores the number only from the LINK message that number sent, and never returns it in full", async () => {
      const link = await connect();
      expect(link.url).toBe(`https://wa.me/919900011000?text=${encodeURIComponent(link.text)}`);
      const c = await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
      expect(c.whatsappNumber).toBe(NUMBER);
      expect(c.whatsappOptInAt).not.toBeNull();
      expect(texts().at(-1)).toMatch(/^Connected/);
      const me = (await asCreator().get("/creator/me")).body.data;
      expect(me.whatsapp).toEqual({ available: true, connected: true, numberHint: "••••5678", signInHint: "••••5678" });
      expect(JSON.stringify(me)).not.toContain(NUMBER);
    });

    it("a code works once, and a wrong code connects nothing", async () => {
      const link = await connect();
      await text(link.text, "919700000001");
      expect(await prisma.creator.count({ where: { whatsappNumber: "919700000001" } })).toBe(0);
      await text("LINK ZZZZZZZZ", "919700000002");
      expect(await prisma.creator.count({ where: { whatsappNumber: "919700000002" } })).toBe(0);
    });

    it("the number moves to whoever proves it last; STOP and Turn off both end booking requests", async () => {
      await connect();
      await connect(otherCreatorToken, NUMBER);
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappNumber).toBeNull();
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: otherCreatorId } })).whatsappNumber).toBe(NUMBER);
      await text("stop");
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: otherCreatorId } })).whatsappOptInAt).toBeNull();
      await connect();
      expect((await asCreator().del("/creator/me/whatsapp")).body.data.connected).toBe(false);
    });

    it("says nothing to a number we do not know", async () => {
      expect((await text("hi there", "919700000009")).status).toBe(200);
      expect(messages()).toHaveLength(0);
      expect(await prisma.creatorWhatsappMessage.count()).toBe(0);
    });
  });

  describe("the request", () => {
    it("sends the preview, page, brand, caption and payout with Approve / Decline for that post", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      sent = [];
      const r = await approveAndSend(bookingId, itemId);
      expect(r.sent).toBe(1);
      expect(sent.filter((s) => s.isUpload)).toHaveLength(1);
      const t = templates()[0];
      // "+" and the country code, as Meta asks (without "+" Meta prepends our own +91).
      expect(t.to).toBe(`+${NUMBER}`);
      expect(t.template.name).toBe("creator_booking_image");
      expect(t.template.language).toEqual({ code: "en" });
      const [header, body, b0, b1] = t.template.components;
      expect(header.parameters[0]).toEqual({ type: "image", image: { id: "media-1" } });
      const params = body.parameters.map((p: { text: string }) => p.text);
      expect(params[0]).toBe("Asha Eats");
      expect(params[2]).toBe("Brand Q");
      expect(params[4]).toBe("₹3,000");
      expect(params[5]).toBe("Glow up this Diwali New kit out now #diwali");
      expect(b0.parameters[0].payload).toBe(`accept:${itemId}`);
      expect(b1.parameters[0].payload).toBe(`decline:${itemId}`);
      // The Meta app requires appsecret_proof: every call (upload and send) carries it.
      const proof = crypto.createHmac("sha256", APP_SECRET).update("wa-token").digest("hex");
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every((s) => s.proof === proof)).toBe(true);
      // Never the client's identity or what the client paid.
      expect(JSON.stringify(t)).not.toMatch(/Secret Client|4,500|5,900/);
      // The small copy is removed once uploaded.
      expect(fs.readdirSync(path.join(mediaDir, "tmp")).filter((f) => f.startsWith("wa-"))).toHaveLength(0);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } })).status).toBe("sent");
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId, note: { contains: "on WhatsApp" } } })).toBe(1);
    });

    it("sends the request the moment it is offered — no waiting for the minute tick (2026-12-01)", async () => {
      vi.stubEnv("WHATSAPP_SEND_ON_QUEUE", "1");
      await connect();
      const { bookingId, itemId } = await paidBooking();
      sent = [];
      expect((await approve(bookingId)).status).toBe(200);
      // Nobody calls runWhatsappTick here: the queueing itself starts the send.
      await vi.waitFor(async () => expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } })).status).toBe("sent"), { timeout: 5000 });
      expect(templates()).toHaveLength(1);
    });

    it("queues nothing for a creator who has not connected WhatsApp", async () => {
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId } })).toBe(0);
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
    });

    it("does not send once the creator has answered in the portal", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      expect((await asCreator().post(`/creator/offers/${itemId}/accept`)).status).toBe(200);
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(0);
      expect(templates()).toHaveLength(0);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } })).status).toBe("skipped");
    });

    it("gives up on a refusal WhatsApp will never accept, and tells staff the email still went", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      failNext = { status: 400, body: { error: { code: 132001, message: "Template name does not exist" } } };
      const r = await approveAndSend(bookingId, itemId);
      expect(r.sent).toBe(0);
      const row = await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } });
      expect(row.status).toBe("failed");
      expect(row.error).toContain("132001");
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId, note: { contains: "could not be sent" } } })).toBe(1);
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
    });

    it("tries again after a temporary failure", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      failNext = { status: 500, body: { error: { code: 1, message: "try later" } } };
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } })).status).toBe("queued");
      expect((await runWhatsappTick()).sent).toBe(1);
    });
  });

  describe("answering on WhatsApp", () => {
    async function offered() {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      sent = [];
      return b;
    }

    it("Approve is the portal's accept: the creator posts it while auto-posting is off", async () => {
      const { itemId } = await offered();
      expect((await tap(`accept:${itemId}`)).status).toBe(200);
      const item = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: itemId } });
      expect(item.status).toBe("manual_pending");
      expect(item.creatorDecidedAt).not.toBeNull();
      expect(texts()[0]).toMatch(/^Approved ✅ Asha Eats\. You post accepted bookings yourself/);
      expect(texts()[0]).toContain(`/offers/view?id=${itemId}`);
    });

    it("Approve with auto-posting on queues the post for the creator's page", async () => {
      vi.stubEnv("CREATOR_PUBLISH_ENABLED", "1");
      const { itemId } = await offered();
      await tap(`accept:${itemId}`);
      expect(await itemStatus(itemId)).toBe("queued");
      expect(texts()[0]).toMatch(/^Approved ✅ Asha Eats: we will post it on your page automatically/);
    });

    it("Decline asks why, and the next message is the reason", async () => {
      const { itemId } = await offered();
      await tap(`decline:${itemId}`);
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
      expect(texts()[0]).toMatch(/^Tell us why/);
      await text("Not a fit for my page");
      const item = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: itemId } });
      expect(item.status).toBe("creator_declined");
      expect(item.creatorDeclineReason).toBe("Not a fit for my page");
      expect(texts().at(-1)).toMatch(/^Declined: Asha Eats/);
    });

    it("a Decline is never recorded without a reason: one reminder, the prompt stays open; Approve in between wins", async () => {
      const a = await offered();
      await tap(`decline:${a.itemId}`);
      await tap(`accept:${a.itemId}`);
      expect(await itemStatus(a.itemId)).toBe("manual_pending");

      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      expect((await runWhatsappTick()).reminded).toBe(0);
      await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorOfferedAt: new Date(Date.now() - 4 * 3600_000) } });
      await prisma.creatorWhatsappMessage.updateMany({ where: { itemId: b.itemId, kind: "decline_prompt" }, data: { createdAt: new Date(Date.now() - 3 * 3600_000) } });
      sent = [];
      expect((await runWhatsappTick()).reminded).toBe(1);
      expect(texts().at(-1)).toMatch(/^Your decline isn't recorded yet/);
      // Still open, no reason invented; a second tick does not remind again.
      expect(await itemStatus(b.itemId)).toBe("awaiting_creator");
      expect((await runWhatsappTick()).reminded).toBe(0);
      // Hours later the reason still completes it.
      await text("The caption names a rival brand, please remove it");
      const item = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: b.itemId } });
      expect(item.status).toBe("creator_declined");
      expect(item.creatorDeclineReason).toBe("The caption names a rival brand, please remove it");
      // The earlier approval is untouched.
      expect(await itemStatus(a.itemId)).toBe("manual_pending");
    });

    it("a post the client fixed and sent back is a NEW request on WhatsApp", async () => {
      const { bookingId, itemId } = await offered();
      await tap(`decline:${itemId}`);
      await text("The caption names a rival brand, please remove it");
      expect(await itemStatus(itemId)).toBe("creator_declined");
      await resendToCreator(clientId, bookingId, itemId, { caption: "Fixed caption", hashtags: [] });
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(2));
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(1);
      await tap(`accept:${itemId}`);
      expect(await itemStatus(itemId)).toBe("manual_pending");
    });

    it("a reason too short to act on is asked for again", async () => {
      const { itemId } = await offered();
      await tap(`decline:${itemId}`);
      await text("no");
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
      expect(texts().at(-1)).toMatch(/^Please send the reason in a full sentence/);
      await text("Not a fit for my page");
      expect(await itemStatus(itemId)).toBe("creator_declined");
    });

    it("a button for someone else's post does nothing", async () => {
      const { itemId } = await offered();
      await connect(otherCreatorToken, "919700000077");
      sent = [];
      await tap(`accept:${itemId}`, "919700000077");
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
      expect(texts()[0]).toBe("Post not found");
    });

    it("handles a redelivered message once, and a second tap says it is already answered", async () => {
      const { itemId, bookingId } = await offered();
      const again = () => deliver({ from: NUMBER, type: "button", button: { payload: `accept:${itemId}`, text: "Approve" } }, { id: "wamid.same" });
      await again();
      await again();
      expect(texts()).toHaveLength(1);
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId, note: { startsWith: "Creator accepted" } } })).toBe(1);
      await tap(`accept:${itemId}`);
      expect(texts().at(-1)).toBe("This post has already been answered.");
    });

    it("ignores a delivery for another WhatsApp number", async () => {
      const { itemId } = await offered();
      await deliver({ from: NUMBER, type: "button", button: { payload: `accept:${itemId}`, text: "Approve" } }, { pnid: "999" });
      expect(await itemStatus(itemId)).toBe("awaiting_creator");
    });
  });

  // 2026-12-28, "WhatsApp requests are not working": each case below failed on the old code.
  describe("requests that used to get lost", () => {
    const offerRow = (itemId: string) => prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" }, orderBy: { createdAt: "desc" } });

    it("a request waits while the server is busy, says why, and goes after the wait limit", async () => {
      vi.stubEnv("CAMPAIGN_RENDER_MAX_LOAD", "-1"); // always "busy"
      await connect();
      const { bookingId, itemId } = await paidBooking();
      sent = [];
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      const waiting = await offerRow(itemId);
      expect(waiting.status).toBe("queued");
      expect(waiting.error).toMatch(/^Waiting: the server is busy/);
      expect(templates()).toHaveLength(0);
      // Still busy, but it has waited longer than WHATSAPP_BUSY_WAIT_MIN (10): it goes anyway.
      // (Offered 12 min ago, queued 11 min ago: the request stays newer than its offer.)
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 12 * 60_000) } });
      await prisma.creatorWhatsappMessage.update({ where: { id: waiting.id }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
      expect((await runWhatsappTick()).sent).toBe(1);
      const done = await offerRow(itemId);
      expect(done.status).toBe("sent");
      expect(done.error).toBeNull();
    });

    it("a creator who connects after the offer gets that offer on WhatsApp", async () => {
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(0);
      // They read the offer email and connect WhatsApp some minutes later.
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      await connect();
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(1);
      expect(templates()[0].template.components[2].parameters[0].payload).toBe(`accept:${itemId}`);
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1);
    });

    it("turning requests off and on again sends the offers that were waiting", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      // Turn off before the request went: it is skipped.
      expect((await asCreator().del("/creator/me/whatsapp")).status).toBe(200);
      expect((await offerRow(itemId)).status).toBe("skipped");
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      await connect();
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(1);
      expect((await offerRow(itemId)).status).toBe("sent");
    });

    it("the minute sweep leaves an offer younger than two minutes to the approval that made it", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      // Even if the approval's own row were missing, a fresh offer is left alone by the sweep.
      await prisma.creatorWhatsappMessage.deleteMany({ where: { itemId } });
      expect((await runWhatsappTick()).sent).toBe(0);
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(0);
      // Once it is two minutes old with no request, the sweep sends it.
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 3 * 60_000) } });
      expect((await runWhatsappTick()).sent).toBe(1);
    });

    it("a request left from an earlier offer of the same post is not sent for the new one", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      // The post is offered again later (declined, fixed and sent back) while the old request still waits.
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() + 1000) } });
      sent = [];
      await runWhatsappTick();
      expect(templates()).toHaveLength(0);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" }, orderBy: { createdAt: "asc" } })).error).toBe("Replaced by a newer offer of the same post");
    });

    it("after a restart a failed request is tried again while its offer is open — once, not every minute", async () => {
      await connect();
      const a = await paidBooking();
      failNext = { status: 400, body: { error: { code: 132001, message: "Template name does not exist in the translation" } } };
      await approveAndSend(a.bookingId, a.itemId);
      expect((await offerRow(a.itemId)).status).toBe("failed");
      await prisma.campaignBookingItem.update({ where: { id: a.itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      // The owner fixes the template and restarts the API: the first tick sends it again.
      resetWhatsappStartForTests();
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(1);
      expect((await offerRow(a.itemId)).status).toBe("sent");
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId: a.itemId, kind: "offer", status: "failed" } })).toBe(1);
      // Later ticks do not retry failures (no loop against a refusal that will not go away).
      const b = await paidBooking();
      failNext = { status: 400, body: { error: { code: 132001, message: "Template name does not exist in the translation" } } };
      await approveAndSend(b.bookingId, b.itemId);
      expect((await offerRow(b.itemId)).status).toBe("failed");
      await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      expect((await runWhatsappTick()).sent).toBe(0);
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId: b.itemId, kind: "offer" } })).toBe(1);
    });

    it("a database blip while checking the offer is retried, not recorded as a closed offer", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      vi.mocked(getOffer).mockRejectedValueOnce(new Error("Timed out fetching a new connection from the connection pool"));
      expect((await runWhatsappTick()).sent).toBe(0);
      const row = await offerRow(itemId);
      expect(row.status).toBe("queued");
      expect(row.attempts).toBe(1);
      expect((await runWhatsappTick()).sent).toBe(1);
    });

    it("does not send when the creator answered while the preview was being made", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      renderTools.run = async (args: string[]) => {
        await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { status: "manual_pending", creatorDecidedAt: new Date() } });
        fs.writeFileSync(args[args.length - 1], "small");
      };
      sent = [];
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      expect(templates()).toHaveLength(0);
      const row = await offerRow(itemId);
      expect(row.status).toBe("skipped");
      expect(row.error).toMatch(/^No longer waiting for an answer \(answered, withdrawn, sent back or past its time\) when the preview was ready/);
    });

    it("a failed history line after the send does not send the request a second time", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      vi.mocked(logBookingEvent).mockRejectedValueOnce(new Error("Timed out fetching a new connection from the connection pool"));
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(1);
      expect((await runWhatsappTick()).sent).toBe(0);
      expect(templates()).toHaveLength(1);
      expect((await offerRow(itemId)).status).toBe("sent");
    });

    it("a Decline prompt WhatsApp refused does not turn the next message into the reason", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      failNext = { status: 400, body: { error: { code: 131047, message: "Re-engagement message" } } };
      await tap(`decline:${b.itemId}`);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: b.itemId, kind: "decline_prompt" } })).status).toBe("failed");
      await text("Is this paid upfront or after posting?");
      expect(await itemStatus(b.itemId)).toBe("awaiting_creator");
    });

    it("a reason that mentions 'login' is a reason, not a sign-in attempt", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      await text("Can't do it, my login password changed and the page is locked");
      const item = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: b.itemId } });
      expect(item.status).toBe("creator_declined");
      expect(item.creatorDeclineReason).toBe("Can't do it, my login password changed and the page is locked");
    });

    it("a LINK code that no longer works gets one answer, even from a number we do not know", async () => {
      const link = (await asCreator().post("/creator/me/whatsapp/link")).body.data;
      await prisma.creatorToken.updateMany({ where: { creatorId, purpose: "whatsapp_link" }, data: { expiresAt: new Date(Date.now() - 1000) } });
      sent = [];
      await text(link.text, "919700000002", "wamid.in.stale-1");
      await text(link.text, "919700000002", "wamid.in.stale-1"); // Meta delivers it again
      expect(texts()).toEqual([expect.stringMatching(/^That code has expired, was already used, or was replaced/)]);
      // Words that only look like a code get nothing: these codes were never issued.
      sent = [];
      for (const t of ["Link attached", "LINK ZZZZZZZZ", "Link uploaded.", "hello"]) await text(t, "919700000003");
      expect(messages()).toHaveLength(0);
    });

    it("a LINK code with words around it, or a full stop after it, connects", async () => {
      const link = (await asCreator().post("/creator/me/whatsapp/link")).body.data;
      await text(`Hi! ${link.text} thanks`);
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappNumber).toBe(NUMBER);
      const other = (await asCreator(otherCreatorToken).post("/creator/me/whatsapp/link")).body.data;
      await text(`${other.text}.`, "919700000004");
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: otherCreatorId } })).whatsappNumber).toBe("919700000004");
    });

    it("a connected creator's 'Link attached' is ordinary text, not a stale code", async () => {
      await connect();
      sent = [];
      await text("Link attached");
      expect(texts().at(-1)).toMatch(/^To answer a booking, tap Approve or Decline/);
    });

    it("the booking templates can have their own language (the employee alerts keep theirs)", async () => {
      vi.stubEnv("WHATSAPP_TEMPLATE_LANG", "en");
      vi.stubEnv("WHATSAPP_OFFER_TEMPLATE_LANG", "en_US");
      await connect();
      const { bookingId, itemId } = await paidBooking();
      sent = [];
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(1);
      expect(templates()[0].template.language).toEqual({ code: "en_US" });
    });

    it("a tap whose button label contradicts its action records nothing", async () => {
      expect(buttonContradicts("accept", "Decline")).toBe(true);
      expect(buttonContradicts("decline", "Approve")).toBe(true);
      expect(buttonContradicts("accept", "Approve")).toBe(false);
      expect(buttonContradicts("decline", "Decline")).toBe(false);
      expect(buttonContradicts("accept", null)).toBe(false);
      // Its own words win: these are what a creator might have named the buttons.
      expect(buttonContradicts("decline", "Can't accept")).toBe(false);
      expect(buttonContradicts("decline", "Can’t accept")).toBe(false);
      expect(buttonContradicts("accept", "Approve - no changes")).toBe(false);
      expect(buttonContradicts("accept", "No problem, approve")).toBe(false);
      expect(buttonContradicts("decline", "Disapprove")).toBe(false);
      expect(buttonContradicts("accept", "Disapprove")).toBe(true);
      expect(buttonContradicts("accept", "Not now")).toBe(true);
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      sent = [];
      await deliver({ from: NUMBER, type: "button", button: { payload: `accept:${b.itemId}`, text: "Decline" } });
      expect(await itemStatus(b.itemId)).toBe("awaiting_creator");
      expect(texts().at(-1)).toMatch(/^Sorry, these buttons don't match/);
    });

    it("a request WhatsApp accepted is not sent again while this API keeps running, when recording it fails", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      // Prisma's model objects are proxies that vi.spyOn cannot restore: swap the method by hand.
      const delegate = prisma.creatorWhatsappMessage as unknown as { update: (args: { data?: { status?: string } }) => Promise<unknown> };
      const realUpdate = delegate.update;
      delegate.update = (args) => (args?.data?.status === "sent" ? Promise.reject(new Error("Timed out fetching a new connection from the connection pool")) : realUpdate(args));
      sent = [];
      try {
        expect((await runWhatsappTick()).sent).toBe(1);
        const row = await offerRow(itemId);
        expect(row.status).toBe("sending");
        // Even once it looks abandoned, it is not put back in the queue: it went.
        await prisma.$executeRaw`UPDATE creator_whatsapp_messages SET updated_at = now() - interval '20 minutes' WHERE id = ${row.id}`;
        expect((await runWhatsappTick()).sent).toBe(0);
      } finally {
        delegate.update = realUpdate;
      }
      await runWhatsappTick();
      expect((await offerRow(itemId)).status).toBe("sent");
      expect(templates()).toHaveLength(1);
    }, 15_000);

    it("short of memory, a request waits however long it has waited", async () => {
      vi.stubEnv("CAMPAIGN_RENDER_MAX_LOAD", "-1");
      vi.stubEnv("WHATSAPP_PREVIEW_MIN_FREE_MB", String(10 ** 9)); // never enough
      await connect();
      const { bookingId, itemId } = await paidBooking();
      await approveAndSend(bookingId, itemId);
      const row = await offerRow(itemId);
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 32 * 60_000) } });
      await prisma.creatorWhatsappMessage.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 31 * 60_000) } });
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(0);
      expect((await offerRow(itemId)).error).toMatch(/^Waiting: the server is short of memory/);
      expect(templates()).toHaveLength(0);
      vi.stubEnv("WHATSAPP_PREVIEW_MIN_FREE_MB", "0");
      expect((await runWhatsappTick()).sent).toBe(1);
    });

    it("a refusal that never goes away is retried after restarts only a few times, with one History line", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      const refuse = () => { failNext = { status: 400, body: { error: { code: 132001, message: "Template name does not exist in the translation" } } }; };
      refuse();
      await approveAndSend(bookingId, itemId);
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      for (let i = 0; i < 7; i++) {
        refuse();
        resetWhatsappStartForTests(); // a deploy restarts the API
        await runWhatsappTick();
      }
      failNext = null;
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer", status: "failed" } })).toBe(5);
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId, note: { contains: "could not be sent" } } })).toBe(1);
    });

    it("does not send when the creator turns requests off, or the post is sent back, while the preview is made", async () => {
      await connect();
      const a = await paidBooking();
      renderTools.run = async (args: string[]) => {
        await prisma.creator.update({ where: { id: creatorId }, data: { whatsappOptInAt: null } });
        fs.writeFileSync(args[args.length - 1], "small");
      };
      sent = [];
      expect((await approveAndSend(a.bookingId, a.itemId)).sent).toBe(0);
      expect((await offerRow(a.itemId)).error).toMatch(/turned WhatsApp requests off or changed their number/);
      await connect();
      const b = await paidBooking();
      renderTools.run = async (args: string[]) => {
        await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorOfferedAt: new Date(Date.now() + 1000) } });
        fs.writeFileSync(args[args.length - 1], "small");
      };
      expect((await approveAndSend(b.bookingId, b.itemId)).sent).toBe(0);
      expect((await offerRow(b.itemId)).error).toMatch(/^No longer waiting for an answer/);
      expect(templates()).toHaveLength(0);
    });

    it("sends no request for a page our team switched off, or with under 30 minutes left to answer", async () => {
      await connect();
      const a = await paidBooking();
      expect((await approve(a.bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId: a.itemId, kind: "offer" } })).toBe(1));
      await prisma.creatorAsset.update({ where: { id: pageId }, data: { enabled: false } });
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(0);
      expect((await offerRow(a.itemId)).error).toBe("Our team switched this page off");
      await prisma.creatorAsset.update({ where: { id: pageId }, data: { enabled: true } });
      const b = await paidBooking();
      expect((await approve(b.bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId: b.itemId, kind: "offer" } })).toBe(1));
      await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorRespondBy: new Date(Date.now() + 20 * 60_000) } });
      expect((await runWhatsappTick()).sent).toBe(0);
      expect((await offerRow(b.itemId)).error).toMatch(/^Less than 30 minutes left to answer/);
      expect(templates()).toHaveLength(0);
    });

    it("turning requests off and on within two minutes of the offer still sends it", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      expect((await approve(bookingId)).status).toBe(200);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      expect((await asCreator().del("/creator/me/whatsapp")).status).toBe(200);
      await connect();
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(0); // still too young for a sweep
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 3 * 60_000) } });
      expect((await runWhatsappTick()).sent).toBe(1);
      expect((await offerRow(itemId)).status).toBe("sent");
    });

    it("a temporary refusal from Meta (rate limit, sent as a 400) is tried again", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      failNext = { status: 400, body: { error: { code: 130429, message: "Rate limit hit" } } };
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      const row = await offerRow(itemId);
      expect(row.status).toBe("queued");
      expect(row.attempts).toBe(1);
      expect((await runWhatsappTick()).sent).toBe(1);
    });

    it("an approval whose History line fails still sends the request", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      vi.mocked(logBookingEvent).mockRejectedValueOnce(new Error("Timed out fetching a new connection from the connection pool"));
      expect((await approve(bookingId)).status).toBe(500);
      await vi.waitFor(async () => expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1));
      expect((await runWhatsappTick()).sent).toBe(1);
    });
  });

  describe("messages that used to be misread", () => {
    it("STOP is honoured with punctuation, and 'unsubscribe' works too", async () => {
      await connect();
      await text("Stop.");
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappOptInAt).toBeNull();
      await connect();
      await text("unsubscribe!");
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappOptInAt).toBeNull();
    });

    it("a number change removes the old number and never stores the new one (it would be a sign-in), without a reply", async () => {
      await connect();
      sent = [];
      await deliver({ from: NUMBER, type: "system", system: { body: "Asha changed from one number to another", wa_id: "919811112222", type: "user_changed_number" } });
      const c = await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
      expect(c.whatsappNumber).toBeNull();
      expect(c.whatsappOptInAt).toBeNull();
      expect(await prisma.creator.count({ where: { whatsappNumber: "919811112222" } })).toBe(0);
      expect(messages()).toHaveLength(0);
    });

    it("a tap on an older request for the same post does not answer the new offer", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      const first = await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: b.itemId, kind: "offer", status: "sent" } });
      // Declined, fixed by the brand and sent back: a new offer of the same post.
      await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorOfferedAt: new Date(Date.now() + 1000) } });
      sent = [];
      await deliver({ from: NUMBER, type: "button", button: { payload: `accept:${b.itemId}`, text: "Approve" }, context: { from: "919900011000", id: first.wamid } });
      expect(await itemStatus(b.itemId)).toBe("awaiting_creator");
      expect(texts().at(-1)).toMatch(/^This request was replaced by a newer one/);
    });

    it("a Decline prompt Meta later reports as failed is closed; one whose send got no answer stays open", async () => {
      await connect();
      const a = await paidBooking();
      await approveAndSend(a.bookingId, a.itemId);
      await tap(`decline:${a.itemId}`);
      const prompt = await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: a.itemId, kind: "decline_prompt" } });
      expect(prompt.status).toBe("awaiting_reason");
      expect((await deliverStatus({ id: prompt.wamid, status: "failed", errors: [{ code: 131047, title: "Re-engagement message" }] })).status).toBe(200);
      expect((await prisma.creatorWhatsappMessage.findUniqueOrThrow({ where: { id: prompt.id } })).status).toBe("failed");
      await text("Is this paid upfront or after posting?");
      expect(await itemStatus(a.itemId)).toBe("awaiting_creator");
      // No answer at all (a timeout): it may have arrived, so the reason still counts.
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      throwNext = true;
      await tap(`decline:${b.itemId}`);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: b.itemId, kind: "decline_prompt" } })).status).toBe("awaiting_reason");
      await text("The caption names a competitor brand");
      expect(await itemStatus(b.itemId)).toBe("creator_declined");
    });

    it("a decline reason with 'login' and code-shaped words around it is a reason, not a sign-in", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      sent = [];
      await text("Too many login attempts, Instagram locked my account");
      const item = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: b.itemId } });
      expect(item.status).toBe("creator_declined");
      expect(item.creatorDeclineReason).toBe("Too many login attempts, Instagram locked my account");
    });

    it("a Decline prompt from an earlier offer of the post neither declines nor reminds about the new one", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      // Sent back as a new offer while the old prompt is still open.
      await prisma.campaignBookingItem.update({ where: { id: b.itemId }, data: { creatorOfferedAt: new Date(Date.now() + 1000) } });
      sent = [];
      await text("The caption names a competitor brand");
      expect(await itemStatus(b.itemId)).toBe("awaiting_creator");
      expect(texts().at(-1)).toMatch(/^To answer a booking/);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: b.itemId, kind: "decline_prompt" } })).status).toBe("done");
    });

    it("disconnecting WhatsApp closes an open Decline prompt", async () => {
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      expect((await asCreator().del("/creator/me/whatsapp")).status).toBe(200);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId: b.itemId, kind: "decline_prompt" } })).status).toBe("done");
    });

    it("short opt-outs are honoured even with a Decline prompt open; a longer sentence with 'stop' is a reason", async () => {
      for (const t of ["please stop", "Stop please", "stop sending", "Stop sending me messages!", "unsubscribe me"]) {
        await connect();
        await text(t);
        expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappOptInAt, t).toBeNull();
      }
      await connect();
      const b = await paidBooking();
      await approveAndSend(b.bookingId, b.itemId);
      await tap(`decline:${b.itemId}`);
      await text("Please stop using my old photo in the caption");
      expect(await itemStatus(b.itemId)).toBe("creator_declined");
      expect((await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } })).whatsappOptInAt).not.toBeNull();
    });

    it("a request whose send got no answer is given up at once and never made again (it may have gone)", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      throwNext = true;
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      const row = await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } });
      expect(row.status).toBe("failed");
      expect(row.error).toMatch(/^No answer from WhatsApp — it may have been delivered/);
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { creatorOfferedAt: new Date(Date.now() - 5 * 60_000) } });
      resetWhatsappStartForTests(); // a deploy restarts the API
      sent = [];
      expect((await runWhatsappTick()).sent).toBe(0);
      expect(await prisma.creatorWhatsappMessage.count({ where: { itemId, kind: "offer" } })).toBe(1);
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId, note: { contains: "may have reached the creator" } } })).toBe(1);
    });

    it("a connection that was never made (DNS) is not 'may have gone': it is retried", async () => {
      await connect();
      const { bookingId, itemId } = await paidBooking();
      const prev = globalThis.fetch;
      let once = true;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (once && String(input).includes("/messages?")) {
          once = false;
          throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND graph.facebook.com"), { code: "ENOTFOUND" }) });
        }
        return (prev as typeof fetch)(input, init);
      }));
      expect((await approveAndSend(bookingId, itemId)).sent).toBe(0);
      expect((await prisma.creatorWhatsappMessage.findFirstOrThrow({ where: { itemId, kind: "offer" } })).status).toBe("queued");
      expect((await runWhatsappTick()).sent).toBe(1);
    });

    it("refuses a delivery without a well-formed signature before reading it, and one over 4 MB with 413", async () => {
      const r1 = await request(app).post("/v1/webhooks/whatsapp").set("Content-Type", "application/json").set("X-Hub-Signature-256", "sha256=nope").send("{}");
      expect(r1.status).toBe(400);
      expect(r1.body.error.code).toBe("MISSING_SIGNATURE");
      const big = JSON.stringify({ pad: "x".repeat(4.5 * 1024 * 1024) });
      const sig = `sha256=${crypto.createHmac("sha256", APP_SECRET).update(big).digest("hex")}`;
      const r2 = await request(app).post("/v1/webhooks/whatsapp").set("Content-Type", "application/json").set("X-Hub-Signature-256", sig).send(big);
      expect(r2.status).toBe(413);
    });
  });
});
