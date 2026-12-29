/**
 * creator-whatsapp-signin.test.ts — "Continue with WhatsApp" on the creator portal:
 *  • start → the creator sends "LOGIN <code>" from WhatsApp → the polling browser either signs in
 *    (a number that already has an account, after Yes on WhatsApp) or gets the profile step
 *    (a new number) and creates an account;
 *  • only the browser holding the poll token can finish; No on WhatsApp signs nobody in; a tap
 *    from another number does nothing; an expired / unknown code is told so;
 *  • a new number can never attach itself to an existing email;
 *  • turning booking requests off keeps the number for signing in; ?forget=1 removes it.
 * WhatsApp is a fake behind a stubbed fetch; Postgres is real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import crypto from "crypto";
import { prisma } from "@dashmani/db";
import "./setup";

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

import app from "../src/app";
import { resetWhatsappSignIns } from "../src/services/creator/creator-whatsapp-signin";
import { generateCreatorToken } from "./helpers";

const PNID = "111222333444555";
const APP_SECRET = "wa-app-secret";
const NUMBER = "919812345678";

let sent: any[] = [];
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let seq = 0;

function deliver(message: Record<string, unknown>) {
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: PNID }, messages: [{ id: `wamid.in.${++seq}`, timestamp: "1", ...message }] } }] }],
  });
  const sig = `sha256=${crypto.createHmac("sha256", APP_SECRET).update(body).digest("hex")}`;
  return request(app).post("/v1/webhooks/whatsapp").set("Content-Type", "application/json").set("X-Hub-Signature-256", sig).send(body);
}
const text = (body: string, from = NUMBER) => deliver({ from, type: "text", text: { body } });
const tapReply = (id: string, from = NUMBER) => deliver({ from, type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "x" } } });
const lastTo = () => sent[sent.length - 1];
const post = (p: string, body: object = {}) => request(app).post(`/v1${p}`).send(body);

async function start() {
  const r = await post("/creator/auth/whatsapp/start");
  expect(r.status).toBe(201);
  return r.body.data as { pollToken: string; code: string; text: string; url: string; number: string };
}
const status = (pollToken: string) => post("/creator/auth/whatsapp/status", { pollToken });

let n = 0;
async function seedCreator(over: Record<string, unknown> = {}) {
  return prisma.creator.create({
    data: { email: `was-${++n}-${Date.now()}@creators.test`, passwordHash: "x", name: "Asha Iyer", status: "approved", termsAcceptedAt: new Date(), ...over },
  });
}

describe("Continue with WhatsApp", () => {
  beforeEach(() => {
    resetWhatsappSignIns();
    sent = [];
    vi.stubEnv("CREATORS_ENABLED", "1");
    vi.stubEnv("WHATSAPP_ENABLED", "1");
    vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", PNID);
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "wa-token");
    vi.stubEnv("WHATSAPP_APP_SECRET", APP_SECRET);
    vi.stubEnv("WHATSAPP_VERIFY_TOKEN", "verify-me");
    vi.stubEnv("WHATSAPP_DISPLAY_NUMBER", "+91 99000 11000");
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => {
      sent.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
      return jsonRes({ messages: [{ id: `wamid.out.${sent.length}` }] });
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("is off (503) while WhatsApp is not configured, and the config says so", async () => {
    vi.stubEnv("WHATSAPP_ENABLED", "0");
    expect((await request(app).get("/v1/creator/auth/whatsapp/config")).body.data.enabled).toBe(false);
    expect((await post("/creator/auth/whatsapp/start")).status).toBe(503);
  });

  it("start gives a wa.me link with LOGIN <code> to our number", async () => {
    const s = await start();
    expect(s.text).toBe(`LOGIN ${s.code}`);
    expect(s.url).toBe(`https://wa.me/919900011000?text=${encodeURIComponent(s.text)}`);
    expect(s.number).toBe("+91 99000 11000");
    expect((await status(s.pollToken)).body.data.status).toBe("waiting");
  });

  it("an existing account signs in only after Yes on WhatsApp", async () => {
    const c = await seedCreator({ whatsappNumber: NUMBER, whatsappOptInAt: new Date() });
    const s = await start();
    await text(`Hi! ${s.text}`);
    const confirm = lastTo();
    expect(confirm.to).toBe(`+${NUMBER}`);
    expect(confirm.type).toBe("interactive");
    const yesId = confirm.interactive.action.buttons[0].reply.id as string;
    expect((await status(s.pollToken)).body.data).toEqual({ status: "confirm_on_phone", numberHint: "••••5678" });

    await tapReply(yesId);
    const r = await status(s.pollToken);
    expect(r.body.data.status).toBe("signed_in");
    expect(r.body.data.session.creator.id).toBe(c.id);
    expect(r.body.data.session.accessToken).toBeTruthy();
    // Used up: polling again is expired.
    expect((await status(s.pollToken)).status).toBe(410);
  });

  it("No on WhatsApp signs nobody in, and a tap from another number does nothing", async () => {
    await seedCreator({ whatsappNumber: NUMBER, whatsappOptInAt: new Date() });
    const s = await start();
    await text(s.text);
    const [yes, no] = lastTo().interactive.action.buttons.map((b: any) => b.reply.id as string);
    await tapReply(yes, "919700000001");
    expect((await status(s.pollToken)).body.data.status).toBe("confirm_on_phone");
    await tapReply(no);
    const r = await status(s.pollToken);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("WA_SIGNIN_DENIED");
  });

  it("a number that stopped booking requests can still sign in", async () => {
    const c = await seedCreator({ whatsappNumber: NUMBER, whatsappOptInAt: null });
    const s = await start();
    await text(s.text);
    await tapReply(lastTo().interactive.action.buttons[0].reply.id);
    expect((await status(s.pollToken)).body.data.session.creator.id).toBe(c.id);
  });

  it("a new number gets the profile step and creates an unverified account with that number", async () => {
    const s = await start();
    await text(s.text);
    expect(lastTo().type).toBe("text");
    expect((await status(s.pollToken)).body.data).toEqual({ status: "needs_profile", numberHint: "••••5678" });

    const bad = await post("/creator/auth/whatsapp/complete", { pollToken: s.pollToken, name: "Ravi K", email: "ravi@creators.test", bookingRequests: true });
    expect(bad.status).toBe(400); // terms + 18+ are required

    const r = await post("/creator/auth/whatsapp/complete", {
      pollToken: s.pollToken, name: "Ravi K", email: "Ravi@Creators.test", acceptTerms: true, confirmAdult: true, bookingRequests: true,
    });
    expect(r.status).toBe(201);
    const c = await prisma.creator.findUniqueOrThrow({ where: { id: r.body.data.creator.id } });
    expect(c.email).toBe("ravi@creators.test");
    expect(c.whatsappNumber).toBe(NUMBER);
    expect(c.whatsappOptInAt).not.toBeNull();
    expect(c.emailVerifiedAt).toBeNull();
    expect(c.status).toBe("draft");
    expect((await status(s.pollToken)).status).toBe(410);
  });

  it("a new number can never take over an existing email", async () => {
    const existing = await seedCreator({ email: "taken@creators.test" });
    const s = await start();
    await text(s.text);
    const r = await post("/creator/auth/whatsapp/complete", {
      pollToken: s.pollToken, name: "Someone", email: "TAKEN@creators.test", acceptTerms: true, confirmAdult: true, bookingRequests: false,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("EMAIL_EXISTS");
    const after = await prisma.creator.findUniqueOrThrow({ where: { id: existing.id } });
    expect(after.whatsappNumber).toBeNull();
    expect(await prisma.creator.count({ where: { whatsappNumber: NUMBER } })).toBe(0);
  });

  it("complete before the message is sent is refused; a forged or unknown poll token is expired", async () => {
    const s = await start();
    const r = await post("/creator/auth/whatsapp/complete", {
      pollToken: s.pollToken, name: "Ravi K", email: "r2@creators.test", acceptTerms: true, confirmAdult: true,
    });
    expect(r.status).toBe(409);
    expect((await status("x".repeat(43))).status).toBe(410);
  });

  it("an unknown code is told it expired; ordinary chat from a stranger gets no reply", async () => {
    await text("LOGIN ZZZZZZZZ");
    expect(lastTo().text.body).toMatch(/expired/);
    // With words around it, a dead code is not answered as a sign-in: "too many login attempts"
    // has the same shape and is a creator's decline reason.
    sent = [];
    await text("Hi! LOGIN ZZZZZZZZ please");
    expect(sent).toHaveLength(0);
    await text("LOGIN ZZZZZZZZ.");
    expect(lastTo().text.body).toMatch(/expired/);
    sent = [];
    await text("hello", "919700000002");
    expect(sent).toHaveLength(0);
  });

  it("the number moved to another account meanwhile → no session for the old one", async () => {
    const c = await seedCreator({ whatsappNumber: NUMBER, whatsappOptInAt: new Date() });
    const s = await start();
    await text(s.text);
    await tapReply(lastTo().interactive.action.buttons[0].reply.id);
    await prisma.creator.update({ where: { id: c.id }, data: { whatsappNumber: null } });
    expect((await status(s.pollToken)).status).toBe(409);
  });

  it("Turn off keeps the number for signing in; forget removes it", async () => {
    const c = await seedCreator({ whatsappNumber: NUMBER, whatsappOptInAt: new Date() });
    const token = generateCreatorToken(c.id, c.email);
    const off = await request(app).delete("/v1/creator/me/whatsapp").set("Authorization", `Bearer ${token}`);
    expect(off.body.data).toMatchObject({ connected: false, signInHint: "••••5678" });
    expect((await prisma.creator.findUniqueOrThrow({ where: { id: c.id } })).whatsappNumber).toBe(NUMBER);
    const gone = await request(app).delete("/v1/creator/me/whatsapp?forget=1").set("Authorization", `Bearer ${token}`);
    expect(gone.body.data.signInHint).toBeNull();
    expect((await prisma.creator.findUniqueOrThrow({ where: { id: c.id } })).whatsappNumber).toBeNull();
  });
});
