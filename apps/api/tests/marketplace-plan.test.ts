/**
 * marketplace-plan.test.ts — creator marketplace, budget planner (F4):
 *  • POST /client/campaigns/:id/plan picks the accounts with the most expected views for the money
 *    (checked against every subset), and never goes over the budget — before GST, or including GST
 *    worked out exactly as checkout works it out (inter-state, intra-state, a client abroad), down
 *    to the paisa where the rupee rounding of the total matters;
 *  • the brand's kept picks come off the budget first and take account slots; picks no longer
 *    offered are listed; a campaign holds at most 50 accounts;
 *  • filters (platform, source, language — untagged pages counted — and category) and accounts
 *    without a fresh typical-views figure for the campaign's kind of post, left out and counted;
 *  • every account priced exactly as PUT …/items prices it (campaign type, song add-on), so the plan
 *    applies as it is; a platform that can't take the video is left out;
 *  • guards (another client's campaign, a submitted one, no format, bad input), read-only, no payout;
 *  • GST that can't be worked out → null figures, never 0, never a 500;
 *  • checkout freezes the typical views each item was bought on (offline and Razorpay), and the
 *    brand's booking page shows them.
 * Postgres is real; email and Razorpay are stubbed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import crypto from "crypto";
import { prisma, type Prisma } from "@dashmani/db";
import { computeTotals, todayIST } from "@dashmani/shared";
import "./setup";

/** While on, resolving the client's GST fails (a database hiccup); `next` fails only the next N calls. */
const failTax = vi.hoisted(() => ({ on: false, next: 0 }));

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

// campaignPricing resolves the client's GST through resolveDocumentTax too, so with the flag on both
// the planner's own conversion and checkout's GST figures fail — the worst case.
vi.mock("../src/services/sales/documents.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/sales/documents.service")>();
  return {
    ...actual,
    resolveDocumentTax: vi.fn(async (...args: Parameters<typeof actual.resolveDocumentTax>) => {
      if (failTax.next > 0) {
        failTax.next--;
        throw new Error("Connection terminated unexpectedly");
      }
      if (failTax.on) throw new Error("Connection terminated unexpectedly");
      return actual.resolveDocumentTax(...args);
    }),
  };
});

import app from "../src/app";
import { invalidateCatalogueCache } from "../src/services/campaign/rate-card.service";
import { maxBeforeGstPaise } from "../src/services/campaign/plan.service";
import { razorpayHttp } from "../src/services/campaign/razorpay";
import { generateClientToken, generateToken } from "./helpers";

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────

const DAY = 86_400_000;
let n = 0;
const uid = () => `${Date.now()}${++n}`;

let clientA: string;
let tokA: string;
let tokB: string;
let adminToken: string;
let connectionId: string;

/**
 * Called from each describe's beforeEach: vitest 1.x runs same-level beforeEach hooks in parallel,
 * so seeding at the top level would race tests/setup.ts's TRUNCATE (nested hooks run after it).
 */
