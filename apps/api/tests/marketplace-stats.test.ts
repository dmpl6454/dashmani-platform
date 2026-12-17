/**
 * marketplace-stats.test.ts — creator marketplace, views-based numbers (F1):
 *  • staff settings: the standard rate per 1,000 views, category rates, payout days;
 *  • page tags: a creator's languages and category SUGGESTION on their own pages, staff languages
 *    and the STAFF category (stored on the rate cards), bulk languages; tags a creator set stop
 *    counting once the page changes hands;
 *  • readers: the catalogue (languages, typical views per format, only while fresh, never a
 *    creator's suggestion or the payout), the rate-card grid, the creator Prices page (typical
 *    views, where they stand, a suggested price — never our margin or the client price), the staff
 *    creator page (vetting hints — never shown to the creator), the Sales role without the full
 *    PAN, and every reader failing open when the profiles can't be read;
 *  • the measuring job: our Facebook pages from the stored posts (the 48 h rule), our Instagram
 *    pages read fresh with the staff token, creator Instagram / Facebook with their own grant (the
 *    retry without insights, the field ladder, "reduce the amount of data"), business discovery
 *    for pages added by link, YouTube, throttles that stamp nothing, a lapsed token, rotation,
 *    creator statuses and switches, the overlap guard and the kill switch;
 *  • deleting creator pages deletes their figures.
 * Graph and YouTube are fakes behind a stubbed fetch; Postgres is real.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import request from "supertest";
import { prisma } from "@dashmani/db";
import "./setup";

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

import app from "../src/app";
import { encryptToken } from "../src/utils/token-crypto";
import { makeBudget } from "../src/services/meta-oauth/oauth-graph";
import { invalidateCatalogueCache } from "../src/services/campaign/rate-card.service";
import { SETTINGS_KEY, invalidateMarketplaceSettingsCache } from "../src/services/campaign/marketplace-settings.service";
import {
  BUSINESS_DISCOVERY_NOTE,
  __resetTargetStatsForTesting,
  fbFormat,
  getTargetProfiles,
  igFormat,
  isoDurationSeconds,
  refreshTargetStats,
  runTargetStatsJob,
  youtubeFormat,
} from "../src/services/campaign/target-stats.service";
import { __resetGraphGovernorForTesting, marketplaceGraphPaused } from "../src/services/campaign/graph-governor";
import { purgeCreatorPageData } from "../src/cron/creator.cron";
import { handleDataDeletion } from "../src/services/meta-platform-callbacks.service";
import { AUDIENCE_HINT_TEXT } from "@dashmani/shared/src/campaign/stats";
import { createTestRole, createTestUser, generateClientToken, generateCreatorToken, generateToken } from "./helpers";

// ── Fake Graph API / YouTube ────────────────────────────────────────────────────────────────

interface Call {
  host: string;
  path: string;
  query: URLSearchParams;
}
let calls: Call[] = [];
let route: (c: Call) => Response | Error | Promise<Response | Error>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const graphError = (code: number, message: string, extra: Record<string, unknown> = {}, status = 400) =>
  json({ error: { code, message, type: "OAuthException", ...extra } }, status);
const unexpected = () => graphError(1, "unexpected call in this test", {}, 500);

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const c: Call = { host: url.host, path: url.pathname.replace(/^\/v\d+\.\d+\//, "/"), query: url.searchParams };
      calls.push(c);
      const r = await route(c);
      if (r instanceof Error) throw r;
      return r;
    }),
  );
}
const graphCalls = (suffix?: string) => calls.filter((c) => c.host === "graph.facebook.com" && (!suffix || c.path.endsWith(suffix)));
const ytCalls = () => calls.filter((c) => c.host === "www.googleapis.com");
/** The page id of a /<id>/published_posts or /<id>/media call. */
const pageOf = (c: Call) => c.path.split("/")[1];

// ── Time ────────────────────────────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number, from = Date.now()) => new Date(from - ms);

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────

let n = 0;
const uid = () => `${Date.now()}${++n}`;
let staffId: string;
let adminToken: string;
let employeeToken: string;
let clientId: string;
let clientToken: string;

async function seedStaffAndClient() {
  const staff = await prisma.user.create({ data: { name: "Staff", email: `ms-staff-${uid()}@ds.test`, passwordHash: "x", status: "ACTIVE" } });
  staffId = staff.id;
  adminToken = generateToken(staff.id, staff.email, ["Admin"]);
  const emp = await prisma.user.create({ data: { name: "Emp", email: `ms-emp-${uid()}@ds.test`, passwordHash: "x", status: "ACTIVE" } });
  employeeToken = generateToken(emp.id, emp.email, ["Employee"]);
  const client = await prisma.client.create({ data: { companyName: "Brand Co", contactName: "Cara", email: `ms-cara-${uid()}@brand.test`, passwordHash: "x" } });
  clientId = client.id;
  clientToken = generateClientToken(client.id, client.email);
}

async function seedMetaConnection(token = "STAFF_USER_TOKEN") {
  return prisma.metaConnection.create({ data: { metaUserId: `ms-mu-${uid()}`, connectedById: staffId, status: "ACTIVE", userTokenEnc: encryptToken(token) } });
}

async function seedMetaAsset(
  connectionId: string,
  kind: "INSTAGRAM_ACCOUNT" | "FACEBOOK_PAGE",
  over: { metaId?: string; name?: string; selected?: boolean; lastPostSyncAt?: Date; lastPostSyncStatus?: string } = {},
) {
  return prisma.metaAsset.create({
    data: {
      connectionId,
      kind,
      metaId: over.metaId ?? `17${uid()}`,
      name: over.name ?? "Bollywood Society",
      username: `bs${uid()}`,
      followerCount: 500_000,
      selected: over.selected ?? true,
      lastPostSyncAt: over.lastPostSyncAt,
      lastPostSyncStatus: over.lastPostSyncStatus,
    },
  });
}

async function seedCreator(status = "approved", name = "Asha Iyer", over: Record<string, unknown> = {}) {
  return prisma.creator.create({
    data: { email: `ms-c-${uid()}@creators.test`, passwordHash: "x", name, status, emailVerifiedAt: new Date(), termsAcceptedAt: new Date(), ...over },
  });
}

async function seedCreatorConnection(creatorId: string, token = "CREATOR_USER_TOKEN", metaUserId = `ms-cm-${uid()}`) {
  return prisma.creatorConnection.create({
    data: { creatorId, metaUserId, status: "ACTIVE", userTokenEnc: encryptToken(token), grantedScopes: "pages_show_list,instagram_basic" },
  });
}

type CreatorKind = "facebook_page" | "instagram_account" | "youtube_channel" | "x_account";
async function seedCreatorPage(creatorId: string, connectionId: string | null, kind: CreatorKind, over: Record<string, unknown> = {}) {
  return prisma.creatorAsset.create({
    data: {
      creatorId,
      connectionId,
      kind,
      metaId: `${kind === "youtube_channel" ? "UC" : "9"}${uid()}`.padEnd(24, "x"),
      name: "Asha Eats",
      username: `ashaeats${uid()}`,
      canPublish: true,
      enabled: true,
      enabledAt: new Date(),
      followerCount: 42_000,
      ...(kind === "facebook_page" ? { pageTokenEnc: encryptToken(`PAGE_TOKEN_${uid()}`) } : {}),
      ...over,
    },
  });
}

/** A creator with a Facebook-login connection and one page. */
async function creatorWithPage(kind: CreatorKind = "facebook_page", status = "approved", pageOver: Record<string, unknown> = {}) {
  const creator = await seedCreator(status);
  const conn = await seedCreatorConnection(creator.id);
  const page = await seedCreatorPage(creator.id, conn.id, kind, pageOver);
  return { creator, conn, page, token: generateCreatorToken(creator.id, creator.email) };
}

/** A profile row written directly (the figures a past run left). */
async function seedProfile(targetType: string, targetId: string, platform: string, data: Record<string, unknown> = {}) {
  return prisma.campaignTargetProfile.create({ data: { targetType, targetId, platform, ...data } });
}

const profileOf = (targetType: string, targetId: string) =>
  prisma.campaignTargetProfile.findUnique({ where: { targetType_targetId: { targetType, targetId } } });

/** Figures as summarisePosts stores them: reels 50k (6 posts), feed 9k (4 of 6 measured). */
const MEASURED = {
  medianViews: 40_000,
  medianEngagements: 2_000,
  postsSampled: 12,
  viewPosts: 10,
  byFormat: {
    reel: { views: 50_000, engagements: 2_500, posts: 6, viewPosts: 6 },
    post: { views: null, engagements: 300, posts: 2, viewPosts: 1 },
    feed: { views: 9_000, engagements: 400, posts: 6, viewPosts: 4 },
  },
};

/** Instagram media, newest first: one a day from `fromDays` days ago. null views = no insights. */
function igMedia(views: Array<number | null>, opts: { product?: string; mediaType?: string; fromDays?: number } = {}) {
  return views.map((v, i) => ({
    id: `ig${i}`,
    timestamp: ago((opts.fromDays ?? 3) * DAY + i * DAY).toISOString(),
    media_type: opts.mediaType ?? "VIDEO",
    media_product_type: opts.product ?? "REELS",
    like_count: 100 + i,
    comments_count: 10,
    ...(v == null ? {} : { insights: { data: [{ name: "views", values: [{ value: v }] }] } }),
  }));
}

