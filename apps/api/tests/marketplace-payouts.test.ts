/**
 * marketplace-payouts.test.ts — creator marketplace F2: earnings and payouts.
 *  • "Where we pay you": UPI / bank details encrypted at rest, only a hint ever goes back to the
 *    creator, a verified email and the key are needed, at most 3 changes a day, every change emails
 *    a notice (hints only) and a suspended creator's change alerts the admin inbox.
 *  • Tax details: setCreatorTax stores changedAt inside the encrypted JSON and sends the notice.
 *  • Earnings: waiting / upcoming / checking / paid / not-paid posts, totals over every row, no
 *    client price, client, margin, booking name, void reason or account number.
 *  • The admin desk: re-checked in the DB, no-store, decrypted details audit-logged, the payable
 *    posts and the ones that need a decision, FY totals, warnings, GST / TDS hints.
 *  • Recording: money on the server, every guard (amounts, GST, TDS, paid-on day, account seen,
 *    recent change), a post paid at most once (direct, concurrent and the unique-index race),
 *    code clashes retried, booking events, emails never block and emailedAt only after a send.
 *  • Void, history, the accountants' CSV, and the purge of a closed creator's details.
 * Postgres is real; SMTP is mocked (off by default, like tests: sendEmail answers null).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import request from "supertest";
import { prisma, Prisma, PrismaClient } from "@dashmani/db";
import "./setup";

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => null), notifyAdminByEmail: vi.fn(async () => null) };
});

import app from "../src/app";
import { sendEmail, notifyAdminByEmail } from "../src/services/email.service";
import { decryptToken, encryptToken } from "../src/utils/token-crypto";
import { todayIST } from "@dashmani/shared";
import { addDaysYmd, bankHint, indianFyStart, upiHint } from "@dashmani/shared/src/campaign/marketplace";
import {
  __setAfterPayoutEmailStampForTesting,
  __setBeforePayoutItemsInsertForTesting,
  __setPayoutCodeFactoryForTesting,
  CHECKING_NOTE,
  flushPayoutBackground,
  hitsActiveItem,
  hitsPayoutCode,
  PAYOUTS_CSV_HEADER,
  uniqueViolation,
} from "../src/services/creator/creator-payouts.service";
import { __resetDetailsChangeLimitsForTesting, purgeUnneededPayoutAccounts } from "../src/services/creator/creator-payout-account.service";
import { __resetCreatorNoticeCapForTesting, PAYOUT_VOIDED_SENTENCE } from "../src/services/creator/creator-email";
import { readCreatorTaxRecord } from "../src/services/creator/creator-tax.service";
import { createTestRole, generateClientToken, generateCreatorToken, generateToken } from "./helpers";

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────

const DAY = 24 * 3600_000;
const VPA = "riya.sharma@okhdfc";
const ACCOUNT_NO = "123456784321";
const IFSC = "HDFC0001234";
const BANK_HINT = "A/c ••••4321 · HDFC0001234";
const CLIENT_COMPANY = "Secret Client Pvt";
const BOOKING_NAME = "Internal codename Falcon";
const SETTINGS_KEY = "marketplace.settings";
const CODE_RE = /^CP-[A-HJKMNP-Z2-9]{8}$/;

let n = 0;
let adminRoleId: string;
let superAdminRoleId: string;
let staffId: string;
let adminToken: string;
let clientId: string;
let clientToken: string;

const paidOn = () => addDaysYmd(todayIST(), -2);
const ago = (days: number) => new Date(Date.now() - days * DAY);

async function seedStaff(o: { dbRole?: "Admin" | "Super Admin" | null; status?: "ACTIVE" | "INACTIVE"; deleted?: boolean; jwtRoles?: string[] } = {}) {
  const u = await prisma.user.create({
    data: { name: "Accounts Admin", email: `pay-staff-${++n}-${Date.now()}@ds.test`, passwordHash: "x", status: o.status ?? "ACTIVE", deletedAt: o.deleted ? new Date() : null },
  });
  const role = o.dbRole === undefined ? "Admin" : o.dbRole;
  if (role) await prisma.userRole.create({ data: { userId: u.id, roleId: role === "Admin" ? adminRoleId : superAdminRoleId } });
  return { id: u.id, token: generateToken(u.id, u.email, o.jwtRoles ?? [role ?? "Admin"]) };
}

async function seedCreator(o: { name?: string; status?: string; verified?: boolean; country?: string } = {}) {
  const c = await prisma.creator.create({
    data: {
      email: `pay-${++n}-${Date.now()}@creators.test`, passwordHash: "x", name: o.name ?? "Riya Sharma", status: o.status ?? "approved",
      country: o.country ?? "IN", emailVerifiedAt: o.verified === false ? null : new Date(), termsAcceptedAt: new Date(),
    },
  });
  return { id: c.id, email: c.email, token: generateCreatorToken(c.id, c.email) };
}

async function booking(status = "approved") {
  const b = await prisma.campaignBooking.create({
    data: {
      clientId, name: BOOKING_NAME, brand: "Glow Co", status, format: "reel", caption: "Glow up", hashtags: [], userTags: [],
      collaborators: [], totalPaise: 900_000,
    },
  });
  return b.id;
}

interface PostOpts {
  status?: string;
  permalink?: string | null;
  payout?: number | null;
  postedAt?: Date | null;
  decided?: boolean;
  declineReason?: string | null;
  accountName?: string;
  format?: string;
}

/** One of a creator's booked posts. Live (posted by hand) with a link and a ₹3,000 payout unless told otherwise. */
async function post(bookingId: string, creatorId: string, o: PostOpts = {}) {
  const k = ++n;
  const status = o.status ?? "posted_manual";
  const live = status === "posted_manual" || status === "published";
  const item = await prisma.campaignBookingItem.create({
    data: {
      bookingId, rateCardId: `rc-${k}`, targetType: "creator_asset", targetId: `asset-${k}`, platform: "instagram",
      format: o.format ?? "reel", accountName: o.accountName ?? "Riya Reels", accountHandle: "riyareels",
      // The client's price: the creator must never see it.
      pricePaise: 450_000,
      status,
      permalink: o.permalink === undefined ? (live ? `https://www.instagram.com/reel/Cx${k}abc/` : null) : o.permalink,
      postedAt: o.postedAt === undefined ? (live ? ago(3) : null) : o.postedAt,
      creatorId, creatorPayoutPaise: o.payout === undefined ? 300_000 : o.payout,
      creatorOfferedAt: ago(6),
      creatorDecidedAt: o.decided === false ? null : ago(5),
      creatorDeclineReason: o.declineReason ?? null,
    },
  });
  return item.id;
}

/** Payout details on file. Changed a month ago unless `recent`. */
async function giveAccount(creatorId: string, kind: "upi" | "bank" = "bank", o: { recent?: boolean; holderName?: string } = {}) {
  const details = kind === "upi"
    ? { kind, vpa: VPA }
    : { kind, holderName: o.holderName ?? "Riya Sharma", accountNumber: ACCOUNT_NO, ifsc: IFSC, bankName: "HDFC Bank" };
  await prisma.creatorPayoutAccount.create({
    data: { creatorId, kind, hint: kind === "upi" ? upiHint(VPA) : bankHint(ACCOUNT_NO, IFSC), detailsEnc: encryptToken(JSON.stringify({ creatorId, ...details })) },
  });
  if (!o.recent) await prisma.$executeRaw`UPDATE creator_payout_accounts SET updated_at = now() - interval '30 days' WHERE creator_id = ${creatorId}`;
  return prisma.creatorPayoutAccount.findUniqueOrThrow({ where: { creatorId } });
}

/** Tax details saved before 2026-12-14 (no changedAt inside), so they don't count as "changed recently". */
async function giveTax(creatorId: string, route: "gst" | "pan", o: { pan?: string; legalName?: string } = {}) {
  const pan = o.pan ?? "ABCPE1234F";
  const gstin = route === "gst" ? `27${pan}1Z5` : null;
  await prisma.creator.update({
    where: { id: creatorId },
    data: {
      payoutMethod: route, payoutCurrency: "INR",
      payoutDetailsEnc: encryptToken(JSON.stringify({ route, gstin, pan, legalName: o.legalName ?? "Riya Sharma" })),
      payoutDetailsHint: route === "gst" ? `GSTIN ••••${gstin!.slice(-3)}` : `PAN ••••${pan.slice(-3)}`,
    },
  });
}

const asStaff = (token = adminToken) => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${token}`),
  post: (p: string, body: object = {}) => request(app).post(`/v1${p}`).set("Authorization", `Bearer ${token}`).send(body),
});
const asCreator = (token: string) => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${token}`),
  put: (p: string, body: object = {}) => request(app).put(`/v1${p}`).set("Authorization", `Bearer ${token}`).send(body),
  del: (p: string) => request(app).delete(`/v1${p}`).set("Authorization", `Bearer ${token}`),
});

/** A record body paying these posts in full by "other" (no account needed), today − 2. */
function recordBody(creatorId: string, itemIds: string[], over: Record<string, unknown> = {}) {
  return { creatorId, items: itemIds.map((itemId) => ({ itemId })), paidOn: paidOn(), mode: "other", gstPaise: 0, tdsPaise: 0, payoutAccountSeenAt: null, ...over };
}
const record = (body: object, token = adminToken) => asStaff(token).post("/admin/creator-payouts", body);
const desk = (creatorId: string) => asStaff().get(`/admin/creator-payouts/due/${creatorId}`);
const earnings = (token: string) => asCreator(token).get("/creator/earnings");
const mails = () => vi.mocked(sendEmail).mock.calls.map((c) => c[0] as { to: string; subject: string; html: string });
const smtpOn = () => vi.mocked(sendEmail).mockResolvedValue({ messageId: "test" } as never);

