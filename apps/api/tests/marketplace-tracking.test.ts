/**
 * marketplace-tracking.test.ts — creator marketplace F3: tracked links and post results.
 *  • the client sets a landing link, a campaign code and per-account codes only BEFORE approval;
 *  • approval writes one link per account (codes frozen) inside its transaction — and still
 *    approves when the links can't be written;
 *  • /v1/go/:code sends people ONLY to the stored landing link of an active campaign account,
 *    re-validating it on every lookup; bots, HEAD and repeat visits are not counted; clicks are
 *    written in one flush that keeps its counts when it fails; over the per-visitor limit the
 *    last good answer (or the busy page) is served, never a 429;
 *  • the brand's results, the creator's offer, the staff page and the sales page each carry the
 *    tracking their reader may see (the creator never the landing link, the client never a payout);
 *  • the publisher's caption carries the code and the tracked link;
 *  • the post-results job finds a post once, reads it by id, keeps unknown numbers null, never
 *    counts a throttle against a post, gives up after 6 real failures, batches YouTube and stops
 *    on a spent quota, and never writes a meta_* table.
 * Graph / YouTube are fakes behind a stubbed fetch; Postgres and everything else are real.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import request from "supertest";
import { prisma } from "@dashmani/db";
import "./setup";

// The global limiter reads its cap when app.ts loads: 30 here (before any import) so a test can
// show it is really in force — and that /v1/go/ is outside it. Restored in afterAll (one fork).
const savedRateLimitMax = vi.hoisted(() => {
  const prev = process.env.RATE_LIMIT_MAX;
  process.env.RATE_LIMIT_MAX = "30";
  return prev;
});

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

import app from "../src/app";
import { sendEmail } from "../src/services/email.service";
import { encryptToken } from "../src/utils/token-crypto";
import { publishItem } from "../src/services/campaign/publish.service";
import { invalidateCatalogueCache } from "../src/services/campaign/rate-card.service";
import { __resetGraphGovernorForTesting } from "../src/services/campaign/graph-governor";
import {
  __clickBufferForTesting,
  __resetTrackingForTesting,
  ensureLinks,
  flushClicks,
  flushForExit,
  invalidateLinkCache,
  linkActive,
  linkUrl,
  postTracking,
  visitorKey,
} from "../src/services/campaign/tracking.service";
import { __resetItemStatsForTesting, COULDNT_FIND, facebookIdsFromUrl, itemStatsCovers, KEPT_VIEWS_NOTE, refreshItemStats, restartItemStats, statsViewOf } from "../src/services/campaign/item-stats.service";
import { postLinkKey } from "../src/services/campaign/post-link";
import { mergedMetrics } from "../src/services/campaign/delivery.service";
import { itemText } from "../src/services/campaign/booking.service";
import { getBooking as getSalesBooking } from "../src/services/sales/bookings.service";
import { dateToIST } from "@dashmani/shared";
import { generateToken, generateClientToken, generateCreatorToken } from "./helpers";

// ── Fake Graph / YouTube ─────────────────────────────────────────────────────────────────────

interface Call { method: string; host: string; path: string; query: URLSearchParams; body: URLSearchParams }
let calls: Call[] = [];
let handler: (c: Call) => unknown;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const graphError = (code: number, message = "nope", status = 400) => json({ error: { code, message } }, status);

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const c: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      host: url.hostname,
      path: url.pathname.replace(/^\/v\d+\.\d+\//, "/"),
      query: url.searchParams,
      body: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
    };
    calls.push(c);
    const r = handler(c);
    if (r instanceof Error) throw r;
    return r as Response;
  }));
}
const graphCalls = (path: string) => calls.filter((c) => c.host.includes("facebook.com") && c.path === path);

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────

const IG_ID = "17841400000000077";
const PAGE_ID = "100000000000077";
const CREATOR_PAGE_ID = "300000000000077";
const LANDING = "https://shop.brandq.test/diwali/secret-path?ref=ig";
const ZERO_CARD = "00000000-0000-0000-0000-000000000000";

let n = 0;
let staffId: string;
let adminToken: string;
let clientId: string;
let clientToken: string;
let otherClientToken: string;
let igAssetId: string;
let fbAssetId: string;
let creatorId: string;
let creatorToken: string;
let creatorPageId: string;

async function seed() {
  const staff = await prisma.user.create({ data: { name: "Staff", email: `staff-trk-${++n}@ds.test`, passwordHash: "x", status: "ACTIVE" } });
  staffId = staff.id;
  adminToken = generateToken(staff.id, staff.email, ["Admin"]);
  const client = await prisma.client.create({ data: { companyName: "Secret Client Pvt", contactName: "Cara", email: `cara-trk-${++n}@brand.test`, passwordHash: "x" } });
  clientId = client.id;
  clientToken = generateClientToken(client.id, client.email);
  const other = await prisma.client.create({ data: { companyName: "Other Co", contactName: "Oli", email: `oli-trk-${++n}@brand.test`, passwordHash: "x" } });
  otherClientToken = generateClientToken(other.id, other.email);

  const conn = await prisma.metaConnection.create({
    data: {
      metaUserId: `mu-trk-${++n}`, connectedById: staff.id, status: "ACTIVE", userTokenEnc: encryptToken("STAFF_USER_TOKEN"),
      grantedScopes: "pages_show_list,instagram_basic,instagram_content_publish,pages_manage_posts,instagram_manage_insights,read_insights",
    },
  });
  igAssetId = (await prisma.metaAsset.create({ data: { connectionId: conn.id, kind: "INSTAGRAM_ACCOUNT", metaId: IG_ID, name: "Bollywood Society", username: "bollywoodsociety" } })).id;
  fbAssetId = (await prisma.metaAsset.create({ data: { connectionId: conn.id, kind: "FACEBOOK_PAGE", metaId: PAGE_ID, name: "Filme Flicks", pageTokenEnc: encryptToken("STAFF_PAGE_TOKEN") } })).id;

  const creator = await prisma.creator.create({
    data: { email: `asha-trk-${++n}@creators.test`, passwordHash: "x", name: "Asha Iyer", status: "approved", emailVerifiedAt: new Date(), termsAcceptedAt: new Date() },
  });
  creatorId = creator.id;
  creatorToken = generateCreatorToken(creator.id, creator.email);
  const cconn = await prisma.creatorConnection.create({
    data: {
      creatorId, metaUserId: `cm-trk-${++n}`, status: "ACTIVE", userTokenEnc: encryptToken("CREATOR_USER_TOKEN"),
      grantedScopes: "pages_show_list,pages_manage_posts,read_insights,pages_read_engagement",
    },
  });
  creatorPageId = (await prisma.creatorAsset.create({
    data: {
      creatorId, connectionId: cconn.id, kind: "facebook_page", metaId: CREATOR_PAGE_ID, name: "Asha Eats", username: "ashaeats",
      pageTokenEnc: encryptToken("CREATOR_PAGE_TOKEN"), tasks: ["CREATE_CONTENT"], canPublish: true, enabled: true, enabledAt: new Date(), followerCount: 42_000,
    },
  })).id;
}

interface ItemSpec {
  targetType?: string;
  targetId: string;
  platform: string;
  format?: string;
  status?: string;
  accountName?: string;
  accountHandle?: string;
  permalink?: string | null;
  postedAt?: Date | null;
  creator?: boolean;
  accepted?: boolean;
}

let keySeq = 0;
async function makeBooking(opts: {
  status?: string;
  reviewed?: boolean;
  format?: string;
  caption?: string;
  items: ItemSpec[];
  tracking?: { landingUrl?: string | null; couponCode?: string | null };
  pricingSnapshot?: object;
  media?: boolean;
}) {
  const b = await prisma.campaignBooking.create({
    data: {
      clientId, name: "Diwali drop", brand: "Brand Q", status: opts.status ?? "approved", format: opts.format ?? "post",
      caption: opts.caption ?? "Glow up this Diwali", hashtags: ["diwali"], userTags: [], collaborators: [],
      objective: "Make people try the new kit.",
      launchFrom: new Date("2026-01-01T00:00:00Z"), launchTo: new Date("2099-01-01T00:00:00Z"),
      totalPaise: 590_000, submittedAt: new Date(),
      reviewedById: opts.reviewed === false ? null : opts.status && !["approved", "publishing", "completed", "partially_published"].includes(opts.status) ? null : staffId,
      approvedAt: opts.status && !["approved", "publishing", "completed", "partially_published"].includes(opts.status) ? null : new Date(),
      ...(opts.pricingSnapshot ? { pricingSnapshot: opts.pricingSnapshot } : {}),
    },
  });
  if (opts.media !== false) {
    keySeq++;
    await prisma.campaignMedia.create({
      data: {
        clientId, bookingId: b.id, position: 0, kind: "image", role: "creative", originalName: "f.jpg", bytes: 10n,
        storageKey: `trkkey${keySeq}-${Date.now()}`, ext: "jpg", uploadStatus: "complete", chunkSize: 1, totalChunks: 1,
        renderStatus: "done", renderKey: `trkrender${keySeq}-${Date.now()}`,
      },
    });
  }
  const items = [];
  for (const it of opts.items) {
    items.push(await prisma.campaignBookingItem.create({
      data: {
        bookingId: b.id, rateCardId: ZERO_CARD, targetType: it.targetType ?? "meta_asset", targetId: it.targetId, platform: it.platform,
        format: it.format ?? opts.format ?? "post", accountName: it.accountName ?? "Some Page", accountHandle: it.accountHandle ?? "somepage",
        pricePaise: 450_000, status: it.status ?? "manual_pending", permalink: it.permalink ?? null, postedAt: it.postedAt ?? null,
        ...(it.creator
          ? {
              creatorId, creatorPayoutPaise: 300_000, creatorOfferedAt: new Date(), creatorRespondBy: new Date(Date.now() + 48 * 3600_000),
              creatorDecidedAt: it.accepted ? new Date() : null,
            }
          : {}),
      },
    }));
  }
  if (opts.tracking) {
    await prisma.campaignTracking.create({ data: { bookingId: b.id, landingUrl: opts.tracking.landingUrl ?? null, couponCode: opts.tracking.couponCode ?? null } });
  }
  return { id: b.id, items };
}

const codeOf = async (bookingId: string, targetId: string) =>
  (await prisma.campaignLink.findFirstOrThrow({ where: { bookingId, targetId }, select: { code: true } })).code;
const asClient = (token = clientToken) => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${token}`),
  put: (p: string, body: object) => request(app).put(`/v1${p}`).set("Authorization", `Bearer ${token}`).send(body),
});
const asAdmin = () => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${adminToken}`),
  post: (p: string, body: object = {}) => request(app).post(`/v1${p}`).set("Authorization", `Bearer ${adminToken}`).send(body),
  put: (p: string, body: object) => request(app).put(`/v1${p}`).set("Authorization", `Bearer ${adminToken}`).send(body),
});
const asCreator = () => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${creatorToken}`),
  post: (p: string, body: object = {}) => request(app).post(`/v1${p}`).set("Authorization", `Bearer ${creatorToken}`).send(body),
});
const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
const visit = (code: string, ip = "203.0.113.10", ua = BROWSER) => request(app).get(`/v1/go/${code}`).set("X-Forwarded-For", ip).set("User-Agent", ua);

/** Creator part of the post-results job on (creator portal + Facebook Login configured). */
function creatorPartOn() {
  vi.stubEnv("CREATOR_CRONS_ENABLED", "1");
  vi.stubEnv("META_OAUTH_APP_ID", "app-id-test");
  vi.stubEnv("META_OAUTH_APP_SECRET", "app-secret-test");
  vi.stubEnv("META_CREATOR_REDIRECT_URI", "https://api.example.test/v1/creator/meta/oauth/callback");
}