/** Facebook page posts, newest first: likes 50+i, 5 comments; null views = no insights. */
function fbPagePosts(views: Array<number | null>, opts: { reel?: boolean } = {}) {
  return views.map((v, i) => ({
    id: `p${i}`,
    created_time: ago(3 * DAY + i * DAY).toISOString(),
    permalink_url: opts.reel === false ? `https://www.facebook.com/page/posts/${1000 + i}` : `https://www.facebook.com/reel/${1000 + i}`,
    likes: { summary: { total_count: 50 + i } },
    comments: { summary: { total_count: 5 } },
    ...(v == null ? {} : { insights: { data: [{ name: "post_media_view", values: [{ value: v }] }] } }),
  }));
}

/** The creator portal on, its jobs on, the creator Meta app configured, no YouTube key. */
function creatorEnv() {
  vi.stubEnv("CREATORS_ENABLED", "1");
  vi.stubEnv("CREATOR_CRONS_ENABLED", "1");
  vi.stubEnv("META_OAUTH_APP_ID", "test-app");
  vi.stubEnv("META_OAUTH_APP_SECRET", "test-app-secret");
  vi.stubEnv("CREATOR_META_APP_ID", "");
  vi.stubEnv("CREATOR_META_APP_SECRET", "");
  vi.stubEnv("META_CREATOR_REDIRECT_URI", "https://api.example.test/v1/creator/meta/oauth/callback");
  vi.stubEnv("META_OAUTH_APPSECRET_PROOF", "0");
  vi.stubEnv("YOUTUBE_API_KEY", "");
  vi.stubEnv("TARGET_STATS_ENABLED", "1");
}

const as = (token: string) => ({
  get: (p: string) => request(app).get(`/v1${p}`).set("Authorization", `Bearer ${token}`),
  put: (p: string, body: object) => request(app).put(`/v1${p}`).set("Authorization", `Bearer ${token}`).send(body),
});

const catalogue = async () => {
  const res = await as(clientToken).get("/client/campaigns/catalogue");
  expect(res.status).toBe(200);
  return res.body.data as Array<Record<string, any>>;
};

/** Text that must never reach a creator or a brand. */
function expectNoHints(body: unknown) {
  const text = JSON.stringify(body);
  expect(text).not.toContain('"hints"');
  expect(text).not.toContain("hintText");
  expect(text).not.toContain("statsError");
  for (const t of Object.values(AUDIENCE_HINT_TEXT)) expect(text).not.toContain(t);
}

const NULL_RATES = { reel: null, post: null, carousel: null };