/** Waits until some session is waiting for a row lock (read on the given connection). */
async function waitForLockWaiter(db: Prisma.TransactionClient | PrismaClient): Promise<void> {
  for (let i = 0; i < 250; i++) {
    const rows = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("nothing ever waited for the row lock");
}

describe("creator payouts (F2)", () => {
  beforeEach(async () => {
    vi.stubEnv("CREATORS_ENABLED", "1");
    vi.mocked(sendEmail).mockReset();
    vi.mocked(sendEmail).mockResolvedValue(null as never);
    vi.mocked(notifyAdminByEmail).mockClear();
    __resetDetailsChangeLimitsForTesting();
    __resetCreatorNoticeCapForTesting();
    __setPayoutCodeFactoryForTesting(null);
    __setBeforePayoutItemsInsertForTesting(null);
    __setAfterPayoutEmailStampForTesting(null);
    await prisma.systemSetting.deleteMany({ where: { key: SETTINGS_KEY } });
    adminRoleId = (await createTestRole("Admin", [])).id;
    superAdminRoleId = (await createTestRole("Super Admin", [])).id;
    const staff = await seedStaff();
    staffId = staff.id;
    adminToken = staff.token;
    const client = await prisma.client.create({ data: { companyName: CLIENT_COMPANY, contactName: "Cara", email: `cara-${++n}@brand.test`, passwordHash: "x" } });
    clientId = client.id;
    clientToken = generateClientToken(client.id, client.email!);
  });
  afterEach(async () => {
    await flushPayoutBackground();
    __setPayoutCodeFactoryForTesting(null);
    __setBeforePayoutItemsInsertForTesting(null);
    __setAfterPayoutEmailStampForTesting(null);
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.systemSetting.deleteMany({ where: { key: SETTINGS_KEY } });
  });

  // ── Where we pay you ───────────────────────────────────────────────────────────────────────

  describe("payout account (creator)", () => {
    it("stores UPI or bank details encrypted; the creator only ever gets the hint back", async () => {
      const c = await seedCreator();
      const me = asCreator(c.token);
      expect((await me.get("/creator/me/payout-account")).body.data).toBeNull();

      const put = await me.put("/creator/me/payout-account", { kind: "upi", vpa: "  Riya.Sharma@OKHDFC " });
      expect(put.status).toBe(200);
      expect(put.headers["cache-control"]).toBe("no-store");
      expect(put.body.data).toEqual({ kind: "upi", hint: "UPI ri••••@okhdfc", updatedAt: expect.any(String) });
      const row = await prisma.creatorPayoutAccount.findUniqueOrThrow({ where: { creatorId: c.id } });
      expect(row.detailsEnc.startsWith("enc:v1:")).toBe(true);
      expect(row.detailsEnc.toLowerCase()).not.toContain("riya");
      // The ciphertext carries the creator and the kind (a row copied onto another creator reads as an error).
      expect(JSON.parse(decryptToken(row.detailsEnc))).toEqual({ creatorId: c.id, kind: "upi", vpa: VPA });

      const bank = await me.put("/creator/me/payout-account", { kind: "bank", holderName: "Riya Sharma", accountNumber: "1234 5678 4321", ifsc: "hdfc0001234", bankName: "HDFC Bank" });
      expect(bank.status).toBe(200);
      expect(bank.body.data.hint).toBe(BANK_HINT);
      const everything = [
        bank.body,
        (await me.get("/creator/me/payout-account")).body,
        (await me.get("/creator/me")).body,
        (await earnings(c.token)).body,
      ].map((b) => JSON.stringify(b)).join(" ");
      expect(everything).not.toContain(ACCOUNT_NO);
      expect(everything).not.toContain(VPA);
      expect(everything).toContain(BANK_HINT);

      expect((await me.del("/creator/me/payout-account")).body.data).toEqual({ removed: true });
      expect((await me.get("/creator/me/payout-account")).body.data).toBeNull();
      expect((await me.del("/creator/me/payout-account")).body.data).toEqual({ removed: false });
    });

    it("emails a notice on every set, change and remove — hints only, never the numbers; re-saving the same details sends nothing", async () => {
      const c = await seedCreator();
      const me = asCreator(c.token);
      await me.put("/creator/me/payout-account", { kind: "upi", vpa: VPA });
      const before = (await prisma.creatorPayoutAccount.findUniqueOrThrow({ where: { creatorId: c.id } })).updatedAt;
      await me.put("/creator/me/payout-account", { kind: "upi", vpa: VPA.toUpperCase() });
      expect((await prisma.creatorPayoutAccount.findUniqueOrThrow({ where: { creatorId: c.id } })).updatedAt).toEqual(before);
      await me.put("/creator/me/payout-account", { kind: "bank", holderName: "Riya Sharma", accountNumber: ACCOUNT_NO, ifsc: IFSC });
      await me.del("/creator/me/payout-account");
      await vi.waitFor(() => expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(3));
      const m = mails();
      expect(m.map((x) => x.subject)).toEqual(["Payout details added to your account", "Your payout details were changed", "Your payout details were removed"]);
      expect(m.every((x) => x.to === c.email)).toBe(true);
      expect(m[1].html).toContain("UPI ri••••@okhdfc");
      expect(m[1].html).toContain(BANK_HINT);
      for (const x of m) {
        expect(x.html).not.toContain(VPA);
        expect(x.html).not.toContain(ACCOUNT_NO);
      }
      // An approved creator's change doesn't bother the admin inbox.
      expect(vi.mocked(notifyAdminByEmail)).not.toHaveBeenCalled();
    });

    it("a suspended creator still reads Earnings and keeps their payout details; their change alerts the admin inbox", async () => {
      const c = await seedCreator({ status: "suspended" });
      const me = asCreator(c.token);
      expect((await earnings(c.token)).status).toBe(200);
      expect((await me.put("/creator/me/payout-account", { kind: "upi", vpa: VPA })).status).toBe(200);
      await vi.waitFor(() => expect(vi.mocked(notifyAdminByEmail)).toHaveBeenCalledTimes(1));
      expect(String(vi.mocked(notifyAdminByEmail).mock.calls[0][0])).toMatch(/suspended creator changed their payout details/);
      expect(JSON.stringify(vi.mocked(notifyAdminByEmail).mock.calls[0])).not.toContain(VPA);
    });

    it("needs a confirmed email, refuses bad details, and allows at most 3 changes in 24 hours", async () => {
      const unverified = await seedCreator({ verified: false });
      const r = await asCreator(unverified.token).put("/creator/me/payout-account", { kind: "upi", vpa: VPA });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("EMAIL_NOT_VERIFIED");

      const c = await seedCreator();
      const me = asCreator(c.token);
      const bad = await me.put("/creator/me/payout-account", { kind: "upi", vpa: "not-a-upi-id" });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION_ERROR");
      const badBank = await me.put("/creator/me/payout-account", { kind: "bank", holderName: "Riya Sharma", accountNumber: "12", ifsc: IFSC });
      expect(badBank.body.error.details[0].field).toBe("accountNumber");

      for (const vpa of ["a1@okhdfc", "a2@okhdfc", "a3@okhdfc"]) expect((await me.put("/creator/me/payout-account", { kind: "upi", vpa })).status).toBe(200);
      const fourth = await me.put("/creator/me/payout-account", { kind: "upi", vpa: "a4@okhdfc" });
      expect(fourth.status).toBe(429);
      expect(fourth.body.error.code).toBe("TOO_MANY_CHANGES");
      expect((await me.get("/creator/me/payout-account")).body.data.hint).toBe("UPI a3••••@okhdfc");
    });

    it("answers 503 PAYOUT_DETAILS_OFF when the encryption key is missing", async () => {
      const c = await seedCreator();
      vi.stubEnv("META_TOKEN_ENC_KEY", "");
      const r = await asCreator(c.token).put("/creator/me/payout-account", { kind: "upi", vpa: VPA });
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("PAYOUT_DETAILS_OFF");
      expect(await prisma.creatorPayoutAccount.count()).toBe(0);
    });

    it("over the daily notice cap the change is saved, no email goes, and the admin inbox hears once", async () => {
      vi.stubEnv("CREATOR_NOTICE_DAILY_CAP", "1");
      const c = await seedCreator();
      const me = asCreator(c.token);
      for (const vpa of ["a1@okhdfc", "a2@okhdfc", "a3@okhdfc"]) expect((await me.put("/creator/me/payout-account", { kind: "upi", vpa })).status).toBe(200);
      expect((await me.get("/creator/me/payout-account")).body.data.hint).toBe("UPI a3••••@okhdfc");
      await vi.waitFor(() => expect(vi.mocked(notifyAdminByEmail)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(notifyAdminByEmail).mock.calls[0][0])).toMatch(/today's limit/);
    });

    it("is behind the creator gates: dark portal → 503, a staff token → 401", async () => {
      const c = await seedCreator();
      expect((await asCreator(adminToken).get("/creator/earnings")).status).toBe(401);
      vi.stubEnv("CREATORS_ENABLED", "0");
      const dark = await earnings(c.token);
      expect(dark.status).toBe(503);
      expect(dark.body.error.code).toBe("CREATORS_DISABLED");
    });
  });

  // ── Tax details ────────────────────────────────────────────────────────────────────────────

  describe("tax details (setCreatorTax)", () => {
    it("stores changedAt inside the encrypted details, keeps the reply shape, and emails a notice on a real change", async () => {
      const c = await seedCreator();
      const put = (body: object) => asCreator(c.token).put("/creator/me/tax", body);
      const r = await put({ route: "pan", pan: "abcpe1234f", legalName: "Riya Sharma" });
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ route: "pan", hint: "PAN ••••34F" });
      const row = await prisma.creator.findUniqueOrThrow({ where: { id: c.id } });
      const stored = JSON.parse(decryptToken(row.payoutDetailsEnc!));
      expect(stored).toMatchObject({ route: "pan", gstin: null, pan: "ABCPE1234F", legalName: "Riya Sharma" });
      expect(Date.now() - new Date(stored.changedAt).getTime()).toBeLessThan(60_000);
      const rec = readCreatorTaxRecord(row);
      expect(rec.state === "ok" && rec.changedAt).toBeTruthy();
      // Staff still get exactly the four fields.
      const staff = await asStaff().get(`/admin/creators/${c.id}`);
      expect(staff.body.data.creator.taxDetails).toEqual({ route: "pan", gstin: null, pan: "ABCPE1234F", legalName: "Riya Sharma" });

      await vi.waitFor(() => expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1));
      expect(mails()[0].subject).toBe("Tax details added to your account");
      expect(mails()[0].html).toContain("PAN ••••34F");
      expect(mails()[0].html).not.toContain("ABCPE1234F");

      // The same details again: nothing changes, nothing is sent.
      await put({ route: "pan", pan: "ABCPE1234F", legalName: "Riya Sharma" });
      const again = JSON.parse(decryptToken((await prisma.creator.findUniqueOrThrow({ where: { id: c.id } })).payoutDetailsEnc!));
      expect(again.changedAt).toBe(stored.changedAt);

      await put({ route: "gst", gstin: "27ABCPE1234F1Z5", legalName: "Riya Sharma" });
      await vi.waitFor(() => expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(2));
      expect(mails()[1].subject).toBe("Your tax details were changed");
      expect(mails()[1].html).toContain("PAN ••••34F");
      expect(mails()[1].html).toContain("GSTIN ••••1Z5");
    });

    it("a tax change in the last 7 days makes the desk warn and the record need a confirmation", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      expect((await asCreator(c.token).put("/creator/me/tax", { route: "pan", pan: "ABCPE1234F", legalName: "Riya Sharma" })).status).toBe(200);
      const d = (await desk(c.id)).body.data;
      expect(d.changedRecently).toBe(true);
      expect(d.warnings).toContain("Tax details changed in the last 7 days");
      // The desk sends back the tax details' time it showed (taxSeenAt), as it does for payout details.
      const refused = await record(recordBody(c.id, [p], { taxSeenAt: d.taxChangedAt }));
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("CONFIRM_DETAILS");
      const ok = await record(recordBody(c.id, [p], { taxSeenAt: d.taxChangedAt, confirmedRecentChange: true }));
      expect(ok.status).toBe(201);
      expect(ok.body.data.accountChangeConfirmed).toBe(true);
    });
  });

  // ── Earnings ───────────────────────────────────────────────────────────────────────────────

  describe("earnings (creator)", () => {
    it("lists waiting, upcoming and checking posts with totals over every row — and none of the client's side", async () => {
      const c = await seedCreator();
      await giveTax(c.id, "gst");
      const other = await seedCreator({ name: "Other Creator" });
      const b = await booking();
      const w1 = await post(b, c.id, { payout: 300_000, postedAt: ago(3) });
      const w2 = await post(b, c.id, { payout: 200_000, postedAt: ago(10), format: "post", accountName: "Riya Eats" });
      const up = await post(b, c.id, { status: "queued", payout: 150_000 });
      const noLink = await post(b, c.id, { status: "published", permalink: null });
      const k1 = await post(await booking("rejected"), c.id);
      await post(b, c.id, { status: "awaiting_creator", decided: false }); // not accepted: not on Earnings at all
      await post(b, other.id, { accountName: "Other Page" });

      const r = await earnings(c.token);
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      const e = r.body.data;
      expect(e.totals).toEqual({
        waitingPaise: 500_000, waitingPosts: 2, upcomingPaise: 150_000, upcomingPosts: 1, checkingPosts: 2,
        fy: { fyStart: indianFyStart(todayIST()), grossPaise: 0, gstPaise: 0, tdsPaise: 0, netPaise: 0 },
      });
      const statusOf = new Map(e.posts.map((p: { itemId: string; status: string }) => [p.itemId, p.status]));
      expect(Object.fromEntries(statusOf)).toEqual({ [w1]: "waiting", [w2]: "waiting", [up]: "upcoming", [noLink]: "checking", [k1]: "checking" });
      const checking = e.posts.find((p: { itemId: string }) => p.itemId === k1);
      expect(checking.note).toBe(CHECKING_NOTE);
      const waiting = e.posts.find((p: { itemId: string }) => p.itemId === w2);
      expect(waiting).toMatchObject({ page: { name: "Riya Eats", handle: "riyareels" }, campaign: { brand: "Glow Co" }, payoutPaise: 200_000, amountPaise: null, expectedBy: null, late: false, payment: null });
      expect(e.payoutDays).toBeNull();
      expect(e.tax).toEqual({ route: "gst", hint: "GSTIN ••••1Z5" });
      expect(e.invoiceTo).toMatchObject({ legalName: expect.any(String), email: "creators@digitalsukoon.com" });

      const json = JSON.stringify(r.body);
      for (const secret of [CLIENT_COMPANY, BOOKING_NAME, "450000", "Other Page", "ABCPE1234F"]) expect(json).not.toContain(secret);
      expect(json).not.toMatch(/margin/i);
      expect(json).not.toMatch(/Enc"/);
      expect(json).not.toMatch(/token"/i);
      expect(json).not.toMatch(/lastError|clientId|pricePaise/);

      // The other creator sees only their own post.
      const theirs = (await earnings(other.token)).body.data;
      expect(theirs.posts).toHaveLength(1);
      expect(theirs.invoiceTo).toBeNull();
    });

    it("shows a recorded payment from the frozen columns, the FY totals, and the expected pay day once staff set one", async () => {
      await prisma.systemSetting.create({
        data: { key: SETTINGS_KEY, value: JSON.stringify({ ratePerThousand: { reel: null, post: null, carousel: null }, categoryRates: [], payoutDays: 5 }) },
      });
      const c = await seedCreator();
      await giveTax(c.id, "pan");
      await giveAccount(c.id, "bank");
      const b = await booking();
      const fresh = await post(b, c.id, { payout: 300_000, postedAt: ago(3) });
      const old = await post(b, c.id, { payout: 200_000, postedAt: ago(10) });
      const acc = (await desk(c.id)).body.data.payoutAccount;
      const rec = await record(recordBody(c.id, [old], { mode: "bank_transfer", reference: "UTR778899", tdsPaise: 2_000, tdsSection: "194C", payoutAccountSeenAt: acc.updatedAt }));
      expect(rec.status).toBe(201);

      const e = (await earnings(c.token)).body.data;
      expect(e.payoutDays).toBe(5);
      const freshRow = e.posts.find((p: { itemId: string }) => p.itemId === fresh);
      expect(freshRow).toMatchObject({ status: "waiting", expectedBy: addDaysYmd(todayIST(), 2), late: false });
      const paid = e.posts.find((p: { itemId: string }) => p.itemId === old);
      expect(paid).toMatchObject({ status: "paid", amountPaise: 200_000, note: null, expectedBy: null, payment: { code: rec.body.data.code, paidOn: paidOn() } });
      expect(e.payments).toEqual([
        expect.objectContaining({
          code: rec.body.data.code, paidOn: paidOn(), mode: "bank_transfer", modeLabel: "Bank transfer", reference: "UTR778899",
          grossPaise: 200_000, gstPaise: 0, tdsPaise: 2_000, netPaise: 198_000, status: "recorded", note: null,
          paidToHint: BANK_HINT, taxHint: "PAN ••••34F", tdsSection: "194C", posts: 1,
        }),
      ]);
      expect(e.totals).toMatchObject({ waitingPaise: 300_000, waitingPosts: 1, fy: { grossPaise: 200_000, tdsPaise: 2_000, netPaise: 198_000 } });
      expect(JSON.stringify(e)).not.toContain(ACCOUNT_NO);

      // Late: once the expected day has passed.
      await prisma.campaignBookingItem.update({ where: { id: fresh }, data: { postedAt: ago(9) } });
      const late = (await earnings(c.token)).body.data.posts.find((p: { itemId: string }) => p.itemId === fresh);
      expect(late).toMatchObject({ status: "waiting", expectedBy: addDaysYmd(todayIST(), -4), late: true });
    });
  });

  // ── The desk ───────────────────────────────────────────────────────────────────────────────

  describe("payout desk (admin)", () => {
    it("lists every creator we owe, most overdue first, without full details", async () => {
      await prisma.systemSetting.create({
        data: { key: SETTINGS_KEY, value: JSON.stringify({ ratePerThousand: { reel: null, post: null, carousel: null }, categoryRates: [], payoutDays: 5 }) },
      });
      const recent = await seedCreator({ name: "Recent Creator" });
      const overdue = await seedCreator({ name: "Overdue Creator" });
      const settled = await seedCreator({ name: "Settled Creator" });
      await giveAccount(overdue.id, "upi");
      await giveTax(overdue.id, "pan");
      const b = await booking();
      await post(b, recent.id, { postedAt: ago(2) });
      await post(b, overdue.id, { postedAt: ago(10), payout: 200_000 });
      await post(b, overdue.id, { postedAt: ago(4), payout: 100_000 });
      await post(await booking("refunded"), overdue.id);
      const s = await post(b, settled.id);
      expect((await record(recordBody(settled.id, [s]))).status).toBe(201);

      const r = await asStaff().get("/admin/creator-payouts/due");
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      const rows = r.body.data;
      expect(rows.map((x: { creator: { name: string } }) => x.creator.name)).toEqual(["Overdue Creator", "Recent Creator"]);
      expect(rows[0]).toMatchObject({
        creator: { id: overdue.id, email: overdue.email, status: "approved" }, posts: 2, grossPaise: 300_000, checkingPosts: 1,
        expectedBy: addDaysYmd(todayIST(), -5), daysLate: 5, tax: { route: "pan", hint: "PAN ••••34F" },
        payoutAccount: { kind: "upi", hint: "UPI ri••••@okhdfc", changedRecently: false },
      });
      expect(JSON.stringify(r.body)).not.toContain(VPA);
      expect(JSON.stringify(r.body)).not.toContain("ABCPE1234F");
    });

    it("shows one creator's desk: decrypted details (audit-logged), payable posts, posts needing a decision, FY totals, warnings", async () => {
      const c = await seedCreator({ country: "US" });
      await giveTax(c.id, "pan", { pan: "ABCPE1234F", legalName: "Riya Sharma" });
      await giveAccount(c.id, "bank", { holderName: "R Sharma Enterprises", recent: true });
      const b = await booking();
      const p1 = await post(b, c.id, { payout: 300_000, postedAt: ago(4) });
      const p2 = await post(b, c.id, { payout: 200_000, postedAt: ago(3), format: "post", accountName: "Riya Eats" });
      const noLink = await post(b, c.id, { status: "published", permalink: null, postedAt: ago(2) });
      const noAmount = await post(b, c.id, { payout: null, postedAt: ago(2) });
      const rejected = await post(await booking("rejected"), c.id, { postedAt: ago(5) });
      await prisma.campaignItemStat.create({ data: { itemId: p1, bookingId: b, views: 48_000, likes: 1_200, comments: null, fetchedAt: new Date() } });
      // Last FY: a recorded payment. This FY: only a voided one (never counted).
      const curFy = indianFyStart(todayIST());
      const prevFy = indianFyStart(addDaysYmd(curFy, -1));
      await prisma.creatorPayout.create({
        data: { code: "CP-LASTYEAR", creatorId: c.id, paidOn: new Date(`${addDaysYmd(curFy, -10)}T00:00:00.000Z`), mode: "other", grossPaise: 100_000, tdsPaise: 1_000, netPaise: 99_000, createdById: staffId },
      });
      await prisma.creatorPayout.create({
        data: { code: "CP-VOIDED01", creatorId: c.id, paidOn: new Date(`${paidOn()}T00:00:00.000Z`), mode: "other", grossPaise: 500_000, netPaise: 500_000, status: "voided", createdById: staffId },
      });

      const r = await desk(c.id);
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      const d = r.body.data;
      expect(d.creator).toMatchObject({ id: c.id, name: "Riya Sharma", country: "US", emailVerified: true });
      expect(d.tax).toEqual({ route: "pan", gstin: null, pan: "ABCPE1234F", legalName: "Riya Sharma", hint: "PAN ••••34F" });
      expect(d.payoutAccount).toMatchObject({
        kind: "bank", hint: BANK_HINT, changedRecently: true, detailsError: null,
        details: { kind: "bank", holderName: "R Sharma Enterprises", accountNumber: ACCOUNT_NO, ifsc: IFSC, bankName: "HDFC Bank" },
      });
      expect(d.items.map((i: { itemId: string }) => i.itemId)).toEqual([p1, p2]);
      expect(d.items[0]).toMatchObject({ bookingId: b, campaign: { name: BOOKING_NAME, brand: "Glow Co" }, payoutPaise: 300_000, daysLive: 4, stats: { views: 48_000, likes: 1_200, comments: null } });
      expect(d.items[1].stats).toBeNull();
      expect(d.needsDecision.map((i: { itemId: string; reason: string }) => [i.itemId, i.reason])).toEqual([
        [rejected, "booking rejected or refunded"],
        [noLink, "no post link yet"],
        [noAmount, "no payout amount"],
      ]);
      expect(d.suggestedGstBp).toBe(0);
      expect(d.suggestedGstPaise).toBe(0);
      expect(d.tdsHint).toMatchObject({ section: "194C", rateBp: 100 });
      expect(d.fy.previous).toEqual({ fyStart: prevFy, grossPaise: 100_000, gstPaise: 0, tdsPaise: 1_000, netPaise: 99_000, payments: 1 });
      expect(d.fy.current).toEqual({ fyStart: curFy, grossPaise: 0, gstPaise: 0, tdsPaise: 0, netPaise: 0, payments: 0 });
      expect(d.changedRecently).toBe(true);
      expect(d.warnings).toEqual(expect.arrayContaining([
        "The creator is outside India",
        "Bank account name and tax legal name differ",
        "Payout details changed in the last 7 days",
      ]));

      // Who looked is recorded — never what they saw.
      const audit = await prisma.auditLog.findMany({ where: { resource: "creator_payout_account" } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ userId: staffId, action: "reveal", resourceId: c.id });
      expect(JSON.stringify(audit)).not.toContain(ACCOUNT_NO);
      expect(JSON.stringify(audit)).not.toContain("ABCPE1234F");

      // The full details stay off the shared (admin + sales) creator detail.
      const detail = JSON.stringify((await asStaff().get(`/admin/creators/${c.id}`)).body);
      expect(detail).not.toContain(ACCOUNT_NO);
      expect(detail).not.toContain(BANK_HINT);
    });

    it("suggests 18% GST per post for a GST-registered creator, a 2% TDS hint for a company PAN, and warns when nothing is on file", async () => {
      const gst = await seedCreator();
      await giveTax(gst.id, "gst", { pan: "ABCCE1234F" });
      const b = await booking();
      await post(b, gst.id, { payout: 300_000 });
      await post(b, gst.id, { payout: 200_001 });
      const d = (await desk(gst.id)).body.data;
      expect(d.suggestedGstBp).toBe(1800);
      expect(d.items.map((i: { suggestedGstPaise: number }) => i.suggestedGstPaise).sort()).toEqual([36_000, 54_000]);
      expect(d.suggestedGstPaise).toBe(90_000);
      expect(d.tdsHint).toMatchObject({ rateBp: 200 });

      const bare = await seedCreator({ verified: false });
      await post(b, bare.id);
      const e = (await desk(bare.id)).body.data;
      expect(e.tax).toBeNull();
      expect(e.payoutAccount).toBeNull();
      expect(e.tdsHint).toBeNull();
      expect(e.warnings).toEqual(expect.arrayContaining(["No PAN or GSTIN on file — TDS may be due at a higher rate", "Email not verified"]));
      // Nothing was decrypted, so nothing is audit-logged.
      expect(await prisma.auditLog.count({ where: { resource: "creator_payout_account", resourceId: bare.id } })).toBe(0);
    });

    it("shows detailsError (never someone else's account) when a row was copied onto another creator or can't be read", async () => {
      const a = await seedCreator();
      const b = await seedCreator({ name: "Copied Onto" });
      const rowA = await giveAccount(a.id, "upi");
      await prisma.creatorPayoutAccount.create({ data: { creatorId: b.id, kind: rowA.kind, hint: rowA.hint, detailsEnc: rowA.detailsEnc } });
      const d = (await desk(b.id)).body.data;
      expect(d.payoutAccount.details).toBeNull();
      expect(d.payoutAccount.detailsError).toMatch(/don't match/);
      expect(JSON.stringify(d)).not.toContain(VPA);

      await prisma.creatorPayoutAccount.update({ where: { creatorId: b.id }, data: { detailsEnc: "enc:v1:garbage.garbage.garbage" } });
      expect((await desk(b.id)).body.data.payoutAccount.detailsError).toMatch(/can't be read/);
      expect((await asStaff().get("/admin/creator-payouts/due/no-such-creator")).status).toBe(404);
    });
  });

  // ── Recording ──────────────────────────────────────────────────────────────────────────────

  describe("recording a payment", () => {
    it("computes the money on the server, freezes who and where, logs booking events and keeps the calendar day", async () => {
      const c = await seedCreator();
      await giveTax(c.id, "gst");
      await giveAccount(c.id, "bank");
      const b1 = await booking();
      const b2 = await booking("completed");
      const p1 = await post(b1, c.id, { payout: 300_000 });
      const p2 = await post(b2, c.id, { payout: 200_000, format: "post", accountName: "Riya Eats" });
      const acc = (await desk(c.id)).body.data.payoutAccount;
      const day = addDaysYmd(todayIST(), -3);
      const r = await record({
        ...recordBody(c.id, [p1, p2]),
        // Client-sent money is ignored: the schema has no gross / net.
        grossPaise: 1, netPaise: 1,
        paidOn: day, mode: "bank_transfer", reference: "UTR123456789", gstPaise: 90_000, tdsPaise: 10_000, tdsSection: "194C",
        invoiceRef: "RS/26-27/007", invoiceDate: day, payoutAccountSeenAt: acc.updatedAt, note: "December run",
      });
      expect(r.status).toBe(201);
      expect(r.headers["cache-control"]).toBe("no-store");
      const p = r.body.data;
      expect(p.code).toMatch(CODE_RE);
      expect(p).toMatchObject({
        creatorId: c.id, paidOn: day, mode: "bank_transfer", modeLabel: "Bank transfer", reference: "UTR123456789",
        grossPaise: 500_000, gstPaise: 90_000, tdsPaise: 10_000, netPaise: 580_000, tdsRateBp: 200, tdsSection: "194C",
        taxRoute: "gst", taxHint: "GSTIN ••••1Z5", invoiceRef: "RS/26-27/007", invoiceDate: day,
        paidToKind: "bank", paidToHint: BANK_HINT, accountChangeConfirmed: false, status: "recorded", emailedAt: null,
        createdById: staffId, note: "December run", posts: 2, creator: { id: c.id, name: "Riya Sharma", email: c.email },
      });
      expect(JSON.stringify(r.body)).not.toMatch(/Enc"/);
      expect(p.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ itemId: p1, amountPaise: 300_000, fullPaise: 300_000, adjustReason: null, standing: true }),
        expect.objectContaining({ itemId: p2, amountPaise: 200_000, fullPaise: 200_000, standing: true }),
      ]));

      // The DATE column holds exactly that calendar day.
      const [{ d }] = await prisma.$queryRaw<Array<{ d: string }>>`SELECT paid_on::text AS d FROM creator_payouts WHERE id = ${p.id}`;
      expect(d).toBe(day);
      // Frozen copies: the account paid and the tax details, encrypted, with the creator's id inside.
      const row = await prisma.creatorPayout.findUniqueOrThrow({ where: { id: p.id } });
      expect(JSON.parse(decryptToken(row.paidToEnc!))).toMatchObject({ creatorId: c.id, kind: "bank", accountNumber: ACCOUNT_NO });
      expect(JSON.parse(decryptToken(row.taxDetailsEnc!))).toEqual({ creatorId: c.id, route: "gst", gstin: "27ABCPE1234F1Z5", pan: "ABCPE1234F", legalName: "Riya Sharma" });
      const items = await prisma.creatorPayoutItem.findMany({ where: { payoutId: p.id } });
      expect(items.every((i) => i.activeItemId === i.itemId && !!i.permalink)).toBe(true);

      // One booking event per booking, by staff.
      for (const bookingId of [b1, b2]) {
        const ev = await prisma.campaignBookingEvent.findMany({ where: { bookingId } });
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ actorType: "staff", actorId: staffId });
        expect(ev[0].note).toMatch(new RegExp(`^Creator paid for Riya (Reels \\(reel\\)|Eats \\(post\\)) — ${p.code}$`));
      }
      // SMTP is off: the record stands, emailedAt stays null.
      await flushPayoutBackground();
      expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
      expect((await prisma.creatorPayout.findUniqueOrThrow({ where: { id: p.id } })).emailedAt).toBeNull();
      expect(await prisma.auditLog.count({ where: { resource: "creator_payouts", action: "record", resourceId: p.id } })).toBe(1);
    });

    it("emails the creator the payment (hints only) and stamps emailedAt only once a send went out", async () => {
      smtpOn();
      const c = await seedCreator();
      await giveAccount(c.id, "upi");
      const p1 = await post(await booking(), c.id, { payout: 300_000 });
      const acc = (await desk(c.id)).body.data.payoutAccount;
      const r = await record(recordBody(c.id, [p1], { mode: "upi", tdsPaise: 3_000, tdsSection: "194C", payoutAccountSeenAt: acc.updatedAt }));
      expect(r.status).toBe(201);
      await flushPayoutBackground();
      expect((await prisma.creatorPayout.findUniqueOrThrow({ where: { id: r.body.data.id } })).emailedAt).not.toBeNull();
      const m = mails();
      expect(m).toHaveLength(1);
      expect(m[0].to).toBe(c.email);
      // ₹3,000 payout − ₹30 TDS = ₹2,970 sent (297,000 paise).
      expect(m[0].subject).toBe(`We've sent you ₹2,970 (${r.body.data.code})`);
      expect(m[0].html).toContain("UPI ri••••@okhdfc");
      expect(m[0].html).toContain("Glow Co");
      for (const secret of [VPA, CLIENT_COMPANY, BOOKING_NAME]) expect(m[0].html).not.toContain(secret);
    });

    it("refuses wrong money: GST for an unregistered creator, GST or TDS above the posts, a negative net, too large a record", async () => {
      const pan = await seedCreator();
      await giveTax(pan.id, "pan");
      const gst = await seedCreator();
      await giveTax(gst.id, "gst");
      const b = await booking();
      const pp = await post(b, pan.id, { payout: 300_000 });
      const gp = await post(b, gst.id, { payout: 300_000 });
      const inv = { invoiceRef: "INV-1", invoiceDate: paidOn() };
      const expectError = async (body: object, status: number, code: string) => {
        const r = await record(body);
        expect(r.status).toBe(status);
        expect(r.body.error.code).toBe(code);
        return r;
      };
      await expectError(recordBody(pan.id, [pp], { gstPaise: 1_000, ...inv }), 400, "GST_NOT_REGISTERED");
      await expectError(recordBody(gst.id, [gp], { gstPaise: 300_001, ...inv }), 400, "GST_TOO_HIGH");
      await expectError(recordBody(pan.id, [pp], { tdsPaise: 300_001, tdsSection: "194C" }), 400, "NET_NEGATIVE");
      await expectError(recordBody(gst.id, [gp], { gstPaise: 54_000, tdsPaise: 300_001, tdsSection: "194C", ...inv }), 400, "TDS_TOO_HIGH");
      // The validator: TDS needs its section, GST needs the creator's invoice.
      const noSection = await expectError(recordBody(pan.id, [pp], { tdsPaise: 3_000 }), 400, "VALIDATION_ERROR");
      expect(noSection.body.error.details.map((x: { field: string }) => x.field)).toContain("tdsSection");
      const noInvoice = await expectError(recordBody(gst.id, [gp], { gstPaise: 54_000 }), 400, "VALIDATION_ERROR");
      expect(noInvoice.body.error.details.map((x: { field: string }) => x.field)).toEqual(expect.arrayContaining(["invoiceRef", "invoiceDate"]));
      const fraction = await expectError(recordBody(pan.id, [pp], { tdsPaise: 10.5, tdsSection: "194C" }), 400, "VALIDATION_ERROR");
      expect(fraction.body.error.details[0].field).toBe("tdsPaise");
      // Over one record's limit (Postgres INT): split it.
      const big1 = await post(b, pan.id, { payout: 1_500_000_000 });
      const big2 = await post(b, pan.id, { payout: 1_500_000_000 });
      await expectError(recordBody(pan.id, [big1, big2]), 422, "AMOUNT_TOO_LARGE");
      expect(await prisma.creatorPayout.count()).toBe(0);
      expect(await prisma.campaignBookingEvent.count()).toBe(0);
    });

    it("pays a post less only with a reason the creator sees; never more than its payout", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id, { payout: 300_000 });
      const over = await record({ ...recordBody(c.id, []), items: [{ itemId: p, amountPaise: 300_001 }] });
      expect(over.status).toBe(400);
      expect(over.body.error.code).toBe("AMOUNT_OVER_PAYOUT");
      const noReason = await record({ ...recordBody(c.id, []), items: [{ itemId: p, amountPaise: 250_000 }] });
      expect(noReason.status).toBe(400);
      expect(noReason.body.error.code).toBe("ADJUST_REASON_REQUIRED");
      const short = await record({ ...recordBody(c.id, []), items: [{ itemId: p, amountPaise: 250_000, adjustReason: "late" }] });
      expect(short.body.error.code).toBe("ADJUST_REASON_REQUIRED");
      const ok = await record({ ...recordBody(c.id, []), items: [{ itemId: p, amountPaise: 250_000, adjustReason: "Posted two days after the agreed day" }] });
      expect(ok.status).toBe(201);
      expect(ok.body.data).toMatchObject({ grossPaise: 250_000, netPaise: 250_000 });
      const row = (await earnings(c.token)).body.data.posts.find((x: { itemId: string }) => x.itemId === p);
      expect(row).toMatchObject({ status: "paid", payoutPaise: 300_000, amountPaise: 250_000, note: "Posted two days after the agreed day" });
    });

    it("withholds posts with a record that moves no money: mode other, no GST or TDS; the creator sees “not paid” and the reason", async () => {
      smtpOn();
      const c = await seedCreator();
      const p = await post(await booking(), c.id, { payout: 300_000 });
      const withheld = { itemId: p, amountPaise: 0, adjustReason: "The post was taken down after a day" };
      const upi = await record({ ...recordBody(c.id, []), items: [withheld], mode: "upi" });
      expect(upi.status).toBe(400);
      expect(upi.body.error.code).toBe("WITHHOLDING_RECORD");
      const tds = await record({ ...recordBody(c.id, []), items: [withheld], tdsPaise: 100, tdsSection: "194C" });
      expect(tds.status).toBe(400);
      expect(tds.body.error.code).toBe("WITHHOLDING_RECORD");
      const ok = await record({ ...recordBody(c.id, []), items: [withheld] });
      expect(ok.status).toBe(201);
      expect(ok.body.data).toMatchObject({ grossPaise: 0, netPaise: 0, mode: "other", paidToKind: null });
      const e = (await earnings(c.token)).body.data;
      expect(e.posts.find((x: { itemId: string }) => x.itemId === p)).toMatchObject({ status: "not_paid", amountPaise: 0, note: withheld.adjustReason });
      expect(e.payments).toEqual([]);
      expect(e.totals).toMatchObject({ waitingPosts: 0, waitingPaise: 0 });
      await flushPayoutBackground();
      expect(mails().map((m) => m.subject)).toEqual(["A post won't be paid"]);
      expect(mails()[0].html).toContain(withheld.adjustReason);
    });

    it("checks the paid-on day: a real day, not before payments began, not after today (IST)", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      const future = await record(recordBody(c.id, [p], { paidOn: addDaysYmd(todayIST(), 1) }));
      expect(future.status).toBe(400);
      expect(future.body.error.code).toBe("PAID_ON_FUTURE");
      for (const bad of ["2026-10-31", "2026-02-30", "17-12-2026"]) {
        const r = await record(recordBody(c.id, [p], { paidOn: bad }));
        expect(r.status).toBe(400);
        expect(r.body.error.code).toBe("VALIDATION_ERROR");
      }
      expect((await record(recordBody(c.id, [p], { paidOn: todayIST() }))).status).toBe(201);
    });

    it("pays a post that needs a decision only when it is confirmed by id; refuses other creators' and non-live posts", async () => {
      const c = await seedCreator();
      const other = await seedCreator({ name: "Other Creator" });
      const b = await booking();
      const ok = await post(b, c.id);
      const rejected = await post(await booking("rejected"), c.id);
      const theirs = await post(b, other.id);
      const queued = await post(b, c.id, { status: "queued" });

      const notConfirmed = await record(recordBody(c.id, [ok, rejected]));
      expect(notConfirmed.status).toBe(409);
      expect(notConfirmed.body.error.code).toBe("NEEDS_DECISION");
      expect(notConfirmed.body.error.message).toMatch(/booking rejected or refunded/);
      expect(notConfirmed.body.error.details).toEqual([{ field: "items.1.itemId", message: "Check this post" }]);
      const notTheirs = await record(recordBody(c.id, [theirs]));
      expect(notTheirs.status).toBe(409);
      expect(notTheirs.body.error.code).toBe("NOT_PAYABLE");
      const notLive = await record(recordBody(c.id, [queued]));
      expect(notLive.body.error.code).toBe("NOT_PAYABLE");
      expect(await prisma.creatorPayout.count()).toBe(0);

      const confirmed = await record(recordBody(c.id, [ok, rejected], { confirmItemIds: [rejected] }));
      expect(confirmed.status).toBe(201);
      expect(confirmed.body.data.grossPaise).toBe(600_000);
    });

    it("guards where the money goes: the details the admin saw, an account of that kind, and a confirmation after a recent change", async () => {
      const c = await seedCreator();
      const b = await booking();
      const p1 = await post(b, c.id);
      const p2 = await post(b, c.id);
      await giveAccount(c.id, "bank");
      const seen = (await desk(c.id)).body.data.payoutAccount.updatedAt;
      const stale = await record(recordBody(c.id, [p1], { payoutAccountSeenAt: null }));
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe("PAYOUT_ACCOUNT_CHANGED");
      const wrongKind = await record(recordBody(c.id, [p1], { mode: "upi", payoutAccountSeenAt: seen }));
      expect(wrongKind.status).toBe(409);
      expect(wrongKind.body.error.code).toBe("NO_PAYOUT_ACCOUNT");

      // The creator changes their details: what the admin saw is out of date, and the change needs a confirmation.
      await asCreator(c.token).put("/creator/me/payout-account", { kind: "upi", vpa: VPA });
      const outOfDate = await record(recordBody(c.id, [p1], { mode: "upi", payoutAccountSeenAt: seen }));
      expect(outOfDate.body.error.code).toBe("PAYOUT_ACCOUNT_CHANGED");
      const fresh = (await desk(c.id)).body.data.payoutAccount;
      expect(fresh.changedRecently).toBe(true);
      const unconfirmed = await record(recordBody(c.id, [p1], { mode: "upi", payoutAccountSeenAt: fresh.updatedAt }));
      expect(unconfirmed.status).toBe(409);
      expect(unconfirmed.body.error.code).toBe("CONFIRM_DETAILS");
      const ok = await record(recordBody(c.id, [p1], { mode: "upi", payoutAccountSeenAt: fresh.updatedAt, confirmedRecentChange: true }));
      expect(ok.status).toBe(201);
      expect(ok.body.data).toMatchObject({ paidToKind: "upi", paidToHint: "UPI ri••••@okhdfc", accountChangeConfirmed: true });

      // No account on file: "other" is fine with payoutAccountSeenAt null; UPI / bank transfer are refused.
      await prisma.creatorPayoutAccount.deleteMany({ where: { creatorId: c.id } });
      expect((await record(recordBody(c.id, [p2], { mode: "bank_transfer" }))).body.error.code).toBe("NO_PAYOUT_ACCOUNT");
      expect((await record(recordBody(c.id, [p2]))).status).toBe(201);
    });

    it("a tax change saved after the desk loaded is refused like a payout-details change, never frozen unseen", async () => {
      const c = await seedCreator();
      const b = await booking();
      const p1 = await post(b, c.id, { payout: 100_000 });
      await giveAccount(c.id, "bank");
      await giveTax(c.id, "pan");
      const before = (await desk(c.id)).body.data;
      expect(before.taxChangedAt).toBeNull();
      // The creator saves GST details while the admin has the desk open.
      expect((await asCreator(c.token).put("/creator/me/tax", { route: "gst", gstin: "27ABCPE1234F1Z5", legalName: "Riya Sharma" })).status).toBe(200);
      const stale = await record(recordBody(c.id, [p1], { mode: "bank_transfer", reference: "UTR1", payoutAccountSeenAt: before.payoutAccount.updatedAt, taxSeenAt: before.taxChangedAt, confirmedRecentChange: true }));
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe("TAX_DETAILS_CHANGED");
      expect(await prisma.creatorPayout.count()).toBe(0);
      // Reloaded: the admin saw the GSTIN, so the payment is recorded against it.
      const after = (await desk(c.id)).body.data;
      expect(after.taxChangedAt).not.toBeNull();
      const ok = await record(recordBody(c.id, [p1], { mode: "bank_transfer", reference: "UTR1", payoutAccountSeenAt: after.payoutAccount.updatedAt, taxSeenAt: after.taxChangedAt, confirmedRecentChange: true }));
      expect(ok.status).toBe(201);
      expect(ok.body.data.taxRoute).toBe("gst");
    });

    it("two bookings carrying one post link need a decision before either is paid", async () => {
      const c = await seedCreator();
      const b1 = await booking();
      const b2 = await booking();
      const p1 = await post(b1, c.id, { payout: 500_000 });
      const p2 = await post(b2, c.id, { payout: 600_000 });
      // Same page, same post (a link written two ways), recorded on both (before the record-time check existed).
      const one = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } });
      await prisma.campaignBookingItem.update({ where: { id: p2 }, data: { targetId: one.targetId, permalink: `${one.permalink}?igsh=abc123` } });
      const d = (await desk(c.id)).body.data;
      expect(d.items.map((i: { itemId: string }) => i.itemId)).toEqual([]);
      expect(d.needsDecision.map((i: { itemId: string; reasonCode: string }) => [i.itemId, i.reasonCode]).sort()).toEqual([[p1, "same_link"], [p2, "same_link"]].sort());
      const unconfirmed = await record(recordBody(c.id, [p1, p2]));
      expect(unconfirmed.status).toBe(409);
      expect(unconfirmed.body.error.code).toBe("NEEDS_DECISION");
      const one2 = await record(recordBody(c.id, [p1], { confirmItemIds: [p1] }));
      expect(one2.status).toBe(201);
    });

    it("a post that is the same post as another booking's reads 'checking' on Earnings and in the due list, never 'waiting'", async () => {
      const c = await seedCreator();
      const b1 = await booking();
      const b2 = await booking();
      const p1 = await post(b1, c.id, { payout: 500_000 });
      const p2 = await post(b2, c.id, { payout: 600_000 });
      const p3 = await post(b2, c.id, { payout: 100_000 });
      const one = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } });
      await prisma.campaignBookingItem.update({ where: { id: p2 }, data: { targetId: one.targetId, permalink: `${one.permalink}?igsh=abc123` } });
      const e = (await earnings(c.token)).body.data;
      expect(e.totals).toMatchObject({ waitingPosts: 1, waitingPaise: 100_000, checkingPosts: 2 });
      const byId = new Map(e.posts.map((x: { itemId: string; status: string; note: string | null }) => [x.itemId, x]));
      expect(byId.get(p1)).toMatchObject({ status: "checking", note: CHECKING_NOTE });
      expect(byId.get(p2)).toMatchObject({ status: "checking", note: CHECKING_NOTE });
      expect(byId.get(p3)).toMatchObject({ status: "waiting" });
      const due = (await asStaff().get("/admin/creator-payouts/due")).body.data;
      expect(due.find((r: { creator: { id: string } }) => r.creator.id === c.id)).toMatchObject({ posts: 1, grossPaise: 100_000, checkingPosts: 2 });
    });

    it("the same post under two links (found by the results job) needs a decision", async () => {
      const c = await seedCreator();
      const p1 = await post(await booking(), c.id);
      const p2 = await post(await booking(), c.id, { permalink: "https://www.instagram.com/reel/DSHARETOKEN9/" });
      const one = await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } });
      const two = await prisma.campaignBookingItem.update({ where: { id: p2 }, data: { targetId: one.targetId } });
      await prisma.campaignItemStat.createMany({ data: [{ itemId: p1, bookingId: one.bookingId, remoteRef: "MEDIA_ONE" }, { itemId: p2, bookingId: two.bookingId, remoteRef: "MEDIA_ONE" }] });
      const d = (await desk(c.id)).body.data;
      expect(d.needsDecision.map((i: { itemId: string; reasonCode: string }) => [i.itemId, i.reasonCode]).sort()).toEqual([[p1, "same_link"], [p2, "same_link"]].sort());
    });

    it("a paid post's link can't be moved by the creator, and the post it was paid for can't be paid again under another booking", async () => {
      const c = await seedCreator();
      const p1 = await post(await booking(), c.id);
      expect((await record(recordBody(c.id, [p1]))).status).toBe(201);
      const paidLink = (await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } })).permalink!;
      const moved = await request(app).post(`/v1/creator/offers/${p1}/posted`).set("Authorization", `Bearer ${c.token}`).send({ url: "https://www.instagram.com/reel/DOTHER9/" });
      expect(moved.status).toBe(409);
      expect(moved.body.error.code).toBe("POST_PAID");
      expect((await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } })).permalink).toBe(paidLink);
      // The offer page no longer offers the correction.
      expect((await asCreator(c.token).get(`/creator/offers/${p1}`)).body.data.canCorrectPost).toBe(false);
      // Staff may move it; a later booking's post that is the paid post needs a decision.
      await prisma.campaignBookingItem.update({ where: { id: p1 }, data: { permalink: "https://www.instagram.com/reel/DOTHER9/" } });
      const p2 = await post(await booking(), c.id, { permalink: paidLink });
      await prisma.campaignBookingItem.update({ where: { id: p2 }, data: { targetId: (await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: p1 } })).targetId } });
      const d = (await desk(c.id)).body.data;
      expect(d.needsDecision.find((i: { itemId: string }) => i.itemId === p2)?.reasonCode).toBe("same_link");
      expect(d.items.map((i: { itemId: string }) => i.itemId)).not.toContain(p2);
    });

    it("refuses with TAX_DETAILS_UNREADABLE when saved tax details can't be read (never a silent 0% GST)", async () => {
      const c = await seedCreator();
      await prisma.creator.update({ where: { id: c.id }, data: { payoutMethod: "gst", payoutDetailsEnc: "enc:v1:broken.broken.broken", payoutDetailsHint: "GSTIN ••••1Z5" } });
      const p = await post(await booking(), c.id);
      const r = await record(recordBody(c.id, [p]));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("TAX_DETAILS_UNREADABLE");
      const d = (await desk(c.id)).body.data;
      expect(d.tax).toBeNull();
      expect(d.taxError).toMatch(/can't be read/);
    });

    it("retries the whole record with a fresh code when the code clashes", async () => {
      const c = await seedCreator();
      const b = await booking();
      const p1 = await post(b, c.id);
      const p2 = await post(b, c.id);
      const codes = ["CP-SAMECODE", "CP-SAMECODE", "CP-FRESHONE"];
      __setPayoutCodeFactoryForTesting(() => codes.shift() ?? "CP-SPARE001");
      expect((await record(recordBody(c.id, [p1]))).body.data.code).toBe("CP-SAMECODE");
      const second = await record(recordBody(c.id, [p2]));
      expect(second.status).toBe(201);
      expect(second.body.data.code).toBe("CP-FRESHONE");
      expect(await prisma.creatorPayout.count()).toBe(2);
      expect(await prisma.creatorPayoutItem.count()).toBe(2);
      expect(await prisma.campaignBookingEvent.count()).toBe(2);
    });
  });

  // ── A post is paid at most once ────────────────────────────────────────────────────────────

  describe("double payment", () => {
    it("refuses to pay a post that a standing payment already covers", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      expect((await record(recordBody(c.id, [p]))).status).toBe(201);
      const again = await record(recordBody(c.id, [p]));
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("ALREADY_PAID");
      expect(await prisma.creatorPayout.count()).toBe(1);
    });

    it("two admins recording the same post at once: exactly one succeeds", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      const second = await seedStaff();
      const [a, b] = await Promise.all([record(recordBody(c.id, [p])), record(recordBody(c.id, [p]), second.token)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect([a, b].find((r) => r.status === 409)!.body.error.code).toBe("ALREADY_PAID");
      expect(await prisma.creatorPayout.count()).toBe(1);
      expect(await prisma.creatorPayoutItem.count({ where: { activeItemId: p } })).toBe(1);
    });

    it("a payment that slips in between the read and the insert hits the unique index: 409 ALREADY_PAID and nothing is written", async () => {
      const c = await seedCreator();
      const b = await booking();
      const p = await post(b, c.id);
      // Another record takes the same post inside the window (same transaction: connection_limit=1).
      __setBeforePayoutItemsInsertForTesting(async (tx, { itemIds }) => {
        const racer = await tx.creatorPayout.create({
          data: { code: "CP-RACER001", creatorId: c.id, paidOn: new Date(`${paidOn()}T00:00:00.000Z`), mode: "other", grossPaise: 300_000, netPaise: 300_000, createdById: staffId },
        });
        await tx.creatorPayoutItem.create({ data: { payoutId: racer.id, itemId: itemIds[0], activeItemId: itemIds[0], amountPaise: 300_000, fullPaise: 300_000 } });
      });
      const r = await record(recordBody(c.id, [p]));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("ALREADY_PAID");
      // The whole transaction rolled back (the racer's rows were inside it too).
      expect(await prisma.creatorPayout.count()).toBe(0);
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId: b } })).toBe(0);
      __setBeforePayoutItemsInsertForTesting(null);
      expect((await desk(c.id)).body.data.items.map((i: { itemId: string }) => i.itemId)).toEqual([p]);
    });

    it("maps a unique violation by its target, never by words elsewhere in Prisma's message", () => {
      const err = (target: unknown, message: string) =>
        new Prisma.PrismaClientKnownRequestError(message, { code: "P2002", clientVersion: "test", meta: target === undefined ? {} : { target } });
      // A message that quotes our source (with the word "code") but the index is active_item_id.
      const quoted = err(["active_item_id"], "Invalid `tx.creatorPayoutItem.createMany()` invocation: → 708   code, payoutId Unique constraint failed on the fields: (`active_item_id`)");
      expect(uniqueViolation(quoted)).toBe("active_item_id");
      expect(hitsActiveItem(uniqueViolation(quoted)!)).toBe(true);
      expect(hitsPayoutCode(uniqueViolation(quoted)!)).toBe(false);
      expect(hitsPayoutCode(uniqueViolation(err("creator_payouts_code_key", "x"))!)).toBe(true);
      expect(hitsPayoutCode(uniqueViolation(err(["code"], "x"))!)).toBe(true);
      // No target: only the "fields: (…)" part of the message counts.
      expect(uniqueViolation(err(undefined, "→ 675 const code = …\nUnique constraint failed on the fields: (`active_item_id`)"))).toBe("`active_item_id`");
      expect(uniqueViolation(new Error("P2002"))).toBeNull();
    });
  });

  // ── Void ───────────────────────────────────────────────────────────────────────────────────

  describe("voiding a payment", () => {
    it("cancels the record in one go: the posts are payable again, the creator sees a fixed sentence (never the reason) and is told", async () => {
      smtpOn();
      const c = await seedCreator();
      const b = await booking();
      const p = await post(b, c.id);
      const rec = await record(recordBody(c.id, [p]));
      await flushPayoutBackground();
      expect((await prisma.creatorPayout.findUniqueOrThrow({ where: { id: rec.body.data.id } })).emailedAt).not.toBeNull();
      vi.mocked(sendEmail).mockClear();

      const reason = "Recorded against the wrong creator by mistake";
      const tooShort = await asStaff().post(`/admin/creator-payouts/${rec.body.data.id}/void`, { reason: "no" });
      expect(tooShort.status).toBe(400);
      const v = await asStaff().post(`/admin/creator-payouts/${rec.body.data.id}/void`, { reason });
      expect(v.status).toBe(200);
      expect(v.headers["cache-control"]).toBe("no-store");
      expect(v.body.data).toMatchObject({ status: "voided", voidReason: reason, voidedById: staffId });
      expect(v.body.data.items[0]).toMatchObject({ itemId: p, standing: false });
      expect(await prisma.creatorPayoutItem.count({ where: { activeItemId: { not: null } } })).toBe(0);
      const events = await prisma.campaignBookingEvent.findMany({ where: { bookingId: b }, orderBy: { createdAt: "asc" } });
      expect(events.map((e) => e.note)).toEqual([expect.stringMatching(/^Creator paid for/), expect.stringMatching(new RegExp(`^Creator payment ${rec.body.data.code} cancelled`))]);

      const again = await asStaff().post(`/admin/creator-payouts/${rec.body.data.id}/void`, { reason });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("ALREADY_VOIDED");
      expect((await asStaff().post("/admin/creator-payouts/no-such-record/void", { reason })).status).toBe(404);

      // The creator: a fixed sentence, the post waiting again.
      const e = (await earnings(c.token)).body.data;
      expect(e.payments).toEqual([expect.objectContaining({ code: rec.body.data.code, status: "voided", note: PAYOUT_VOIDED_SENTENCE })]);
      expect(e.posts.find((x: { itemId: string }) => x.itemId === p)).toMatchObject({ status: "waiting", payment: null });
      expect(e.totals).toMatchObject({ waitingPosts: 1, fy: { grossPaise: 0, netPaise: 0 } });
      expect(JSON.stringify(e)).not.toContain(reason);
      await flushPayoutBackground();
      expect(mails()).toHaveLength(1);
      expect(mails()[0].subject).toBe(`A payment record was cancelled (${rec.body.data.code})`);
      expect(mails()[0].html).toContain(PAYOUT_VOIDED_SENTENCE);
      expect(mails()[0].html).not.toContain(reason);

      // …and it can be paid again.
      expect((await record(recordBody(c.id, [p]))).status).toBe(201);
    });

    it("a record voided while its payment email is still on the way gets the cancellation afterwards", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      vi.mocked(sendEmail).mockImplementationOnce(async () => {
        await held;
        return { messageId: "test" } as never;
      });
      vi.mocked(sendEmail).mockResolvedValue({ messageId: "test" } as never);
      const rec = await record(recordBody(c.id, [p]));
      // The payment email is mid-send when staff void the record.
      await vi.waitFor(() => expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1));
      expect((await asStaff().post(`/admin/creator-payouts/${rec.body.data.id}/void`, { reason: "Wrong creator selected" })).status).toBe(200);
      release();
      await flushPayoutBackground();
      expect(mails().map((m) => m.subject)).toEqual([`We've sent you ₹3,000 (${rec.body.data.code})`, `A payment record was cancelled (${rec.body.data.code})`]);
    });

    it("a payment email stamped while the void waits for the row still gets the cancellation (emailedAt is read after the update)", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      const rec = await record(recordBody(c.id, [p])); // SMTP off: the payment email didn't go out
      await flushPayoutBackground();
      const id = rec.body.data.id as string;
      vi.mocked(sendEmail).mockClear();
      smtpOn();
      // A second connection holds the row, so the void reads it and then waits at its update.
      const side = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL! } } });
      try {
        let voiding!: Promise<request.Response>;
        await side.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM creator_payouts WHERE id = ${id} FOR UPDATE`;
            voiding = Promise.resolve(asStaff().post(`/admin/creator-payouts/${id}/void`, { reason: "Wrong creator selected" }));
            await waitForLockWaiter(tx);
            // The payment email is stamped now, before the void commits. Its own status check still
            // saw "recorded", so the cancellation is the void's to send.
            await tx.creatorPayout.update({ where: { id }, data: { emailedAt: new Date() } });
          },
          { maxWait: 5_000, timeout: 20_000 },
        );
        expect((await voiding).status).toBe(200);
      } finally {
        await side.$disconnect();
      }
      await flushPayoutBackground();
      expect(mails().map((m) => m.subject)).toEqual([`A payment record was cancelled (${rec.body.data.code})`]);
    });

    it("a void that arrives between the payment email's stamp and its status check sends one cancellation, not two", async () => {
      smtpOn();
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      let voiding: Promise<request.Response> | null = null;
      __setAfterPayoutEmailStampForTesting(async (payoutId) => {
        __setAfterPayoutEmailStampForTesting(null);
        voiding = Promise.resolve(asStaff().post(`/admin/creator-payouts/${payoutId}/void`, { reason: "Wrong creator selected" }));
        // Give the void every chance to finish before the status check: it can't while the stamp's
        // transaction holds the row (or, with one pooled connection, the connection).
        await Promise.race([voiding, new Promise((r) => setTimeout(r, 1_500))]);
      });
      const rec = await record(recordBody(c.id, [p]));
      expect(rec.status).toBe(201);
      await flushPayoutBackground();
      expect(voiding).not.toBeNull();
      expect((await voiding!).status).toBe(200);
      await flushPayoutBackground();
      expect(mails().map((m) => m.subject)).toEqual([`We've sent you ₹3,000 (${rec.body.data.code})`, `A payment record was cancelled (${rec.body.data.code})`]);
    });

    it("sends no cancellation email when the creator was never told about the payment", async () => {
      const c = await seedCreator();
      const p = await post(await booking(), c.id);
      const rec = await record(recordBody(c.id, [p]));
      await flushPayoutBackground();
      vi.mocked(sendEmail).mockClear();
      smtpOn();
      expect((await asStaff().post(`/admin/creator-payouts/${rec.body.data.id}/void`, { reason: "Duplicate of another record" })).status).toBe(200);
      await flushPayoutBackground();
      expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    });
  });

  // ── History and CSV ────────────────────────────────────────────────────────────────────────

  describe("history and the accountants' CSV", () => {
    it("lists payments with filters and exports them from the frozen columns (audit-logged); voided rows keep no money", async () => {
      const c = await seedCreator();
      const other = await seedCreator({ name: "Other Creator" });
      await giveTax(c.id, "gst");
      await giveAccount(c.id, "bank");
      const b = await booking();
      const p1 = await post(b, c.id, { payout: 300_000 });
      const p2 = await post(b, c.id, { payout: 200_000 });
      const seen = (await desk(c.id)).body.data.payoutAccount.updatedAt;
      const first = await record(recordBody(c.id, [p1], { mode: "bank_transfer", reference: "000123456789", gstPaise: 54_000, invoiceRef: "INV-9", invoiceDate: paidOn(), tdsPaise: 6_000, tdsSection: "194C", payoutAccountSeenAt: seen }));
      expect(first.status).toBe(201);
      const second = await record(recordBody(c.id, [p2], { payoutAccountSeenAt: seen }));
      await asStaff().post(`/admin/creator-payouts/${second.body.data.id}/void`, { reason: "Entered twice by mistake" });
      // The creator changes their tax details later: the CSV still shows what was true when paid.
      await prisma.creator.update({ where: { id: c.id }, data: { payoutMethod: "pan", payoutDetailsEnc: encryptToken(JSON.stringify({ route: "pan", gstin: null, pan: "ZZZPZ9999Z", legalName: "Someone Else" })), payoutDetailsHint: "PAN ••••99Z" } });

      const list = await asStaff().get("/admin/creator-payouts");
      expect(list.status).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.body.data.map((x: { code: string }) => x.code)).toEqual([second.body.data.code, first.body.data.code]);
      expect(list.body.data[0]).toMatchObject({ status: "voided", voidReason: "Entered twice by mistake", posts: 1, creator: { id: c.id, name: "Riya Sharma" } });
      expect(JSON.stringify(list.body)).not.toMatch(/Enc"/);
      expect((await asStaff().get(`/admin/creator-payouts?creatorId=${other.id}`)).body.data).toEqual([]);
      expect((await asStaff().get(`/admin/creator-payouts?creatorId=${c.id}&from=${paidOn()}&to=${paidOn()}`)).body.data).toHaveLength(2);
      expect((await asStaff().get(`/admin/creator-payouts?from=${addDaysYmd(paidOn(), 1)}`)).body.data).toEqual([]);
      const badDay = await asStaff().get("/admin/creator-payouts?from=2026-02-30");
      expect(badDay.status).toBe(400);
      expect(badDay.body.error.details[0].field).toBe("from");
      expect((await asStaff().get(`/admin/creator-payouts?from=${paidOn()}&to=${addDaysYmd(paidOn(), -1)}`)).status).toBe(400);

      const csv = await asStaff()
        .get(`/admin/creator-payouts.csv?creatorId=${c.id}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on("data", (x: Buffer) => chunks.push(x));
          res.on("end", () => cb(null, Buffer.concat(chunks)));
        });
      expect(csv.status).toBe(200);
      expect(csv.headers["content-type"]).toMatch(/^text\/csv/);
      expect(csv.headers["cache-control"]).toBe("no-store");
      expect(csv.headers["content-disposition"]).toMatch(/^attachment; filename="creator-payouts-start-to-\d{4}-\d{2}-\d{2}\.csv"$/);
      const bytes = csv.body as Buffer;
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const text = bytes.toString("utf8").slice(1);
      expect(text.endsWith("\r\n")).toBe(true);
      const lines = text.split("\r\n").filter(Boolean).map((l) => l.split(","));
      expect(lines[0]).toEqual([...PAYOUTS_CSV_HEADER]);
      expect(lines).toHaveLength(3);
      const col = (row: string[], name: string) => row[PAYOUTS_CSV_HEADER.indexOf(name as (typeof PAYOUTS_CSV_HEADER)[number])];
      const paidRow = lines.find((l) => l[0] === first.body.data.code)!;
      expect(col(paidRow, "Legal name")).toBe("Riya Sharma");
      expect(col(paidRow, "GSTIN")).toBe("27ABCPE1234F1Z5");
      expect(col(paidRow, "PAN")).toBe("ABCPE1234F");
      expect(col(paidRow, "Tax route")).toBe("GST");
      expect(col(paidRow, "TDS section")).toBe("194C");
      expect(col(paidRow, "TDS rate %")).toBe("2.00");
      expect(col(paidRow, "Invoice no.")).toBe("INV-9");
      expect(col(paidRow, "Paid to (hint)")).toBe(BANK_HINT);
      expect(col(paidRow, "Mode")).toBe("Bank transfer");
      expect(col(paidRow, "Reference")).toBe("Ref 000123456789");
      expect([col(paidRow, "Gross ₹"), col(paidRow, "GST ₹"), col(paidRow, "TDS ₹"), col(paidRow, "Net ₹")]).toEqual(["3000.00", "540.00", "60.00", "3480.00"]);
      expect(col(paidRow, "Status")).toBe("Recorded");
      const voidRow = lines.find((l) => l[0] === second.body.data.code)!;
      expect([col(voidRow, "Gross ₹"), col(voidRow, "GST ₹"), col(voidRow, "TDS ₹"), col(voidRow, "Net ₹")]).toEqual(["", "", "", ""]);
      expect(col(voidRow, "Status")).toBe("Voided");
      expect(col(voidRow, "Creator")).toBe("Riya Sharma");
      expect(text).not.toContain("ZZZPZ9999Z");
      expect(text).not.toContain("Entered twice by mistake");
      expect(text).not.toContain(ACCOUNT_NO);

      const audit = await prisma.auditLog.findMany({ where: { resource: "creator_payouts", action: "export" } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ userId: staffId, after: { creatorId: c.id, rows: 2 } });
    });

    it("keeps an all-digit invoice number as text, so a spreadsheet keeps its leading zeros", async () => {
      const c = await seedCreator();
      await giveTax(c.id, "gst");
      const p = await post(await booking(), c.id, { payout: 100_000 });
      const rec = await record(recordBody(c.id, [p], { gstPaise: 18_000, invoiceRef: "000123", invoiceDate: paidOn() }));
      expect(rec.status).toBe(201);
      const csv = await asStaff().get(`/admin/creator-payouts.csv?creatorId=${c.id}`);
      expect(csv.status).toBe(200);
      const lines = csv.text.replace(/^\uFEFF/, "").split("\r\n").filter(Boolean).map((l) => l.split(","));
      const row = lines.find((l) => l[0] === rec.body.data.code)!;
      expect(row[PAYOUTS_CSV_HEADER.indexOf("Invoice no.")]).toBe("Inv 000123");
      // No TDS was taken: the rate cell is blank, not "0.00".
      expect(row[PAYOUTS_CSV_HEADER.indexOf("TDS rate %")]).toBe("");
    });

    it("guards the CSV against formula injection in creator names", async () => {
      const c = await seedCreator({ name: "=HYPERLINK(\"http://evil\")" });
      const p = await post(await booking(), c.id);
      expect((await record(recordBody(c.id, [p]))).status).toBe(201);
      const csv = await asStaff().get("/admin/creator-payouts.csv");
      expect(csv.status).toBe(200);
      expect(csv.text).not.toMatch(/(^|,)=HYPERLINK/m);
    });
  });

  // ── The admin gate ─────────────────────────────────────────────────────────────────────────

  describe("admin gate", () => {
    it("re-checks the staff user in the database (active, not deleted, Admin / Super Admin) and never caches an answer", async () => {
      const paths = ["/admin/creator-payouts/due", "/admin/creator-payouts", "/admin/creator-payouts.csv"];
      const expectStatus = async (token: string | null, status: number) => {
        for (const p of paths) {
          const req = request(app).get(`/v1${p}`);
          const r = token ? await req.set("Authorization", `Bearer ${token}`) : await req;
          expect(r.status, `${p} → ${status}`).toBe(status);
          expect(r.headers["cache-control"]).toBe("no-store");
        }
      };
      await expectStatus((await seedStaff({ dbRole: null, jwtRoles: ["Admin"] })).token, 403); // the JWT says Admin, the DB doesn't
      await expectStatus((await seedStaff({ status: "INACTIVE" })).token, 403);
      await expectStatus((await seedStaff({ deleted: true })).token, 403);
      await expectStatus((await seedStaff({ dbRole: "Admin", jwtRoles: ["Sales"] })).token, 403);
      await expectStatus(clientToken, 403);
      const creator = await seedCreator();
      await expectStatus(creator.token, 401);
      await expectStatus(null, 401);
      await expectStatus((await seedStaff({ dbRole: "Super Admin" })).token, 200);
      await expectStatus(adminToken, 200);
      // Writes too.
      const outsider = await seedStaff({ dbRole: null, jwtRoles: ["Admin"] });
      const p = await post(await booking(), creator.id);
      expect((await record(recordBody(creator.id, [p]), outsider.token)).status).toBe(403);
      expect(await prisma.creatorPayout.count()).toBe(0);
    });
  });

  // ── Closed creators ────────────────────────────────────────────────────────────────────────

  describe("purgeUnneededPayoutAccounts", () => {
    it("deletes a closed creator's payout details only once nothing is owed", async () => {
      const b = await booking();
      const closedNothing = await seedCreator({ status: "closed" });
      await giveAccount(closedNothing.id);
      const closedOwed = await seedCreator({ status: "closed" });
      await giveAccount(closedOwed.id);
      await post(b, closedOwed.id);
      const closedUpcoming = await seedCreator({ status: "closed" });
      await giveAccount(closedUpcoming.id);
      await post(b, closedUpcoming.id, { status: "queued" });
      const closedPaid = await seedCreator({ status: "closed" });
      await giveAccount(closedPaid.id);
      const paid = await post(b, closedPaid.id);
      const payout = await prisma.creatorPayout.create({
        data: { code: "CP-PAIDDONE", creatorId: closedPaid.id, paidOn: new Date(`${paidOn()}T00:00:00.000Z`), mode: "other", grossPaise: 300_000, netPaise: 300_000, createdById: staffId },
      });
      await prisma.creatorPayoutItem.create({ data: { payoutId: payout.id, itemId: paid, activeItemId: paid, amountPaise: 300_000, fullPaise: 300_000 } });
      const active = await seedCreator();
      await giveAccount(active.id);

      expect(await purgeUnneededPayoutAccounts()).toBe(2);
      const left = (await prisma.creatorPayoutAccount.findMany({ select: { creatorId: true } })).map((r) => r.creatorId).sort();
      expect(left).toEqual([closedOwed.id, closedUpcoming.id, active.id].sort());
    });
  });
});