async function seedCommon() {
  invalidateCatalogueCache();
  failTax.on = false;
  failTax.next = 0;
  // system_settings is not truncated between tests: GST comes from the default seller profile
  // (Maharashtra, 18%, totals rounded to the rupee).
  await prisma.systemSetting.deleteMany({ where: { key: { startsWith: "sales.seller" } } });
  const staff = await prisma.user.create({ data: { name: "Staff", email: `pl-staff-${uid()}@ds.test`, passwordHash: "x", status: "ACTIVE" } });
  adminToken = generateToken(staff.id, staff.email, ["Admin"]);
  const emailA = `pl-a-${uid()}@brand.test`;
  const a = await prisma.client.create({ data: { companyName: "Brand A", contactName: "Asha", email: emailA, passwordHash: "x" } });
  clientA = a.id;
  tokA = generateClientToken(a.id, emailA);
  const emailB = `pl-b-${uid()}@brand.test`;
  const b = await prisma.client.create({ data: { companyName: "Brand B", contactName: "Bo", email: emailB, passwordHash: "x" } });
  tokB = generateClientToken(b.id, emailB);
  connectionId = (await prisma.metaConnection.create({ data: { metaUserId: `pl-mu-${uid()}`, connectedById: staff.id, status: "ACTIVE" } })).id;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

interface Figures {
  /** Typical views for the account's format (stored as summarisePosts stores them). null/undefined = never measured. */
  views?: number | null;
  posts?: number;
  languages?: string[];
  fetchedAt?: Date;
  /** The per-format JSON as stored, instead of one built from `views`. */
  byFormat?: unknown;
}

interface AccountOpts extends Figures {
  name: string;
  kind?: "INSTAGRAM_ACCOUNT" | "FACEBOOK_PAGE";
  format?: string;
  price: number;
  entertainment?: number | null;
  event?: number | null;
  addon?: number | null;
  category?: string | null;
}

/** A profile row as the measuring job leaves it, and/or the page's languages. */
async function seedProfile(targetType: string, targetId: string, platform: string, format: string, f: Figures) {
  const measured = f.byFormat !== undefined || f.views != null;
  if (!measured && !f.languages) return;
  const posts = f.posts ?? 10;
  await prisma.campaignTargetProfile.create({
    data: {
      targetType,
      targetId,
      platform,
      languages: f.languages ?? [],
      ...(measured
        ? {
            medianViews: f.views ?? null,
            postsSampled: posts,
            viewPosts: posts,
            byFormat: (f.byFormat ?? { [format]: { views: f.views, engagements: null, posts, viewPosts: posts } }) as Prisma.InputJsonValue,
            statsSource: "meta_posts",
            statsFetchedAt: f.fetchedAt ?? new Date(),
          }
        : {}),
    },
  });
}

/** One of our own pages with a price for one format, and its figures. */
async function ourPage(o: AccountOpts) {
  const kind = o.kind ?? "INSTAGRAM_ACCOUNT";
  const platform = kind === "FACEBOOK_PAGE" ? "facebook" : "instagram";
  const format = o.format ?? "reel";
  const asset = await prisma.metaAsset.create({
    data: { connectionId, kind, metaId: `17${uid()}`, name: o.name, username: `p${uid()}`, followerCount: 100_000, selected: true },
  });
  const card = await prisma.campaignRateCard.create({
    data: {
      targetType: "meta_asset",
      targetId: asset.id,
      platform,
      format,
      pricePaise: o.price,
      entertainmentPricePaise: o.entertainment ?? null,
      eventPricePaise: o.event ?? null,
      audioAddonPaise: o.addon ?? null,
      category: o.category ?? null,
      active: true,
    },
  });
  await seedProfile("meta_asset", asset.id, platform, format, o);
  return { targetId: asset.id, rateCardId: card.id };
}

/** A creator's Instagram page (approved, switched on, live grant) with a client price and a payout. */
async function creatorPage(o: AccountOpts & { payout?: number }) {
  const format = o.format ?? "reel";
  const creator = await prisma.creator.create({
    data: { email: `pl-c-${uid()}@creators.test`, passwordHash: "x", name: "Asha Iyer", status: "approved", emailVerifiedAt: new Date(), termsAcceptedAt: new Date() },
  });
  const conn = await prisma.creatorConnection.create({ data: { creatorId: creator.id, metaUserId: `pl-cm-${uid()}`, status: "ACTIVE" } });
  const page = await prisma.creatorAsset.create({
    data: {
      creatorId: creator.id, connectionId: conn.id, kind: "instagram_account", metaId: `9${uid()}`, name: o.name, username: `c${uid()}`,
      canPublish: true, enabled: true, enabledAt: new Date(), followerCount: 42_000,
    },
  });
  const card = await prisma.campaignRateCard.create({
    data: {
      targetType: "creator_asset", targetId: page.id, platform: "instagram", format, pricePaise: o.price,
      // Creator cards never carry an Event price (creator-pricing.service).
      entertainmentPricePaise: o.entertainment ?? null, eventPricePaise: null, audioAddonPaise: o.addon ?? null,
      category: o.category ?? null, creatorPayoutPaise: o.payout ?? Math.round(o.price * 0.7), active: true,
    },
  });
  await seedProfile("creator_asset", page.id, "instagram", format, o);
  return { targetId: page.id, rateCardId: card.id };
}

/** One of our tracked YouTube or Snapchat channels with a price. */
async function trackedChannel(o: AccountOpts & { slug: "snapchat" | "youtube" }) {
  const platform = await prisma.platform.upsert({
    where: { slug: o.slug },
    update: {},
    create: { name: o.slug === "snapchat" ? "Snapchat" : "YouTube", slug: o.slug },
  });
  const account = await prisma.socialAccount.create({
    data: { handle: `@ch${uid()}`, displayName: o.name, platformId: platform.id, followerCount: 50_000 },
  });
  const format = o.format ?? "reel";
  const card = await prisma.campaignRateCard.create({
    data: { targetType: "social_account", targetId: account.id, platform: o.slug, format, pricePaise: o.price, active: true },
  });
  await seedProfile("social_account", account.id, o.slug, format, o);
  return { targetId: account.id, rateCardId: card.id };
}

async function seedMedia(bookingId: string, clientId: string, kind: "video" | "image", durationMs: number | null) {
  await prisma.campaignMedia.create({
    data: {
      clientId, bookingId, position: 0, kind, role: "creative", originalName: kind === "video" ? "v.mp4" : "f.jpg", bytes: 10n,
      durationMs, storageKey: `plkey${uid()}`, ext: kind === "video" ? "mp4" : "jpg",
      uploadStatus: "complete", chunkSize: 1, totalChunks: 1, renderStatus: "done", renderKey: `plrender${uid()}`,
    },
  });
}

/** A booking of client A (by default): a draft reel, brand campaign, no song. */
async function seedBooking(o: { status?: string; format?: string | null; campaignType?: string; audio?: boolean; videoSec?: number } = {}) {
  const day = new Date(`${todayIST()}T00:00:00.000Z`);
  const b = await prisma.campaignBooking.create({
    data: {
      clientId: clientA, name: "Diwali launch", brand: "Brand A", status: o.status ?? "draft",
      format: o.format === undefined ? "reel" : o.format,
      campaignType: o.campaignType ?? "brand", audioIntegration: o.audio ?? false, audioTrack: o.audio ? "Kesariya" : null,
      launchFrom: day, launchTo: day,
    },
  });
  if (o.videoSec != null) await seedMedia(b.id, clientA, "video", o.videoSec * 1000);
  return b.id;
}

const plan = (bookingId: string, body: Record<string, unknown>, tok = tokA) =>
  request(app).post(`/v1/client/campaigns/${bookingId}/plan`).set("Authorization", `Bearer ${tok}`).send(body);

const names = (accounts: Array<{ name: string }>) => accounts.map((a) => a.name).sort();

/**
 * The hand-checked case. Greedy by views — or by views per rupee — takes Alpha first, after which
 * only Delta fits (80K views for ₹9,000); the best set within ₹10,000 is Bravo + Charlie (110K).
 */
async function fourReels() {
  const alpha = await ourPage({ name: "Alpha", price: 600_000, views: 70_000 });
  const bravo = await ourPage({ name: "Bravo", price: 500_000, views: 55_000 });
  const charlie = await ourPage({ name: "Charlie", price: 500_000, views: 55_000 });
  const delta = await ourPage({ name: "Delta", price: 300_000, views: 10_000 });
  return { alpha, bravo, charlie, delta };
}

// ── The GST limit (pure) ────────────────────────────────────────────────────────────────────

describe("maxBeforeGstPaise", () => {
  const inter = { taxMode: "inter" as const, gstRateBp: 1800, roundToRupee: true };
  const intra = { taxMode: "intra" as const, gstRateBp: 1800, roundToRupee: true };
  const none = { taxMode: "none" as const, gstRateBp: 1800, roundToRupee: true };
  const total = (sub: number, rule: typeof inter | typeof intra) =>
    computeTotals({ lines: [{ quantity: 1, unitPricePaise: sub, discountPaise: 0 }], ...rule }).totalPaise;

  it("finds the exact most a campaign may cost before GST: one paisa more and the rounded total is over", () => {
    // ₹11,800: ₹10,000.41 + ₹1,800.07 GST = ₹11,800.48, which rounds to ₹11,800; 1 paisa more rounds to ₹11,801.
    expect(maxBeforeGstPaise(1_180_000, inter)).toBe(1_000_041);
    expect(maxBeforeGstPaise(1_179_900, inter)).toBe(999_957);
    // ₹11,800.49: a plain division says ₹10,000.42, but that total rounds up to ₹11,801.
    expect(maxBeforeGstPaise(1_180_049, inter)).toBe(1_000_041);
    for (const rule of [inter, intra]) {
      for (const budget of [10_000, 59_000, 1_180_049, 2_360_150, 123_456_789, 1_800_000_000]) {
        const limit = maxBeforeGstPaise(budget, rule);
        expect(total(limit, rule)).toBeLessThanOrEqual(budget);
        expect(total(limit + 1, rule)).toBeGreaterThan(budget);
      }
    }
  });

  it("adds nothing for a client abroad, and never goes above the budget itself", () => {
    expect(maxBeforeGstPaise(1_000_000, none)).toBe(1_000_000);
    // Rounding ₹10.49 down to ₹10 would allow a little more; the limit stays at the budget.
    expect(maxBeforeGstPaise(1_000, none)).toBe(1_000);
    expect(maxBeforeGstPaise(0, inter)).toBe(0);
  });
});

// ── The plan ────────────────────────────────────────────────────────────────────────────────

describe("POST /client/campaigns/:id/plan — the plan", () => {
  beforeEach(seedCommon);

  it("picks the most expected views for the money (checked against every subset) and stays within a before-GST budget", async () => {
    const { bravo, charlie } = await fourReels();
    const id = await seedBooking();
    const res = await plan(id, { budgetPaise: 1_000_000, budgetIncludesGst: false });
    expect(res.status).toBe(200);
    const p = res.body.data;
    expect([...p.rateCardIds].sort()).toEqual([bravo.rateCardId, charlie.rateCardId].sort());
    expect(p).toMatchObject({
      views: 110_000, viewsFrom: 2, pricePaise: 1_000_000, leftoverPaise: 0, considered: 4, noViews: 0, noLanguage: 0,
      capped: false, cheapestPaise: 300_000, creatorPages: 0, kept: [], keptMissing: [], keptOverBudget: false,
      budgetPaise: 1_000_000, budgetIncludesGst: false, budgetBeforeGstPaise: 1_000_000,
    });
    // What the brand will pay: 18% IGST on top (no billing state on file → inter-state).
    expect(p).toMatchObject({ gstPaise: 180_000, totalPaise: 1_180_000, taxMode: "inter" });
    expect(p.accounts).toHaveLength(2);
    for (const a of p.accounts) {
      expect(a).toMatchObject({
        pricePaise: 500_000, typicalViews: 55_000, typicalViewsBasis: "format", typicalViewsPosts: 10,
        source: "network", platform: "instagram", targetType: "meta_asset",
      });
    }

    // Brute force over the 16 subsets: nothing within the budget gets more views.
    const all = [{ p: 600_000, v: 70_000 }, { p: 500_000, v: 55_000 }, { p: 500_000, v: 55_000 }, { p: 300_000, v: 10_000 }];
    let best = 0;
    for (let mask = 0; mask < 16; mask++) {
      const set = all.filter((_, i) => mask & (1 << i));
      if (set.reduce((s, x) => s + x.p, 0) <= 1_000_000) best = Math.max(best, set.reduce((s, x) => s + x.v, 0));
    }
    expect(p.views).toBe(best);
  });

  it("a budget that includes GST becomes a before-GST limit with the client's own GST — ₹1 less drops to the next best plan", async () => {
    const { alpha, bravo, charlie, delta } = await fourReels();
    const id = await seedBooking();
    // ₹11,800 incl. 18% GST allows up to ₹10,000.41 before it, the total being rounded to the
    // rupee (the budget includes GST by default): Bravo + Charlie at ₹10,000 fit exactly.
    const exact = (await plan(id, { budgetPaise: 1_180_000 })).body.data;
    expect([...exact.rateCardIds].sort()).toEqual([bravo.rateCardId, charlie.rateCardId].sort());
    expect(exact).toMatchObject({
      budgetIncludesGst: true, budgetBeforeGstPaise: 1_000_041, pricePaise: 1_000_000,
      gstPaise: 180_000, totalPaise: 1_180_000, leftoverPaise: 0, taxMode: "inter",
    });

    // ₹11,799: ₹9,999.57 is the most that stays within it once GST is added and the total rounded
    // to the rupee. Bravo + Charlie no longer fit; Alpha + Delta do.
    const less = (await plan(id, { budgetPaise: 1_179_900 })).body.data;
    expect(less.budgetBeforeGstPaise).toBe(999_957);
    expect([...less.rateCardIds].sort()).toEqual([alpha.rateCardId, delta.rateCardId].sort());
    expect(less).toMatchObject({ views: 80_000, pricePaise: 900_000, gstPaise: 162_000, totalPaise: 1_062_000, leftoverPaise: 117_900 });
  });

  it("never goes over a GST-inclusive budget where the rupee rounding of the total decides", async () => {
    // ₹10,000.42 before GST comes to ₹11,800.50 → rounded ₹11,801: over a ₹11,800.49 budget by
    // 51 paise, though a plain division says it fits.
    const boundary = await ourPage({ name: "Boundary", price: 1_000_042, views: 100_000 });
    const id = await seedBooking();
    const over = (await plan(id, { budgetPaise: 1_180_049 })).body.data;
    expect(over.accounts).toEqual([]);
    expect(over.totalPaise === null || over.totalPaise <= 1_180_049).toBe(true);
    expect(over).toMatchObject({ budgetBeforeGstPaise: 1_000_041, pricePaise: 0, leftoverPaise: 1_180_049, cheapestPaise: 1_000_042 });

    // ₹11,801 is enough.
    const fits = (await plan(id, { budgetPaise: 1_180_100 })).body.data;
    expect(fits.rateCardIds).toEqual([boundary.rateCardId]);
    expect(fits).toMatchObject({ totalPaise: 1_180_100, leftoverPaise: 0 });
  });

  it("works out GST as checkout does: CGST + SGST in the seller's own state, none for a client abroad", async () => {
    const { bravo, charlie } = await fourReels();
    await prisma.clientBillingProfile.create({ data: { clientId: clientA, legalName: "Brand A Pvt Ltd", stateCode: "27", country: "IN" } });
    const id = await seedBooking();
    const intra = (await plan(id, { budgetPaise: 1_180_000 })).body.data;
    expect(intra).toMatchObject({ taxMode: "intra", gstPaise: 180_000, totalPaise: 1_180_000, budgetBeforeGstPaise: 1_000_041 });
    expect([...intra.rateCardIds].sort()).toEqual([bravo.rateCardId, charlie.rateCardId].sort());

    await prisma.clientBillingProfile.update({ where: { clientId: clientA }, data: { stateCode: null, country: "US" } });
    // No GST on an export: a ₹10,000 budget buys ₹10,000 of posts (a real 0, not an unknown).
    const abroad = (await plan(id, { budgetPaise: 1_000_000 })).body.data;
    expect(abroad).toMatchObject({ taxMode: "none", gstPaise: 0, totalPaise: 1_000_000, budgetBeforeGstPaise: 1_000_000, leftoverPaise: 0, views: 110_000 });
  });

  it("keeps the brand's picks: their prices come off the budget first; picks no longer offered are listed and left out", async () => {
    const { alpha, bravo, charlie } = await fourReels();
    const echoPost = await ourPage({ name: "Echo", format: "post", price: 100_000, views: 9_000 });
    const gone = crypto.randomUUID();
    const id = await seedBooking();
    const r = (await plan(id, { budgetPaise: 1_100_000, budgetIncludesGst: false, keepRateCardIds: [alpha.rateCardId, echoPost.rateCardId, gone, alpha.rateCardId] })).body.data;
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]).toMatchObject({ rateCardId: alpha.rateCardId, name: "Alpha", pricePaise: 600_000, typicalViews: 70_000 });
    // A post card on a reel campaign and an id that no longer exists.
    expect(r.keptMissing).toEqual([echoPost.rateCardId, gone]);
    // ₹5,000 is left after Alpha: one of the 55K reels.
    expect(r.accounts).toHaveLength(1);
    expect([bravo.rateCardId, charlie.rateCardId]).toContain(r.accounts[0].rateCardId);
    expect(r.rateCardIds).toEqual([alpha.rateCardId, r.accounts[0].rateCardId]);
    expect(r).toMatchObject({ pricePaise: 1_100_000, views: 125_000, viewsFrom: 2, leftoverPaise: 0, keptOverBudget: false, considered: 3 });

    // Picks that already cost more than the budget: nothing is added, and the plan says so.
    const over = (await plan(id, { budgetPaise: 1_000_000, budgetIncludesGst: false, keepRateCardIds: [alpha.rateCardId, bravo.rateCardId, charlie.rateCardId] })).body.data;
    expect(over).toMatchObject({ accounts: [], keptOverBudget: true, leftoverPaise: 0, pricePaise: 1_600_000, considered: 0 });
    expect(over.rateCardIds).toEqual([alpha.rateCardId, bravo.rateCardId, charlie.rateCardId]);
    // The same against a budget that includes GST: the flag agrees with checkout's total.
    const overGst = (await plan(id, { budgetPaise: 1_180_000, keepRateCardIds: [alpha.rateCardId, bravo.rateCardId, charlie.rateCardId] })).body.data;
    expect(overGst).toMatchObject({ accounts: [], keptOverBudget: true, leftoverPaise: 0, pricePaise: 1_600_000, totalPaise: 1_888_000 });

    // With GST included: ₹12,980 incl. GST allows up to ₹11,000.41 before it — Alpha + one 55K reel.
    const gst = (await plan(id, { budgetPaise: 1_298_000, keepRateCardIds: [alpha.rateCardId] })).body.data;
    expect(gst).toMatchObject({ budgetBeforeGstPaise: 1_100_041, pricePaise: 1_100_000, totalPaise: 1_298_000, leftoverPaise: 0 });
  });

  it("holds a campaign to 50 accounts, kept picks included", async () => {
    const ids = Array.from({ length: 52 }, () => crypto.randomUUID());
    const cards = ids.map(() => crypto.randomUUID());
    await prisma.metaAsset.createMany({
      data: ids.map((id, i) => ({ id, connectionId, kind: "INSTAGRAM_ACCOUNT", metaId: `55${i}x${uid()}`, name: `Page ${String(i).padStart(2, "0")}`, username: `pg${i}x${uid()}`, followerCount: 1_000 + i, selected: true })),
    });
    await prisma.campaignRateCard.createMany({
      data: ids.map((id, i) => ({ id: cards[i], targetType: "meta_asset", targetId: id, platform: "instagram", format: "reel", pricePaise: 100_000, active: true })),
    });
    await prisma.campaignTargetProfile.createMany({
      data: ids.map((id, i) => ({
        targetType: "meta_asset", targetId: id, platform: "instagram", medianViews: 1_000 + i, postsSampled: 10, viewPosts: 10,
        byFormat: { reel: { views: 1_000 + i, engagements: null, posts: 10, viewPosts: 10 } }, statsSource: "meta_posts", statsFetchedAt: new Date(),
      })),
    });
    const id = await seedBooking();
    // All 52 fit ₹1,00,000, but a campaign holds 50: the 50 with the most views.
    const full = (await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false })).body.data;
    expect(full.accounts).toHaveLength(50);
    expect(new Set(full.rateCardIds)).toEqual(new Set(cards.slice(2)));
    // views 1,002 … 1,051
    expect(full).toMatchObject({ capped: true, pricePaise: 5_000_000, leftoverPaise: 5_000_000, views: 51_325 });

    // 49 kept picks leave one slot: the best account not kept.
    const kept49 = (await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false, keepRateCardIds: cards.slice(0, 49) })).body.data;
    expect(kept49.kept).toHaveLength(49);
    expect(kept49.accounts.map((a: { rateCardId: string }) => a.rateCardId)).toEqual([cards[51]]);
    expect(kept49.capped).toBe(true);
    expect(kept49.rateCardIds).toHaveLength(50);

    // 50 kept picks: nothing more can be added.
    const kept50 = (await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false, keepRateCardIds: cards.slice(0, 50) })).body.data;
    expect(kept50).toMatchObject({ accounts: [], capped: true, considered: 2 });
    expect(kept50.rateCardIds).toHaveLength(50);
  });

  it("filters by platform, source, language (untagged pages counted) and category", async () => {
    const hindi = await ourPage({ name: "Insta Hindi", price: 200_000, views: 50_000, languages: ["hi"], category: "Bollywood news" });
    await ourPage({ name: "FB English", kind: "FACEBOOK_PAGE", price: 200_000, views: 40_000, languages: ["en"], category: "Comedy" });
    await ourPage({ name: "Untagged", price: 200_000, views: 30_000 });
    await creatorPage({ name: "Creator Hindi", price: 200_000, views: 20_000, languages: ["hi"], category: "Food" });
    await ourPage({ name: "No Figures", price: 200_000, languages: ["hi"] });
    const id = await seedBooking();
    const run = async (body: Record<string, unknown>) => {
      const res = await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false, ...body });
      expect(res.status).toBe(200);
      return { ...res.body.data, names: names(res.body.data.accounts) };
    };

    expect(await run({})).toMatchObject({ names: ["Creator Hindi", "FB English", "Insta Hindi", "Untagged"], considered: 4, noViews: 1, noLanguage: 0, creatorPages: 1 });
    // An empty platform list means every platform.
    expect(await run({ platforms: [] })).toMatchObject({ considered: 4 });
    expect(await run({ platforms: ["facebook"] })).toMatchObject({ names: ["FB English"], considered: 1, noViews: 0 });
    expect(await run({ source: "creator" })).toMatchObject({ names: ["Creator Hindi"], creatorPages: 1, noViews: 0 });
    expect(await run({ source: "network" })).toMatchObject({ names: ["FB English", "Insta Hindi", "Untagged"], creatorPages: 0, noViews: 1 });
    // Hindi: the Hindi pages. "Untagged" has views but no language set — counted, tagging it would
    // bring it in. "No Figures" is Hindi with no views — counted there. English is simply out.
    expect(await run({ language: "hi" })).toMatchObject({ names: ["Creator Hindi", "Insta Hindi"], noLanguage: 1, noViews: 1 });
    expect(await run({ language: " HI " })).toMatchObject({ names: ["Creator Hindi", "Insta Hindi"] });
    // Categories match as categoryKey does (case and spacing ignored); the creator's is the staff card's.
    expect(await run({ category: "  comedy " })).toMatchObject({ names: ["FB English"], noViews: 0 });
    expect(await run({ category: "food" })).toMatchObject({ names: ["Creator Hindi"] });
    // "" (or "Uncategorised") = the accounts with no category.
    expect(await run({ category: "" })).toMatchObject({ names: ["Untagged"], noViews: 1 });
    expect(await run({ category: "Uncategorised" })).toMatchObject({ names: ["Untagged"], noViews: 1 });
    // Filters never drop a kept pick.
    expect(await run({ platforms: ["facebook"], keepRateCardIds: [hindi.rateCardId] })).toMatchObject({ names: ["FB English"], kept: [{ name: "Insta Hindi" }] });

    const bad = await plan(id, { budgetPaise: 100_000, language: "xx" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("UNKNOWN_LANGUAGE");
  });

  it("leaves out and counts accounts without a fresh figure for this kind of post — never reels for a feed post", async () => {
    await ourPage({ name: "Reels only", format: "post", price: 100_000, byFormat: { reel: { views: 100_000, engagements: null, posts: 10, viewPosts: 10 } } });
    const feed = await ourPage({ name: "Feed", format: "post", price: 100_000, byFormat: { feed: { views: 12_000, engagements: null, posts: 6, viewPosts: 6 } } });
    await ourPage({ name: "Stale", format: "post", price: 100_000, views: 90_000, fetchedAt: new Date(Date.now() - 8 * DAY) });
    const id = await seedBooking({ format: "post" });
    const r = (await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false })).body.data;
    expect(names(r.accounts)).toEqual(["Feed"]);
    expect(r.accounts[0]).toMatchObject({ rateCardId: feed.rateCardId, typicalViews: 12_000, typicalViewsBasis: "feed", typicalViewsPosts: 6 });
    expect(r).toMatchObject({ noViews: 2, considered: 1 });
  });

  it("prices every account exactly as PUT …/items does (campaign type, song add-on), so the plan applies as it is", async () => {
    const both = await ourPage({ name: "Both", price: 300_000, entertainment: 200_000, event: 250_000, addon: 50_000, views: 60_000 });
    await ourPage({ name: "Brand only", price: 100_000, views: 50_000 });
    await creatorPage({ name: "Creator", price: 150_000, entertainment: 120_000, views: 40_000 });
    const prices = (accounts: Array<{ name: string; pricePaise: number }>) => Object.fromEntries(accounts.map((a) => [a.name, a.pricePaise]));

    const ent = (await plan(await seedBooking({ campaignType: "entertainment" }), { budgetPaise: 10_000_000, budgetIncludesGst: false })).body.data;
    expect(prices(ent.accounts)).toEqual({ Both: 200_000, Creator: 120_000 });

    // Creator pages have no Event price: an event campaign simply has fewer accounts — not an error.
    const ev = await plan(await seedBooking({ campaignType: "event" }), { budgetPaise: 10_000_000, budgetIncludesGst: false });
    expect(ev.status).toBe(200);
    expect(prices(ev.body.data.accounts)).toEqual({ Both: 250_000 });
    expect(ev.body.data.noViews).toBe(0);

    // A reel with the brand's song: the add-on is in the price; accounts that don't do songs are out.
    const songId = await seedBooking({ audio: true });
    const song = (await plan(songId, { budgetPaise: 10_000_000, budgetIncludesGst: false })).body.data;
    expect(prices(song.accounts)).toEqual({ Both: 350_000 });

    // Applying the plan with the existing PUT …/items books the same accounts at the same prices.
    const applied = await request(app).put(`/v1/client/campaigns/${songId}/items`).set("Authorization", `Bearer ${tokA}`).send({ rateCardIds: song.rateCardIds });
    expect(applied.status).toBe(200);
    expect(applied.body.data.items.map((i: { rateCardId: string; pricePaise: number; audioAddonPaise: number }) => [i.rateCardId, i.pricePaise, i.audioAddonPaise])).toEqual([
      [both.rateCardId, 350_000, 50_000],
    ]);
  });

  it("leaves out accounts whose platform can't take the campaign's video (Snapchat Spotlight: 60 seconds)", async () => {
    const snap = await trackedChannel({ slug: "snapchat", name: "Snap Paps", price: 100_000, views: 20_000 });
    await ourPage({ name: "Insta", price: 100_000, views: 30_000 });
    const long = await seedBooking({ videoSec: 75 });
    const r = (await plan(long, { budgetPaise: 10_000_000, budgetIncludesGst: false, keepRateCardIds: [snap.rateCardId] })).body.data;
    expect(names(r.accounts)).toEqual(["Insta"]);
    expect(r.keptMissing).toEqual([snap.rateCardId]);
    expect(r.noViews).toBe(0);

    const short = await seedBooking({ videoSec: 30 });
    const ok = (await plan(short, { budgetPaise: 10_000_000, budgetIncludesGst: false })).body.data;
    expect(names(ok.accounts)).toEqual(["Insta", "Snap Paps"]);
    expect(ok.accounts.find((a: { name: string }) => a.name === "Snap Paps")).toMatchObject({ platform: "snapchat", targetType: "social_account", source: "network" });
  });

  it("says what the cheapest account costs when nothing fits, and gives no figures for an empty plan", async () => {
    await ourPage({ name: "Big", price: 5_000_000, views: 900_000 });
    await ourPage({ name: "No figures", price: 10_000 });
    // A price of 0 is a data slip: never planned as "free views", and not counted anywhere.
    const free = await ourPage({ name: "Free", price: 0, views: 1_000_000 });
    const id = await seedBooking();
    const r = (await plan(id, { budgetPaise: 100_000, budgetIncludesGst: false })).body.data;
    expect(r).toMatchObject({
      rateCardIds: [], accounts: [], considered: 0, cheapestPaise: 5_000_000, noViews: 1, pricePaise: 0,
      views: null, viewsFrom: 0, gstPaise: null, totalPaise: null, taxMode: null, leftoverPaise: 100_000, capped: false,
    });
    // …but a brand's own pick of it is kept, as PUT …/items would book it.
    const kept = (await plan(id, { budgetPaise: 100_000, budgetIncludesGst: false, keepRateCardIds: [free.rateCardId] })).body.data;
    expect(kept).toMatchObject({ kept: [{ name: "Free", pricePaise: 0 }], keptMissing: [], accounts: [], views: 1_000_000, viewsFrom: 1 });
  });

  it("GST that can't be worked out leaves the GST figures null — never 0, never a 500 — and still plans inside the budget", async () => {
    const { bravo, charlie } = await fourReels();
    const id = await seedBooking();
    failTax.on = true;
    const incl = await plan(id, { budgetPaise: 1_180_000 });
    expect(incl.status).toBe(200);
    // Planned as if the standard 18% is added.
    expect([...incl.body.data.rateCardIds].sort()).toEqual([bravo.rateCardId, charlie.rateCardId].sort());
    expect(incl.body.data).toMatchObject({ budgetBeforeGstPaise: 1_000_041, pricePaise: 1_000_000, gstPaise: null, totalPaise: null, taxMode: null, leftoverPaise: null });
    // A budget before GST still knows what is left.
    const before = (await plan(id, { budgetPaise: 1_000_000, budgetIncludesGst: false })).body.data;
    expect(before).toMatchObject({ pricePaise: 1_000_000, gstPaise: null, totalPaise: null, leftoverPaise: 0 });
  });

  it("checks the plan against checkout's own GST and drops the pick with the fewest views until it fits", async () => {
    const { alpha, bravo, charlie, delta } = await fourReels();
    // Our saved seller profile charges 28%; the planner's own read of it fails once, so it plans as
    // if 18% is added (Bravo + Charlie, ₹10,000) — but checkout's figure with 28% is ₹12,800.
    await prisma.systemSetting.create({
      data: { key: "sales.seller", value: JSON.stringify({ legalName: "Digital Sukoon Private Limited", stateCode: "27", state: "Maharashtra", defaultGstRateBp: 2800 }) },
    });
    try {
      const id = await seedBooking();
      failTax.next = 1;
      const r = (await plan(id, { budgetPaise: 1_180_000 })).body.data;
      expect(r.totalPaise).toBeLessThanOrEqual(1_180_000);
      // One of the two 55K reels was dropped (the fewest views; on a tie the dearer, then by id).
      expect(r.accounts).toHaveLength(1);
      expect([bravo.rateCardId, charlie.rateCardId]).toContain(r.accounts[0].rateCardId);
      expect(r).toMatchObject({ pricePaise: 500_000, gstPaise: 140_000, totalPaise: 640_000, leftoverPaise: 540_000, taxMode: "inter", keptOverBudget: false });
      expect([alpha.rateCardId, delta.rateCardId]).not.toContain(r.accounts[0].rateCardId);
    } finally {
      // system_settings outlives the test: never leave a 28% seller behind for another suite.
      await prisma.systemSetting.deleteMany({ where: { key: "sales.seller" } });
    }
  });

  it("carries client prices only — never a creator's payout or our margin", async () => {
    await creatorPage({ name: "Creator", price: 450_000, payout: 300_000, views: 40_000 });
    await ourPage({ name: "Ours", price: 200_000, views: 30_000 });
    const id = await seedBooking();
    const r = await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false });
    expect(r.status).toBe(200);
    expect(r.body.data.creatorPages).toBe(1);
    expect(r.body.data.accounts.find((a: { source: string }) => a.source === "creator")).toMatchObject({ pricePaise: 450_000 });
    const body = JSON.stringify(r.body);
    expect(body).not.toMatch(/payout/i);
    expect(body).not.toMatch(/margin/i);
    expect(body).not.toContain("300000");
  });

  it("never changes the booking", async () => {
    const a = await ourPage({ name: "Alpha", price: 100_000, views: 10_000 });
    const b = await ourPage({ name: "Bravo", price: 100_000, views: 20_000 });
    const id = await seedBooking();
    expect((await request(app).put(`/v1/client/campaigns/${id}/items`).set("Authorization", `Bearer ${tokA}`).send({ rateCardIds: [a.rateCardId] })).status).toBe(200);
    const before = await prisma.campaignBooking.findUniqueOrThrow({ where: { id }, include: { items: true } });
    const r = await plan(id, { budgetPaise: 10_000_000, budgetIncludesGst: false });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    // Nothing kept: the plan suggests both, but the booking still holds Alpha only.
    expect([...r.body.data.rateCardIds].sort()).toEqual([a.rateCardId, b.rateCardId].sort());
    expect(await prisma.campaignBooking.findUniqueOrThrow({ where: { id }, include: { items: true } })).toEqual(before);
  });
});