describe("marketplace stats (F1)", () => {
  beforeEach(async () => {
    creatorEnv();
    calls = [];
    route = () => unexpected();
    installFetch();
    __resetGraphGovernorForTesting();
    __resetTargetStatsForTesting();
    invalidateCatalogueCache();
    // system_settings is not truncated between tests.
    await prisma.systemSetting.deleteMany({ where: { key: SETTINGS_KEY } });
    invalidateMarketplaceSettingsCache();
    await seedStaffAndClient();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.systemSetting.deleteMany({ where: { key: SETTINGS_KEY } });
  });

  // ── Settings ──────────────────────────────────────────────────────────────────────────────

  describe("marketplace settings", () => {
    const settingsBody = {
      ratePerThousand: { reel: 15_000, post: 8_000, carousel: null },
      categoryRates: [{ category: "Food", reel: 20_000, post: null, carousel: null }],
      payoutDays: 15,
    };

    it("starts from the defaults; admins save and read them; everyone else is refused", async () => {
      const get = await as(adminToken).get("/admin/marketplace/settings");
      expect(get.status).toBe(200);
      expect(get.body.data).toEqual({ ratePerThousand: NULL_RATES, categoryRates: [], payoutDays: null });

      expect((await as(employeeToken).put("/admin/marketplace/settings", settingsBody)).status).toBe(403);
      expect((await as(employeeToken).get("/admin/marketplace/settings")).status).toBe(403);
      const c = await seedCreator();
      for (const tok of [clientToken, generateCreatorToken(c.id, c.email)]) {
        const r = await as(tok).get("/admin/marketplace/settings");
        expect(r.status).toBeGreaterThanOrEqual(401);
        expect(r.status).toBeLessThan(404);
      }

      const put = await as(adminToken).put("/admin/marketplace/settings", settingsBody);
      expect(put.status).toBe(200);
      expect(put.body.data).toEqual(settingsBody);
      expect((await as(adminToken).get("/admin/marketplace/settings")).body.data).toEqual(settingsBody);
      const row = await prisma.systemSetting.findUnique({ where: { key: SETTINGS_KEY } });
      expect(JSON.parse(row!.value)).toEqual(settingsBody);
    });

    it("refuses a rate out of range and a category listed twice, and saves nothing", async () => {
      const bad = await as(adminToken).put("/admin/marketplace/settings", { ratePerThousand: { reel: 50, post: null, carousel: null }, categoryRates: [], payoutDays: null });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION_ERROR");
      expect(bad.body.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ field: "ratePerThousand.reel" })]));

      const dup = await as(adminToken).put("/admin/marketplace/settings", {
        ratePerThousand: NULL_RATES,
        categoryRates: [
          { category: "Food", reel: 10_000, post: null, carousel: null },
          { category: "  food ", reel: 12_000, post: null, carousel: null },
        ],
        payoutDays: null,
      });
      expect(dup.status).toBe(400);
      expect(dup.body.error.code).toBe("DUPLICATE_CATEGORY");
      expect(await prisma.systemSetting.findUnique({ where: { key: SETTINGS_KEY } })).toBeNull();
    });

    it("reads as the defaults when the stored settings can't be read", async () => {
      await prisma.systemSetting.create({ data: { key: SETTINGS_KEY, value: "{not json" } });
      invalidateMarketplaceSettingsCache();
      expect((await as(adminToken).get("/admin/marketplace/settings")).body.data).toEqual({ ratePerThousand: NULL_RATES, categoryRates: [], payoutDays: null });
      await prisma.systemSetting.update({ where: { key: SETTINGS_KEY }, data: { value: JSON.stringify({ ratePerThousand: 5 }) } });
      invalidateMarketplaceSettingsCache();
      expect((await as(adminToken).get("/admin/marketplace/settings")).body.data.payoutDays).toBeNull();
    });
  });

  // ── Tags ──────────────────────────────────────────────────────────────────────────────────

  describe("page tags", () => {
    it("a creator tags their own page — languages and a category suggestion — and gets the page's prices row back", async () => {
      const { creator, page, token } = await creatorWithPage();
      const res = await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["mr", "hi"], category: "Food" });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        assetId: page.id,
        platform: "facebook",
        languages: ["hi", "mr"],
        category: "Food",
        staffCategory: null,
        stats: null,
        statsState: "measuring",
      });
      expect(res.body.data.prices.map((p: { format: string }) => p.format)).toEqual(["reel", "post", "carousel"]);
      expect(res.body.data.prices.every((p: { suggestionMissing: string }) => p.suggestionMissing === "no_rate")).toBe(true);
      expect(JSON.stringify(res.body)).not.toMatch(/margin/i);
      expectNoHints(res.body);

      const row = await profileOf("creator_asset", page.id);
      expect(row).toMatchObject({ platform: "facebook", languages: ["hi", "mr"], category: "Food", tagsUpdatedBy: `creator:${creator.id}` });
      expect(row).toMatchObject({ statsSource: null, medianViews: null, postsSampled: 0, statsAttemptedAt: null });

      // Omitting the category keeps their own suggestion; null clears it.
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"] })).body.data).toMatchObject({ languages: ["hi"], category: "Food" });
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, { languages: [], category: null })).body.data).toMatchObject({ languages: [], category: null });
    });

    it("refuses another creator's page, a disconnected page, unknown or too many languages, and a suspended creator", async () => {
      const { creator, page, token } = await creatorWithPage();
      const other = await seedCreator("approved", "Other Creator");
      const otherToken = generateCreatorToken(other.id, other.email);
      expect((await as(otherToken).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"] })).status).toBe(404);
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["xx"] })).status).toBe(400);
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi", "en", "bn", "mr", "te"] })).status).toBe(400);
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, {})).status).toBe(400);
      expect((await as(adminToken).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"] })).status).toBe(401);

      await prisma.creator.update({ where: { id: creator.id }, data: { status: "suspended" } });
      const suspended = await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"] });
      expect(suspended.status).toBe(403);
      expect(suspended.body.error.code).toBe("ACCOUNT_SUSPENDED");

      await prisma.creator.update({ where: { id: creator.id }, data: { status: "approved" } });
      await prisma.creatorAsset.update({ where: { id: page.id }, data: { disconnectedAt: new Date() } });
      expect((await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"] })).status).toBe(404);
      expect(await prisma.campaignTargetProfile.count()).toBe(0);
    });

    it("never touches the figures: tags saved over a measured page keep its typical views", async () => {
      const { page, token } = await creatorWithPage();
      const fetchedAt = ago(2 * HOUR);
      await seedProfile("creator_asset", page.id, "facebook", { ...MEASURED, statsSource: "creator_grant", statsFetchedAt: fetchedAt, statsAttemptedAt: fetchedAt });
      const res = await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["ta"], category: "Food" });
      expect(res.status).toBe(200);
      expect(res.body.data.stats).toMatchObject({ medianViews: 40_000, source: "creator_grant", fetchedAt: fetchedAt.toISOString() });
      const row = await profileOf("creator_asset", page.id);
      expect(row).toMatchObject({ medianViews: 40_000, postsSampled: 12, viewPosts: 10, statsSource: "creator_grant", languages: ["ta"] });
      expect(row!.statsFetchedAt!.toISOString()).toBe(fetchedAt.toISOString());
      expect(row!.byFormat).toEqual(MEASURED.byFormat);
    });

    it("staff set languages and the category brands see; a category needs a rate card", async () => {
      const conn = await seedMetaConnection();
      const ig = await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT");
      const tags = (body: object) => as(adminToken).put("/admin/campaign-targets/tags", { targetType: "meta_asset", targetId: ig.id, ...body });

      const noCard = await tags({ languages: ["hi"], category: "Bollywood news" });
      expect(noCard.status).toBe(409);
      expect(noCard.body.error.code).toBe("NO_RATE_CARD");
      expect(await prisma.campaignTargetProfile.count()).toBe(0); // refused before anything was written

      const langs = await tags({ languages: ["en", "hi"] });
      expect(langs.status).toBe(200);
      expect(langs.body.data).toMatchObject({ targetType: "meta_asset", targetId: ig.id, platform: "instagram", languages: ["hi", "en"], staffCategory: null, profileCategory: null });
      expect(await profileOf("meta_asset", ig.id)).toMatchObject({ platform: "instagram", languages: ["hi", "en"], tagsUpdatedBy: `staff:${staffId}` });

      const card = await as(adminToken).put("/admin/campaign-rate-cards", { cards: [{ targetType: "meta_asset", targetId: ig.id, format: "post", pricePaise: 200_000 }] });
      expect(card.status).toBe(200);
      const set = await tags({ languages: ["hi"], category: "Bollywood news" });
      expect(set.status).toBe(200);
      expect(set.body.data.staffCategory).toBe("Bollywood news");
      expect((await prisma.campaignRateCard.findFirstOrThrow({ where: { targetId: ig.id } })).category).toBe("Bollywood news");
      // Omitted = unchanged; null = cleared.
      expect((await tags({ languages: ["hi"] })).body.data.staffCategory).toBe("Bollywood news");
      expect((await tags({ languages: ["hi"], category: null })).body.data.staffCategory).toBeNull();
      expect((await prisma.campaignRateCard.findFirstOrThrow({ where: { targetId: ig.id } })).category).toBeNull();

      expect((await as(adminToken).put("/admin/campaign-targets/tags", { targetType: "meta_asset", targetId: "00000000-0000-0000-0000-000000000000", languages: [] })).status).toBe(404);
      expect((await as(adminToken).put("/admin/campaign-targets/tags", { targetType: "client", targetId: ig.id, languages: [] })).status).toBe(400);
      expect((await as(employeeToken).put("/admin/campaign-targets/tags", { targetType: "meta_asset", targetId: ig.id, languages: [] })).status).toBe(403);
      const c = await seedCreator();
      expect((await as(generateCreatorToken(c.id, c.email)).put("/admin/campaign-targets/tags", { targetType: "meta_asset", targetId: ig.id, languages: [] })).status).toBe(401);
    });

    it("staff languages on a creator page keep the creator's own suggestion", async () => {
      const { page, token } = await creatorWithPage();
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"], category: "Food" });
      const res = await as(adminToken).put("/admin/campaign-targets/tags", { targetType: "creator_asset", targetId: page.id, languages: ["en"] });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ platform: "facebook", languages: ["en"], profileCategory: "Food", staffCategory: null });
      expect(await profileOf("creator_asset", page.id)).toMatchObject({ languages: ["en"], category: "Food", tagsUpdatedBy: `staff:${staffId}` });
    });

    it("tags a creator set stop counting once the page changes hands", async () => {
      const { page, token } = await creatorWithPage();
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"], category: "Food" });
      const newOwner = await seedCreator("approved", "New Owner");
      await prisma.creatorAsset.update({ where: { id: page.id }, data: { creatorId: newOwner.id } });

      const view = (await getTargetProfiles([{ targetType: "creator_asset", targetId: page.id }])).get(`creator_asset:${page.id}`);
      expect(view).toMatchObject({ languages: [], category: null });
      const detail = await as(adminToken).get(`/admin/creators/${newOwner.id}`);
      expect(detail.body.data.assets[0]).toMatchObject({ id: page.id, languages: [], profileCategory: null });
      const newToken = generateCreatorToken(newOwner.id, newOwner.email);
      expect((await as(newToken).get("/creator/prices")).body.data[0]).toMatchObject({ assetId: page.id, languages: [], category: null });

      // The new owner's own tags start clean: the old owner's suggestion is not adopted.
      const res = await as(newToken).put(`/creator/pages/${page.id}/tags`, { languages: ["ta"] });
      expect(res.body.data).toMatchObject({ languages: ["ta"], category: null });
      expect(await profileOf("creator_asset", page.id)).toMatchObject({ category: null, tagsUpdatedBy: `creator:${newOwner.id}` });
    });

    it("bulk languages: every ticked account at once; an unknown account refuses the lot", async () => {
      const conn = await seedMetaConnection();
      const ig = await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT");
      const fb = await seedMetaAsset(conn.id, "FACEBOOK_PAGE");
      const { page } = await creatorWithPage();
      const t = (targetType: string, targetId: string) => ({ targetType, targetId });

      const refused = await as(adminToken).put("/admin/campaign-targets/languages", {
        targets: [t("meta_asset", ig.id), t("meta_asset", fb.id), t("meta_asset", "00000000-0000-0000-0000-000000000000")],
        languages: ["ta"],
      });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe("UNKNOWN_TARGETS");
      expect(refused.body.error.details).toEqual([expect.objectContaining({ field: "targets.2" })]);
      expect(await prisma.campaignTargetProfile.count()).toBe(0);

      const ok = await as(adminToken).put("/admin/campaign-targets/languages", {
        targets: [t("meta_asset", ig.id), t("meta_asset", fb.id), t("creator_asset", page.id), t("meta_asset", ig.id)],
        languages: ["ta", "en"],
      });
      expect(ok.status).toBe(200);
      expect(ok.body.data.updated).toBe(3);
      const rows = await prisma.campaignTargetProfile.findMany({ orderBy: { platform: "asc" } });
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.languages.join() === "en,ta" && r.tagsUpdatedBy === `staff:${staffId}`)).toBe(true);
      expect(rows.map((r) => r.platform).sort()).toEqual(["facebook", "facebook", "instagram"]);

      expect((await as(adminToken).put("/admin/campaign-targets/languages", { targets: [], languages: ["ta"] })).status).toBe(400);
      expect((await as(employeeToken).put("/admin/campaign-targets/languages", { targets: [t("meta_asset", ig.id)], languages: ["ta"] })).status).toBe(403);
    });
  });

  // ── Readers ───────────────────────────────────────────────────────────────────────────────

  describe("catalogue, rate-card grid, creator Prices page, staff creator page", () => {
    /** Our Instagram account with a reel and a post price, measured an hour ago. */
    async function networkAccount(fetchedAt = ago(HOUR)) {
      const conn = await seedMetaConnection();
      const ig = await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT");
      const res = await as(adminToken).put("/admin/campaign-rate-cards", {
        cards: [
          { targetType: "meta_asset", targetId: ig.id, format: "reel", pricePaise: 300_000, category: "Bollywood news" },
          { targetType: "meta_asset", targetId: ig.id, format: "post", pricePaise: 200_000, category: "Bollywood news" },
        ],
      });
      expect(res.status).toBe(200);
      await seedProfile("meta_asset", ig.id, "instagram", { ...MEASURED, languages: ["hi"], statsSource: "staff_graph", statsFetchedAt: fetchedAt, statsAttemptedAt: fetchedAt });
      return ig;
    }

    /** A creator page listed for brands: their price ₹3,000 for a reel + our 50% margin (client ₹4,500). */
    async function listedCreatorPage(kind: CreatorKind = "facebook_page") {
      const setup = await creatorWithPage(kind);
      expect((await as(setup.token).put("/creator/prices", { prices: [{ assetId: setup.page.id, format: "reel", pricePaise: 300_000 }] })).status).toBe(200);
      const margin = await as(adminToken).put(`/admin/creators/${setup.creator.id}/pricing`, { cards: [{ assetId: setup.page.id, format: "reel", marginBps: 5000, category: "Food" }] });
      expect(margin.status).toBe(200);
      return setup;
    }

    it("the catalogue shows languages and fresh typical views per format — never a creator's suggestion, the payout or a hint", async () => {
      const ig = await networkAccount();
      const { page, token } = await listedCreatorPage();
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["mr"], category: "Travel" });

      const rows = await catalogue();
      const ours = rows.find((r) => r.targetId === ig.id)!;
      expect(ours).toMatchObject({ languages: ["hi"], category: "Bollywood news" });
      expect(ours.offers.find((o: { format: string }) => o.format === "reel")).toMatchObject({ typicalViews: 50_000, typicalViewsBasis: "format", typicalViewsPosts: 6 });
      // A post with too few measured posts of its own falls back to the feed (posts + carousels), never to reels.
      expect(ours.offers.find((o: { format: string }) => o.format === "post")).toMatchObject({ typicalViews: 9_000, typicalViewsBasis: "feed", typicalViewsPosts: 4 });

      const creatorRow = rows.find((r) => r.targetId === page.id)!;
      expect(creatorRow).toMatchObject({ source: "creator", category: "Food", languages: ["mr"] });
      expect(creatorRow.offers[0]).toMatchObject({ format: "reel", typicalViews: null, typicalViewsBasis: null, typicalViewsPosts: null });
      const text = JSON.stringify(rows);
      expect(text).not.toContain("Travel");
      expect(text).not.toMatch(/payout/i);
      expectNoHints(rows);

      // A tag save rebuilds the memoised catalogue at once.
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["bn"] });
      expect((await catalogue()).find((r) => r.targetId === page.id)!.languages).toEqual(["bn"]);
    });

    it("figures measured more than 7 days ago are unknown to brands; staff still see them on the grid", async () => {
      const ig = await networkAccount(ago(8 * DAY));
      const ours = (await catalogue()).find((r) => r.targetId === ig.id)!;
      expect(ours.languages).toEqual(["hi"]);
      expect(ours.offers.every((o: { typicalViews: unknown; typicalViewsBasis: unknown }) => o.typicalViews === null && o.typicalViewsBasis === null)).toBe(true);

      await prisma.campaignTargetProfile.update({
        where: { targetType_targetId: { targetType: "meta_asset", targetId: ig.id } },
        data: { statsError: "Views were only measured in the first hours after posting" },
      });
      const grid = await as(adminToken).get("/admin/campaign-rate-cards");
      expect(grid.status).toBe(200);
      const row = grid.body.data.find((r: { targetId: string }) => r.targetId === ig.id);
      expect(row).toMatchObject({ languages: ["hi"], typicalViews: 40_000, statsError: "Views were only measured in the first hours after posting" });
      expect(row.stats).toMatchObject({ fresh: false, medianViews: 40_000, source: "staff_graph", typicalViews: { reel: { views: 50_000, basis: "format", posts: 6 } } });
      expect(row.statsFetchedAt).toBe(row.stats.fetchedAt);
    });

    it("every reader still answers, without figures or tags, when the profiles can't be read", async () => {
      const ig = await networkAccount();
      const { creator, page, token } = await listedCreatorPage();
      await prisma.$executeRawUnsafe("ALTER TABLE campaign_target_profiles RENAME TO campaign_target_profiles_away");
      try {
        invalidateCatalogueCache();
        const rows = await catalogue();
        expect(rows.find((r) => r.targetId === ig.id)).toMatchObject({ languages: [], category: "Bollywood news" });
        expect(rows.find((r) => r.targetId === ig.id)!.offers[0].typicalViews).toBeNull();
        const grid = await as(adminToken).get("/admin/campaign-rate-cards");
        expect(grid.status).toBe(200);
        expect(grid.body.data.find((r: { targetId: string }) => r.targetId === ig.id)).toMatchObject({ typicalViews: null, stats: null, languages: [] });
        const prices = await as(token).get("/creator/prices");
        expect(prices.status).toBe(200);
        expect(prices.body.data[0]).toMatchObject({ assetId: page.id, stats: null, statsState: "measuring" });
        const detail = await as(adminToken).get(`/admin/creators/${creator.id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.data.assets[0]).toMatchObject({ stats: null, hints: [] });
      } finally {
        await prisma.$executeRawUnsafe("ALTER TABLE campaign_target_profiles_away RENAME TO campaign_target_profiles");
      }
      expect(await prisma.campaignTargetProfile.count()).toBe(1);
    });

    it("the creator's Prices page: typical views, where they stand and a suggested price per format — from the STAFF category only", async () => {
      const put = await as(adminToken).put("/admin/marketplace/settings", {
        ratePerThousand: { reel: 10_000, post: 5_000, carousel: null },
        categoryRates: [{ category: "Food", reel: 20_000, post: null, carousel: null }],
        payoutDays: null,
      });
      expect(put.status).toBe(200);
      const { creator, page, token } = await listedCreatorPage("instagram_account");
      const x = await seedCreatorPage(creator.id, null, "x_account", { source: "link", verifiedAt: new Date(), canPublish: false });
      await seedProfile("creator_asset", page.id, "instagram", {
        statsSource: "creator_grant",
        statsFetchedAt: ago(HOUR),
        statsAttemptedAt: ago(HOUR),
        medianViews: 30_000,
        medianEngagements: 1_500,
        postsSampled: 12,
        viewPosts: 10,
        byFormat: {
          reel: { views: 50_000, engagements: 2_000, posts: 5, viewPosts: 5 },
          post: { views: null, engagements: 300, posts: 2, viewPosts: 1 },
          feed: { views: 9_000, engagements: 400, posts: 7, viewPosts: 5 },
        },
      });
      // The creator's own category suggestion never changes the rate used.
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"], category: "Food" });
      // …but our team's category is on the rate cards from the margin call — clear it for now.
      await prisma.campaignRateCard.updateMany({ where: { targetId: page.id }, data: { category: null } });

      const pricesOf = async () => {
        const res = await as(token).get("/creator/prices");
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(/margin/i);
        expect(JSON.stringify(res.body)).not.toContain("450000"); // the client price
        expectNoHints(res.body);
        return res.body.data as Array<Record<string, any>>;
      };
      const fmt = (row: Record<string, any>, f: string) => row.prices.find((p: { format: string }) => p.format === f);

      let row = (await pricesOf()).find((r) => r.assetId === page.id)!;
      expect(row).toMatchObject({ statsState: "ok", category: "Food", staffCategory: null, languages: ["hi"] });
      expect(row.stats.typicalViews).toEqual({
        reel: { views: 50_000, basis: "format", posts: 5 },
        post: { views: 9_000, basis: "feed", posts: 5 },
        carousel: { views: 9_000, basis: "feed", posts: 5 },
      });
      expect(fmt(row, "reel")).toMatchObject({ pricePaise: 300_000, suggestion: { pricePaise: 500_000, capped: false }, suggestionMissing: null });
      expect(fmt(row, "post")).toMatchObject({ suggestion: { pricePaise: 45_000, capped: false }, suggestionMissing: null });
      expect(fmt(row, "carousel")).toMatchObject({ suggestion: null, suggestionMissing: "no_rate" });

      const xRow = (await pricesOf()).find((r) => r.assetId === x.id)!;
      expect(xRow).toMatchObject({ stats: null, statsState: null });
      expect(fmt(xRow, "post")).toMatchObject({ suggestion: null, suggestionMissing: "no_views" });

      // Our team sets the category: the Food rate applies.
      expect((await as(adminToken).put("/admin/campaign-targets/tags", { targetType: "creator_asset", targetId: page.id, languages: ["hi"], category: "Food" })).status).toBe(200);
      row = (await pricesOf()).find((r) => r.assetId === page.id)!;
      expect(row.staffCategory).toBe("Food");
      expect(fmt(row, "reel").suggestion).toEqual({ pricePaise: 1_000_000, capped: false });

      // Capped at the most a price can be; too small to suggest; no reel figure at all.
      const update = (byFormat: object, extra: object = {}) =>
        prisma.campaignTargetProfile.update({ where: { targetType_targetId: { targetType: "creator_asset", targetId: page.id } }, data: { byFormat, ...extra } });
      await update({ reel: { views: 50_000_000, engagements: 1, posts: 5, viewPosts: 5 } });
      expect(fmt((await pricesOf()).find((r) => r.assetId === page.id)!, "reel").suggestion).toEqual({ pricePaise: 100_000_000, capped: true });
      await update({ reel: { views: 4, engagements: 1, posts: 5, viewPosts: 5 } });
      expect(fmt((await pricesOf()).find((r) => r.assetId === page.id)!, "reel")).toMatchObject({ suggestion: null, suggestionMissing: "too_small" });
      await update({ feed: { views: 9_000, engagements: 1, posts: 5, viewPosts: 5 } });
      expect(fmt((await pricesOf()).find((r) => r.assetId === page.id)!, "reel")).toMatchObject({ suggestion: null, suggestionMissing: "no_views" });
    });

    it("says where the typical views stand, in fixed states — never the raw error", async () => {
      const { page, token } = await creatorWithPage("instagram_account");
      const state = async () => (await as(token).get("/creator/prices")).body.data[0].statsState;
      expect(await state()).toBe("measuring");
      await seedProfile("creator_asset", page.id, "instagram", { statsAttemptedAt: new Date(), statsError: "Meta refused the read: secret detail" });
      expect(await state()).toBe("failed");
      const res = await as(token).get("/creator/prices");
      expect(JSON.stringify(res.body)).not.toContain("secret detail");
      const set = (data: object) => prisma.campaignTargetProfile.update({ where: { targetType_targetId: { targetType: "creator_asset", targetId: page.id } }, data });
      await set({ statsSource: "creator_grant", statsFetchedAt: new Date(), postsSampled: 2, viewPosts: 2, statsError: null });
      expect(await state()).toBe("too_few_posts");
      await set({ postsSampled: 8, viewPosts: 1 });
      expect(await state()).toBe("no_views");
      await set({ viewPosts: 6, medianViews: 1_000 });
      expect(await state()).toBe("ok");
    });

    it("the staff creator page shows typical views, languages, both categories and vetting hints — which never reach the creator", async () => {
      const { creator, page, token } = await creatorWithPage("facebook_page", "approved", { followerCount: 1_000_000 });
      await as(token).put(`/creator/pages/${page.id}/tags`, { languages: ["hi"], category: "Food" });
      await prisma.campaignTargetProfile.update({
        where: { targetType_targetId: { targetType: "creator_asset", targetId: page.id } },
        data: {
          statsSource: "creator_grant",
          statsFetchedAt: ago(HOUR),
          statsAttemptedAt: ago(HOUR),
          medianViews: 2_000, // 0.2% of followers
          medianEngagements: 100, // 0.01%
          postsSampled: 10,
          viewPosts: 10,
          byFormat: { reel: { views: 2_000, engagements: 100, posts: 10, viewPosts: 10 } },
        },
      });
      await prisma.campaignRateCard.create({ data: { targetType: "creator_asset", targetId: page.id, platform: "facebook", format: "reel", pricePaise: 10_000, active: false, category: "Gossip" } });
      const link = await seedCreatorPage(creator.id, null, "instagram_account", { source: "link", verifiedAt: new Date(), canPublish: false, name: "Zz link page" });
      await seedProfile("creator_asset", link.id, "instagram", { statsSource: "business_discovery", statsFetchedAt: ago(HOUR), postsSampled: 1, viewPosts: 1 });

      const detail = await as(adminToken).get(`/admin/creators/${creator.id}`);
      expect(detail.status).toBe(200);
      const asset = detail.body.data.assets.find((a: { id: string }) => a.id === page.id);
      expect(asset).toMatchObject({
        languages: ["hi"],
        profileCategory: "Food",
        staffCategory: "Gossip",
        statsError: null,
        statsNote: null,
        hints: ["low_views", "low_engagement"],
        hintText: [AUDIENCE_HINT_TEXT.low_views, AUDIENCE_HINT_TEXT.low_engagement],
      });
      expect(asset.stats).toMatchObject({ medianViews: 2_000, medianEngagements: 100, postsSampled: 10, source: "creator_grant", fresh: true });
      const linkAsset = detail.body.data.assets.find((a: { id: string }) => a.id === link.id);
      expect(linkAsset).toMatchObject({ statsNote: BUSINESS_DISCOVERY_NOTE, hints: ["few_posts"] });

      for (const p of ["/creator/prices", "/creator/pages/links", "/creator/meta/connection"]) {
        const res = await as(token).get(p);
        expect(res.status).toBe(200);
        expectNoHints(res.body);
      }
    });

    it("the Sales role reads the creator page without the full PAN; admins keep it", async () => {
      const creator = await seedCreator("in_review", "Asha Iyer", {
        payoutMethod: "pan",
        payoutDetailsHint: "PAN ••••34F",
        payoutDetailsEnc: encryptToken(JSON.stringify({ route: "pan", gstin: null, pan: "ABCDE1234F", legalName: "Asha Iyer" })),
      });
      await createTestRole("Sales", [
        { resource: "sales", action: "view", scope: "global" },
        { resource: "sales", action: "manage", scope: "global" },
      ]);
      const sales = await createTestUser({ name: "Sales Person", roleNames: ["Sales"] });
      const salesToken = generateToken(sales.id, sales.email, ["Sales"]);

      const asSales = await as(salesToken).get(`/sales/creators/${creator.id}`);
      expect(asSales.status).toBe(200);
      expect(asSales.body.data.creator.taxDetails).toBeNull();
      expect(JSON.stringify(asSales.body)).not.toContain("ABCDE1234F");

      // Deciding from the sales portal answers with the same creator page: still no full PAN.
      const approved = await request(app).post(`/v1/sales/creators/${creator.id}/approve`).set("Authorization", `Bearer ${salesToken}`).send({});
      expect(approved.status).toBe(200);
      expect(approved.body.data.creator.status).toBe("approved");
      expect(approved.body.data.creator.taxDetails).toBeNull();
      expect(JSON.stringify(approved.body)).not.toContain("ABCDE1234F");

      const asAdmin = await as(adminToken).get(`/admin/creators/${creator.id}`);
      expect(asAdmin.body.data.creator.taxDetails).toMatchObject({ route: "pan", pan: "ABCDE1234F" });
    });
  });

  // ── The measuring job ─────────────────────────────────────────────────────────────────────

  describe("measuring typical views", () => {
    it("the helpers: Instagram and Facebook kinds of post, YouTube durations", () => {
      expect(igFormat("REELS", "VIDEO")).toBe("reel");
      expect(igFormat("FEED", "CAROUSEL_ALBUM")).toBe("carousel");
      expect(igFormat("FEED", "IMAGE")).toBe("post");
      expect(igFormat("STORY", "IMAGE")).toBeNull();
      expect(fbFormat("https://www.facebook.com/reel/123")).toBe("reel");
      expect(fbFormat("https://www.facebook.com/page/posts/123")).toBe("post");
      expect(isoDurationSeconds("PT1M5S")).toBe(65);
      expect(isoDurationSeconds("P1DT2H")).toBe(93_600);
      expect(isoDurationSeconds("nonsense")).toBeNull();
      expect(youtubeFormat(45)).toBe("reel");
      expect(youtubeFormat(600)).toBe("post");
      expect(youtubeFormat(120)).toBeNull();
      expect(youtubeFormat(0)).toBeNull();
    });

    describe("our pages", () => {
      async function postsFor(assetId: string, rows: Array<{ daysAgo: number; views: number | null; viewsAfterHours: number; updatedAfterHours?: number }>) {
        for (const [i, r] of rows.entries()) {
          const postedAt = ago(r.daysAgo * DAY);
          await prisma.metaPost.create({
            data: {
              assetId,
              metaPostId: `${assetId}_${i}`,
              permalink: `https://www.facebook.com/reel/${900 + i}`,
              postedAt,
              views: r.views,
              likes: 100 + i,
              comments: 10,
              metricsStatus: "ok",
              metricsFetchedAt: new Date(postedAt.getTime() + r.viewsAfterHours * HOUR),
              updatedAt: new Date(postedAt.getTime() + (r.updatedAfterHours ?? r.viewsAfterHours) * HOUR),
            },
          });
        }
      }

      it("Facebook: from the stored posts — a view counts only if measured 48 h after posting; tags are never touched; no call is made", async () => {
        const conn = await seedMetaConnection();
        const syncedAt = ago(HOUR);
        const fb = await seedMetaAsset(conn.id, "FACEBOOK_PAGE", { lastPostSyncAt: syncedAt, lastPostSyncStatus: "ok" });
        await seedProfile("meta_asset", fb.id, "facebook", { languages: ["hi"], category: "Bollywood", tagsUpdatedBy: `staff:${staffId}` });
        await postsFor(fb.id, [
          { daysAgo: 3, views: 1_000, viewsAfterHours: 60 },
          { daysAgo: 4, views: 2_000, viewsAfterHours: 60 },
          { daysAgo: 5, views: 3_000, viewsAfterHours: 60 },
          { daysAgo: 6, views: 4_000, viewsAfterHours: 60 },
          { daysAgo: 7, views: 5_000, viewsAfterHours: 2, updatedAfterHours: 60 }, // measured in the first hours
          { daysAgo: 8, views: 6_000, viewsAfterHours: 2, updatedAfterHours: 60 },
          { daysAgo: 1, views: 9_999, viewsAfterHours: 2 }, // too new for the sample
        ]);

        const out = await refreshTargetStats();
        expect(out.network).toBe(1);
        expect(calls).toHaveLength(0);
        const row = await profileOf("meta_asset", fb.id);
        expect(row).toMatchObject({
          statsSource: "meta_posts",
          medianViews: 2_500, // 1,000 … 4,000 — never the two first-hours figures
          viewPosts: 4,
          postsSampled: 6,
          medianEngagements: 113, // likes + comments of all six (each re-read after 48 h)
          statsError: null,
          languages: ["hi"],
          category: "Bollywood",
          tagsUpdatedBy: `staff:${staffId}`,
        });
        expect(row!.statsFetchedAt!.toISOString()).toBe(syncedAt.toISOString());
        expect((row!.byFormat as Record<string, { views: number }>).reel.views).toBe(2_500);

        // Nothing changed: the set-based write leaves the row alone.
        const before = row!.updatedAt.toISOString();
        expect((await refreshTargetStats()).network).toBe(0);
        expect((await profileOf("meta_asset", fb.id))!.updatedAt.toISOString()).toBe(before);
      });

      it("says why there are no typical views when every view was measured in the first hours, or none was", async () => {
        const conn = await seedMetaConnection();
        const early = await seedMetaAsset(conn.id, "FACEBOOK_PAGE");
        const none = await seedMetaAsset(conn.id, "FACEBOOK_PAGE");
        const rows = [3, 4, 5, 6].map((d) => ({ daysAgo: d, views: 5_000, viewsAfterHours: 3, updatedAfterHours: 60 }));
        await postsFor(early.id, rows);
        await postsFor(none.id, rows.map((r) => ({ ...r, views: null })));
        await refreshTargetStats();
        expect(await profileOf("meta_asset", early.id)).toMatchObject({ medianViews: null, viewPosts: 0, postsSampled: 4, statsError: "Views were only measured in the first hours after posting" });
        expect(await profileOf("meta_asset", none.id)).toMatchObject({ medianViews: null, statsError: "Meta hasn't given us view counts for these posts yet" });
        // No sync time on record: "as of" stays unknown rather than borrowing the run time.
        expect((await profileOf("meta_asset", early.id))!.statsFetchedAt).toBeNull();
      });

      it("Instagram: a fresh read with the page's own token once per 20 h; a refusal falls back to the stored posts", async () => {
        const conn = await seedMetaConnection("STAFF_USER_TOKEN");
        const ig = await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT", { metaId: "17841400000000001" });
        route = (c) => (c.path === "/17841400000000001/media" ? json({ data: igMedia([1_000, 2_000, 3_000, 4_000, 5_000]) }) : unexpected());

        const out = await refreshTargetStats();
        expect(out.network).toBe(1);
        expect(graphCalls("/media")).toHaveLength(1);
        const q = graphCalls("/media")[0].query;
        expect(q.get("fields")).toContain("insights.metric(views)");
        expect(q.get("limit")).toBe("20");
        expect(q.get("access_token")).toBe("STAFF_USER_TOKEN");
        expect(Number(q.get("until"))).toBeLessThanOrEqual(Math.floor((Date.now() - 48 * HOUR) / 1000) + 5);
        expect(Number(q.get("since"))).toBeGreaterThanOrEqual(Math.floor((Date.now() - 90 * DAY) / 1000) - 5);
        expect(await profileOf("meta_asset", ig.id)).toMatchObject({ statsSource: "staff_graph", medianViews: 3_000, viewPosts: 5, postsSampled: 5, statsError: null });

        // Read 20 h ago at most: no call, and the fresh figure is not replaced by the stored posts.
        await refreshTargetStats();
        expect(graphCalls("/media")).toHaveLength(1);
        expect(await profileOf("meta_asset", ig.id)).toMatchObject({ statsSource: "staff_graph", medianViews: 3_000 });

        // Due again, and Meta refuses the object: the attempt is stamped and the stored posts stand in.
        const longAgo = ago(21 * HOUR);
        await prisma.campaignTargetProfile.update({ where: { targetType_targetId: { targetType: "meta_asset", targetId: ig.id } }, data: { statsAttemptedAt: longAgo } });
        route = () => graphError(100, "Unsupported get request. Object with ID '17841400000000001' does not exist, cannot be loaded due to missing permissions");
        await refreshTargetStats();
        expect(graphCalls("/media")).toHaveLength(2); // not retried without insights: not a field refusal
        const row = await profileOf("meta_asset", ig.id);
        expect(row).toMatchObject({ statsSource: "meta_posts", medianViews: null });
        expect(row!.statsAttemptedAt!.getTime()).toBeGreaterThan(longAgo.getTime());
      });

      it("a throttled Instagram read stamps nothing and keeps the last figures", async () => {
        const conn = await seedMetaConnection();
        const ig = await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT", { metaId: "17841400000000002" });
        const attempted = ago(21 * HOUR);
        await seedProfile("meta_asset", ig.id, "instagram", { ...MEASURED, statsSource: "staff_graph", statsFetchedAt: attempted, statsAttemptedAt: attempted });
        route = () => graphError(80002, "There have been too many calls to this Instagram account");
        await refreshTargetStats();
        expect(graphCalls("/media")).toHaveLength(1);
        const row = await profileOf("meta_asset", ig.id);
        expect(row).toMatchObject({ statsSource: "staff_graph", medianViews: 40_000, statsError: null });
        expect(row!.statsAttemptedAt!.toISOString()).toBe(attempted.toISOString());
      });
    });

    describe("creator pages", () => {
      it("Instagram with the creator's own grant: a refused insights metric reads once more without it (views unknown); tags stay", async () => {
        const { creator, page } = await creatorWithPage("instagram_account", "approved", { metaId: "1784CREATOR000001" });
        await seedProfile("creator_asset", page.id, "instagram", { languages: ["ta"], category: "Food", tagsUpdatedBy: `creator:${creator.id}` });
        route = (c) => {
          if (c.path !== "/1784CREATOR000001/media") return unexpected();
          if (c.query.get("fields")!.includes("insights")) return graphError(100, "(#100) Tried accessing nonexisting field (insights) on node type (ShadowIGMedia)");
          return json({ data: igMedia([null, null, null, null, null]) });
        };
        const out = await refreshTargetStats();
        expect(out.creators).toBe(1);
        const media = graphCalls("/media");
        expect(media).toHaveLength(2);
        expect(media[1].query.get("fields")).not.toContain("insights");
        expect(media.every((c) => c.query.get("access_token") === "CREATOR_USER_TOKEN")).toBe(true);
        expect(await profileOf("creator_asset", page.id)).toMatchObject({
          statsSource: "creator_grant",
          medianViews: null,
          viewPosts: 0,
          postsSampled: 5,
          medianEngagements: 112,
          statsError: null,
          languages: ["ta"],
          category: "Food",
          tagsUpdatedBy: `creator:${creator.id}`,
        });
      });

      it("Facebook: steps down the field sets, remembers per Page token the one that works, and never counts comments it didn't get", async () => {
        // a's grant can't read insights or comments; b's can read everything.
        const a = await creatorWithPage("facebook_page");
        route = (c) => {
          if (!c.path.endsWith("/published_posts")) return unexpected();
          const fields = c.query.get("fields")!;
          if (pageOf(c) === a.page.metaId) {
            if (fields.includes("insights.metric(post_media_view)")) return graphError(100, "(#100) The value must be a valid insights metric");
            if (fields.includes("comments.summary")) return graphError(10, "(#10) This endpoint requires the 'pages_read_user_content' permission");
            return json({ data: fbPagePosts([null, null, null, null, null]) });
          }
          return json({ data: fbPagePosts([1_000, 2_000, 3_000, 4_000, 5_000]) });
        };
        expect((await refreshTargetStats()).creators).toBe(1);
        expect(graphCalls("/published_posts")).toHaveLength(3);
        expect(await profileOf("creator_asset", a.page.id)).toMatchObject({ statsSource: "creator_grant", medianEngagements: 52, medianViews: null, viewPosts: 0 });

        // Another creator's page, read after a's: a's refusal says nothing about b's grant.
        const b = await creatorWithPage("facebook_page");
        calls = [];
        await refreshTargetStats();
        const bCalls = graphCalls("/published_posts").filter((c) => pageOf(c) === b.page.metaId);
        expect(bCalls).toHaveLength(1);
        expect(bCalls[0].query.get("fields")).toContain("insights.metric(post_media_view)");
        expect(await profileOf("creator_asset", b.page.id)).toMatchObject({ medianViews: 3_000, viewPosts: 5 });

        // a's next read starts at the field set that worked for a's token: one call.
        await prisma.campaignTargetProfile.update({ where: { targetType_targetId: { targetType: "creator_asset", targetId: a.page.id } }, data: { statsAttemptedAt: ago(2 * DAY) } });
        calls = [];
        await refreshTargetStats();
        const aCalls = graphCalls("/published_posts").filter((c) => pageOf(c) === a.page.metaId);
        expect(aCalls.map((c) => c.query.get("fields"))).toEqual(["id,created_time,permalink_url,likes.summary(true).limit(0)"]);
      });

      it("Facebook: a 'retry later' keeps the page's figure and stamps nothing; only the third in a row counts as a refusal", async () => {
        const { page } = await creatorWithPage("facebook_page");
        const fetchedAt = ago(30 * HOUR);
        await seedProfile("creator_asset", page.id, "facebook", { ...MEASURED, statsSource: "creator_grant", statsFetchedAt: fetchedAt, statsAttemptedAt: fetchedAt });
        route = (c) => {
          if (!c.path.endsWith("/published_posts")) return unexpected();
          if ((c.query.get("fields") ?? "").includes("insights")) return graphError(2, "An unexpected error has occurred. Please retry your request later.", {}, 500);
          return json({ data: fbPagePosts([null, null, null]) });
        };
        for (let i = 1; i <= 2; i++) {
          calls = [];
          await refreshTargetStats();
          expect(graphCalls("/published_posts"), `run ${i}`).toHaveLength(1);
          const row = await profileOf("creator_asset", page.id);
          expect(row).toMatchObject({ medianViews: 40_000, statsError: null });
          expect(row!.statsAttemptedAt!.toISOString()).toBe(fetchedAt.toISOString());
        }
        // The third "retry later" in a row: the views field set is treated as refused.
        calls = [];
        await refreshTargetStats();
        expect(graphCalls("/published_posts")).toHaveLength(2);
        expect(await profileOf("creator_asset", page.id)).toMatchObject({ medianViews: null, medianEngagements: 56 });
      });

      it('Facebook: "reduce the amount of data" reads once more with 10 posts', async () => {
        const { page } = await creatorWithPage("facebook_page");
        route = (c) => {
          if (!c.path.endsWith("/published_posts")) return unexpected();
          if (c.query.get("limit") === "20") return graphError(1, "Please reduce the amount of data you're asking for, then retry your request");
          return json({ data: fbPagePosts([1_000, 2_000, 3_000]) });
        };
        await refreshTargetStats();
        expect(graphCalls("/published_posts").map((c) => c.query.get("limit"))).toEqual(["20", "10"]);
        expect(await profileOf("creator_asset", page.id)).toMatchObject({ statsSource: "creator_grant", medianViews: 2_000, viewPosts: 3 });
      });

      it("Instagram added by link: business discovery through one of our accounts, every 72 h; an account Instagram no longer shows is cleared", async () => {
        const conn = await seedMetaConnection("OUR_IG_TOKEN");
        await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT", { metaId: "1784CALLER000001", selected: false });
        const creator = await seedCreator();
        const page = await seedCreatorPage(creator.id, null, "instagram_account", { source: "link", verifiedAt: new Date(), canPublish: false, username: "asha.eats" });
        const reels = [1_000, 2_000, 3_000, 4_000, 5_000].map((v, i) => ({
          id: `r${i}`,
          timestamp: ago((3 + i) * DAY).toISOString(),
          media_type: "VIDEO",
          media_product_type: "REELS",
          like_count: 10,
          comments_count: 1,
          view_count: v,
        }));
        const photo = { id: "ph", timestamp: ago(9 * DAY).toISOString(), media_type: "IMAGE", media_product_type: "FEED", like_count: 5, comments_count: 1, view_count: 99_999 };
        route = (c) => {
          if (c.path !== "/1784CALLER000001" || !c.query.get("fields")!.includes("business_discovery.username(asha.eats)")) return unexpected();
          return json({ business_discovery: { followers_count: 80_000, media: { data: [...reels, photo], paging: {} } } });
        };
        const out = await refreshTargetStats();
        expect(out.creators).toBe(1);
        expect(graphCalls()).toHaveLength(1);
        expect(graphCalls()[0].query.get("access_token")).toBe("OUR_IG_TOKEN");
        // Only reels carry a view count here (a photo's is ignored).
        expect(await profileOf("creator_asset", page.id)).toMatchObject({ statsSource: "business_discovery", medianViews: 3_000, viewPosts: 5, postsSampled: 6 });
        const detail = await as(adminToken).get(`/admin/creators/${creator.id}`);
        expect(detail.body.data.assets[0].statsNote).toBe(BUSINESS_DISCOVERY_NOTE);

        await refreshTargetStats();
        expect(graphCalls()).toHaveLength(1); // read within 72 h

        await prisma.campaignTargetProfile.update({ where: { targetType_targetId: { targetType: "creator_asset", targetId: page.id } }, data: { statsAttemptedAt: ago(73 * HOUR) } });
        route = () => graphError(110, "(#110) Invalid user id");
        await refreshTargetStats();
        expect(await profileOf("creator_asset", page.id)).toMatchObject({
          statsSource: null,
          medianViews: null,
          postsSampled: 0,
          byFormat: null,
          statsError: "Instagram no longer shows this account publicly",
        });
      });

      it("an account throttle skips that page only — stamps nothing — while another creator's page is read", async () => {
        const throttled = await creatorWithPage("facebook_page");
        const fine = await creatorWithPage("facebook_page");
        const attempted = ago(21 * HOUR);
        await seedProfile("creator_asset", throttled.page.id, "facebook", { ...MEASURED, statsSource: "creator_grant", statsFetchedAt: attempted, statsAttemptedAt: attempted });
        route = (c) => {
          if (pageOf(c) === throttled.page.metaId) return graphError(80001, "There have been too many calls to this Page account");
          if (pageOf(c) === fine.page.metaId) return json({ data: fbPagePosts([1_000, 2_000, 3_000]) });
          return unexpected();
        };
        const out = await refreshTargetStats();
        expect(out).toMatchObject({ creators: 1, failed: 0, rateLimited: false });
        const row = await profileOf("creator_asset", throttled.page.id);
        expect(row).toMatchObject({ medianViews: 40_000, statsError: null, statsSource: "creator_grant" });
        expect(row!.statsAttemptedAt!.toISOString()).toBe(attempted.toISOString());
        expect(await profileOf("creator_asset", fine.page.id)).toMatchObject({ statsSource: "creator_grant", medianViews: 2_000 });
      });

      it("Meta's app limit stops the run and pauses the next one; nothing is stamped", async () => {
        await creatorWithPage("facebook_page");
        await creatorWithPage("facebook_page");
        route = () => graphError(4, "Application request limit reached");
        const out = await refreshTargetStats();
        expect(out.rateLimited).toBe(true);
        expect(graphCalls()).toHaveLength(1);
        expect(marketplaceGraphPaused()).toBe(true);
        expect(await prisma.campaignTargetProfile.count()).toBe(0);
        await refreshTargetStats();
        expect(graphCalls()).toHaveLength(1);
      });

      it("a token Meta no longer accepts: that connection's other pages are skipped and the connection itself is never written", async () => {
        const creator = await seedCreator();
        const conn = await seedCreatorConnection(creator.id);
        const ig = await seedCreatorPage(creator.id, conn.id, "instagram_account");
        const fb = await seedCreatorPage(creator.id, conn.id, "facebook_page");
        const attempted = ago(21 * HOUR); // read after the Instagram page (never read comes first)
        await seedProfile("creator_asset", fb.id, "facebook", { statsAttemptedAt: attempted });
        route = (c) => (c.path === `/${ig.metaId}/media` ? graphError(190, "Error validating access token: The session has been invalidated", { error_subcode: 460 }) : unexpected());
        const out = await refreshTargetStats();
        expect(out).toMatchObject({ creators: 0, failed: 1 });
        expect(graphCalls()).toHaveLength(1);
        expect(graphCalls("/published_posts")).toHaveLength(0);
        expect(await profileOf("creator_asset", ig.id)).toMatchObject({ statsError: "Meta no longer accepts this connection's token — it needs reconnecting", statsSource: null });
        expect((await profileOf("creator_asset", fb.id))!.statsAttemptedAt!.toISOString()).toBe(attempted.toISOString());
        expect(await prisma.creatorConnection.findUniqueOrThrow({ where: { id: conn.id } })).toMatchObject({ status: "ACTIVE", revokedAt: null });
        expect(await prisma.metaConnection.count()).toBe(0);
      });

      it("rotation reaches every page: two runs with room for two pages each read four different pages", async () => {
        const creator = await seedCreator();
        const conn = await seedCreatorConnection(creator.id);
        const pages = [];
        for (let i = 0; i < 4; i++) pages.push(await seedCreatorPage(creator.id, conn.id, "facebook_page"));
        route = (c) => (c.path.endsWith("/published_posts") ? json({ data: fbPagePosts([1_000, 2_000, 3_000]) }) : unexpected());
        const t0 = new Date();
        const first = await refreshTargetStats({ now: t0, creatorBudget: makeBudget(2) });
        expect(first.creators).toBe(2);
        // Next day: every page is due again; those never read go first.
        const second = await refreshTargetStats({ now: new Date(t0.getTime() + 21 * HOUR), creatorBudget: makeBudget(2) });
        expect(second.creators).toBe(2);
        expect(new Set(graphCalls("/published_posts").map(pageOf))).toEqual(new Set(pages.map((p) => p.metaId)));
      });

      it("never reads rejected, suspended or closed creators, nor a Page we lost access to; a creator still setting up is read once a week", async () => {
        for (const status of ["rejected", "suspended", "closed"]) await creatorWithPage("facebook_page", status);
        // creator-metrics found this Page's token dead: not worth a call every run.
        await creatorWithPage("facebook_page", "approved", { metricsError: "Facebook no longer gives us access to this Page." });
        const recent = await creatorWithPage("facebook_page", "draft");
        const stale = await creatorWithPage("facebook_page", "draft");
        await seedProfile("creator_asset", recent.page.id, "facebook", { statsAttemptedAt: ago(2 * DAY) });
        await seedProfile("creator_asset", stale.page.id, "facebook", { statsAttemptedAt: ago(8 * DAY) });
        route = (c) => (c.path.endsWith("/published_posts") ? json({ data: fbPagePosts([1_000, 2_000, 3_000]) }) : unexpected());
        await refreshTargetStats();
        expect(graphCalls().map(pageOf)).toEqual([stale.page.metaId]);
      });

      it("creator pages are left alone while the portal, its jobs or the creator Meta app are off — our own pages are still measured", async () => {
        const conn = await seedMetaConnection();
        const fb = await seedMetaAsset(conn.id, "FACEBOOK_PAGE");
        const { page } = await creatorWithPage("facebook_page");
        route = (c) => (c.path.endsWith("/published_posts") ? json({ data: fbPagePosts([1_000, 2_000, 3_000]) }) : unexpected());
        for (const [key, value] of [["CREATORS_ENABLED", "0"], ["CREATOR_CRONS_ENABLED", "0"], ["META_CREATOR_REDIRECT_URI", ""]] as const) {
          creatorEnv();
          vi.stubEnv(key, value);
          await refreshTargetStats();
          expect(graphCalls()).toHaveLength(0);
          expect(await profileOf("creator_asset", page.id)).toBeNull();
        }
        expect(await profileOf("meta_asset", fb.id)).toMatchObject({ statsSource: "meta_posts", postsSampled: 0 });
      });
    });

    describe("YouTube", () => {
      const CH = "UCabcdefghijklmnopqrstuv";

      async function networkChannel(handle = CH) {
        const platform = await prisma.platform.upsert({ where: { slug: "youtube" }, create: { name: "YouTube", slug: "youtube" }, update: {} });
        return prisma.socialAccount.create({ data: { handle, displayName: `Channel ${handle.slice(-4)}`, platformId: platform.id, status: "ACTIVE", followerCount: 900_000 } });
      }

      it("without a key nothing is attempted or stamped", async () => {
        const ch = await networkChannel();
        const creator = await seedCreator();
        const page = await seedCreatorPage(creator.id, null, "youtube_channel", { source: "link", verifiedAt: new Date(), canPublish: false });
        await refreshTargetStats();
        expect(ytCalls()).toHaveLength(0);
        expect(await profileOf("social_account", ch.id)).toBeNull();
        expect(await profileOf("creator_asset", page.id)).toBeNull();
      });

      it("reads the uploads playlist and the videos' statistics: Shorts are reels, long videos are posts", async () => {
        vi.stubEnv("YOUTUBE_API_KEY", "yt-key");
        const ch = await networkChannel();
        const published = (days: number) => ago(days * DAY).toISOString();
        route = (c) => {
          if (c.host !== "www.googleapis.com") return unexpected();
          if (c.path === "/youtube/v3/channels") return json({ items: [{ id: CH, contentDetails: { relatedPlaylists: { uploads: "UUabcdefghijklmnopqrstuv" } } }] });
          if (c.path === "/youtube/v3/playlistItems") {
            return json({
              items: [
                { contentDetails: { videoId: "v0", videoPublishedAt: published(1) } }, // still collecting views
                ...[1, 2, 3, 4, 5, 6].map((i) => ({ contentDetails: { videoId: `v${i}`, videoPublishedAt: published(2 + i) } })),
                { contentDetails: { videoId: "v7", videoPublishedAt: published(100) } }, // too old
              ],
            });
          }
          if (c.path === "/youtube/v3/videos") {
            const short = (id: string, views: number) => ({ id, statistics: { viewCount: String(views), likeCount: "10", commentCount: "1" }, contentDetails: { duration: "PT45S" } });
            const long = (id: string, views: number, likes?: number) => ({ id, statistics: { viewCount: String(views), ...(likes != null ? { likeCount: String(likes) } : {}), commentCount: "2" }, contentDetails: { duration: "PT12M" } });
            return json({ items: [short("v1", 1_000), short("v2", 2_000), short("v3", 3_000), long("v4", 10_000, 50), long("v5", 20_000, 60), long("v6", 30_000)] });
          }
          return unexpected();
        };
        const out = await refreshTargetStats();
        expect(out).toMatchObject({ youtube: 1, ytUnitsUsed: 3 });
        expect(ytCalls().every((c) => c.query.get("key") === "yt-key")).toBe(true);
        expect(ytCalls().find((c) => c.path === "/youtube/v3/videos")!.query.get("id")).toBe("v1,v2,v3,v4,v5,v6");
        const row = await profileOf("social_account", ch.id);
        expect(row).toMatchObject({ statsSource: "youtube_api", postsSampled: 6, viewPosts: 6, medianViews: 6_500, platform: "youtube" });
        const byFormat = row!.byFormat as Record<string, { views: number }>;
        expect(byFormat.reel.views).toBe(2_000);
        expect(byFormat.post.views).toBe(20_000);
      });

      it("a quota refusal stops YouTube for the day and stamps nothing it didn't read", async () => {
        vi.stubEnv("YOUTUBE_API_KEY", "yt-key");
        const a = await networkChannel(CH);
        const b = await networkChannel("UCzyxwvutsrqponmlkjihgfe");
        route = (c) => (c.host === "www.googleapis.com" ? json({ error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded" }] } }, 403) : unexpected());
        const out = await refreshTargetStats();
        expect(out).toMatchObject({ youtube: 0, failed: 0, ytUnitsUsed: 1 });
        expect(await profileOf("social_account", a.id)).toBeNull();
        expect(await profileOf("social_account", b.id)).toBeNull();
        await refreshTargetStats();
        expect(ytCalls()).toHaveLength(1);
      });

      it("Google failing (503 backendError) stops YouTube for the run and stamps nothing; the next run reads again", async () => {
        vi.stubEnv("YOUTUBE_API_KEY", "yt-key");
        const a = await networkChannel(CH);
        const b = await networkChannel("UCzyxwvutsrqponmlkjihgfe");
        route = (c) => (c.host === "www.googleapis.com" ? json({ error: { code: 503, message: "The service is currently unavailable.", errors: [{ reason: "backendError" }] } }, 503) : unexpected());
        const out = await refreshTargetStats();
        expect(out).toMatchObject({ youtube: 0, failed: 0, ytUnitsUsed: 1 });
        expect(await profileOf("social_account", a.id)).toBeNull();
        expect(await profileOf("social_account", b.id)).toBeNull();
        // Not a spent quota: the next run asks again.
        await refreshTargetStats();
        expect(ytCalls()).toHaveLength(2);
      });
    });

    describe("the job", () => {
      it("one pass at a time, and a kill switch", async () => {
        const conn = await seedMetaConnection();
        await seedMetaAsset(conn.id, "INSTAGRAM_ACCOUNT", { metaId: "17841400000000009" });
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        route = async (c) => {
          if (c.path !== "/17841400000000009/media") return unexpected();
          await gate;
          return json({ data: igMedia([1_000, 2_000, 3_000]) });
        };
        const first = runTargetStatsJob();
        await vi.waitFor(() => expect(graphCalls("/media")).toHaveLength(1));
        await runTargetStatsJob(); // returns at once: a pass is running
        expect(graphCalls("/media")).toHaveLength(1);
        release();
        await first;
        expect(graphCalls("/media")).toHaveLength(1);

        await prisma.campaignTargetProfile.deleteMany();
        vi.stubEnv("TARGET_STATS_ENABLED", "0");
        await runTargetStatsJob();
        expect(graphCalls("/media")).toHaveLength(1);
        expect(await prisma.campaignTargetProfile.count()).toBe(0);
      });
    });
  });

  // ── Deletion ──────────────────────────────────────────────────────────────────────────────

  describe("deleting creator pages deletes their figures", () => {
    it("the 30-day purge removes the profiles of pages gone for 30 days — a booked page's too, whose row stays — and never touches live pages or ours", async () => {
      const creator = await seedCreator();
      const conn = await seedCreatorConnection(creator.id);
      const old = ago(40 * DAY);
      const gone = await seedCreatorPage(creator.id, conn.id, "facebook_page", { disconnectedAt: old });
      const booked = await seedCreatorPage(creator.id, conn.id, "facebook_page", { disconnectedAt: old });
      const revoked = await seedCreatorConnection(creator.id);
      await prisma.creatorConnection.update({ where: { id: revoked.id }, data: { revokedAt: old } });
      const cascaded = await seedCreatorPage(creator.id, revoked.id, "instagram_account");
      const live = await seedCreatorPage(creator.id, conn.id, "facebook_page");
      const metaConn = await seedMetaConnection();
      const ours = await seedMetaAsset(metaConn.id, "FACEBOOK_PAGE");
      for (const p of [gone, booked, live]) await seedProfile("creator_asset", p.id, "facebook", { languages: ["hi"] });
      await seedProfile("creator_asset", cascaded.id, "instagram", { languages: ["hi"] });
      await seedProfile("meta_asset", ours.id, "facebook", { languages: ["hi"] });
      const card = await prisma.campaignRateCard.create({ data: { targetType: "creator_asset", targetId: booked.id, platform: "facebook", format: "post", pricePaise: 10_000, active: false } });
      const booking = await prisma.campaignBooking.create({ data: { clientId, name: "X", brand: "B", status: "draft", format: "post" } });
      await prisma.campaignBookingItem.create({
        data: { bookingId: booking.id, rateCardId: card.id, targetType: "creator_asset", targetId: booked.id, platform: "facebook", format: "post", accountName: "Asha Eats", accountHandle: "ashaeats", pricePaise: 10_000 },
      });

      const out = await purgeCreatorPageData();
      expect(out).toEqual({ assets: 1, connections: 1 });
      expect(await profileOf("creator_asset", gone.id)).toBeNull();
      expect(await profileOf("creator_asset", cascaded.id)).toBeNull();
      // The booking keeps its page row; the page's figures go (the privacy page promises it).
      expect(await prisma.creatorAsset.findUnique({ where: { id: booked.id } })).not.toBeNull();
      expect(await profileOf("creator_asset", booked.id)).toBeNull();
      expect(await profileOf("creator_asset", live.id)).not.toBeNull();
      expect(await profileOf("meta_asset", ours.id)).not.toBeNull();
    });

    it("a Meta data-deletion request deletes the pages' profiles with the pages", async () => {
      const creator = await seedCreator();
      const conn = await seedCreatorConnection(creator.id, "TOKEN", "meta-user-to-delete");
      const page = await seedCreatorPage(creator.id, conn.id, "facebook_page");
      const other = await creatorWithPage("facebook_page");
      await seedProfile("creator_asset", page.id, "facebook", { languages: ["hi"] });
      await seedProfile("creator_asset", other.page.id, "facebook", { languages: ["hi"] });

      // Booked posts on both pages: one measured through the creator's login, one not measured yet.
      const booking = await prisma.campaignBooking.create({ data: { clientId, name: "X", brand: "B", status: "completed", format: "post" } });
      const later = await prisma.campaignBooking.create({ data: { clientId, name: "Y", brand: "B", status: "completed", format: "post" } });
      const item = async (targetId: string, bookingId = booking.id) => {
        const card = await prisma.campaignRateCard.upsert({
          where: { targetType_targetId_format: { targetType: "creator_asset", targetId, format: "post" } },
          create: { targetType: "creator_asset", targetId, platform: "facebook", format: "post", pricePaise: 10_000, active: false },
          update: {},
        });
        return prisma.campaignBookingItem.create({
          data: { bookingId, rateCardId: card.id, targetType: "creator_asset", targetId, platform: "facebook", format: "post", accountName: "Asha Eats", accountHandle: "ashaeats", pricePaise: 10_000, status: "posted_manual", permalink: "https://www.facebook.com/ashaeats/posts/1", postedAt: ago(3 * DAY) },
        });
      };
      const measured = await item(page.id);
      const notYet = await item(page.id, later.id);
      const othersPost = await item(other.page.id);
      for (const i of [measured, othersPost]) {
        await prisma.campaignItemStat.create({ data: { itemId: i.id, bookingId: booking.id, views: 61_000, likes: 2_400, comments: 80, source: "creator_grant", fetchedAt: ago(DAY), nextFetchAt: ago(-DAY), remoteRef: "123_456" } });
      }
      // The typical views frozen at checkout for each post (read through the same login for this page).
      const frozen = { views: 48_000, basis: "format", posts: 12 };
      await prisma.campaignBooking.update({ where: { id: booking.id }, data: { pricingSnapshot: { gst: { totalPaise: 1 }, expectedViews: { [measured.id]: frozen, [othersPost.id]: frozen } } } });

      await handleDataDeletion("meta-user-to-delete");
      expect(await prisma.creatorAsset.findUnique({ where: { id: page.id } })).toBeNull();
      expect(await profileOf("creator_asset", page.id)).toBeNull();
      expect(await profileOf("creator_asset", other.page.id)).not.toBeNull();
      // The numbers we read through that login are gone and reading stops for good — also for the
      // post not measured yet; another creator's post keeps its numbers.
      for (const i of [measured, notYet]) {
        expect(await prisma.campaignItemStat.findUnique({ where: { itemId: i.id } })).toMatchObject({
          views: null, likes: null, comments: null, source: null, fetchedAt: null, nextFetchAt: null, remoteRef: null,
        });
      }
      expect(await prisma.campaignItemStat.findUnique({ where: { itemId: othersPost.id } })).toMatchObject({ views: 61_000, source: "creator_grant" });
      // The brand no longer sees the expected views of that creator's post; the rest of the snapshot stays.
      const snap = (await prisma.campaignBooking.findUniqueOrThrow({ where: { id: booking.id } })).pricingSnapshot as Record<string, any>;
      expect(snap.expectedViews).toEqual({ [othersPost.id]: { views: 48_000, basis: "format", posts: 12 } });
      expect(snap.gst).toEqual({ totalPaise: 1 });
    });
  });
});
