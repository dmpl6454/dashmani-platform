import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "@dashmani/db";
import { todayIST, istMidnight } from "@dashmani/shared";
import { createTestUser, generateClientToken, generateToken } from "./helpers";
import "./setup";

let seq = 0;

async function makeClient(name: string) {
  return prisma.client.create({
    data: {
      companyName: name,
      contactName: `${name} Contact`,
      email: `${name.toLowerCase().replace(/\W+/g, "")}-${Date.now()}-${++seq}@clients.test`,
      passwordHash: "x",
      status: "ACTIVE",
    },
  });
}

async function platform(slug: string) {
  return prisma.platform.upsert({
    where: { slug },
    update: {},
    create: { name: slug[0].toUpperCase() + slug.slice(1), slug },
  });
}

describe("Client social account detail", () => {
  let clientA: Awaited<ReturnType<typeof makeClient>>;
  let clientB: Awaited<ReturnType<typeof makeClient>>;
  let tokenA: string;
  let tokenB: string;
  let accountA: { id: string };
  let accountB: { id: string };
  let projectA: { id: string };
  let projectB: { id: string };
  let staffId: string;

  beforeEach(async () => {
    clientA = await makeClient("Acme");
    clientB = await makeClient("Globex");
    tokenA = generateClientToken(clientA.id, clientA.email!);
    tokenB = generateClientToken(clientB.id, clientB.email!);
    const ig = await platform("instagram");
    const yt = await platform("youtube");
    const staff = await createTestUser({ name: "Staff Person" });
    staffId = staff.id;

    projectA = await prisma.project.create({ data: { name: "Acme Social", clientId: clientA.id } });
    projectB = await prisma.project.create({ data: { name: "Globex Social", clientId: clientB.id } });

    accountA = await prisma.socialAccount.create({
      data: { handle: "acme.official", displayName: "Acme Official", platformId: ig.id, followerCount: 1200, profileUrl: "https://instagram.com/acme.official" },
    });
    accountB = await prisma.socialAccount.create({
      data: { handle: "globexchannel", displayName: "Globex Channel", platformId: yt.id, followerCount: 5000 },
    });
    await prisma.projectAccount.create({ data: { projectId: projectA.id, accountId: accountA.id } });
    await prisma.projectAccount.create({ data: { projectId: projectB.id, accountId: accountB.id } });
  });

  it("requires a client token", async () => {
    const res = await request(app).get(`/v1/client/social-accounts/${accountA.id}`);
    expect(res.status).toBe(401);
  });

  it("refuses a staff (employee) token", async () => {
    const res = await request(app)
      .get(`/v1/client/social-accounts/${accountA.id}`)
      .set("Authorization", `Bearer ${generateToken(staffId, "staff@test.com", ["Admin"])}`);
    expect(res.status).toBe(403);
  });

  it("lists only the client's own connected accounts", async () => {
    const res = await request(app).get("/v1/client/social-accounts").set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((a: any) => a.id)).toEqual([accountA.id]);
  });

  it("returns the account's data for its owner", async () => {
    const today = istMidnight(todayIST());
    await prisma.accountGrowthSnapshot.createMany({
      data: [
        { accountId: accountA.id, date: new Date(today.getTime() - 10 * 86400000), followerCount: 1000, source: "meta_oauth" },
        { accountId: accountA.id, date: today, followerCount: 1200, source: "meta_oauth" },
        // A scraper point must not be spliced into an Instagram history.
        { accountId: accountA.id, date: new Date(today.getTime() - 5 * 86400000), followerCount: 9999, source: "scraper" },
      ],
    });
    await prisma.contentPost.create({
      data: { title: "Launch reel", projectId: projectA.id, accountId: accountA.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 86400000), createdById: staffId },
    });
    const report = await prisma.dailyReport.create({ data: { employeeId: staffId, date: today } });
    await prisma.reportLink.create({
      data: { reportId: report.id, accountId: accountA.id, url: "https://instagram.com/p/abc", platform: "instagram", likes: 5 },
    });

    const res = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.account.handle).toBe("acme.official");
    expect(d.account.followerCount).toBe(1200);
    expect(d.projects.map((p: any) => p.id)).toEqual([projectA.id]);
    expect(d.growth.snapshots.map((s: any) => s.followerCount)).toEqual([1000, 1200]);
    expect(d.growth.followerChange).toBe(200);
    expect(d.content.total).toBe(1);
    expect(d.content.posts[0].title).toBe("Launch reel");
    expect(d.links.total).toBe(1);
    expect(d.links.items[0].url).toBe("https://instagram.com/p/abc");
    // No staff identity leaks to the client.
    expect(JSON.stringify(d)).not.toContain("Staff Person");
    expect(JSON.stringify(d)).not.toContain(staffId);
  });

  it("denies another client's account with a 404 (no existence leak)", async () => {
    const res = await request(app).get(`/v1/client/social-accounts/${accountB.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("Globex");

    const missing = await request(app)
      .get("/v1/client/social-accounts/00000000-0000-0000-0000-000000000000")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe(res.body.error?.code);
  });

  it("denies an account linked to no project of the client", async () => {
    const ig = await platform("instagram");
    const unlinked = await prisma.socialAccount.create({ data: { handle: "network.page", displayName: "Network Page", platformId: ig.id } });
    const res = await request(app).get(`/v1/client/social-accounts/${unlinked.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(404);
  });

  it("on a shared account, shows each client only their own content posts", async () => {
    // Both clients' projects link the same page.
    await prisma.projectAccount.create({ data: { projectId: projectB.id, accountId: accountA.id } });
    await prisma.contentPost.create({ data: { title: "Acme brief", projectId: projectA.id, accountId: accountA.id, createdById: staffId } });
    await prisma.contentPost.create({ data: { title: "Globex secret brief", projectId: projectB.id, accountId: accountA.id, createdById: staffId } });

    const a = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(a.status).toBe(200);
    expect(a.body.data.content.posts.map((p: any) => p.title)).toEqual(["Acme brief"]);
    expect(a.body.data.projects.map((p: any) => p.id)).toEqual([projectA.id]);
    expect(JSON.stringify(a.body.data)).not.toContain("Globex");

    const b = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenB}`);
    expect(b.status).toBe(200);
    expect(b.body.data.content.posts.map((p: any) => p.title)).toEqual(["Globex secret brief"]);
  });

  it("never sends the staff-written note on a published link", async () => {
    const report = await prisma.dailyReport.create({ data: { employeeId: staffId, date: istMidnight(todayIST()) } });
    await prisma.reportLink.create({
      data: { reportId: report.id, accountId: accountA.id, url: "https://instagram.com/p/n1", platform: "instagram", description: "internal: redo caption, client unhappy" },
    });
    const res = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(res.body.data.links.items[0].url).toBe("https://instagram.com/p/n1");
    expect(res.body.data.links.items[0]).not.toHaveProperty("description");
    expect(JSON.stringify(res.body.data)).not.toContain("client unhappy");
  });

  it("on a shared account, shows each client only the published links that are their own campaign posts", async () => {
    await prisma.projectAccount.create({ data: { projectId: projectB.id, accountId: accountA.id } });
    const card = await prisma.campaignRateCard.create({
      data: { targetType: "social_account", targetId: accountA.id, platform: "instagram", format: "reel", pricePaise: 100_000, active: true },
    });
    const booking = (clientId: string, name: string) =>
      prisma.campaignBooking.create({ data: { clientId, name, brand: name, status: "live", format: "reel", totalPaise: 100_000 } });
    const item = (bookingId: string, permalink: string) =>
      prisma.campaignBookingItem.create({
        data: { bookingId, rateCardId: card.id, targetType: "social_account", targetId: accountA.id, platform: "instagram", format: "reel", accountName: "Acme Official", pricePaise: 100_000, permalink },
      });
    await item((await booking(clientA.id, "Acme Drop")).id, "https://instagram.com/p/acme-reel");
    await item((await booking(clientB.id, "Globex Drop")).id, "https://instagram.com/p/globex-reel");

    const report = await prisma.dailyReport.create({ data: { employeeId: staffId, date: istMidnight(todayIST()) } });
    for (const url of ["https://instagram.com/p/acme-reel", "https://instagram.com/p/globex-reel", "https://instagram.com/p/network-post"]) {
      await prisma.reportLink.create({ data: { reportId: report.id, accountId: accountA.id, url, platform: "instagram" } });
    }

    const a = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(a.status).toBe(200);
    expect(a.body.data.links.total).toBe(1);
    expect(a.body.data.links.items.map((l: any) => l.url)).toEqual(["https://instagram.com/p/acme-reel"]);

    const b = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenB}`);
    expect(b.body.data.links.items.map((l: any) => l.url)).toEqual(["https://instagram.com/p/globex-reel"]);
  });

  it("on a shared account, shows each client only their own Meta posts (reach, saves, views)", async () => {
    await prisma.projectAccount.create({ data: { projectId: projectB.id, accountId: accountA.id } });
    const conn = await prisma.metaConnection.create({ data: { metaUserId: `u${Date.now()}`, connectedById: staffId } });
    const asset = await prisma.metaAsset.create({
      data: { connectionId: conn.id, kind: "INSTAGRAM_ACCOUNT", metaId: `ig${Date.now()}`, name: "Acme Official", username: "acme.official", selected: true, socialAccountId: accountA.id },
    });
    const card = await prisma.campaignRateCard.create({
      data: { targetType: "social_account", targetId: accountA.id, platform: "instagram", format: "reel", pricePaise: 100_000, active: true },
    });
    for (const [clientId, name, permalink] of [
      [clientA.id, "Acme Drop", "https://instagram.com/p/acme-reel"],
      [clientB.id, "Globex Drop", "https://instagram.com/p/globex-reel"],
    ] as const) {
      const booking = await prisma.campaignBooking.create({ data: { clientId, name, brand: name, status: "live", format: "reel", totalPaise: 100_000 } });
      await prisma.campaignBookingItem.create({
        data: { bookingId: booking.id, rateCardId: card.id, targetType: "social_account", targetId: accountA.id, platform: "instagram", format: "reel", accountName: "Acme Official", pricePaise: 100_000, permalink },
      });
    }
    let n = 0;
    for (const permalink of ["https://instagram.com/p/acme-reel", "https://instagram.com/p/globex-reel", "https://instagram.com/p/network-post"]) {
      await prisma.metaPost.create({
        data: { assetId: asset.id, metaPostId: `mp${Date.now()}-${++n}`, matchId: `M${n}`, permalink, reach: 1000 * n, saves: n, views: 5000 * n, metricsStatus: "ok", postedAt: new Date() },
      });
    }

    const a = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(a.status).toBe(200);
    expect(JSON.stringify(a.body.data)).toContain("acme-reel");
    expect(JSON.stringify(a.body.data)).not.toContain("globex-reel");
    expect(JSON.stringify(a.body.data)).not.toContain("network-post");

    const b = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenB}`);
    expect(JSON.stringify(b.body.data)).toContain("globex-reel");
    expect(JSON.stringify(b.body.data)).not.toContain("acme-reel");
  });

  it("on an account only this client holds, shows every Meta post", async () => {
    const conn = await prisma.metaConnection.create({ data: { metaUserId: `u${Date.now()}`, connectedById: staffId } });
    const asset = await prisma.metaAsset.create({
      data: { connectionId: conn.id, kind: "INSTAGRAM_ACCOUNT", metaId: `ig${Date.now()}`, name: "Acme Official", username: "acme.official", selected: true, socialAccountId: accountA.id },
    });
    await prisma.metaPost.create({ data: { assetId: asset.id, metaPostId: `solo${Date.now()}`, matchId: "S1", permalink: "https://instagram.com/p/solo-post", reach: 10, postedAt: new Date() } });
    const res = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(JSON.stringify(res.body.data)).toContain("solo-post");
  });

  it("on an account only this client holds, shows every published link", async () => {
    const report = await prisma.dailyReport.create({ data: { employeeId: staffId, date: istMidnight(todayIST()) } });
    for (const url of ["https://instagram.com/p/one", "https://instagram.com/p/two"]) {
      await prisma.reportLink.create({ data: { reportId: report.id, accountId: accountA.id, url, platform: "instagram" } });
    }
    const res = await request(app).get(`/v1/client/social-accounts/${accountA.id}`).set("Authorization", `Bearer ${tokenA}`);
    expect(res.body.data.links.total).toBe(2);
  });
});
