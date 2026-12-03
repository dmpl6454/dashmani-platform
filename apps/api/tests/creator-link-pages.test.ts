/**
 * creator-link-pages.test.ts — creator pages added by LINK (Instagram / YouTube / X, 2026-11-30):
 *  • add by link → a code to put in the bio; Check reads the bio (Instagram via Meta's business
 *    lookup, YouTube via the Data API) and verifies; X is verified by staff;
 *  • an unverified page can't be priced, switched on or count for review; a verified one can,
 *    and Facebook isn't needed at all;
 *  • a page proven by another creator is never taken; an unproven claim is;
 *  • our own network pages are flagged; Instagram personal accounts are refused with a clear reason.
 * Meta and YouTube are fakes; Postgres is real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import { hash } from "bcrypt";
import { prisma } from "@dashmani/db";
import "./setup";

vi.mock("../src/services/email.service", async (orig) => {
  const actual = await orig<typeof import("../src/services/email.service")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ messageId: "test" })), notifyAdminByEmail: vi.fn(async () => null) };
});

import app from "../src/app";
import { notifyAdminByEmail } from "../src/services/email.service";
import { __setGraphFetchForTesting } from "../src/services/social-insights/meta-followers";
import { parseInstagram, parseX } from "../src/services/creator/creator-link-pages.service";
import { createTestUser, generateToken, generateCreatorToken } from "./helpers";
import { encryptToken } from "../src/utils/token-crypto";
import { __setInstagramLookupFetchForTesting } from "../src/services/creator/instagram-lookup";

// ── Fakes ─────────────────────────────────────────────────────────────────────────────────────
const igProfiles = new Map<string, { id: string; name: string; biography: string; followers_count: number }>();
const ytChannels = new Map<string, { id: string; title: string; description: string; customUrl: string; subs: string }>();

function installFakes() {
  __setGraphFetchForTesting((async (path: string, params?: Record<string, unknown>) => {
    if (path === "me/accounts") return { ok: true, rateLimited: false, status: 200, data: { data: [{ id: "pg1", instagram_business_account: { id: "17800000000000001" } }] } };
    const m = String(params?.fields ?? "").match(/business_discovery\.username\(([^)]+)\)/);
    const p = m ? igProfiles.get(m[1]) : undefined;
    if (!p) return { ok: false, rateLimited: false, status: 400, error: "(#110) Cannot find User" };
    return { ok: true, rateLimited: false, status: 200, data: { business_discovery: { username: m![1], profile_picture_url: null, ...p } } };
  }) as never);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname !== "www.googleapis.com") return new Response("{}", { status: 500 });
    const key = url.searchParams.get("id") ?? url.searchParams.get("forHandle") ?? "";
    const ch = [...ytChannels.values()].find((c) => c.id === key || c.customUrl.toLowerCase() === `@${key.replace(/^@/, "").toLowerCase()}`);
    const items = ch ? [{ id: ch.id, snippet: { title: ch.title, description: ch.description, customUrl: ch.customUrl }, statistics: { subscriberCount: ch.subs } }] : [];
    return new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

let n = 0;
async function seedCreator(status = "draft") {
  const c = await prisma.creator.create({
    data: { email: `link-${Date.now()}-${++n}@creators.test`, passwordHash: await hash("x", 4), name: "Ravi K", status, emailVerifiedAt: new Date(), termsAcceptedAt: new Date() },
  });
  return { c, auth: `Bearer ${generateCreatorToken(c.id, c.email)}` };
}
const add = (auth: string, platform: string, link: string) => request(app).post("/v1/creator/pages/links").set("Authorization", auth).send({ platform, link });
const check = (auth: string, id: string) => request(app).post(`/v1/creator/pages/links/${id}/check`).set("Authorization", auth);

describe("creator pages added by link", () => {
  beforeEach(() => {
    vi.stubEnv("CREATORS_ENABLED", "1");
    vi.stubEnv("YOUTUBE_API_KEY", "yt-key");
    igProfiles.clear();
    ytChannels.clear();
    installFakes();
  });
  afterEach(() => {
    __setGraphFetchForTesting(null);
    __setInstagramLookupFetchForTesting(null);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("parses profile links and refuses post links", () => {
    expect(parseInstagram("https://www.instagram.com/Ravi.Eats/?hl=en")).toBe("ravi.eats");
    expect(parseInstagram("@ravi_eats")).toBe("ravi_eats");
    expect(parseInstagram("https://www.instagram.com/reel/abc123/")).toBeNull();
    expect(parseInstagram("https://x.com/ravi")).toBeNull();
    expect(parseX("https://twitter.com/RaviK")).toBe("ravik");
    expect(parseX("x.com/home")).toBeNull();
  });

  it("Instagram: add → code → not in bio yet → in bio → verified; then it can be priced and sent for review, no Facebook needed", async () => {
    igProfiles.set("ravi.eats", { id: "17841400000000099", name: "Ravi Eats", biography: "Food in Pune", followers_count: 52_000 });
    const { c, auth } = await seedCreator();

    const r = await add(auth, "instagram", "https://instagram.com/ravi.eats");
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ kind: "instagram_account", source: "link", linkStatus: "needs_code", name: "Ravi Eats", followerCount: 52_000 });
    const code: string = r.body.data.verifyCode;
    expect(code).toMatch(/^DS-[A-Z2-9]{6}$/);
    const id: string = r.body.data.id;

    // Unverified: no price, not counted.
    const priceEarly = await request(app).put("/v1/creator/prices").set("Authorization", auth).send({ prices: [{ assetId: id, format: "reel", pricePaise: 2_000_00 }] });
    expect(priceEarly.status).toBe(409);
    expect(priceEarly.body.error.code).toBe("NOT_VERIFIED");
    const miss = await check(auth, id);
    expect(miss.body.data.linkStatus).toBe("needs_code");
    expect(miss.body.data.verifyError).toContain(code);

    igProfiles.get("ravi.eats")!.biography = `Food in Pune · ${code.toLowerCase()}`;
    await prisma.creatorAsset.update({ where: { id }, data: {} }); // (cooldown is per process; move it)
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const hit = await check(auth, id);
    vi.restoreAllMocks();
    installFakes();
    expect(hit.body.data).toMatchObject({ linkStatus: "verified", verifyCode: null });

    const me = await request(app).get("/v1/creator/me").set("Authorization", auth);
    expect(me.body.data.checklist).toMatchObject({ connected: true, linkPages: 1, publishablePages: 1 });

    const priced = await request(app).put("/v1/creator/prices").set("Authorization", auth).send({ prices: [{ assetId: id, format: "reel", pricePaise: 2_000_00 }] });
    expect(priced.status).toBe(200);
    const sent = await request(app).post("/v1/creator/me/submit").set("Authorization", auth);
    expect(sent.status).toBe(200);
    expect((await prisma.creator.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("in_review");
  });

  it("Instagram personal accounts are refused with how to fix it", async () => {
    const { auth } = await seedCreator();
    const r = await add(auth, "instagram", "@personal.only");
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("IG_NOT_PROFESSIONAL");
    expect(r.body.error.message).toMatch(/Professional/);
  });

  it("YouTube: verified from the channel description; priced for Shorts and videos only", async () => {
    ytChannels.set("c", { id: "UCabcdefghijklmnopqrstuv", title: "Ravi Cooks", description: "Recipes", customUrl: "@ravicooks", subs: "12000" });
    const { auth } = await seedCreator();
    const r = await add(auth, "youtube", "https://www.youtube.com/@ravicooks");
    expect(r.status).toBe(201);
    const id = r.body.data.id;
    ytChannels.get("c")!.description = `Recipes\n${r.body.data.verifyCode}`;
    expect((await check(auth, id)).body.data.linkStatus).toBe("verified");

    const prices = await request(app).get("/v1/creator/prices").set("Authorization", auth);
    const page = prices.body.data.find((p: { assetId: string }) => p.assetId === id);
    expect(page.prices.map((p: { format: string }) => p.format)).toEqual(["reel", "post"]);
    const carousel = await request(app).put("/v1/creator/prices").set("Authorization", auth).send({ prices: [{ assetId: id, format: "carousel", pricePaise: 1_000_00 }] });
    expect(carousel.status).toBe(400);
  });

  it("X: Check asks our team (one alert), staff mark it verified; X pages are priced but not offered to brands yet", async () => {
    const { c, auth } = await seedCreator("approved");
    const r = await add(auth, "x", "https://x.com/RaviK");
    expect(r.body.data).toMatchObject({ kind: "x_account", linkStatus: "staff_check", name: "@ravik" });
    const id = r.body.data.id;
    vi.mocked(notifyAdminByEmail).mockClear();
    await check(auth, id);
    expect(vi.mocked(notifyAdminByEmail)).toHaveBeenCalledTimes(1);

    const staff = await createTestUser({ name: "Staff" });
    const admin = `Bearer ${generateToken(staff.id, staff.email, ["Admin"])}`;
    const ok = await request(app).put(`/v1/admin/creators/${c.id}/assets/${id}/verified`).set("Authorization", admin).send({ verified: true });
    expect(ok.status).toBe(200);
    const row = await prisma.creatorAsset.findUniqueOrThrow({ where: { id } });
    expect(row.verifiedAt).not.toBeNull();
    expect(row.verifiedById).toBe(staff.id);

    const prices = await request(app).get("/v1/creator/prices").set("Authorization", auth);
    const page = prices.body.data.find((p: { assetId: string }) => p.assetId === id);
    expect(page).toMatchObject({ kind: "x_account", bookableKind: false });
    expect(page.prices.map((p: { format: string }) => p.format)).toEqual(["post"]);
  });

  it("an unverified page can't be switched on by staff; a verified one can", async () => {
    igProfiles.set("ravi.eats", { id: "17841400000000099", name: "Ravi Eats", biography: "", followers_count: 1 });
    const { c, auth } = await seedCreator("approved");
    const id = (await add(auth, "instagram", "@ravi.eats")).body.data.id;
    const staff = await createTestUser({ name: "Staff" });
    const admin = `Bearer ${generateToken(staff.id, staff.email, ["Admin"])}`;
    const refused = await request(app).put(`/v1/admin/creators/${c.id}/assets/${id}`).set("Authorization", admin).send({ enabled: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details[0].message).toBe("not_verified");
    await prisma.creatorAsset.update({ where: { id }, data: { verifiedAt: new Date() } });
    const on = await request(app).put(`/v1/admin/creators/${c.id}/assets/${id}`).set("Authorization", admin).send({ enabled: true });
    expect(on.status).toBe(200);
  });

  it("a page proven by another creator is never taken; an unproven claim is", async () => {
    igProfiles.set("ravi.eats", { id: "17841400000000099", name: "Ravi Eats", biography: "", followers_count: 1 });
    const a = await seedCreator();
    const b = await seedCreator();
    const first = await add(a.auth, "instagram", "@ravi.eats");
    // A hasn't proven it: B can take the claim (and must prove it with B's own code).
    const takeover = await add(b.auth, "instagram", "@ravi.eats");
    expect(takeover.status).toBe(201);
    expect(takeover.body.data.id).toBe(first.body.data.id);
    expect(takeover.body.data.verifyCode).not.toBe(first.body.data.verifyCode);
    // Once B proves it, A can't take it back.
    await prisma.creatorAsset.update({ where: { id: first.body.data.id }, data: { verifiedAt: new Date() } });
    const refused = await add(a.auth, "instagram", "@ravi.eats");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("CLAIMED_ELSEWHERE");
  });

  it("one of OUR network pages is flagged and never offered", async () => {
    ytChannels.set("c", { id: "UCnetworknetworknetwork1", title: "Inde News", description: "", customUrl: "@indenews", subs: "100" });
    const platform = await prisma.platform.create({ data: { name: "YouTube", slug: "youtube" } });
    await prisma.socialAccount.create({ data: { handle: "indenews", displayName: "Inde News", platformId: platform.id, profileUrl: "https://www.youtube.com/channel/UCnetworknetworknetwork1" } });
    const { auth } = await seedCreator();
    const r = await add(auth, "youtube", "@indenews");
    expect(r.status).toBe(201);
    expect(r.body.data.networkDuplicate).toBe(true);
  });

  // 2026-12-03: the System User token was invalidated (Meta 190/460) and every Instagram add
  // answered "We couldn't reach Instagram". The lookup now falls back to a staff Facebook login.
  describe("Instagram lookup when the System User token is dead", () => {
    const deadSystemToken = () =>
      __setGraphFetchForTesting((async () => ({ ok: false, rateLimited: false, status: 400, error: "Error validating access token: session invalidated" })) as never);

    async function seedStaffConnection(status = "ACTIVE") {
      const staff = await createTestUser({ email: `ig-staff-${Date.now()}-${++n}@test.com` });
      const conn = await prisma.metaConnection.create({
        data: { metaUserId: `mu-ig-${n}`, connectedById: staff.id, status, userTokenEnc: encryptToken("STAFF_USER_TOKEN") },
      });
      await prisma.metaAsset.create({ data: { connectionId: conn.id, kind: "INSTAGRAM_ACCOUNT", metaId: "17800000000000099", name: "Our IG" } });
    }

    it("adds the page through a staff Facebook login", async () => {
      deadSystemToken();
      await seedStaffConnection();
      const seen: Array<{ path: string; token: string }> = [];
      __setInstagramLookupFetchForTesting(async (path, params, token) => {
        seen.push({ path, token });
        const m = String(params.fields).match(/business_discovery\.username\(([^)]+)\)/);
        if (m?.[1] !== "bollywoodreporterhd") return { ok: false, rateLimited: false, authInvalid: false, status: 400, usage: null, error: "(#110)" };
        return { ok: true, rateLimited: false, authInvalid: false, status: 200, usage: null, data: { business_discovery: { id: "17841406885551962", username: "bollywoodreporterhd", name: "Bollywood Reporter", biography: "#bollywood", followers_count: 19077 } } };
      });
      const { auth } = await seedCreator();
      const r = await add(auth, "instagram", "https://www.instagram.com/bollywoodreporterhd/");
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ kind: "instagram_account", name: "Bollywood Reporter", followerCount: 19077, linkStatus: "needs_code" });
      expect(seen).toEqual([{ path: "17800000000000099", token: "STAFF_USER_TOKEN" }]);
    });

    it("a personal account through the fallback is still 'not professional', not 'couldn't reach'", async () => {
      deadSystemToken();
      await seedStaffConnection();
      __setInstagramLookupFetchForTesting(async () => ({ ok: false, rateLimited: false, authInvalid: false, status: 400, usage: null, error: "(#110)" }));
      const { auth } = await seedCreator();
      const r = await add(auth, "instagram", "@personal.only");
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("IG_NOT_PROFESSIONAL");
    });

    it("says 'couldn't reach Instagram' only when every path fails", async () => {
      deadSystemToken();
      await seedStaffConnection("NEEDS_REAUTH"); // not used
      await seedStaffConnection();
      __setInstagramLookupFetchForTesting(async () => ({ ok: false, rateLimited: false, authInvalid: true, status: 400, usage: null, error: "190" }));
      const { auth } = await seedCreator();
      const r = await add(auth, "instagram", "@ravi.eats");
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("LOOKUP_BUSY");
    });
  });
});