// ── Guards ──────────────────────────────────────────────────────────────────────────────────

describe("POST /client/campaigns/:id/plan — guards", () => {
  beforeEach(seedCommon);

  it("another client's campaign is a 404, a submitted one a 409, no format a 400, and bad input is refused", async () => {
    await ourPage({ name: "Alpha", price: 100_000, views: 10_000 });
    const mine = await seedBooking();
    const theirs = await plan(mine, { budgetPaise: 100_000 }, tokB);
    expect(theirs.status).toBe(404);
    expect(theirs.body.error.code).toBe("NOT_FOUND");
    expect((await plan(crypto.randomUUID(), { budgetPaise: 100_000 })).status).toBe(404);

    const submitted = await plan(await seedBooking({ status: "paid_pending_review" }), { budgetPaise: 100_000 });
    expect(submitted.status).toBe(409);
    expect(submitted.body.error.code).toBe("NOT_EDITABLE");
    // Waiting for payment can still change accounts (an edit drops it back to draft).
    expect((await plan(await seedBooking({ status: "awaiting_payment" }), { budgetPaise: 100_000 })).status).toBe(200);

    const noFormat = await plan(await seedBooking({ format: null }), { budgetPaise: 100_000 });
    expect(noFormat.status).toBe(400);
    expect(noFormat.body.error).toMatchObject({ code: "NO_FORMAT", message: "Choose the post format first." });
    const story = await plan(await seedBooking({ format: "story" }), { budgetPaise: 100_000 });
    expect(story.status).toBe(400);
    expect(story.body.error.code).toBe("FORMAT_NOT_BOOKABLE");

    for (const budgetPaise of [9_999, 1_800_000_001, 100_000.5, "100000", null]) {
      const bad = await plan(mine, { budgetPaise });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await plan(mine, { budgetPaise: 100_000, keepRateCardIds: ["not-a-uuid"] })).status).toBe(400);
    expect((await plan(mine, { budgetPaise: 100_000, source: "everyone" })).status).toBe(400);
    expect((await plan(mine, { budgetPaise: 100_000, platforms: ["tiktok"] })).status).toBe(400);
    expect((await request(app).post(`/v1/client/campaigns/${mine}/plan`).send({ budgetPaise: 100_000 })).status).toBe(401);
    expect((await plan(mine, { budgetPaise: 100_000 }, adminToken)).status).toBe(403);
  });
});