// ⚠️ Everything inside ONE describe so this beforeEach runs AFTER tests/setup.ts's TRUNCATE.
describe("marketplace tracked links and post results", () => {
  beforeEach(async () => {
    vi.stubEnv("CREATORS_ENABLED", "1");
    vi.stubEnv("CREATOR_PUBLISH_ENABLED", "0");
    vi.stubEnv("CAMPAIGN_PUBLISH_ENABLED", "0");
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.test");
    vi.stubEnv("TRACKED_LINK_BASE_URL", "");
    vi.stubEnv("YOUTUBE_API_KEY", "");
    vi.stubEnv("META_OAUTH_APP_ID", "");
    vi.stubEnv("META_CREATOR_REDIRECT_URI", "");
    calls = [];
    handler = () => graphError(1, "unexpected call", 500);
    vi.mocked(sendEmail).mockClear();
    installFetch();
    __resetTrackingForTesting();
    __resetGraphGovernorForTesting();
    __resetItemStatsForTesting();
    invalidateCatalogueCache();
    await seed();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    if (savedRateLimitMax === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = savedRateLimitMax;
  });

  // ── The client's link and codes ────────────────────────────────────────────────────────────

  describe("the client's link and codes", () => {
    it("sets the landing link and campaign code before approval and shows them on the campaign", async () => {
      const b = await makeBooking({ status: "draft", items: [{ targetId: igAssetId, platform: "instagram" }] });
      const r = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: `  ${LANDING} `, couponCode: " DIWALI10 " });
      expect(r.status).toBe(200);
      expect(r.body.data.tracking).toEqual({ landingUrl: LANDING, destinationHost: "shop.brandq.test", couponCode: "DIWALI10" });
      expect(r.body.data.trackingEditable).toBe(true);
      expect(r.body.data.items[0]).toMatchObject({ targetType: "meta_asset", targetId: igAssetId, accountCoupon: null, expectedViews: null });
      const list = await asClient().get("/client/campaigns");
      expect(list.body.data.find((x: { id: string }) => x.id === b.id).tracking).toMatchObject({ destinationHost: "shop.brandq.test", couponCode: "DIWALI10" });
      // Clearing both removes the row.
      const cleared = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "" });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.tracking).toBeNull();
      expect(await prisma.campaignTracking.count({ where: { bookingId: b.id } })).toBe(0);
    });

    it("refuses our own domains, non-web links, a bad code and another client's campaign", async () => {
      const b = await makeBooking({ status: "draft", items: [{ targetId: igAssetId, platform: "instagram" }] });
      for (const landingUrl of ["https://www.digitalsukoon.com/offer", "javascript:alert(1)", "ftp://files.brandq.test/a", "not a link"]) {
        const r = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl, couponCode: null });
        expect(r.status, landingUrl).toBe(400);
      }
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "a" })).status).toBe(400);
      expect((await asClient(otherClientToken).put(`/client/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: null })).status).toBe(404);
      // Our tracked-link host is refused too (it would loop through /go).
      vi.stubEnv("TRACKED_LINK_BASE_URL", "https://go.brandlinks.test");
      const loop = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: "https://go.brandlinks.test/abc", couponCode: null });
      expect(loop.status).toBe(400);
      expect(await prisma.campaignTracking.count()).toBe(0);
    });

    it("locks the link and every code once the campaign is approved", async () => {
      const b = await makeBooking({ status: "approved", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { landingUrl: LANDING } });
      const r = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: "https://shop.brandq.test/other", couponCode: null });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("TRACKING_LOCKED");
      const c = await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "LATE5" });
      expect(c.status).toBe(409);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).landingUrl).toBe(LANDING);
      const view = await asClient().get(`/client/campaigns/${b.id}`);
      expect(view.body.data.trackingEditable).toBe(false);
    });

    it("while links are off (production without the link host) a new landing link is refused, the code still works, and no placeholder shows", async () => {
      const b = await makeBooking({ status: "draft", items: [{ targetId: igAssetId, platform: "instagram" }] });
      vi.stubEnv("NODE_ENV", "production");
      const refused = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: "DIWALI10" });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("LINKS_OFF");
      expect(await prisma.campaignTracking.count({ where: { bookingId: b.id } })).toBe(0);
      const couponOnly = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" });
      expect(couponOnly.status).toBe(200);
      expect(couponOnly.body.data.linksAvailable).toBe(false);

      // A link saved while links were on may be kept (the code can still change) but not replaced.
      vi.stubEnv("NODE_ENV", "test");
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: "DIWALI10" })).status).toBe(200);
      vi.stubEnv("NODE_ENV", "production");
      const kept = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: "DIWALI15" });
      expect(kept.status).toBe(200);
      expect(kept.body.data.tracking).toMatchObject({ landingUrl: LANDING, couponCode: "DIWALI15" });
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: "https://shop.brandq.test/other", couponCode: "DIWALI15" })).body.error.code).toBe("LINKS_OFF");

      // Before approval the staff view shows where the link will go — but never while links are off.
      // (A Facebook feed post: the only kind here where a link can be tapped, so it goes in the text.)
      const waiting = await makeBooking({ status: "paid_pending_review", items: [{ targetId: fbAssetId, platform: "facebook" }], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      const placeholderShown = async () => {
        const v = await asAdmin().get(`/admin/campaigns/${waiting.id}`);
        expect(v.status).toBe(200);
        return String(v.body.data.items[0].postText.caption).includes("[your tracked link]");
      };
      expect(await placeholderShown()).toBe(false);
      vi.stubEnv("NODE_ENV", "test");
      expect(await placeholderShown()).toBe(true);
      vi.stubEnv("NODE_ENV", "production");

      // Staff can't point an approved campaign at a new page while links are off either.
      const approved = await makeBooking({ status: "approved", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { couponCode: "DIWALI10" } });
      const staff = await asAdmin().put(`/admin/campaigns/${approved.id}/tracking`, { landingUrl: LANDING });
      expect(staff.status).toBe(409);
      expect(staff.body.error.code).toBe("LINKS_OFF");
    });

    it("tells the new-campaign step whether tracked links are on, before any draft exists", async () => {
      // Without it the Start a campaign form offered the link field while links were off, and a
      // typed link was refused.
      const on = await asClient().get("/client/campaign-options");
      expect(on.status).toBe(200);
      expect(on.body.data).toEqual({ linksAvailable: true });
      expect(on.headers["cache-control"]).toContain("no-store");
      vi.stubEnv("NODE_ENV", "production");
      expect((await asClient().get("/client/campaign-options")).body.data).toEqual({ linksAvailable: false });
      vi.stubEnv("TRACKED_LINK_BASE_URL", "https://go.brandlinks.test");
      expect((await asClient().get("/client/campaign-options")).body.data).toEqual({ linksAvailable: true });
      // Only for a signed-in client.
      expect((await request(app).get("/v1/client/campaign-options")).status).toBe(401);
      expect((await asAdmin().get("/client/campaign-options")).status).toBe(403);
      // Kept out of /client/campaigns/<id>: the portal's /campaigns/<id> page reads that path, and a
      // hand-typed /campaigns/options must stay "Campaign not found", not this answer.
      expect((await asClient().get("/client/campaigns/options")).status).toBe(404);
    });

    it("locks the link and codes while staff review the campaign, and opens them again when changes are asked", async () => {
      // What staff approve must be what goes live: a change during review would reach the posts unseen.
      const b = await makeBooking({ status: "paid_pending_review", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      const r = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: "https://evil-login.test/", couponCode: "DIWALI10" });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("TRACKING_LOCKED");
      expect(r.body.error.message).toMatch(/while our team reviews/);
      const c = await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "SWAP5" });
      expect(c.status).toBe(409);
      expect(await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).toMatchObject({ landingUrl: LANDING, couponCode: "DIWALI10" });
      expect((await asClient().get(`/client/campaigns/${b.id}`)).body.data.trackingEditable).toBe(false);
      // Staff ask for changes: the client may change them again, and the next review sees the change.
      await prisma.campaignBooking.update({ where: { id: b.id }, data: { status: "changes_requested" } });
      const again = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: "https://shop.brandq.test/other", couponCode: "DIWALI10" });
      expect(again.status).toBe(200);
      expect(again.body.data.trackingEditable).toBe(true);
    });

    it("sets a per-account code only on an account of this campaign", async () => {
      const b = await makeBooking({ status: "changes_requested", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { couponCode: "DIWALI10" } });
      const ok = await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "BOLLY5" });
      expect(ok.status).toBe(200);
      expect(ok.body.data.items[0].accountCoupon).toBe("BOLLY5");
      const no = await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: fbAssetId, couponCode: "NOPE5" });
      expect(no.status).toBe(404);
      expect(no.body.error.code).toBe("NOT_IN_CAMPAIGN");
      expect((await asClient(otherClientToken).put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "X12" })).status).toBe(404);
    });
  });

  // ── Links at approval ──────────────────────────────────────────────────────────────────────

  describe("links at approval", () => {
    it("writes one link per account and freezes the code in effect, before anything is offered", async () => {
      const b = await makeBooking({
        status: "changes_requested",
        items: [
          { targetId: igAssetId, platform: "instagram", status: "pending", accountHandle: "bollywoodsociety" },
          { targetId: fbAssetId, platform: "facebook", status: "pending", accountHandle: "filmeflicks" },
        ],
        tracking: { landingUrl: LANDING, couponCode: "DIWALI10" },
      });
      // Set while the client may still edit; then it goes back to our team for review.
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "BOLLY5" })).status).toBe(200);
      await prisma.campaignBooking.update({ where: { id: b.id }, data: { status: "paid_pending_review" } });
      const r = await asAdmin().post(`/admin/campaigns/${b.id}/approve`);
      expect(r.status).toBe(200);
      const links = await prisma.campaignLink.findMany({ where: { bookingId: b.id }, orderBy: { platform: "asc" } });
      expect(links.map((l) => [l.platform, l.couponCode, l.handle])).toEqual([["facebook", "DIWALI10", "filmeflicks"], ["instagram", "BOLLY5", "bollywoodsociety"]]);
      expect(new Set(links.map((l) => l.code)).size).toBe(2);
      for (const l of links) expect(l.code).toMatch(/^[a-hj-km-np-z2-9]{8}$/);
      // The staff page shows each account's link, code and what to post.
      const ig = r.body.data.items.find((i: { platform: string }) => i.platform === "instagram");
      const fb = r.body.data.items.find((i: { platform: string }) => i.platform === "facebook");
      expect(ig.link).toMatchObject({ url: `http://localhost:4000/v1/go/${links[1].code}`, clicks: 0, coupon: "BOLLY5", tappable: false });
      expect(fb.link).toMatchObject({ url: `http://localhost:4000/v1/go/${links[0].code}`, coupon: "DIWALI10", tappable: true });
      expect(ig.postText.caption).toBe("Glow up this Diwali\n\nUse code BOLLY5");
      expect(fb.postText.caption).toBe(`Glow up this Diwali\n\nUse code DIWALI10 · http://localhost:4000/v1/go/${links[0].code}`);
      expect(r.body.data.tracking).toMatchObject({ landingUrl: LANDING, destinationHost: "shop.brandq.test", couponCode: "DIWALI10", totalClicks: 0 });
    });

    it("still approves when the links can't be written (they are made later)", async () => {
      const b = await makeBooking({ status: "paid_pending_review", items: [{ targetId: igAssetId, platform: "instagram", status: "pending" }], tracking: { landingUrl: LANDING } });
      await prisma.$executeRawUnsafe(`ALTER TABLE campaign_links RENAME TO campaign_links_away`);
      let r;
      try {
        r = await asAdmin().post(`/admin/campaigns/${b.id}/approve`);
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE campaign_links_away RENAME TO campaign_links`);
      }
      expect(r.status).toBe(200);
      expect((await prisma.campaignBooking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("approved");
      expect(await prisma.campaignLink.count({ where: { bookingId: b.id } })).toBe(0);
      // The next reader makes the missing link.
      const staffView = await asAdmin().get(`/admin/campaigns/${b.id}`);
      expect(staffView.body.data.items[0].link.url).toMatch(/^http:\/\/localhost:4000\/v1\/go\/[a-z2-9]{8}$/);
      expect(await prisma.campaignLink.count({ where: { bookingId: b.id } })).toBe(1);
    });

    it("a link works only for an active account: a person approved our pages, the creator accepted theirs", () => {
      const approved = { status: "approved", reviewedById: "staff-1" };
      const ours = { targetType: "meta_asset", status: "manual_pending", creatorDecidedAt: null, creatorDeclineReason: null };
      expect(linkActive(ours, approved)).toBe(true);
      expect(linkActive(ours, { status: "approved", reviewedById: null })).toBe(false);
      expect(linkActive(ours, { status: "paid_pending_review", reviewedById: "s" })).toBe(false);
      expect(linkActive({ ...ours, status: "refunded" }, approved)).toBe(false);
      const theirs = { targetType: "creator_asset", status: "awaiting_creator", creatorDecidedAt: null, creatorDeclineReason: null };
      expect(linkActive(theirs, { status: "approved", reviewedById: null })).toBe(false);
      expect(linkActive({ ...theirs, status: "manual_pending", creatorDecidedAt: new Date() }, { status: "approved", reviewedById: null })).toBe(true);
      expect(linkActive({ ...theirs, status: "creator_declined", creatorDecidedAt: new Date(), creatorDeclineReason: "No" }, approved)).toBe(false);
    });
  });

  // ── The redirect ───────────────────────────────────────────────────────────────────────────

  describe("the redirect /v1/go/:code", () => {
    async function liveLink(tracking: { landingUrl?: string | null; couponCode?: string | null } = { landingUrl: LANDING, couponCode: "DIWALI10" }) {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", accountHandle: "filmeflicks" }], tracking });
      await ensureLinks(b.id);
      return { b, code: await codeOf(b.id, fbAssetId) };
    }

    it("sends people to the stored landing link with UTM tags — nothing in the request can change where", async () => {
      const { b, code } = await liveLink();
      const r = await request(app).get(`/v1/go/${code}?url=https://evil.test/&to=https://evil.test`).set("User-Agent", BROWSER).set("Referer", "https://evil.test");
      expect(r.status).toBe(302);
      const to = new URL(r.headers.location);
      expect(to.origin + to.pathname).toBe("https://shop.brandq.test/diwali/secret-path");
      expect(Object.fromEntries(to.searchParams)).toEqual({
        ref: "ig", utm_source: "facebook", utm_medium: "creator", utm_campaign: `brand-q-${b.id.slice(0, 6)}`, utm_content: "filmeflicks",
      });
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["x-robots-tag"]).toContain("noindex");
      // A code typed in capitals still works.
      expect((await visit(code.toUpperCase())).headers.location).toBe(r.headers.location);
    });

    it("re-checks the stored landing link on every lookup: a row that fails today's rules gets the 404 page", async () => {
      const { b, code } = await liveLink();
      for (const bad of ["https://www.digitalsukoon.com/login", "javascript:alert(document.cookie)", "http://localhost:3000/admin"]) {
        await prisma.campaignTracking.update({ where: { bookingId: b.id }, data: { landingUrl: bad } });
        invalidateLinkCache();
        const r = await visit(code);
        expect(r.status, bad).toBe(404);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.text).toContain("isn't active");
        expect(r.headers.location).toBeUndefined();
      }
    });

    it("unknown, malformed and inactive codes get the 404 page, never JSON", async () => {
      for (const p of ["/v1/go/zzzzzzzz", "/v1/go/abc", `/v1/go/${encodeURIComponent("<script>")}`, "/v1/go/0000000O"]) {
        const r = await request(app).get(p);
        expect(r.status, p).toBe(404);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.text).not.toContain("success");
      }
      // A coupon-only campaign has links but nowhere to send people.
      const { code: couponOnly } = await liveLink({ couponCode: "DIWALI10" });
      expect((await visit(couponOnly)).status).toBe(404);
      // A creator's post not accepted yet.
      const c = await makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "awaiting_creator", creator: true }], tracking: { landingUrl: LANDING } });
      await ensureLinks(c.id);
      expect((await visit(await codeOf(c.id, creatorPageId))).status).toBe(404);
      // A rejected campaign: its links stop.
      const { b, code } = await liveLink();
      expect((await visit(code)).status).toBe(302);
      expect((await asAdmin().post(`/admin/campaigns/${b.id}/reject`, { note: "Not a fit for our pages" })).status).toBe(200);
      expect((await visit(code, "203.0.113.99")).status).toBe(404);
    });

    it("counts people — not link previews, HEAD requests or a second visit within 30 minutes — and writes clicks in one flush", async () => {
      const { b, code } = await liveLink();
      const linkId = (await prisma.campaignLink.findFirstOrThrow({ where: { code } })).id;
      expect((await visit(code, "203.0.113.1", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)")).status).toBe(302);
      expect((await visit(code, "203.0.113.1", "WhatsApp/2.23.20.0")).status).toBe(302);
      expect((await request(app).head(`/v1/go/${code}`).set("X-Forwarded-For", "203.0.113.2").set("User-Agent", BROWSER)).status).toBe(302);
      expect(__clickBufferForTesting()).toEqual({});
      await visit(code, "203.0.113.3");
      await visit(code, "203.0.113.3");
      await visit(code, "203.0.113.4");
      const today = dateToIST(new Date());
      expect(__clickBufferForTesting()).toEqual({ [linkId]: { [today]: 2 } });

      expect(await flushClicks()).toEqual({ links: 1, clicks: 2, failed: false });
      expect(__clickBufferForTesting()).toEqual({});
      const row = await prisma.campaignLink.findUniqueOrThrow({ where: { id: linkId } });
      expect(row.clicks).toBe(2);
      expect(row.lastClickAt).not.toBeNull();
      const days = await prisma.campaignLinkDay.findMany({ where: { linkId } });
      expect(days.map((d) => [d.day.toISOString().slice(0, 10), d.clicks])).toEqual([[today, 2]]);
      // A second flush adds to the same day.
      await visit(code, "203.0.113.5");
      await flushClicks();
      expect((await prisma.campaignLinkDay.findFirstOrThrow({ where: { linkId } })).clicks).toBe(3);

      const results = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(results.body.data.items[0].link).toMatchObject({ clicks: 3, coupon: "DIWALI10", tappable: true });
      expect(results.body.data.tracking).toEqual({ landingUrl: LANDING, destinationHost: "shop.brandq.test", couponCode: "DIWALI10", totalClicks: 3 });
    });

    it("a whole IPv6 /64 is one visitor: rotating addresses inside it neither adds clicks nor gets past the per-visitor limit", async () => {
      expect(visitorKey("2001:db8:1:2::a")).toBe(visitorKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
      expect(visitorKey("2001:db8:1:2::a")).not.toBe(visitorKey("2001:db8:1:3::a"));
      expect(visitorKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
      expect(visitorKey("203.0.113.7")).toBe("203.0.113.7");
      expect(visitorKey("fe80::1%eth0")).toBe(visitorKey("fe80::2"));
      expect(visitorKey("")).toBe("unknown");

      const { code } = await liveLink();
      const linkId = (await prisma.campaignLink.findFirstOrThrow({ where: { code } })).id;
      await visit(code, "2001:db8:aa:1::a");
      await visit(code, "2001:db8:aa:1::b");
      await visit(code, "2001:db8:aa:1:0:0:0:c");
      await visit(code, "2001:db8:aa:2::a");
      expect(__clickBufferForTesting()).toEqual({ [linkId]: { [dateToIST(new Date())]: 2 } });

      vi.stubEnv("TRACKED_LINK_VISITOR_MAX", "2");
      const { code: a } = await liveLink();
      const { code: b } = await liveLink();
      const { code: c } = await liveLink();
      expect((await visit(a, "2001:db8:bb:1::1")).status).toBe(302);
      expect((await visit(b, "2001:db8:bb:1::2")).status).toBe(302);
      // A third address in the same /64, on a code it never opened: over the limit → the busy page.
      expect((await visit(c, "2001:db8:bb:1::3")).status).toBe(503);
    });

    it("on shutdown, clicks that came in during a flush are written too", async () => {
      const { code } = await liveLink();
      const linkId = (await prisma.campaignLink.findFirstOrThrow({ where: { code } })).id;
      await visit(code, "198.51.100.20");
      // Hold the first flush's write until we say so.
      const real = prisma.$transaction.bind(prisma);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (arg: never) => {
        await gate;
        return real(arg);
      }) as never);
      const inFlight = flushClicks();
      await visit(code, "198.51.100.21"); // arrives while the first flush is writing
      const exiting = flushForExit();
      release();
      await exiting;
      await inFlight;
      spy.mockRestore();
      expect((await prisma.campaignLink.findUniqueOrThrow({ where: { id: linkId } })).clicks).toBe(2);
      expect(__clickBufferForTesting()).toEqual({});
    });

    it("a failed flush keeps its clicks for the next one (and writes nothing half-way)", async () => {
      const { code } = await liveLink();
      const linkId = (await prisma.campaignLink.findFirstOrThrow({ where: { code } })).id;
      await visit(code, "198.51.100.1");
      await prisma.$executeRawUnsafe(`ALTER TABLE campaign_link_days RENAME TO campaign_link_days_away`);
      let first;
      try {
        first = await flushClicks();
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE campaign_link_days_away RENAME TO campaign_link_days`);
      }
      expect(first.failed).toBe(true);
      expect((await prisma.campaignLink.findUniqueOrThrow({ where: { id: linkId } })).clicks).toBe(0);
      expect(Object.values(__clickBufferForTesting()[linkId])).toEqual([1]);
      expect((await flushClicks()).failed).toBe(false);
      expect((await prisma.campaignLink.findUniqueOrThrow({ where: { id: linkId } })).clicks).toBe(1);
    });

    it("over the per-visitor limit a recently seen code still redirects (uncounted); an unseen code gets the busy page, never a 429", async () => {
      vi.stubEnv("TRACKED_LINK_VISITOR_MAX", "2");
      const { code } = await liveLink();
      const { code: other } = await liveLink();
      expect((await visit(code, "192.0.2.50")).status).toBe(302);
      expect((await visit(code, "192.0.2.51")).status).toBe(302);
      const third = await visit(code, "192.0.2.50");
      expect(third.status).toBe(302);
      const busy = await visit(code, "192.0.2.50");
      expect(busy.status).toBe(302);
      expect(Object.values(__clickBufferForTesting())[0]).toEqual({ [dateToIST(new Date())]: 2 });
      const unseen = await visit(other, "192.0.2.50");
      expect(unseen.status).toBe(503);
      expect(unseen.headers["retry-after"]).toBe("60");
      expect(unseen.headers["content-type"]).toContain("text/html");
      // A different visitor is unaffected.
      expect((await visit(other, "192.0.2.77")).status).toBe(302);
    });

    it("the global API limiter skips /v1/go/ (its cap is 30 in this file): visitors are never answered with a 429", async () => {
      const { code } = await liveLink();
      for (let i = 0; i < 35; i++) expect((await visit(code, "192.0.2.200")).status).toBe(302);
      // The same visitor on any other public path does meet the global limiter.
      const statuses: number[] = [];
      for (let i = 0; i < 32; i++) statuses.push((await request(app).get("/v1/no-such-route").set("X-Forwarded-For", "192.0.2.200")).status);
      expect(statuses).toContain(429);
    });

    it("in production without TRACKED_LINK_BASE_URL every link is off", async () => {
      const { code } = await liveLink();
      vi.stubEnv("NODE_ENV", "production");
      expect(linkUrl(code)).toBeNull();
      expect((await visit(code)).status).toBe(404);
      vi.stubEnv("TRACKED_LINK_BASE_URL", "https://go.brandlinks.test/");
      expect(linkUrl(code)).toBe(`https://go.brandlinks.test/${code}`);
      expect((await visit(code, "203.0.113.200")).status).toBe(302);
    });
  });

  // ── What each side sees ────────────────────────────────────────────────────────────────────

  describe("changes after approval", () => {
    it("staff can't add a first link or code to a campaign whose posts are already up; before any post is live they can", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DLIVE1/", postedAt: new Date() }] });
      const link = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING });
      expect(link.status).toBe(409);
      expect(link.body.error.code).toBe("POSTS_ALREADY_LIVE");
      const code = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "LATE10" });
      expect(code.status).toBe(409);
      expect(code.body.error.code).toBe("POSTS_ALREADY_LIVE");
      expect(await prisma.campaignTracking.count({ where: { bookingId: b.id } })).toBe(0);
      expect(await prisma.campaignLink.count({ where: { bookingId: b.id } })).toBe(0);
      // Nothing live yet: the link reaches every post that goes out from now on.
      const notYet = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }] });
      expect((await asAdmin().put(`/admin/campaigns/${notYet.id}/tracking`, { landingUrl: LANDING })).status).toBe(200);
      expect(await prisma.campaignLink.count({ where: { bookingId: notYet.id } })).toBe(1);
    });

    it("changing the link within the same site names both pages in the campaign's history", async () => {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }], tracking: { landingUrl: LANDING } });
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: "https://shop.brandq.test/diwali/other" })).status).toBe(200);
      const ev = await prisma.campaignBookingEvent.findFirstOrThrow({ where: { bookingId: b.id }, orderBy: { createdAt: "desc" } });
      expect(ev.note).toContain("Tracked links now open https://shop.brandq.test/diwali/other (was https://shop.brandq.test/diwali/secret-path");
    });

    it("links turned off can be turned back on after posts are up, and a removed code can be set again", async () => {
      const b = await makeBooking({
        items: [
          { targetId: fbAssetId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/filmeflicks/posts/1", postedAt: new Date() },
          { targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/ashaeats/posts/2", postedAt: new Date(), creator: true, accepted: true },
        ],
        tracking: { landingUrl: LANDING, couponCode: "DIWALI10" },
      });
      await ensureLinks(b.id);
      const code = await codeOf(b.id, fbAssetId);
      expect((await visit(code)).status).toBe(302);
      // The kill switch: every link stops, but the campaign remembers where they went.
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      expect(await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).toMatchObject({ landingUrl: null, couponCode: "DIWALI10", previousLandingUrl: LANDING });
      expect((await visit(code, "203.0.113.30")).status).toBe(404);
      vi.mocked(sendEmail).mockClear();
      // Back on: the posts carry these links, so this is not a "first" link.
      const back = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING });
      expect(back.status).toBe(200);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).previousLandingUrl).toBeNull();
      expect((await visit(code, "203.0.113.31")).status).toBe(302);
      // The creator who accepted is told their link works again.
      await vi.waitFor(() => expect(vi.mocked(sendEmail).mock.calls.some((c) => String(c[0]?.subject ?? c[1] ?? "").includes("works again"))).toBe(true));
      // Codes: removing the campaign code and setting it again is fine — the posts carry it.
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: null })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING, couponCode: "DIWALI10" })).status).toBe(200);
      // Turned off with no code left: the row stays, holding only where the links went.
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: null, disableLinks: true })).status).toBe(200);
      expect(await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).toMatchObject({ landingUrl: null, couponCode: null, previousLandingUrl: LANDING });
      expect((await asClient().get(`/client/campaigns/${b.id}`)).body.data.tracking).toBeNull();
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING })).status).toBe(200);
    });

    it("a first link or code is refused once a creator has the post (deciding, to post by hand or for us to publish), or a post is being published", async () => {
      const byHand = await makeBooking({ items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "manual_pending", creator: true, accepted: true }] });
      const link = await asAdmin().put(`/admin/campaigns/${byHand.id}/tracking`, { landingUrl: LANDING });
      expect(link.status).toBe(409);
      expect(link.body.error.code).toBe("POSTS_ALREADY_LIVE");
      expect(link.body.error.message).toContain("with a creator who is deciding or has accepted it, or with someone to post by hand — it is up, or might go up, without a link, so a link can't be added now");
      expect((await asAdmin().put(`/admin/campaigns/${byHand.id}/tracking`, { landingUrl: null, couponCode: "LATE10" })).status).toBe(409);
      // An Instagram container already holds the caption: the post goes up without the code.
      const publishing = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "queued" }] });
      await prisma.campaignBookingItem.update({ where: { id: publishing.items[0].id }, data: { containerId: "17890000000000001" } });
      expect((await asAdmin().put(`/admin/campaigns/${publishing.id}/tracking`, { landingUrl: null, couponCode: "LATE10" })).status).toBe(409);
      // A creator accepted a post we publish for them: it must go up exactly as accepted (terms §3, §5),
      // so a first link or code can't reach it — nor can either be added to the campaign meanwhile.
      const accepted = await makeBooking({
        items: [
          { targetId: igAssetId, platform: "instagram", status: "queued" },
          { targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true },
        ],
      });
      const late = await asAdmin().put(`/admin/campaigns/${accepted.id}/tracking`, { landingUrl: LANDING, couponCode: "EARLY10" });
      expect(late.status).toBe(409);
      expect(late.body.error.code).toBe("POSTS_ALREADY_LIVE");
      expect((await asAdmin().put(`/admin/campaigns/${accepted.id}/tracking`, { landingUrl: null, couponCode: "EARLY10" })).status).toBe(409);
      expect(await prisma.campaignTracking.count({ where: { bookingId: accepted.id } })).toBe(0);
      expect(await prisma.campaignLink.count({ where: { bookingId: accepted.id } })).toBe(0);
      // A creator still deciding has the old text in front of them (the WhatsApp request was sent with
      // it, the offer page doesn't reload): they could accept it without the code. Refused too.
      const deciding = await makeBooking({
        items: [
          { targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "awaiting_creator", creator: true },
          { targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DUP2/", postedAt: new Date() },
        ],
      });
      const two = await asAdmin().put(`/admin/campaigns/${deciding.id}/tracking`, { landingUrl: null, couponCode: "EARLY10" });
      expect(two.status).toBe(409);
      expect(two.body.error.message).toContain("2 posts of this campaign are already live, being published, with creators who are deciding or have accepted them, or with someone to post by hand — they are up, or might go up, without a code");
      expect(await prisma.campaignTracking.count({ where: { bookingId: deciding.id } })).toBe(0);
      // Our own page's post, queued but not started: the new text reaches it. No email claims a link
      // changed (there was none).
      vi.mocked(sendEmail).mockClear();
      const queued = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "queued" }] });
      expect((await asAdmin().put(`/admin/campaigns/${queued.id}/tracking`, { landingUrl: LANDING, couponCode: "EARLY10" })).status).toBe(200);
      expect(await prisma.campaignLink.count({ where: { bookingId: queued.id, couponCode: "EARLY10" } })).toBe(1);
      await new Promise((r) => setTimeout(r, 50));
      expect(vi.mocked(sendEmail).mock.calls.length).toBe(0);
    });

    it("links turned back on, or a code set again, reach a creator's queued post only if they accepted it with them", async () => {
      const S = 1000;
      // Accepted with the link: the links go off (abuse), come back, and the post goes up as accepted.
      const before = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { landingUrl: LANDING },
      });
      await prisma.campaignBookingItem.update({ where: { id: before.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S) } });
      await ensureLinks(before.id);
      expect((await asAdmin().put(`/admin/campaigns/${before.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${before.id}/tracking`, { landingUrl: LANDING })).status).toBe(200);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: before.id } })).landingUrl).toBe(LANDING);
      // …and the post we publish for them carries the link again.
      expect((await postTracking(before.items[0].id))?.link).toContain("/go/");
      // Accepted before the links went off, but the publisher has started (a container kept, or posting
      // it right now): its caption may lack the link, so they stay off.
      for (const started of [{ containerId: "17890000000000077" }, { lockedUntil: new Date(Date.now() + 5 * 60 * S) }]) {
        const busy = await makeBooking({
          items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
          tracking: { landingUrl: LANDING },
        });
        await prisma.campaignBookingItem.update({ where: { id: busy.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S), ...started } });
        await ensureLinks(busy.id);
        expect((await asAdmin().put(`/admin/campaigns/${busy.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
        expect((await asAdmin().put(`/admin/campaigns/${busy.id}/tracking`, { landingUrl: LANDING })).status).toBe(409);
      }
      // A creator offered the post before the links went off and still deciding: they may accept
      // either text, so the links stay off until they decide.
      const open = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "awaiting_creator", creator: true }],
        tracking: { landingUrl: LANDING },
      });
      await ensureLinks(open.id);
      expect((await asAdmin().put(`/admin/campaigns/${open.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${open.id}/tracking`, { landingUrl: LANDING })).status).toBe(409);
      // Accepted while the links were off: their text has no link, so the links stay off.
      const after = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { landingUrl: LANDING },
      });
      await ensureLinks(after.id);
      expect((await asAdmin().put(`/admin/campaigns/${after.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      const offAt = (await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: after.id } })).linksOffAt!;
      await prisma.campaignBookingItem.update({ where: { id: after.items[0].id }, data: { creatorDecidedAt: new Date(offAt.getTime() + S) } });
      const back = await asAdmin().put(`/admin/campaigns/${after.id}/tracking`, { landingUrl: LANDING });
      expect(back.status).toBe(409);
      expect(back.body.error.message).toContain("or is with a creator who is deciding, posting it by hand or accepted it since then");
      // A code taken off with the link and set again: fine for a creator who accepted it with the code,
      // refused once a creator accepted without it.
      const coded = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { couponCode: "DIWALI10" },
      });
      await prisma.campaignBookingItem.update({ where: { id: coded.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S) } });
      await ensureLinks(coded.id); // the account's code is DIWALI10
      expect((await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      const codeOffAt = (await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: coded.id } })).offAt!;
      await prisma.campaignBookingItem.update({ where: { id: coded.items[0].id }, data: { creatorDecidedAt: new Date(codeOffAt.getTime() + S) } });
      const again = await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("POSTS_ALREADY_LIVE");
    });

    it("a creator is emailed when a withdrawn link or code comes out of a post of theirs that isn't up yet, and only then", async () => {
      const mails = () => vi.mocked(sendEmail).mock.calls.map((c) => ({ subject: String(c[0]?.subject ?? c[1] ?? ""), html: String(c[0]?.html ?? c[2] ?? "") }));
      const aboutBrandQ = () => mails().filter((m) => m.subject.includes("for Brand Q"));
      const settle = () => new Promise((r) => setTimeout(r, 300));
      const creatorPost = (extra: Partial<ItemSpec> = {}): ItemSpec => ({ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true, ...extra });

      // A code-only campaign: taking the code out changes the accepted post, so the creator is emailed.
      const codeOnly = await makeBooking({ items: [creatorPost()], tracking: { couponCode: "DIWALI10" } });
      await ensureLinks(codeOnly.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${codeOnly.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await vi.waitFor(() => expect(aboutBrandQ().some((m) => m.subject.includes("coupon code for Brand Q was taken out"))).toBe(true));
      expect(aboutBrandQ()[0].html).toContain("goes up without the coupon code");

      // Still deciding: the request they got shows the old text, so they are told too.
      const deciding = await makeBooking({ items: [creatorPost({ status: "awaiting_creator", accepted: false })], tracking: { couponCode: "DIWALI10" } });
      await ensureLinks(deciding.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${deciding.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await vi.waitFor(() => expect(aboutBrandQ().length).toBe(1));
      expect(aboutBrandQ()[0].html).toContain("You haven't answered the booking");
      expect(aboutBrandQ()[0].html).toContain("goes up without the coupon code");

      // The post is already up: nothing about it changes, so no email.
      const live = await makeBooking({
        items: [creatorPost({ status: "posted_manual", permalink: "https://www.facebook.com/reel/7001", postedAt: new Date() })],
        tracking: { couponCode: "DIWALI10" },
      });
      await ensureLinks(live.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${live.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await settle();
      expect(aboutBrandQ()).toEqual([]);

      // The publisher has started the post (its text is with the platform): it goes up as it is, so no email.
      const started = await makeBooking({ items: [creatorPost()], tracking: { couponCode: "DIWALI10" } });
      await ensureLinks(started.id);
      await prisma.campaignBookingItem.update({ where: { id: started.items[0].id }, data: { containerId: "17890001" } });
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${started.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await settle();
      expect(aboutBrandQ()).toEqual([]);

      // Handed back to be posted by hand (whatever container it kept), or posted by hand from the start: the
      // creator copies the current text, so they are told. A post that may already be up is not.
      for (const [extra, emailed] of [
        [{ status: "manual_pending" }, true],
        [{ status: "manual_pending", containerId: "reel:1:2", lastError: "Facebook could not process the reel — post it by hand." }, true],
        [{ status: "queued", containerId: "c:1,2" }, true],
        [{ status: "manual_pending", containerId: "reel:3:4", lastError: "Meta didn't confirm the Facebook post — check the Page before posting again, then paste the link." }, false],
      ] as const) {
        const handed = await makeBooking({ items: [creatorPost({ status: extra.status })], tracking: { couponCode: "DIWALI10" } });
        await ensureLinks(handed.id);
        const { status: _s, ...rest } = extra as { status: string; containerId?: string; lastError?: string };
        if (Object.keys(rest).length) await prisma.campaignBookingItem.update({ where: { id: handed.items[0].id }, data: rest });
        vi.mocked(sendEmail).mockClear();
        expect((await asAdmin().put(`/admin/campaigns/${handed.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
        if (emailed) {
          await vi.waitFor(() => expect(aboutBrandQ().length).toBe(1));
          expect(aboutBrandQ()[0].html).toContain("goes up without the coupon code");
        } else {
          await settle();
          expect(aboutBrandQ()).toEqual([]);
        }
      }

      // The caption already names the code: we never added it, so taking it out changes nothing.
      const named = await makeBooking({ caption: "Glow up this Diwali — use code DIWALI10", items: [creatorPost()], tracking: { couponCode: "DIWALI10" } });
      await ensureLinks(named.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${named.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await settle();
      expect(aboutBrandQ()).toEqual([]);

      // The link stays: each account keeps the code it had, so removing the campaign code changes no post.
      const linked = await makeBooking({ items: [creatorPost()], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      await ensureLinks(linked.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${linked.id}/tracking`, { landingUrl: LANDING, couponCode: null })).status).toBe(200);
      await settle();
      expect(aboutBrandQ()).toEqual([]);

      // A link-only campaign whose post never had a code: the links-off email doesn't mention one.
      const linkOnly = await makeBooking({ items: [creatorPost()], tracking: { landingUrl: LANDING } });
      await ensureLinks(linkOnly.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${linkOnly.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      await vi.waitFor(() => expect(aboutBrandQ().some((m) => m.subject.includes("link for Brand Q was turned off"))).toBe(true));
      expect(aboutBrandQ()[0].html).toContain("goes up without the link.");
      expect(aboutBrandQ()[0].html).not.toContain("coupon code");

      // Still deciding when the link goes off: told what the post now is if they accept.
      const decidingLink = await makeBooking({ items: [creatorPost({ status: "awaiting_creator", accepted: false })], tracking: { landingUrl: LANDING } });
      await ensureLinks(decidingLink.id);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${decidingLink.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      await vi.waitFor(() => expect(aboutBrandQ().length).toBe(1));
      expect(aboutBrandQ()[0].html).toContain("has turned off its tracked link");
      expect(aboutBrandQ()[0].html).toContain("If you accept, the post goes up without the link.");

      // A code on the account but none on the campaign: with the link off, the code comes out too.
      const accountCode = await makeBooking({ items: [creatorPost()], tracking: { landingUrl: LANDING } });
      await ensureLinks(accountCode.id);
      await prisma.campaignLink.updateMany({ where: { bookingId: accountCode.id }, data: { couponCode: "ASHA5" } });
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${accountCode.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      await vi.waitFor(() => expect(aboutBrandQ().some((m) => m.html.includes("goes up without the link and the coupon code"))).toBe(true));
    });

    it("links turned back on: the email says what comes back into a post that isn't up yet", async () => {
      const mails = () => vi.mocked(sendEmail).mock.calls.map((c) => ({ subject: String(c[0]?.subject ?? c[1] ?? ""), html: String(c[0]?.html ?? c[2] ?? "") }));
      const works = () => mails().filter((m) => m.subject.includes("link for Brand Q works again"));
      const S = 1000;
      // Links off with the code kept: the code never left, so only the link comes back (whatever staff
      // do to the campaign code meanwhile).
      const kept = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { landingUrl: LANDING, couponCode: "EARLY10" },
      });
      await ensureLinks(kept.id);
      await prisma.campaignBookingItem.update({ where: { id: kept.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S) } });
      expect((await asAdmin().put(`/admin/campaigns/${kept.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${kept.id}/tracking`, { landingUrl: LANDING, couponCode: null })).status).toBe(200);
      await vi.waitFor(() => expect(works().length).toBe(1));
      expect(works()[0].html).toContain("goes up with the link again");
      expect(works()[0].html).not.toContain("coupon code");
      // Link and code both off: the account's own code comes back with the link.
      const both = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { landingUrl: LANDING },
      });
      await ensureLinks(both.id);
      await prisma.campaignLink.updateMany({ where: { bookingId: both.id }, data: { couponCode: "ASHA5" } });
      await prisma.campaignBookingItem.update({ where: { id: both.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S) } });
      expect((await asAdmin().put(`/admin/campaigns/${both.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${both.id}/tracking`, { landingUrl: LANDING })).status).toBe(200);
      await vi.waitFor(() => expect(works().length).toBe(1));
      expect(works()[0].html).toContain("goes up with the link and the coupon code again");
      // A code-only campaign whose code comes back: the creator who accepted it with the code is told.
      const coded = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "queued", creator: true, accepted: true }],
        tracking: { couponCode: "DIWALI10" },
      });
      await prisma.campaignBookingItem.update({ where: { id: coded.items[0].id }, data: { creatorDecidedAt: new Date(Date.now() - 60 * S) } });
      await ensureLinks(coded.id);
      expect((await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      vi.mocked(sendEmail).mockClear();
      expect((await asAdmin().put(`/admin/campaigns/${coded.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" })).status).toBe(200);
      await vi.waitFor(() => expect(mails().some((m) => m.subject.includes("coupon code for Brand Q is back"))).toBe(true));
      expect(mails().find((m) => m.subject.includes("is back"))!.html).toContain("goes up with the coupon code again");
    });

    it("the history names both full links of a same-site change, however long", async () => {
      const a = `https://shop.brandq.test/p/${"a".repeat(540)}`;
      const z = `https://shop.brandq.test/q/${"b".repeat(540)}`;
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }], tracking: { landingUrl: a } });
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: z })).status).toBe(200);
      const stored = (await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).landingUrl!;
      const ev = await prisma.campaignBookingEvent.findFirstOrThrow({ where: { bookingId: b.id }, orderBy: { createdAt: "desc" } });
      expect(ev.note).toBe(`Tracked links now open ${stored} (was ${a})`);
      expect(ev.note!.length).toBeGreaterThan(1000);
    });

    it("a failed post that staff post by hand shows its real tracked link, which works as soon as the post is recorded", async () => {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "failed" }], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      await ensureLinks(b.id);
      const code = await codeOf(b.id, fbAssetId);
      const page = await asAdmin().get(`/admin/campaigns/${b.id}`);
      expect(page.status).toBe(200);
      const item = page.body.data.items[0];
      expect(item.postText.caption).toContain(linkUrl(code)!);
      expect(item.postText.caption).not.toContain("[your tracked link]");
      expect(item.link).toMatchObject({ url: linkUrl(code), coupon: "DIWALI10", tappable: true });
      // Not working while the post is failed…
      expect((await visit(code, "203.0.113.40")).status).toBe(404);
      const posted = await asAdmin().post(`/admin/campaigns/${b.id}/items/${b.items[0].id}/posted`, { url: "https://www.facebook.com/filmeflicks/posts/987654321" });
      expect(posted.status).toBe(200);
      // …and working at once after it is recorded (no 60-second wait on the old answer).
      expect((await visit(code, "203.0.113.41")).status).toBe(302);
    });

    it("one post can't be recorded for two bookings on the same page — by the creator or by staff", async () => {
      const first = await makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "manual_pending", creator: true, accepted: true }] });
      const second = await makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "manual_pending", creator: true, accepted: true }] });
      const url = "https://www.facebook.com/ashaeats/posts/5550001";
      expect((await asCreator().post(`/creator/offers/${first.items[0].id}/posted`, { url })).status).toBe(200);
      const again = await asCreator().post(`/creator/offers/${second.items[0].id}/posted`, { url: `${url}/` });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("SAME_POST_LINK");
      expect((await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: second.items[0].id } })).status).toBe("manual_pending");
      // Its own post is fine.
      expect((await asCreator().post(`/creator/offers/${second.items[0].id}/posted`, { url: "https://www.facebook.com/ashaeats/posts/5550002" })).status).toBe(200);
      // Staff on our own pages: the same rule.
      const a = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }] });
      const z = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }] });
      const ours = "https://www.facebook.com/filmeflicks/posts/7770001";
      expect((await asAdmin().post(`/admin/campaigns/${a.id}/items/${a.items[0].id}/posted`, { url: ours })).status).toBe(200);
      const dup = await asAdmin().post(`/admin/campaigns/${z.id}/items/${z.items[0].id}/posted`, { url: ours });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe("SAME_POST_LINK");
    });

    it("an account's own code stays saved — and shown — when the campaign's link and code are cleared", async () => {
      const b = await makeBooking({ status: "draft", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { couponCode: "DIWALI10" } });
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "BOLLY5" })).status).toBe(200);
      const cleared = await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.tracking).toBeNull();
      expect(cleared.body.data.items[0].accountCoupon).toBe("BOLLY5");
    });

    it("one key per post however its link is written, and two posts never share one", () => {
      const pf = (id: string) => `https://www.facebook.com/permalink.php?story_fbid=${id}&id=61550000000001`;
      expect(postLinkKey(pf("pfbid02AbCdEfGh1111"))).not.toBe(postLinkKey(pf("pfbid03ZyXwVu2222")));
      expect(postLinkKey("https://m.facebook.com/story.php?story_fbid=pfbid02AbCdEfGh1111&id=61550000000001&mibextid=x")).toBe(postLinkKey(pf("pfbid02AbCdEfGh1111")));
      expect(postLinkKey("https://www.facebook.com/media/set/?set=a.111")).not.toBe(postLinkKey("https://www.facebook.com/media/set/?set=a.222"));
      expect(postLinkKey("https://music.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(postLinkKey("https://youtu.be/dQw4w9WgXcQ"));
      expect(postLinkKey("https://www.snapchat.com/spotlight/W7_EDlXWTBiX")).toBe(postLinkKey("https://www.snapchat.com/p/abc-uuid/spotlight/W7_EDlXWTBiX"));
      expect(postLinkKey("https://www.instagram.com/reel/DAbc1/?igsh=AAA")).toBe(postLinkKey("https://www.instagram.com/reel/DAbc1/?igsh=BBB"));
      expect(postLinkKey("https://www.facebook.com/ashaeats/posts/pfbid0Abc/")).toBe(postLinkKey("https://www.facebook.com/ashaeats/posts/pfbid0Abc?__cft__=xyz"));
    });

    it("two Facebook posts linked as permalink.php?story_fbid=pfbid… are two posts; the first written as story.php is refused", async () => {
      const mk = () => makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "manual_pending", creator: true, accepted: true }] });
      const [a, z, y] = [await mk(), await mk(), await mk()];
      const pf = (id: string) => `https://www.facebook.com/permalink.php?story_fbid=${id}&id=61550000000001`;
      expect((await asCreator().post(`/creator/offers/${a.items[0].id}/posted`, { url: pf("pfbid02AbCdEfGh1111") })).status).toBe(200);
      expect((await asCreator().post(`/creator/offers/${z.items[0].id}/posted`, { url: pf("pfbid03ZyXwVu2222") })).status).toBe(200);
      const again = await asCreator().post(`/creator/offers/${y.items[0].id}/posted`, { url: "https://m.facebook.com/story.php?story_fbid=pfbid02AbCdEfGh1111&id=61550000000001&mibextid=abc" });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("SAME_POST_LINK");
    });

    it("an Instagram share link is refused where a post is recorded, saying what to paste instead", async () => {
      const share = "https://www.instagram.com/share/reel/BAxYz123abc/";
      const c = await makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "instagram", status: "manual_pending", creator: true, accepted: true }] });
      const byCreator = await asCreator().post(`/creator/offers/${c.items[0].id}/posted`, { url: share });
      expect(byCreator.status).toBe(400);
      expect(byCreator.body.error.message).toContain("share link");
      const ours = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "manual_pending" }] });
      const byStaff = await asAdmin().post(`/admin/campaigns/${ours.id}/items/${ours.items[0].id}/posted`, { url: share });
      expect(byStaff.status).toBe(400);
      expect(byStaff.body.error.code).toBe("WRONG_PLATFORM");
    });

    it("staff can't record a post on a creator's page after the creator declined it, even once it is marked failed", async () => {
      const b = await makeBooking({ reviewed: false, items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "failed", creator: true, accepted: true }] });
      await prisma.campaignBookingItem.update({ where: { id: b.items[0].id }, data: { creatorDeclineReason: "Not right for my audience" } });
      const r = await asAdmin().post(`/admin/campaigns/${b.id}/items/${b.items[0].id}/posted`, { url: "https://www.facebook.com/ashaeats/posts/8880001" });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("CREATOR_NOT_ACCEPTED");
      expect((await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: b.items[0].id } })).status).toBe("failed");
    });

    it("links can't be turned back on once a post started while they were off (it carries no link)", async () => {
      const H = 3600_000;
      const b = await makeBooking({
        items: [
          { targetId: fbAssetId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/filmeflicks/posts/31", postedAt: new Date(Date.now() - 3 * H) },
          { targetId: igAssetId, platform: "instagram", status: "manual_pending" },
        ],
        tracking: { landingUrl: LANDING, couponCode: "DIWALI10" },
      });
      await ensureLinks(b.id);
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).linksOffAt).not.toBeNull();
      // The second post goes up while the links are off: its text has the code, no link.
      await prisma.campaignBookingItem.update({ where: { id: b.items[1].id }, data: { status: "posted_manual", permalink: "https://www.instagram.com/p/DOFF1/", postedAt: new Date() } });
      const back = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING });
      expect(back.status).toBe(409);
      expect(back.body.error.code).toBe("POSTS_ALREADY_LIVE");
      expect(back.body.error.message).toContain("since the links were turned off");
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).landingUrl).toBeNull();
      // A creator with the post to make by hand may have posted while they were off: refused too.
      const c = await makeBooking({
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "manual_pending", creator: true, accepted: true }],
        tracking: { landingUrl: LANDING },
      });
      await ensureLinks(c.id);
      expect((await asAdmin().put(`/admin/campaigns/${c.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      expect((await asAdmin().put(`/admin/campaigns/${c.id}/tracking`, { landingUrl: LANDING })).status).toBe(409);
    });

    it("a code saved on an account counts as in a post only if the campaign had a link or code when the post went up", async () => {
      const b = await makeBooking({ status: "draft", items: [{ targetId: igAssetId, platform: "instagram" }], tracking: { couponCode: "DIWALI10" } });
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking/coupon`, { targetType: "meta_asset", targetId: igAssetId, couponCode: "BOLLY5" })).status).toBe(200);
      expect((await asClient().put(`/client/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      // Approved with no link and no code: the post goes up without any code.
      await prisma.campaignBooking.update({ where: { id: b.id }, data: { status: "approved", reviewedById: staffId, approvedAt: new Date() } });
      await prisma.campaignBookingItem.update({ where: { id: b.items[0].id }, data: { status: "posted_manual", permalink: "https://www.instagram.com/p/DNOCODE1/", postedAt: new Date() } });
      const late = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "LATE10" });
      expect(late.status).toBe(409);
      expect(late.body.error.code).toBe("POSTS_ALREADY_LIVE");
    });

    it("a campaign code taken off and set again: fine while no post went up without it, refused once one did", async () => {
      const H = 3600_000;
      const b = await makeBooking({
        items: [
          { targetId: fbAssetId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/filmeflicks/posts/41", postedAt: new Date(Date.now() - 3 * H) },
          { targetId: igAssetId, platform: "instagram", status: "manual_pending" },
        ],
        tracking: { couponCode: "DIWALI10" },
      });
      await ensureLinks(b.id); // every account's code is DIWALI10
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).offAt).not.toBeNull();
      expect((await asClient().get(`/client/campaigns/${b.id}`)).body.data.tracking).toBeNull();
      // Nothing went up meanwhile: the live post carries it.
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" })).status).toBe(200);
      expect((await prisma.campaignTracking.findUniqueOrThrow({ where: { bookingId: b.id } })).offAt).toBeNull();
      // Off again, and the second post goes up without a code.
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: null })).status).toBe(200);
      await prisma.campaignBookingItem.update({ where: { id: b.items[1].id }, data: { status: "posted_manual", permalink: "https://www.instagram.com/p/DNOCODE2/", postedAt: new Date() } });
      const again = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, couponCode: "DIWALI10" });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("POSTS_ALREADY_LIVE");
    });

    it("a post the platform may already hold counts as started: a first link or code is refused", async () => {
      // Instagram published it but returned no link: the container stays on the item.
      const ig = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "manual_pending" }] });
      await prisma.campaignBookingItem.update({ where: { id: ig.items[0].id }, data: { containerId: "17890000000000002", lastError: "Instagram published the post but we couldn't read its link — open the profile and paste it." } });
      expect((await asAdmin().put(`/admin/campaigns/${ig.id}/tracking`, { landingUrl: null, couponCode: "LATE10" })).status).toBe(409);
      // Meta didn't confirm a Facebook post: no container, only the reason.
      const fb = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }] });
      await prisma.campaignBookingItem.update({ where: { id: fb.items[0].id }, data: { lastError: "Meta didn't confirm the Facebook post — check the Page before posting again, then paste the link." } });
      expect((await asAdmin().put(`/admin/campaigns/${fb.id}/tracking`, { landingUrl: LANDING })).status).toBe(409);
      // Being published right now (claimed by the worker).
      const now = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "queued" }] });
      await prisma.campaignBookingItem.update({ where: { id: now.items[0].id }, data: { lockedUntil: new Date(Date.now() + 5 * 60_000) } });
      expect((await asAdmin().put(`/admin/campaigns/${now.id}/tracking`, { landingUrl: null, couponCode: "LATE10" })).status).toBe(409);
      // Waiting for our team, nothing on the platform: not started.
      const waiting = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }] });
      expect((await asAdmin().put(`/admin/campaigns/${waiting.id}/tracking`, { landingUrl: null, couponCode: "LATE10" })).status).toBe(200);
    });

    it("staff see where turned-off links went, until they are turned back on", async () => {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "manual_pending" }], tracking: { landingUrl: LANDING } });
      expect((await asAdmin().get(`/admin/campaigns/${b.id}`)).body.data.linksTurnedOff).toBeNull();
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, disableLinks: true })).status).toBe(200);
      const off = (await asAdmin().get(`/admin/campaigns/${b.id}`)).body.data;
      expect(off.tracking).toBeNull();
      expect(off.linksTurnedOff).toMatchObject({ landingUrl: LANDING });
      expect(off.linksTurnedOff.at).toBeTruthy();
      expect((await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: LANDING })).status).toBe(200);
      expect((await asAdmin().get(`/admin/campaigns/${b.id}`)).body.data.linksTurnedOff).toBeNull();
    });
  });

  describe("what each reader sees", () => {
    it("results: each account's link and code, the campaign summary, the job's numbers first, expected views — and never a payout", async () => {
      const posted = new Date(Date.now() - 5 * 24 * 3600_000);
      const b = await makeBooking({
        status: "completed",
        items: [
          { targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DABC123xyz/", postedAt: posted },
          { targetId: fbAssetId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/filmeflicks/posts/123456789", postedAt: posted },
          { targetType: "social_account", targetId: "00000000-0000-0000-0000-0000000000aa", platform: "snapchat", format: "reel", status: "posted_manual", permalink: "https://www.snapchat.com/spotlight/abc123", postedAt: posted },
        ],
        tracking: { landingUrl: LANDING, couponCode: "DIWALI10" },
      });
      await prisma.campaignBooking.update({
        where: { id: b.id },
        data: { pricingSnapshot: { expectedViews: { [b.items[0].id]: { views: 48_000, basis: "format", posts: 12 }, [b.items[1].id]: null } } },
      });
      await ensureLinks(b.id);
      const measuredAt = new Date(Date.now() - 3600_000);
      await prisma.campaignItemStat.create({
        data: { itemId: b.items[0].id, bookingId: b.id, views: 61_000, likes: 2_400, comments: null, source: "staff_graph", fetchedAt: measuredAt, nextFetchAt: null, attempts: 0, error: null },
      });
      // Not measured yet, with a reason only staff see.
      await prisma.campaignItemStat.create({
        data: { itemId: b.items[1].id, bookingId: b.id, fetchedAt: null, nextFetchAt: new Date(Date.now() + 3600_000), attempts: 2, error: "staff-only detail" },
      });
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.status).toBe(200);
      const [ig, fb, snap] = r.body.data.items;
      expect(ig).toMatchObject({
        metricsAvailable: true,
        metrics: { views: 61_000, likes: 2_400, comments: null, measuredAt: measuredAt.toISOString(), final: true },
        expectedViews: { views: 48_000, basis: "format", posts: 12 },
        link: { clicks: 0, coupon: "DIWALI10", tappable: false },
      });
      expect(ig.link.url).toMatch(/\/v1\/go\/[a-z2-9]{8}$/);
      expect(fb).toMatchObject({ metricsAvailable: true, metrics: null, expectedViews: null, link: { tappable: true, coupon: "DIWALI10" } });
      expect(snap).toMatchObject({ metricsAvailable: false, metrics: null });
      expect(r.body.data.tracking).toEqual({ landingUrl: LANDING, destinationHost: "shop.brandq.test", couponCode: "DIWALI10", totalClicks: 0 });
      const text = JSON.stringify(r.body);
      expect(text).not.toMatch(/payout/i);
      expect(text).not.toContain("staff-only detail");
      // The booking page carries expected views too.
      const page = await asClient().get(`/client/campaigns/${b.id}`);
      expect(page.body.data.items[0].expectedViews).toEqual({ views: 48_000, basis: "format", posts: 12 });
      expect(JSON.stringify(page.body)).not.toMatch(/payout/i);
    });

    it("the staff's and the creator's copy is the text YouTube gets: no \"<\" or \">\", #Shorts on a Short", async () => {
      const b = await makeBooking({
        reviewed: false,
        format: "reel",
        caption: "Love it <3",
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "youtube", format: "reel", status: "manual_pending", creator: true, accepted: true }],
        tracking: { couponCode: "RIYA10" },
      });
      await ensureLinks(b.id);
      const expected = "Love it 3\n\nUse code RIYA10\n\n#diwali\n\n#Shorts";
      const offer = await asCreator().get(`/creator/offers/${b.items[0].id}`);
      expect(offer.body.data.postText).toBe(expected);
      const staffPage = await asAdmin().get(`/admin/campaigns/${b.id}`);
      expect(staffPage.body.data.items[0].postText.text).toBe(expected);
    });

    it("before the creator accepts, the caption is shortened where the real link will need room", async () => {
      vi.stubEnv("TRACKED_LINK_BASE_URL", "https://go.digitalsukoon.com");
      const long = "Festive ".repeat(271).trim(); // 2,167 characters
      const b = await makeBooking({
        reviewed: false,
        caption: long,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "awaiting_creator", creator: true }],
        tracking: { landingUrl: LANDING },
      });
      await ensureLinks(b.id);
      const before = (await asCreator().get(`/creator/offers/${b.items[0].id}`)).body.data;
      // 2,167 + 2 + 19 fits; 2,167 + 2 + 37 (the real link) doesn't — so it is shortened now already.
      expect(before.caption.endsWith("…\n\n[your tracked link]")).toBe(true);
      expect((await asCreator().post(`/creator/offers/${b.items[0].id}/accept`)).status).toBe(200);
      invalidateLinkCache();
      const after = (await asCreator().get(`/creator/offers/${b.items[0].id}`)).body.data;
      const link = `https://go.digitalsukoon.com/${await codeOf(b.id, creatorPageId)}`;
      expect(after.caption).toBe(before.caption.replace("[your tracked link]", link));
    });

    it("the creator sees the brand's site before accepting, the link and code after — never the landing link or the client", async () => {
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "awaiting_creator", creator: true, accountName: "Asha Eats", accountHandle: "ashaeats" }],
        tracking: { landingUrl: LANDING, couponCode: "DIWALI10" },
      });
      await ensureLinks(b.id);
      const itemId = b.items[0].id;
      const code = await codeOf(b.id, creatorPageId);
      const before = await asCreator().get(`/creator/offers/${itemId}`);
      expect(before.status).toBe(200);
      expect(before.body.data.tracking).toEqual({ destinationHost: "shop.brandq.test", link: null, coupon: null });
      expect(before.body.data.caption).toBe("Glow up this Diwali\n\nUse code DIWALI10 · [your tracked link]");
      expect(before.body.data.stats).toBeNull();
      const list = await asCreator().get("/creator/offers");
      expect(list.body.data.offers[0].tracking).toEqual({ destinationHost: "shop.brandq.test", link: null, coupon: null });
      for (const body of [JSON.stringify(before.body), JSON.stringify(list.body)]) {
        expect(body).not.toContain("secret-path");
        expect(body).not.toContain("Secret Client Pvt");
        expect(body).not.toContain("cara-trk");
        expect(body).not.toContain("450000");
        expect(body).not.toContain("590000");
        expect(body).not.toContain(code);
      }
      // Not accepted yet: the link doesn't open.
      expect((await visit(code)).status).toBe(404);
      // While links are off nothing promises a link: no host, no placeholder — only the code.
      // (A base that isn't a web address switches links off in any environment; creator sessions
      // need their own secrets in production, so NODE_ENV stays as it is here.)
      vi.stubEnv("TRACKED_LINK_BASE_URL", "off");
      const off = await asCreator().get(`/creator/offers/${itemId}`);
      expect(off.body.data.tracking).toEqual({ destinationHost: null, link: null, coupon: null });
      expect(off.body.data.caption).toBe("Glow up this Diwali\n\nUse code DIWALI10");
      vi.stubEnv("TRACKED_LINK_BASE_URL", "");

      expect((await asCreator().post(`/creator/offers/${itemId}/accept`)).status).toBe(200);
      invalidateLinkCache();
      const after = await asCreator().get(`/creator/offers/${itemId}`);
      const goUrl = `http://localhost:4000/v1/go/${code}`;
      expect(after.body.data.tracking).toEqual({ destinationHost: "shop.brandq.test", link: goUrl, coupon: "DIWALI10" });
      expect(after.body.data.caption).toBe(`Glow up this Diwali\n\nUse code DIWALI10 · ${goUrl}`);
      expect(JSON.stringify(after.body)).not.toContain("secret-path");
      expect((await visit(code, "203.0.113.120")).status).toBe(302);
    });

    it("staff and sales see the tracking; admin clearing an approved campaign's link needs disableLinks", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DSTAFF12/", postedAt: new Date() }], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      await prisma.campaignItemStat.create({ data: { itemId: b.items[0].id, bookingId: b.id, attempts: 2, error: "Instagram didn't return the post's numbers: boom", nextFetchAt: new Date(Date.now() + 3600_000) } });
      const staffView = await asAdmin().get(`/admin/campaigns/${b.id}`);
      expect(staffView.status).toBe(200);
      expect(staffView.body.data.tracking).toMatchObject({ destinationHost: "shop.brandq.test", couponCode: "DIWALI10" });
      expect(staffView.body.data.items[0].stats).toMatchObject({ views: null, measuredAt: null, final: false, error: "Instagram didn't return the post's numbers: boom" });
      expect(staffView.body.data.items[0].link.url).toMatch(/\/v1\/go\/[a-z2-9]{8}$/);
      const sales = await getSalesBooking(b.id);
      expect(sales.tracking).toEqual({ landingUrl: LANDING, destinationHost: "shop.brandq.test", couponCode: "DIWALI10" });

      const code = await codeOf(b.id, igAssetId);
      expect((await visit(code)).status).toBe(302);
      const refused = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("LINKS_LIVE");
      // A new landing link takes effect at once, the code is kept.
      const moved = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: "https://new.brandq.test/sale" });
      expect(moved.status).toBe(200);
      expect(moved.body.data.tracking).toMatchObject({ destinationHost: "new.brandq.test", couponCode: "DIWALI10" });
      expect(new URL((await visit(code, "203.0.113.31")).headers.location).host).toBe("new.brandq.test");
      const off = await asAdmin().put(`/admin/campaigns/${b.id}/tracking`, { landingUrl: null, disableLinks: true });
      expect(off.status).toBe(200);
      expect((await visit(code, "203.0.113.32")).status).toBe(404);
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId: b.id, actorType: "staff" } })).toBeGreaterThanOrEqual(2);
      // Clients and creators can't use the admin route.
      expect([401, 403]).toContain((await request(app).put(`/v1/admin/campaigns/${b.id}/tracking`).set("Authorization", `Bearer ${clientToken}`).send({ landingUrl: LANDING })).status);
      expect([401, 403]).toContain((await request(app).put(`/v1/admin/campaigns/${b.id}/tracking`).set("Authorization", `Bearer ${creatorToken}`).send({ landingUrl: LANDING })).status);
    });

    it("the publisher's caption carries the code and the tracked link (never the placeholder)", async () => {
      vi.stubEnv("CAMPAIGN_PUBLISH_ENABLED", "1");
      handler = (c) => {
        if (c.method === "POST" && c.path === `/${PAGE_ID}/photos`) return json({ id: "PHOTO1", post_id: `${PAGE_ID}_POST1` });
        if (c.method === "GET" && c.path === `/${PAGE_ID}_POST1`) return json({ permalink_url: "https://www.facebook.com/filmeflicks/posts/1" });
        return graphError(100, "unexpected");
      };
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "queued", accountHandle: "filmeflicks" }], tracking: { landingUrl: LANDING, couponCode: "DIWALI10" } });
      await ensureLinks(b.id);
      const code = await codeOf(b.id, fbAssetId);
      expect((await publishItem(b.items[0].id))?.kind).toBe("published");
      const caption = graphCalls(`/${PAGE_ID}/photos`)[0].body.get("caption") ?? "";
      expect(caption).toContain(`Glow up this Diwali\n\nUse code DIWALI10 · http://localhost:4000/v1/go/${code}`);
      expect(caption).not.toContain("[your tracked link]");
      // itemText without tracking is unchanged; with nothing to add it is unchanged too.
      const plain = { caption: "Hi  ", hashtags: [] };
      expect(itemText(plain, { captionOverride: null, hashtagsOverride: [] }).caption).toBe("Hi  ");
      expect(itemText(plain, { captionOverride: null, hashtagsOverride: [], platform: "instagram", format: "reel" }, { link: "https://x.test/a", coupon: null }).caption).toBe("Hi  ");
      expect(itemText(plain, { captionOverride: null, hashtagsOverride: [], platform: "instagram", format: "reel" }, { link: null, coupon: "HI10" }).caption).toBe("Hi\n\nUse code HI10");
    });
  });

  // ── The post-results job ───────────────────────────────────────────────────────────────────

  describe("post results job", () => {
    const countMeta = async () => [await prisma.metaPost.count(), await prisma.metaAsset.count(), await prisma.metaConnection.count()];
    const H = 3600_000;
    const due = (itemId: string) => prisma.campaignItemStat.update({ where: { itemId }, data: { nextFetchAt: new Date(Date.now() - 1000) } });
    const statOf = (itemId: string) => prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId } });
    const RETRY_LATER = "An unexpected error has occurred. Please retry your request later.";

    it("a Facebook 'retry later' changes nothing and isn't remembered: the Page's next read asks for views again", async () => {
      creatorPartOn();
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/777", postedAt: new Date(Date.now() - H) }],
      });
      const ref = `${CREATOR_PAGE_ID}_777`;
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 48_000, likes: 30, comments: 2, source: "creator_grant", fetchedAt: new Date(Date.now() - 7 * H), remoteRef: ref, nextFetchAt: new Date(Date.now() - 1000) } });
      handler = (c) => {
        if (c.path === `/${ref}` && (c.query.get("fields") ?? "").includes("insights")) return graphError(2, RETRY_LATER, 500);
        if (c.path === `/${ref}`) return json({ id: ref, likes: { summary: { total_count: 41 } }, comments: { summary: { total_count: 5 } } });
        return graphError(100, "unexpected");
      };
      expect((await refreshItemStats()).transient).toBe(1);
      expect(graphCalls(`/${ref}`)).toHaveLength(1);
      expect(await statOf(itemId)).toMatchObject({ views: 48_000, likes: 30, comments: 2, attempts: 0, error: null });
      // Meta answers normally again: the hiccup wasn't remembered as "this Page can't give views".
      await due(itemId);
      calls = [];
      handler = (c) => (c.path === `/${ref}`
        ? json({ id: ref, likes: { summary: { total_count: 42 } }, comments: { summary: { total_count: 5 } }, insights: { data: [{ name: "post_media_view", values: [{ value: 50_000 }] }] } })
        : graphError(100, "unexpected"));
      await refreshItemStats();
      expect(graphCalls(`/${ref}`)[0].query.get("fields")).toContain("insights");
      expect(await statOf(itemId)).toMatchObject({ views: 50_000, likes: 42 });
    });

    it("a page whose connection needs reconnecting is paused, not failed: read again once it's fixed, stopped (not final) past 21 days", async () => {
      creatorPartOn();
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/778", postedAt: new Date(Date.now() - H) }],
      });
      const ref = `${CREATOR_PAGE_ID}_778`;
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 9000, likes: 12, comments: 1, source: "creator_grant", fetchedAt: new Date(Date.now() - 7 * H), remoteRef: ref, nextFetchAt: new Date(Date.now() - 1000) } });
      const page = await prisma.creatorAsset.findUniqueOrThrow({ where: { id: creatorPageId }, select: { connectionId: true } });
      await prisma.creatorConnection.update({ where: { id: page.connectionId! }, data: { status: "NEEDS_REAUTH" } });
      handler = () => graphError(100, "unexpected");
      // Far more runs than the 6 real failures that would stop it: nothing is asked, no attempt counted.
      for (let run = 1; run <= 8; run++) {
        expect((await refreshItemStats()).paused, `run ${run}`).toBe(1);
        const st = await statOf(itemId);
        expect(st).toMatchObject({ views: 9000, attempts: 0, error: "The creator's Facebook connection needs reconnecting." });
        expect(st.nextFetchAt).not.toBeNull();
        await due(itemId);
      }
      expect(calls).toHaveLength(0);
      // Reconnected: the next read measures it.
      await prisma.creatorConnection.update({ where: { id: page.connectionId! }, data: { status: "ACTIVE" } });
      handler = (c) => (c.path === `/${ref}`
        ? json({ id: ref, likes: { summary: { total_count: 20 } }, comments: { summary: { total_count: 2 } }, insights: { data: [{ name: "post_media_view", values: [{ value: 11_000 }] }] } })
        : graphError(100, "unexpected"));
      expect((await refreshItemStats()).measured).toBe(1);
      expect(await statOf(itemId)).toMatchObject({ views: 11_000, likes: 20, attempts: 0, error: null });
      // A suspended creator just past the post's 14 days: still asked again (a fix within the grace
      // still gets the 14-day read)…
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { postedAt: new Date(Date.now() - 15 * 24 * H) } });
      await prisma.creator.update({ where: { id: creatorId }, data: { status: "suspended" } });
      await due(itemId);
      expect((await refreshItemStats()).paused).toBe(1);
      expect((await statOf(itemId)).nextFetchAt).not.toBeNull();
      // …and past 21 days: stopped, the reason kept — so its last numbers never read as final.
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { postedAt: new Date(Date.now() - 22 * 24 * H) } });
      await due(itemId);
      expect((await refreshItemStats()).paused).toBe(1);
      const st = await statOf(itemId);
      expect(st).toMatchObject({ views: 11_000, nextFetchAt: null, attempts: 0, error: "The creator's account isn't active." });
      expect(statsViewOf(st)?.final).toBe(false);
    });

    it("lost Page access (Meta 190/492) pauses the post after one call, and it is read again once fixed", async () => {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "posted_manual", permalink: "https://www.facebook.com/filmeflicks/posts/4921", postedAt: new Date(Date.now() - H) }] });
      const itemId = b.items[0].id;
      const ref = `${PAGE_ID}_4921`;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 700, likes: 7, comments: 1, source: "staff_graph", fetchedAt: new Date(Date.now() - 7 * H), remoteRef: ref, nextFetchAt: new Date(Date.now() - 1000) } });
      handler = () => json({ error: { code: 190, error_subcode: 492, message: "The user must be an administrator, editor, or moderator of the page in order to impersonate it." } }, 400);
      for (let run = 1; run <= 7; run++) {
        expect((await refreshItemStats()).paused, `run ${run}`).toBe(1);
        const st = await statOf(itemId);
        expect(st).toMatchObject({ views: 700, attempts: 0 });
        expect(st.error).toContain("two-factor");
        expect(st.nextFetchAt).not.toBeNull();
        await due(itemId);
      }
      // One call per read: no poorer field set is tried for a token that can't read the Page at all.
      expect(graphCalls(`/${ref}`)).toHaveLength(7);
      handler = (c) => (c.path === `/${ref}`
        ? json({ id: ref, likes: { summary: { total_count: 9 } }, comments: { summary: { total_count: 2 } }, insights: { data: [{ name: "post_media_view", values: [{ value: 900 }] }] } })
        : graphError(100, "unexpected"));
      expect((await refreshItemStats()).measured).toBe(1);
      expect(await statOf(itemId)).toMatchObject({ views: 900, attempts: 0, error: null });
    });

    it("a YouTube key refusal counts against no post: they are read again once the key works", async () => {
      vi.stubEnv("YOUTUBE_API_KEY", "yt-key-test");
      const ch = await prisma.socialAccount.findFirst({ where: { platform: { slug: "youtube" } } });
      const b = await makeBooking({ format: "post", items: [{ targetType: "social_account", targetId: ch?.id ?? "00000000-0000-0000-0000-0000000000bb", platform: "youtube", status: "posted_manual", permalink: "https://youtu.be/abcdefghijk", postedAt: new Date(Date.now() - H) }] });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, nextFetchAt: new Date(Date.now() - 1000) } });
      handler = (c) => (c.host.includes("googleapis.com") ? json({ error: { code: 403, message: "Requests from this server are blocked.", errors: [{ reason: "ipRefererBlocked" }] } }, 403) : graphError(100, "unexpected"));
      for (let run = 1; run <= 7; run++) {
        expect((await refreshItemStats()).skipped, `run ${run}`).toBe(1);
        const st = await statOf(itemId);
        expect(st).toMatchObject({ attempts: 0, error: null });
        expect(st.nextFetchAt).not.toBeNull();
        await due(itemId);
      }
      handler = (c) => (c.host.includes("googleapis.com")
        ? json({ items: [{ id: "abcdefghijk", statistics: { viewCount: "5000", likeCount: "70", commentCount: "4" }, snippet: { channelId: null } }] })
        : graphError(100, "unexpected"));
      expect((await refreshItemStats()).measured).toBe(1);
      expect(await statOf(itemId)).toMatchObject({ views: 5000, likes: 70, attempts: 0, error: null });
    });

    it("a link corrected while the job is reading the old one wins: the old post's id and numbers are not written over it", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DOLDAA/", postedAt: new Date(Date.now() - H) }] });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, nextFetchAt: new Date(Date.now() - 1000) } });
      await prisma.metaPost.create({ data: { assetId: igAssetId, metaPostId: "MEDIA_OLD", matchId: "DOLDAA", permalink: "https://www.instagram.com/p/DOLDAA/", metricsStatus: "pending" } });
      handler = async (c) => {
        if (c.path === "/MEDIA_OLD") {
          // The link is corrected while the old post's numbers are on their way back.
          await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { permalink: "https://www.instagram.com/p/DNEWBB/" } });
          await restartItemStats(itemId);
          return json({ id: "MEDIA_OLD", like_count: 5, comments_count: 1, insights: { data: [{ name: "views", values: [{ value: 400 }] }] } });
        }
        return graphError(100, "unexpected");
      };
      await refreshItemStats();
      const st = await statOf(itemId);
      expect(st).toMatchObject({ remoteRef: null, views: null, likes: null, fetchedAt: null });
      expect(st.relinkedAt).not.toBeNull();
    });

    it("after a link is corrected the new post is looked for around the correction, not the first link's time", async () => {
      creatorPartOn();
      const igCreatorPage = await prisma.creatorAsset.create({
        data: {
          creatorId, connectionId: (await prisma.creatorAsset.findUniqueOrThrow({ where: { id: creatorPageId } })).connectionId, kind: "instagram_account", metaId: "17841400000000999", name: "Asha IG", username: "asha.ig",
          canPublish: true, enabled: true,
        },
      });
      const posted = new Date(Date.now() - 5 * 24 * H);
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: igCreatorPage.id, platform: "instagram", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.instagram.com/p/DFIRST1/", postedAt: posted }],
      });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, nextFetchAt: new Date(Date.now() - 1000) } });
      const fixed = await asCreator().post(`/creator/offers/${itemId}/posted`, { url: "https://www.instagram.com/p/DSECOND2/" });
      expect(fixed.status).toBe(200);
      handler = (c) => (c.path === "/17841400000000999/media"
        ? json({ data: [{ id: "MEDIA_SECOND", shortcode: "DSECOND2", timestamp: new Date().toISOString() }] })
        : c.path === "/MEDIA_SECOND"
          ? json({ id: "MEDIA_SECOND", like_count: 11, comments_count: 2, insights: { data: [{ name: "views", values: [{ value: 1300 }] }] } })
          : graphError(100, "unexpected"));
      await refreshItemStats();
      const find = graphCalls("/17841400000000999/media")[0];
      expect(find).toBeTruthy();
      // The search window ends around now (the correction), not an hour after the first link's time.
      expect(Number(find.query.get("until")) * 1000).toBeGreaterThan(Date.now() - 2 * H);
      expect(await statOf(itemId)).toMatchObject({ remoteRef: "MEDIA_SECOND", views: 1300 });
    });

    it("staff recording another link for an auto-published post forget the old post's id", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "published", permalink: "https://www.instagram.com/p/DAUTO1/", postedAt: new Date(Date.now() - H) }] });
      const itemId = b.items[0].id;
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { remotePostId: "MEDIA_AUTO" } });
      const edited = await asAdmin().post(`/admin/campaigns/${b.id}/items/${itemId}/posted`, { url: "https://www.instagram.com/p/DHAND2/" });
      expect(edited.status).toBe(200);
      expect(await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ status: "published", permalink: "https://www.instagram.com/p/DHAND2/", remotePostId: null });
      // The same link again keeps it.
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { remotePostId: "MEDIA_HAND" } });
      expect((await asAdmin().post(`/admin/campaigns/${b.id}/items/${itemId}/posted`, { url: "https://www.instagram.com/p/DHAND2/" })).status).toBe(200);
      expect((await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: itemId } })).remotePostId).toBe("MEDIA_HAND");
    });

    it("staff pasting the first link of an auto-published post keep its platform id and its numbers", async () => {
      const b = await makeBooking({ items: [{ targetId: fbAssetId, platform: "facebook", status: "published", postedAt: new Date(Date.now() - 4 * 24 * H) }] });
      const itemId = b.items[0].id;
      const ref = `${PAGE_ID}_4242`;
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { remotePostId: ref, lastError: "Published — the link could not be read yet. Paste it from the profile." } });
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 9000, likes: 50, comments: 4, source: "staff_graph", fetchedAt: new Date(Date.now() - H), remoteRef: ref, nextFetchAt: new Date(Date.now() + H) } });
      const r = await asAdmin().post(`/admin/campaigns/${b.id}/items/${itemId}/posted`, { url: "https://www.facebook.com/share/p/1AbCdEf/" });
      expect(r.status).toBe(200);
      expect(await prisma.campaignBookingItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ permalink: "https://www.facebook.com/share/p/1AbCdEf/", remotePostId: ref });
      expect(await statOf(itemId)).toMatchObject({ views: 9000, remoteRef: ref, relinkedAt: null });
    });

    it("the same post pasted again (Instagram's new ?igsh= on every copy) is not a correction: its numbers stay", async () => {
      const igCreatorPage = await prisma.creatorAsset.create({
        data: {
          creatorId, connectionId: (await prisma.creatorAsset.findUniqueOrThrow({ where: { id: creatorPageId } })).connectionId, kind: "instagram_account", metaId: "17841400000000998", name: "Asha IG", username: "asha.ig2",
          canPublish: true, enabled: true,
        },
      });
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: igCreatorPage.id, platform: "instagram", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.instagram.com/reel/DSAME1/?igsh=AAA", postedAt: new Date(Date.now() - 5 * 24 * H) }],
      });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 61_000, likes: 10, comments: 1, source: "creator_grant", fetchedAt: new Date(Date.now() - H), remoteRef: "MEDIA_SAME", nextFetchAt: new Date(Date.now() + H) } });
      const r = await asCreator().post(`/creator/offers/${itemId}/posted`, { url: "https://www.instagram.com/reel/DSAME1/?igsh=BBB" });
      expect(r.status).toBe(200);
      expect(await statOf(itemId)).toMatchObject({ views: 61_000, remoteRef: "MEDIA_SAME", relinkedAt: null });
      expect(await prisma.campaignBookingEvent.count({ where: { bookingId: b.id, note: { contains: "corrected" } } })).toBe(0);
      // Staff "Edit link" with the same post: the same — nothing is wiped.
      const ours = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/reel/DOURS9/?igsh=AAA", postedAt: new Date(Date.now() - 5 * 24 * H) }] });
      await prisma.campaignItemStat.create({ data: { itemId: ours.items[0].id, bookingId: ours.id, views: 7000, fetchedAt: new Date(Date.now() - H), remoteRef: "MEDIA_OURS9", nextFetchAt: new Date(Date.now() + H) } });
      expect((await asAdmin().post(`/admin/campaigns/${ours.id}/items/${ours.items[0].id}/posted`, { url: "https://www.instagram.com/reel/DOURS9/" })).status).toBe(200);
      expect(await statOf(ours.items[0].id)).toMatchObject({ views: 7000, remoteRef: "MEDIA_OURS9", relinkedAt: null });
    });

    it("a correction back to the post made when the first link was recorded is found around that time", async () => {
      creatorPartOn();
      const igCreatorPage = await prisma.creatorAsset.create({
        data: {
          creatorId, connectionId: (await prisma.creatorAsset.findUniqueOrThrow({ where: { id: creatorPageId } })).connectionId, kind: "instagram_account", metaId: "17841400000000997", name: "Asha IG", username: "asha.ig3",
          canPublish: true, enabled: true,
        },
      });
      const posted = new Date(Date.now() - 6 * 24 * H);
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: igCreatorPage.id, platform: "instagram", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.instagram.com/p/DWRONG1/", postedAt: posted }],
      });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, nextFetchAt: new Date(Date.now() - 1000) } });
      // The first link was a wrong paste; the right post went up back then.
      expect((await asCreator().post(`/creator/offers/${itemId}/posted`, { url: "https://www.instagram.com/p/DRIGHT2/" })).status).toBe(200);
      handler = (c) => {
        if (c.path === "/17841400000000997/media") {
          const until = Number(c.query.get("until")) * 1000;
          const since = Number(c.query.get("since")) * 1000;
          return json({ data: since <= posted.getTime() && posted.getTime() <= until ? [{ id: "MEDIA_RIGHT", shortcode: "DRIGHT2", timestamp: posted.toISOString() }] : [] });
        }
        if (c.path === "/MEDIA_RIGHT") return json({ id: "MEDIA_RIGHT", like_count: 9, comments_count: 1, insights: { data: [{ name: "views", values: [{ value: 2100 }] }] } });
        return graphError(100, "unexpected");
      };
      await refreshItemStats();
      // Around the correction first (nothing), then around when the post went live (found).
      expect(graphCalls("/17841400000000997/media")).toHaveLength(2);
      expect(await statOf(itemId)).toMatchObject({ remoteRef: "MEDIA_RIGHT", views: 2100 });
    });

    it("a final read that didn't ask for views doesn't finish the row: the older views never read as final", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DFINAL1/", postedAt: new Date(Date.now() - 14 * 24 * H - 2 * H) }] });
      const itemId = b.items[0].id;
      const viewsAt = new Date(Date.now() - 26 * H);
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 3000, likes: 40, comments: 2, source: "staff_graph", fetchedAt: viewsAt, remoteRef: "MEDIA_FINAL", nextFetchAt: new Date(Date.now() - 1000) } });
      // Views refused for this media (a permission answer steps down at once); likes and comments read.
      handler = (c) => {
        if (c.path === "/MEDIA_FINAL" && (c.query.get("fields") ?? "").includes("insights")) return graphError(10, "Application does not have permission for this action");
        if (c.path === "/MEDIA_FINAL") return json({ id: "MEDIA_FINAL", like_count: 45, comments_count: 3 });
        return graphError(100, "unexpected");
      };
      expect((await refreshItemStats()).measured).toBe(1);
      let st = await statOf(itemId);
      expect(st).toMatchObject({ views: 3000, likes: 45, comments: 3, attempts: 0, error: null });
      expect(st.fetchedAt?.getTime()).toBe(viewsAt.getTime()); // the time of the views shown
      expect(st.nextFetchAt).not.toBeNull(); // asked again, not final
      expect(statsViewOf(st)?.final).toBe(false);
      // A full read later finishes it.
      await due(itemId);
      handler = (c) => (c.path === "/MEDIA_FINAL" ? json({ id: "MEDIA_FINAL", like_count: 46, comments_count: 3, insights: { data: [{ name: "views", values: [{ value: 3400 }] }] } }) : graphError(100, "unexpected"));
      await refreshItemStats();
      st = await statOf(itemId);
      expect(st).toMatchObject({ views: 3400, likes: 46, nextFetchAt: null });
      expect(statsViewOf(st)?.final).toBe(true);
    });

    it("past 21 days a post whose views can't be read again stops with a note: the older views never read as final", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DOLD21/", postedAt: new Date(Date.now() - 22 * 24 * H) }] });
      const itemId = b.items[0].id;
      const viewsAt = new Date(Date.now() - 20 * 24 * H);
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 12_000, likes: 40, comments: 2, source: "staff_graph", fetchedAt: viewsAt, remoteRef: "MEDIA_OLD21", nextFetchAt: new Date(Date.now() - 1000) } });
      handler = (c) => {
        if (c.path === "/MEDIA_OLD21" && (c.query.get("fields") ?? "").includes("insights")) return graphError(10, "Application does not have permission for this action");
        if (c.path === "/MEDIA_OLD21") return json({ id: "MEDIA_OLD21", like_count: 45, comments_count: 3 });
        return graphError(100, "unexpected");
      };
      await refreshItemStats();
      const st = await statOf(itemId);
      expect(st).toMatchObject({ views: 12_000, likes: 45, nextFetchAt: null, error: KEPT_VIEWS_NOTE });
      expect(st.fetchedAt?.getTime()).toBe(viewsAt.getTime());
      expect(statsViewOf(st)?.final).toBe(false);
    });

    it("the brand's numbers say which source they came from: a number filled from the posts sync is never 'final'", () => {
      const day1 = new Date("2026-12-01T10:00:00Z");
      const day14 = new Date("2026-12-14T10:00:00Z");
      const ok = "ok";
      // The job's final read had no views: the sync's day-1 views are shown with their own time.
      expect(mergedMetrics({ views: null, likes: 120, comments: 10, measuredAt: day14, final: true }, { views: 8000, likes: 90, comments: 9, metricsFetchedAt: day1, metricsStatus: ok }))
        .toEqual({ views: 8000, likes: 120, comments: 10, measuredAt: day1, final: false });
      // The sync read views later than the job (not final yet): its views, its time; the job's likes.
      expect(mergedMetrics({ views: 5000, likes: 80, comments: 5, measuredAt: day1, final: false }, { views: 7000, likes: 60, comments: 4, metricsFetchedAt: day14, metricsStatus: ok }))
        .toEqual({ views: 7000, likes: 80, comments: 5, measuredAt: day14, final: false });
      // …but not when the sync's later re-read failed: its time is stamped, its views are older.
      expect(mergedMetrics({ views: 250_000, likes: 80, comments: 5, measuredAt: day1, final: false }, { views: 12_000, likes: 60, comments: 4, metricsFetchedAt: day14, metricsStatus: "error" }))
        .toEqual({ views: 250_000, likes: 80, comments: 5, measuredAt: day1, final: false });
      // The job's final figure wins, even over a newer sync.
      expect(mergedMetrics({ views: 5000, likes: 80, comments: 5, measuredAt: day1, final: true }, { views: 7000, likes: 60, comments: 4, metricsFetchedAt: day14, metricsStatus: ok }))
        .toEqual({ views: 5000, likes: 80, comments: 5, measuredAt: day1, final: true });
      // Likes the job couldn't read come from the sync — and then it isn't final.
      expect(mergedMetrics({ views: 5000, likes: null, comments: 5, measuredAt: day14, final: true }, { views: 4000, likes: 60, comments: 4, metricsFetchedAt: day1, metricsStatus: ok }))
        .toEqual({ views: 5000, likes: 60, comments: 5, measuredAt: day14, final: false });
      expect(mergedMetrics(null, { views: 1, likes: 2, comments: 3, metricsFetchedAt: day1, metricsStatus: ok })).toEqual({ views: 1, likes: 2, comments: 3, measuredAt: day1, final: false });
      expect(mergedMetrics(null, null)).toBeNull();
    });

    it("an Instagram 'retry later' keeps every number; only the third in a row reads without views, and the views stay", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DKEEP1/", postedAt: new Date(Date.now() - H) }] });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 1200, likes: 50, comments: 3, source: "staff_graph", fetchedAt: new Date(Date.now() - 7 * H), remoteRef: "MEDIAK", nextFetchAt: new Date(Date.now() - 1000) } });
      handler = (c) => {
        if (c.path === "/MEDIAK" && (c.query.get("fields") ?? "").includes("insights")) return graphError(2, RETRY_LATER, 500);
        if (c.path === "/MEDIAK") return json({ id: "MEDIAK", like_count: 60, comments_count: 4 });
        return graphError(100, "unexpected");
      };
      for (let run = 1; run <= 2; run++) {
        expect((await refreshItemStats()).transient, `run ${run}`).toBe(1);
        expect(await statOf(itemId)).toMatchObject({ views: 1200, likes: 50, comments: 3, attempts: 0, error: null });
        await due(itemId);
      }
      await refreshItemStats();
      expect(await statOf(itemId)).toMatchObject({ views: 1200, likes: 60, comments: 4, attempts: 0, error: null });
      // Meta down for every field set: nothing is stamped and no attempt is counted.
      await due(itemId);
      handler = () => graphError(2, RETRY_LATER, 500);
      expect((await refreshItemStats()).transient).toBe(1);
      expect(await statOf(itemId)).toMatchObject({ views: 1200, likes: 60, attempts: 0, error: null });
    });

    it("our own Facebook reel is read by its post id from our synced posts; a number the job lacks falls back to the synced one", async () => {
      const b = await makeBooking({ format: "reel", items: [{ targetId: fbAssetId, platform: "facebook", status: "published", permalink: "https://www.facebook.com/reel/999000", postedAt: new Date(Date.now() - 2 * H) }] });
      const itemId = b.items[0].id;
      await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { remotePostId: "999000" } });
      await prisma.metaPost.create({ data: { assetId: fbAssetId, metaPostId: `${PAGE_ID}_555`, matchId: "999000", permalink: "https://www.facebook.com/reel/999000", views: 8000, likes: 100, comments: 9, metricsStatus: "ok", metricsFetchedAt: new Date() } });
      handler = (c) => (c.path === `/${PAGE_ID}_555`
        ? json({ id: `${PAGE_ID}_555`, likes: { summary: { total_count: 120 } }, comments: { summary: { total_count: 10 } }, insights: { data: [{ name: "post_media_view", values: [{ value: 8100 }] }] } })
        : graphError(100, "unexpected"));
      await refreshItemStats();
      expect(await statOf(itemId)).toMatchObject({ remoteRef: `${PAGE_ID}_555`, views: 8100, likes: 120, comments: 10 });
      // A job read without views (a video read, a Page that can't give them) never hides the synced views.
      await prisma.campaignItemStat.update({ where: { itemId }, data: { views: null } });
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0].metrics).toMatchObject({ views: 8000, likes: 120, comments: 10 });
    });

    it("the brand's results never take numbers from a synced post on another page", async () => {
      // One of our network reels, synced with big numbers.
      await prisma.metaPost.create({ data: { assetId: igAssetId, metaPostId: "MEDIA_NET1", matchId: "DNET1", permalink: "https://www.instagram.com/reel/DNET1/", views: 5_000_000, likes: 90_000, comments: 900, metricsStatus: "ok", metricsFetchedAt: new Date() } });
      // A creator records that reel's link as their own post (the job never finds it on their page).
      const c = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "instagram", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.instagram.com/reel/DNET1/", postedAt: new Date(Date.now() - H) }],
      });
      expect((await asClient().get(`/client/campaigns/${c.id}/results`)).body.data.items[0].metrics).toBeNull();
      // A post of ours booked on another of our pages: not that page's numbers either.
      const other = await makeBooking({ items: [{ targetId: fbAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/reel/DNET1/", postedAt: new Date(Date.now() - H) }] });
      expect((await asClient().get(`/client/campaigns/${other.id}/results`)).body.data.items[0].metrics).toBeNull();
      // The page's own booking still gets them.
      const own = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/reel/DNET1/?igsh=abc", postedAt: new Date(Date.now() - H) }] });
      expect((await asClient().get(`/client/campaigns/${own.id}/results`)).body.data.items[0].metrics).toMatchObject({ views: 5_000_000 });
    });

    it("a creator or YouTube post the job will never read says stats aren't available (too old for the job, or the job switched off)", async () => {
      creatorPartOn();
      const old = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/4242", postedAt: new Date(Date.now() - 45 * 24 * H) }],
      });
      handler = () => graphError(100, "unexpected");
      await refreshItemStats();
      expect(await prisma.campaignItemStat.count({ where: { bookingId: old.id } })).toBe(0);
      let r = await asClient().get(`/client/campaigns/${old.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: false, metrics: null });
      // A recent post while the post-results job is switched off.
      const fresh = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/4343", postedAt: new Date(Date.now() - H) }],
      });
      vi.stubEnv("ITEM_STATS_ENABLED", "0");
      r = await asClient().get(`/client/campaigns/${fresh.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: false, metrics: null });
      // Switched on again, the same post is being collected.
      vi.stubEnv("ITEM_STATS_ENABLED", "1");
      r = await asClient().get(`/client/campaigns/${fresh.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: true, metrics: null });
    });

    it("correcting a post's link starts its numbers again from the new link", async () => {
      creatorPartOn();
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/1001", postedAt: new Date(Date.now() - H) }],
      });
      const itemId = b.items[0].id;
      await prisma.campaignItemStat.create({ data: { itemId, bookingId: b.id, views: 9, likes: 1, comments: 0, source: "creator_grant", fetchedAt: new Date(), remoteRef: `${CREATOR_PAGE_ID}_1001`, resolveAttempts: 3, attempts: 2, error: "old", nextFetchAt: null } });
      const fixed = await asCreator().post(`/creator/offers/${itemId}/posted`, { url: "https://www.facebook.com/ashaeats/posts/1002" });
      expect(fixed.status).toBe(200);
      const row = await statOf(itemId);
      expect(row).toMatchObject({ remoteRef: null, resolvedAt: null, resolveAttempts: 0, attempts: 0, error: null, views: null, likes: null, comments: null, fetchedAt: null, source: null });
      expect(row.nextFetchAt!.getTime()).toBeLessThanOrEqual(Date.now());
      // Staff editing a live post's link does the same.
      await prisma.campaignItemStat.update({ where: { itemId }, data: { remoteRef: `${CREATOR_PAGE_ID}_1002`, views: 5, fetchedAt: new Date(), nextFetchAt: null } });
      const ours = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DWRONG1/", postedAt: new Date(Date.now() - H) }] });
      await prisma.campaignItemStat.create({ data: { itemId: ours.items[0].id, bookingId: ours.id, views: 3, remoteRef: "MEDIAWRONG", fetchedAt: new Date(), nextFetchAt: null } });
      const edit = await asAdmin().post(`/admin/campaigns/${ours.id}/items/${ours.items[0].id}/posted`, { url: "https://www.instagram.com/p/DRIGHT1/" });
      expect(edit.status).toBe(200);
      expect(await statOf(ours.items[0].id)).toMatchObject({ remoteRef: null, views: null, fetchedAt: null });
    });

    it("a creator's YouTube numbers are stored only for a video on the booked channel", async () => {
      vi.stubEnv("YOUTUBE_API_KEY", "yt-test-key");
      const UC = "UCbookedChannel0000000001";
      const yt = await prisma.creatorAsset.create({ data: { creatorId, kind: "youtube_channel", source: "link", metaId: UC, name: "Asha Cooks", verifiedAt: new Date(), enabled: true } });
      const b = await makeBooking({
        reviewed: false,
        format: "reel",
        items: [
          { targetType: "creator_asset", targetId: yt.id, platform: "youtube", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.youtube.com/shorts/aaaaaaaaaa1", postedAt: new Date(Date.now() - H) },
        ],
      });
      handler = (c) => (c.host === "www.googleapis.com" && c.path === "/youtube/v3/videos"
        ? json({ items: [{ id: "aaaaaaaaaa1", snippet: { channelId: "UCsomeoneElse000000000001" }, statistics: { viewCount: "40000000", likeCount: "900000" } }] })
        : graphError(100, "unexpected"));
      await refreshItemStats();
      expect(calls.find((c) => c.host === "www.googleapis.com")!.query.get("part")).toContain("snippet");
      let row = await statOf(b.items[0].id);
      expect(row).toMatchObject({ views: null, likes: null, fetchedAt: null });
      expect(row.error).toMatch(/booked channel|check the link/i);
      // The same video on the booked channel is measured.
      await due(b.items[0].id);
      handler = (c) => (c.host === "www.googleapis.com" && c.path === "/youtube/v3/videos"
        ? json({ items: [{ id: "aaaaaaaaaa1", snippet: { channelId: UC }, statistics: { viewCount: "5000", likeCount: "90" } }] })
        : graphError(100, "unexpected"));
      await refreshItemStats();
      row = await statOf(b.items[0].id);
      expect(row).toMatchObject({ views: 5000, likes: 90, source: "youtube_api" });
    });

    it("finds an Instagram post by its shortcode once, reads it by id, and schedules the next read", async () => {
      const postedAt = new Date(Date.now() - 3600_000);
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", format: "reel", status: "posted_manual", permalink: "https://www.instagram.com/reel/DXYZ123abc/?igsh=abc", postedAt }] });
      handler = (c) => {
        if (c.path === `/${IG_ID}/media`) return json({ data: [{ id: "MEDIA0", shortcode: "DOTHER0" }, { id: "MEDIA1", shortcode: "DXYZ123abc" }] });
        if (c.path === "/MEDIA1") return json({ id: "MEDIA1", like_count: 50, comments_count: 3, insights: { data: [{ name: "views", values: [{ value: 1200 }] }] } });
        return graphError(100, "unexpected");
      };
      const before = await countMeta();
      const t0 = Date.now();
      const out = await refreshItemStats();
      expect(out).toMatchObject({ seeded: 1, due: 1, measured: 1, failed: 0 });
      const find = graphCalls(`/${IG_ID}/media`)[0];
      expect(Number(find.query.get("since"))).toBe(Math.floor((postedAt.getTime() - 3 * 24 * 3600_000) / 1000));
      expect(Number(find.query.get("until"))).toBe(Math.floor((postedAt.getTime() + 3600_000) / 1000));
      expect(find.query.get("access_token")).toBe("STAFF_USER_TOKEN");
      expect(graphCalls("/MEDIA1")[0].query.get("fields")).toBe("like_count,comments_count,insights.metric(views)");
      const row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ views: 1200, likes: 50, comments: 3, source: "staff_graph", remoteRef: "MEDIA1", attempts: 0, error: null });
      expect(row.fetchedAt).not.toBeNull();
      // Posted an hour ago: read again in 6 hours.
      expect(row.nextFetchAt!.getTime()).toBeGreaterThanOrEqual(t0 + 6 * 3600_000 - 1000);
      expect(row.nextFetchAt!.getTime()).toBeLessThanOrEqual(Date.now() + 6 * 3600_000 + 1000);
      // Due again: read by id, no search.
      await prisma.campaignItemStat.update({ where: { itemId: b.items[0].id }, data: { nextFetchAt: new Date(Date.now() - 1000) } });
      calls = [];
      await refreshItemStats();
      expect(graphCalls(`/${IG_ID}/media`)).toHaveLength(0);
      expect(graphCalls("/MEDIA1")).toHaveLength(1);
      expect(await countMeta()).toEqual(before);
      // The brand's results use the job's numbers.
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0].metrics).toMatchObject({ views: 1200, likes: 50, comments: 3, final: false });
    });

    it("an old post's numbers are final after one read; a number Meta doesn't give stays null, never 0", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DOLD99/", postedAt: new Date(Date.now() - 20 * 24 * 3600_000) }] });
      await prisma.campaignItemStat.create({ data: { itemId: b.items[0].id, bookingId: b.id, nextFetchAt: new Date(Date.now() - 1000), remoteRef: "MEDIA9" } });
      handler = (c) => {
        // Views refused for this media: once more without them.
        if (c.path === "/MEDIA9" && (c.query.get("fields") ?? "").includes("insights")) return graphError(100, "(#100) Tried accessing nonexisting field (insights)");
        if (c.path === "/MEDIA9") return json({ id: "MEDIA9", like_count: 7 });
        return graphError(100, "unexpected");
      };
      await refreshItemStats();
      const row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ views: null, likes: 7, comments: null, attempts: 0, nextFetchAt: null });
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0].metrics).toMatchObject({ views: null, likes: 7, comments: null, final: true });
    });

    it("finds a creator's Facebook post from a pfbid link among the Page's own posts, with the creator's token", async () => {
      creatorPartOn();
      const postedAt = new Date(Date.now() - 2 * 3600_000);
      const permalink = "https://www.facebook.com/ashaeats/posts/pfbid02AbCdEfGh";
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink, postedAt }],
      });
      handler = (c) => {
        if (c.path === `/${CREATOR_PAGE_ID}/published_posts`) {
          return json({ data: [
            { id: `${CREATOR_PAGE_ID}_778`, permalink_url: "https://www.facebook.com/ashaeats/posts/pfbid02Other" },
            { id: `${CREATOR_PAGE_ID}_777`, permalink_url: "https://m.facebook.com/ashaeats/posts/pfbid02AbCdEfGh/" },
          ] });
        }
        if (c.path === `/${CREATOR_PAGE_ID}_777`) {
          return json({ id: `${CREATOR_PAGE_ID}_777`, likes: { summary: { total_count: 40 } }, comments: { summary: { total_count: 4 } }, insights: { data: [{ name: "post_media_view", values: [{ value: 900 }] }] } });
        }
        return graphError(100, "unexpected");
      };
      expect(itemStatsCovers({ targetType: "creator_asset", platform: "facebook" })).toBe(true);
      const out = await refreshItemStats();
      expect(out.measured).toBe(1);
      expect(graphCalls(`/${CREATOR_PAGE_ID}/published_posts`)[0].query.get("access_token")).toBe("CREATOR_PAGE_TOKEN");
      expect(graphCalls(`/${CREATOR_PAGE_ID}_777`)[0].query.get("access_token")).toBe("CREATOR_PAGE_TOKEN");
      const row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ views: 900, likes: 40, comments: 4, source: "creator_grant", remoteRef: `${CREATOR_PAGE_ID}_777` });
      // The creator sees the numbers on the offer; the brand on the results.
      const offer = await asCreator().get(`/creator/offers/${b.items[0].id}`);
      expect(offer.body.data.stats).toMatchObject({ views: 900, likes: 40, comments: 4 });
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: true, metrics: { views: 900 } });
      // Ids in links are read without any search.
      expect(facebookIdsFromUrl("https://www.facebook.com/reel/1234567890")).toEqual({ video: "1234567890" });
      expect(facebookIdsFromUrl("https://www.facebook.com/permalink.php?story_fbid=555&id=1")).toEqual({ post: "555" });
      expect(facebookIdsFromUrl("https://www.facebook.com/photo.php?fbid=666")).toEqual({ post: "666" });
      expect(facebookIdsFromUrl("https://www.facebook.com/ashaeats/posts/9876543210")).toEqual({ post: "9876543210" });
      expect(facebookIdsFromUrl("https://evil.test/reel/1")).toBeNull();
    });

    it("without the creator part a creator's post waits (no call, no attempt) and its results say stats aren't available", async () => {
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/1111", postedAt: new Date() }],
      });
      const out = await refreshItemStats();
      expect(out.seeded).toBe(0);
      expect(calls).toHaveLength(0);
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: false, metrics: null });
    });

    it("no unique match → 'couldn't find', tried at most 3 times", async () => {
      creatorPartOn();
      const b = await makeBooking({
        reviewed: false,
        items: [{ targetType: "creator_asset", targetId: creatorPageId, platform: "facebook", status: "posted_manual", creator: true, accepted: true, permalink: "https://www.facebook.com/ashaeats/posts/pfbid0Missing", postedAt: new Date(Date.now() - 3600_000) }],
      });
      handler = (c) => (c.path === `/${CREATOR_PAGE_ID}/published_posts` ? json({ data: [{ id: `${CREATOR_PAGE_ID}_1`, permalink_url: "https://www.facebook.com/ashaeats/posts/pfbid0Else" }] }) : graphError(100, "unexpected"));
      await refreshItemStats();
      let row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ error: COULDNT_FIND, resolveAttempts: 1, attempts: 0, fetchedAt: null, remoteRef: null });
      expect(row.nextFetchAt!.getTime()).toBeGreaterThan(Date.now() + 5 * 3600_000);
      await prisma.campaignItemStat.update({ where: { itemId: b.items[0].id }, data: { resolveAttempts: 2, nextFetchAt: new Date(Date.now() - 1000) } });
      await refreshItemStats();
      row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ resolveAttempts: 3, nextFetchAt: null });
      // The job gave up without a number: the brand is told stats aren't available.
      const r = await asClient().get(`/client/campaigns/${b.id}/results`);
      expect(r.body.data.items[0]).toMatchObject({ metricsAvailable: false, metrics: null });
    });

    it("a throttle never counts against a post; 6 real failures in a row stop the job", async () => {
      const b = await makeBooking({ items: [{ targetId: igAssetId, platform: "instagram", status: "posted_manual", permalink: "https://www.instagram.com/p/DTHR01/", postedAt: new Date(Date.now() - 3600_000) }] });
      handler = () => json({ error: { code: 4, message: "Application request limit reached" } }, 400);
      const t0 = Date.now();
      const out = await refreshItemStats();
      expect(out.transient).toBe(1);
      let row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row).toMatchObject({ attempts: 0, resolveAttempts: 0, error: null, fetchedAt: null });
      expect(row.nextFetchAt!.getTime()).toBeGreaterThanOrEqual(t0 + 30 * 60_000 - 1000);

      // The app-wide pause holds every other call back (nothing is asked while it lasts).
      await prisma.campaignItemStat.update({ where: { itemId: b.items[0].id }, data: { nextFetchAt: new Date(Date.now() - 1000) } });
      calls = [];
      expect((await refreshItemStats()).skipped).toBe(1);
      expect(calls).toHaveLength(0);

      __resetGraphGovernorForTesting();
      await prisma.campaignItemStat.update({ where: { itemId: b.items[0].id }, data: { attempts: 5, remoteRef: "MEDIAX", nextFetchAt: new Date(Date.now() - 1000) } });
      handler = () => graphError(100, "(#100) Object with ID 'MEDIAX' does not exist");
      await refreshItemStats();
      row = await prisma.campaignItemStat.findUniqueOrThrow({ where: { itemId: b.items[0].id } });
      expect(row.attempts).toBe(6);
      expect(row.nextFetchAt).toBeNull();
      expect(row.error).toContain("does not exist");
      expect(row.fetchedAt).toBeNull();
      expect(row.views).toBeNull();
    });

    it("YouTube: one batched call for every due video, null when a count is hidden; a spent quota stops the rest", async () => {
      vi.stubEnv("YOUTUBE_API_KEY", "yt-test-key");
      const b = await makeBooking({
        format: "reel",
        items: [
          { targetType: "social_account", targetId: "00000000-0000-0000-0000-0000000000b1", platform: "youtube", status: "posted_manual", permalink: "https://www.youtube.com/shorts/aaaaaaaaaa1", postedAt: new Date(Date.now() - 3600_000) },
          { targetType: "social_account", targetId: "00000000-0000-0000-0000-0000000000b2", platform: "youtube", status: "posted_manual", permalink: "https://youtu.be/bbbbbbbbbb2", postedAt: new Date(Date.now() - 3600_000) },
        ],
      });
      handler = (c) => {
        if (c.host === "www.googleapis.com" && c.path === "/youtube/v3/videos") {
          return json({ items: [
            { id: "aaaaaaaaaa1", statistics: { viewCount: "1000", likeCount: "10", commentCount: "2" } },
            { id: "bbbbbbbbbb2", statistics: { viewCount: "50" } },
          ] });
        }
        return graphError(100, "unexpected");
      };
      const out = await refreshItemStats();
      expect(out.measured).toBe(2);
      const yt = calls.filter((c) => c.host === "www.googleapis.com");
      expect(yt).toHaveLength(1);
      expect(yt[0].query.get("id")).toBe("aaaaaaaaaa1,bbbbbbbbbb2");
      expect(yt[0].query.get("key")).toBe("yt-test-key");
      const rows = await prisma.campaignItemStat.findMany({ where: { bookingId: b.id }, orderBy: { remoteRef: "asc" } });
      expect(rows.map((r) => [r.remoteRef, r.views, r.likes, r.comments, r.source])).toEqual([
        ["aaaaaaaaaa1", 1000, 10, 2, "youtube_api"],
        ["bbbbbbbbbb2", 50, null, null, "youtube_api"],
      ]);

      // Quota spent (Google sometimes says so with HTTP 200): nothing counts against the posts, and no further call today.
      await prisma.campaignItemStat.updateMany({ where: { bookingId: b.id }, data: { nextFetchAt: new Date(Date.now() - 1000) } });
      handler = () => json({ error: { code: 403, errors: [{ reason: "quotaExceeded" }] } }, 200);
      calls = [];
      expect((await refreshItemStats()).skipped).toBe(2);
      expect(calls).toHaveLength(1);
      for (const r of await prisma.campaignItemStat.findMany({ where: { bookingId: b.id } })) {
        expect(r.attempts).toBe(0);
        expect(r.views).not.toBeNull();
        expect(r.nextFetchAt!.getTime()).toBeGreaterThan(Date.now() + 25 * 60_000);
      }
      await prisma.campaignItemStat.updateMany({ where: { bookingId: b.id }, data: { nextFetchAt: new Date(Date.now() - 1000) } });
      calls = [];
      expect((await refreshItemStats()).skipped).toBe(2);
      expect(calls).toHaveLength(0);
    });
  });
});