// ── Expected vs actual: frozen at checkout ─────────────────────────────────────────────────

describe("checkout freezes the typical views each item was bought on", () => {
  beforeEach(seedCommon);

  /** A draft reel ready for checkout (details, a rendered 20 s video) with these accounts booked at ₹1,000 each. */
  async function readyBooking(accounts: Array<{ rateCardId: string; targetId: string; name: string }>) {
    const id = await seedBooking({ videoSec: 20 });
    for (const a of accounts) {
      await prisma.campaignBookingItem.create({
        data: { bookingId: id, rateCardId: a.rateCardId, targetType: "meta_asset", targetId: a.targetId, platform: "instagram", format: "reel", accountName: a.name, pricePaise: 100_000 },
      });
    }
    const items = await prisma.campaignBookingItem.findMany({ where: { bookingId: id } });
    return { id, itemOf: (name: string) => items.find((i) => i.accountName === name)!.id };
  }

  it("offline: {views, basis, posts} for a fresh figure, null for none, an old one or an unreadable one — and the brand's booking shows it", async () => {
    vi.stubEnv("CAMPAIGN_PAYMENT_MODE", "offline");
    const fresh = await ourPage({ name: "Fresh", price: 100_000, views: 48_000, posts: 14 });
    const none = await ourPage({ name: "Unmeasured", price: 100_000 });
    const stale = await ourPage({ name: "Stale", price: 100_000, views: 70_000, fetchedAt: new Date(Date.now() - 9 * DAY) });
    const garbled = await ourPage({ name: "Garbled", price: 100_000, byFormat: "not what the job writes" });
    const { id, itemOf } = await readyBooking([
      { ...fresh, name: "Fresh" },
      { ...none, name: "Unmeasured" },
      { ...stale, name: "Stale" },
      { ...garbled, name: "Garbled" },
    ]);
    const co = await request(app).post(`/v1/client/campaigns/${id}/checkout`).set("Authorization", `Bearer ${tokA}`);
    expect(co.status).toBe(200);
    expect(co.body.data).toMatchObject({ offline: true, status: "paid_pending_review", amount: 472_000 });

    const b = await prisma.campaignBooking.findUniqueOrThrow({ where: { id } });
    const snapshot = b.pricingSnapshot as { expectedViews: unknown };
    expect(snapshot.expectedViews).toEqual({
      [itemOf("Fresh")]: { views: 48_000, basis: "format", posts: 14 },
      [itemOf("Unmeasured")]: null,
      [itemOf("Stale")]: null,
      [itemOf("Garbled")]: null,
    });
    // The rest of the snapshot is unchanged.
    expect(b.pricingSnapshot).toMatchObject({ campaignType: "brand", items: [{ pricePaise: 100_000 }, {}, {}, {}], gst: { totalPaise: 472_000 } });

    // The brand's booking page reads it per item.
    const detail = await request(app).get(`/v1/client/campaigns/${id}`).set("Authorization", `Bearer ${tokA}`);
    expect(detail.status).toBe(200);
    expect(Object.fromEntries(detail.body.data.items.map((i: { accountName: string; expectedViews: unknown }) => [i.accountName, i.expectedViews]))).toEqual({
      Fresh: { views: 48_000, basis: "format", posts: 14 },
      Unmeasured: null,
      Stale: null,
      Garbled: null,
    });
  });

  it("Razorpay: the order's booking carries the same snapshot", async () => {
    vi.stubEnv("CAMPAIGN_PAYMENT_MODE", "");
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_key");
    vi.stubEnv("RAZORPAY_KEY_SECRET", "rzp_test_secret");
    const realFetch = razorpayHttp.fetch;
    razorpayHttp.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (String(url).endsWith("/orders")) return new Response(JSON.stringify({ id: "order_plan_1", amount: body.amount, currency: "INR", status: "created" }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      const fresh = await ourPage({ name: "Fresh", price: 100_000, views: 48_000, posts: 14 });
      const { id, itemOf } = await readyBooking([{ ...fresh, name: "Fresh" }]);
      const co = await request(app).post(`/v1/client/campaigns/${id}/checkout`).set("Authorization", `Bearer ${tokA}`);
      expect(co.status).toBe(200);
      expect(co.body.data).toMatchObject({ offline: false, orderId: "order_plan_1", amount: 118_000 });
      const b = await prisma.campaignBooking.findUniqueOrThrow({ where: { id } });
      expect(b.status).toBe("awaiting_payment");
      expect((b.pricingSnapshot as { expectedViews: unknown }).expectedViews).toEqual({ [itemOf("Fresh")]: { views: 48_000, basis: "format", posts: 14 } });
    } finally {
      razorpayHttp.fetch = realFetch;
    }
  });

  it("freezes the very figures the plan showed: plan → apply → checkout", async () => {
    vi.stubEnv("CAMPAIGN_PAYMENT_MODE", "offline");
    await fourReels();
    const id = await seedBooking({ videoSec: 20 });
    const p = (await plan(id, { budgetPaise: 1_180_000 })).body.data;
    expect((await request(app).put(`/v1/client/campaigns/${id}/items`).set("Authorization", `Bearer ${tokA}`).send({ rateCardIds: p.rateCardIds })).status).toBe(200);
    const co = await request(app).post(`/v1/client/campaigns/${id}/checkout`).set("Authorization", `Bearer ${tokA}`);
    expect(co.status).toBe(200);
    // The brand pays what the plan said, within the budget they typed.
    expect(co.body.data.amount).toBe(p.totalPaise);
    const b = await prisma.campaignBooking.findUniqueOrThrow({ where: { id }, include: { items: true } });
    const frozen = (b.pricingSnapshot as { expectedViews: Record<string, { views: number }> }).expectedViews;
    const byCard = Object.fromEntries(b.items.map((i) => [i.rateCardId, frozen[i.id]?.views ?? null]));
    expect(byCard).toEqual(Object.fromEntries(p.accounts.map((a: { rateCardId: string; typicalViews: number }) => [a.rateCardId, a.typicalViews])));
  });
});
