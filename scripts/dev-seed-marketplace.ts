/**
 * Local-only fixture for the creator marketplace growth features (2026-12-14): typical views,
 * creator earnings and payouts, tracked links and the budget planner. Run scripts/dev-seed-campaigns.ts
 * first: it creates the five network pages and their rate cards.
 *
 * Creates or refreshes (re-runnable, keyed on fixed ids and emails):
 *  - recent posts (meta_posts) for the five network pages, so the typical-views job has something to read;
 *  - an approved creator, Riya Sharma (creator portal), with a Meta connection holding one Instagram
 *    account and one Facebook page, plus a verified YouTube channel added by link; prices, our margin,
 *    the derived rate cards, and typical views on her pages (her connection has no real token, so the
 *    job cannot read them here);
 *  - a client, Masala Foods (client portal), with one approved campaign: a live creator reel (waiting
 *    for payment), an accepted creator post not live yet, and a published reel on a network page;
 *    plus the campaign's landing link and coupon.
 *
 * Run from the repo root with the db env loaded:
 *   set -a && . packages/db/.env && set +a && npx tsx scripts/dev-seed-marketplace.ts
 * Logins use DEV_SEED_PASSWORD (default Dev@123456). Refuses unless DATABASE_URL points at localhost.
 */
import { hash } from "bcrypt";
import { prisma } from "@dashmani/db";
import { syncCreatorCards } from "../apps/api/src/services/creator/creator-pricing.service";
import { campaignPricing } from "../apps/api/src/services/campaign/gst";

const DAY = 86_400_000;

async function main() {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "")) throw new Error("refusing: DATABASE_URL is not localhost");
  const password = process.env.DEV_SEED_PASSWORD || "Dev@123456";
  const passwordHash = await hash(password, 10);
  const now = Date.now();
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@digitalsukoon.com" } });

  // ── Network pages: recent posts (newest 24 each) ───────────────────────────────────────────
  const network = await prisma.metaAsset.findMany({
    where: { disconnectedAt: null, selected: true, connection: { metaUserId: "e2e-meta-user" } },
    select: { id: true, kind: true, metaId: true, name: true, username: true, followerCount: true },
  });
  if (network.length === 0) throw new Error("run scripts/dev-seed-campaigns.ts first");
  for (const [n, a] of network.entries()) {
    const ig = a.kind === "INSTAGRAM_ACCOUNT";
    const base = Math.round((a.followerCount ?? 500_000) * (0.02 + 0.01 * n));
    for (let i = 0; i < 24; i++) {
      const isReel = i % 3 !== 2;
      const isCarousel = ig && i % 6 === 2;
      const views = isReel ? Math.round(base * (0.6 + ((i * 37) % 10) / 10)) : Math.round(base * 0.25 * (0.7 + ((i * 13) % 6) / 10));
      const metaPostId = `${a.metaId}_dev${String(i).padStart(2, "0")}`;
      const permalink = ig
        ? `https://www.instagram.com/${isReel ? "reel" : "p"}/DEV${a.metaId.slice(-4)}${i}/`
        : isReel
          ? `https://www.facebook.com/reel/${a.metaId.slice(-6)}${i}`
          : `https://www.facebook.com/${a.username ?? a.metaId}/posts/${a.metaId.slice(-6)}${i}`;
      const data = {
        permalink,
        caption: `Dev post ${i + 1} on ${a.name}`,
        mediaType: ig ? (isCarousel ? "CAROUSEL_ALBUM" : isReel ? "VIDEO" : "IMAGE") : null,
        mediaProductType: ig ? (isReel ? "REELS" : "FEED") : null,
        postedAt: new Date(now - (2.5 + i * 2.2) * DAY),
        // Instagram publishes views inline; Facebook only for some posts (null = not published).
        views: ig || i % 4 !== 3 ? views : null,
        likes: Math.round(views * 0.04),
        comments: Math.round(views * 0.002),
        metricsStatus: "ok",
        metricsFetchedAt: new Date(now - 3600_000),
      };
      await prisma.metaPost.upsert({
        where: { assetId_metaPostId: { assetId: a.id, metaPostId } },
        create: { assetId: a.id, metaPostId, ...data },
        update: data,
      });
    }
  }

  // ── Creator: Riya Sharma ────────────────────────────────────────────────────────────────
  const creator = await prisma.creator.upsert({
    where: { email: "riya.creator@example.com" },
    create: {
      email: "riya.creator@example.com", passwordHash, name: "Riya Sharma", country: "IN", status: "approved",
      emailVerifiedAt: new Date(now - 30 * DAY), termsVersion: "2026-11-12", termsAcceptedAt: new Date(now - 30 * DAY),
      adultConfirmedAt: new Date(now - 30 * DAY), submittedAt: new Date(now - 29 * DAY), reviewedAt: new Date(now - 28 * DAY), reviewedById: admin.id,
    },
    update: { passwordHash, status: "approved", closedAt: null },
  });
  const conn = await prisma.creatorConnection.upsert({
    where: { metaUserId: "dev-creator-meta-riya" },
    create: { creatorId: creator.id, metaUserId: "dev-creator-meta-riya", metaUserName: "Riya Sharma", status: "ACTIVE", discoveryState: "done", grantedScopes: "instagram_basic,instagram_manage_insights,pages_show_list,pages_read_engagement", tokenExpiresAt: new Date(now + 50 * DAY) },
    update: { creatorId: creator.id, status: "ACTIVE", revokedAt: null, discoveryState: "done" },
  });
  const PAGES = [
    { kind: "instagram_account", metaId: "17841400009901", name: "Riya Eats", username: "riya.eats", followers: 248_000, source: "meta" },
    { kind: "facebook_page", metaId: "100064123409901", name: "Riya Cooks", username: "riyacooks", followers: 96_000, source: "meta" },
    { kind: "youtube_channel", metaId: "UCdevRiyaSharma000000001", name: "Riya Sharma Kitchen", username: null, followers: 61_000, source: "link" },
  ] as const;
  const assetIds: Record<string, string> = {};
  for (const p of PAGES) {
    const meta = p.source === "meta";
    const data = {
      creatorId: creator.id, connectionId: meta ? conn.id : null, source: p.source, name: p.name, username: p.username,
      followerCount: p.followers, canPublish: meta, enabled: true, enabledAt: new Date(now - 20 * DAY), enabledById: admin.id,
      disconnectedAt: null, networkDuplicateOf: null,
      ...(meta ? { tasks: ["CREATE_CONTENT", "MODERATE", "ANALYZE"] } : {
        profileUrl: `https://www.youtube.com/channel/${p.metaId}`, verifiedAt: new Date(now - 20 * DAY), verifiedById: admin.id,
      }),
    };
    const asset = await prisma.creatorAsset.upsert({
      where: { kind_metaId: { kind: p.kind, metaId: p.metaId } },
      create: { kind: p.kind, metaId: p.metaId, ...data },
      update: data,
    });
    assetIds[p.kind] = asset.id;
  }
  // Creator prices (rupees → paise) and our margin.
  const PRICES: Array<[string, string, number]> = [
    ["instagram_account", "reel", 6_000], ["instagram_account", "post", 3_500], ["instagram_account", "carousel", 4_500],
    ["facebook_page", "reel", 2_500], ["facebook_page", "post", 1_800],
    ["youtube_channel", "reel", 4_000], ["youtube_channel", "post", 9_000],
  ];
  for (const [kind, format, rupees] of PRICES) {
    const assetId = assetIds[kind];
    const data = { creatorPricePaise: rupees * 100, creatorUpdatedAt: new Date(now - 10 * DAY), marginBps: 2500, entertainmentMarginBps: 3000, audioAddonPaise: format === "reel" && kind === "instagram_account" ? 100_000 : null, active: true, staffUpdatedById: admin.id, staffUpdatedAt: new Date(now - 9 * DAY) };
    await prisma.creatorPagePrice.upsert({ where: { assetId_format: { assetId, format } }, create: { assetId, format, ...data }, update: data });
  }
  await prisma.$transaction((tx) => syncCreatorCards(tx, Object.values(assetIds), admin.id));
  await prisma.campaignRateCard.updateMany({ where: { targetType: "creator_asset", targetId: { in: Object.values(assetIds) } }, data: { category: "Food" } });

  // Typical views on Riya's pages (the job cannot read them without a real token).
  const PROFILES: Array<{ kind: string; languages: string[]; median: number; eng: number; byFormat: Record<string, { views: number | null; engagements: number | null; posts: number; viewPosts: number }> }> = [
    { kind: "instagram_account", languages: ["hi", "en"], median: 41_000, eng: 2_300, byFormat: { reel: { views: 58_000, engagements: 3_100, posts: 12, viewPosts: 12 }, post: { views: 14_000, engagements: 900, posts: 5, viewPosts: 5 }, carousel: { views: null, engagements: 1_100, posts: 2, viewPosts: 2 } } },
    { kind: "facebook_page", languages: ["hi"], median: 9_500, eng: 310, byFormat: { reel: { views: 12_000, engagements: 400, posts: 9, viewPosts: 8 }, post: { views: 4_100, engagements: 150, posts: 6, viewPosts: 4 } } },
    { kind: "youtube_channel", languages: ["hi", "en"], median: 22_000, eng: 1_400, byFormat: { reel: { views: 31_000, engagements: 1_900, posts: 10, viewPosts: 10 }, post: { views: 16_000, engagements: 1_000, posts: 4, viewPosts: 4 } } },
  ];
  for (const p of PROFILES) {
    const targetId = assetIds[p.kind];
    const posts = Object.values(p.byFormat).reduce((s, f) => s + f.posts, 0);
    const viewPosts = Object.values(p.byFormat).reduce((s, f) => s + f.viewPosts, 0);
    const data = {
      platform: p.kind === "instagram_account" ? "instagram" : p.kind === "facebook_page" ? "facebook" : "youtube",
      languages: p.languages, category: "Food", tagsUpdatedAt: new Date(now - 5 * DAY), tagsUpdatedBy: `creator:${creator.id}`,
      medianViews: p.median, medianEngagements: p.eng, postsSampled: posts, viewPosts, byFormat: p.byFormat,
      newestPostAt: new Date(now - 3 * DAY), oldestPostAt: new Date(now - 60 * DAY),
      statsSource: p.kind === "youtube_channel" ? "youtube_api" : "creator_grant", statsFetchedAt: new Date(now - 2 * 3600_000), statsAttemptedAt: new Date(now - 2 * 3600_000), statsError: null,
    };
    await prisma.campaignTargetProfile.upsert({
      where: { targetType_targetId: { targetType: "creator_asset", targetId } },
      create: { targetType: "creator_asset", targetId, ...data },
      update: data,
    });
  }

  // ── Client: Masala Foods, one approved campaign ─────────────────────────────────────────
  const client = await prisma.client.upsert({
    where: { email: "masala.client@example.com" },
    create: { email: "masala.client@example.com", passwordHash, companyName: "Masala Foods", contactName: "Anil Mehta", status: "ACTIVE" },
    update: { passwordHash, status: "ACTIVE" },
  });
  const day = (offsetDays: number) => new Date(new Date(now + offsetDays * DAY).toISOString().slice(0, 10) + "T00:00:00.000Z");
  const bookingId = "0b5e7a3c-dev0-4a11-9c55-000000000001";
  await prisma.campaignBooking.upsert({
    where: { id: bookingId },
    create: {
      id: bookingId, clientId: client.id, name: "Diwali snacks — Dec 2026", brand: "Masala Foods", objective: "Show the new festive snack box; mention the coupon.",
      campaignType: "brand", postTiming: "window", launchFrom: day(-6), launchTo: day(8), format: "reel", caption: "Festive crunch, ready in minutes.",
      hashtags: ["masalafoods", "festivesnacks"], status: "publishing", submittedAt: new Date(now - 7 * DAY), approvedAt: new Date(now - 6 * DAY), reviewedById: admin.id,
    },
    update: { status: "publishing" },
  });
  const cardOf = async (targetType: string, targetId: string, format: string) =>
    prisma.campaignRateCard.findUniqueOrThrow({ where: { targetType_targetId_format: { targetType, targetId, format } } });
  const igCard = await cardOf("creator_asset", assetIds.instagram_account, "reel");
  const fbCard = await cardOf("creator_asset", assetIds.facebook_page, "reel");
  const net = network.find((a) => a.kind === "INSTAGRAM_ACCOUNT")!;
  const netCard = await cardOf("meta_asset", net.id, "reel");
  const ITEMS = [
    { card: igCard, targetType: "creator_asset", targetId: assetIds.instagram_account, platform: "instagram", name: "Riya Eats", handle: "riya.eats", status: "posted_manual", permalink: "https://www.instagram.com/reel/DEVRIYAREEL1/", postedAt: new Date(now - 3 * DAY), creator: true },
    { card: fbCard, targetType: "creator_asset", targetId: assetIds.facebook_page, platform: "facebook", name: "Riya Cooks", handle: "riyacooks", status: "manual_pending", permalink: null, postedAt: null, creator: true },
    { card: netCard, targetType: "meta_asset", targetId: net.id, platform: "instagram", name: net.name, handle: net.username, status: "published", permalink: "https://www.instagram.com/reel/DEVNETREEL1/", postedAt: new Date(now - 2 * DAY), creator: false },
  ];
  for (const i of ITEMS) {
    const data = {
      rateCardId: i.card.id, platform: i.platform, accountName: i.name, accountHandle: i.handle, pricePaise: i.card.pricePaise,
      status: i.status, permalink: i.permalink, postedAt: i.postedAt, remotePostId: i.permalink ? `dev-${i.targetId.slice(0, 8)}` : null,
      ...(i.creator ? {
        creatorId: creator.id, creatorPayoutPaise: i.card.creatorPayoutPaise, creatorOfferedAt: new Date(now - 6 * DAY),
        creatorRespondBy: new Date(now - 3 * DAY), creatorDecidedAt: new Date(now - 5 * DAY),
      } : {}),
    };
    await prisma.campaignBookingItem.upsert({
      where: { bookingId_targetType_targetId_format: { bookingId, targetType: i.targetType, targetId: i.targetId, format: "reel" } },
      create: { bookingId, targetType: i.targetType, targetId: i.targetId, format: "reel", ...data },
      update: data,
    });
  }
  // What a real checkout stores: the total INCLUDING GST, worked out as the tax invoice will be.
  const pricing = await campaignPricing(client.id, ITEMS.map((i) => i.card.pricePaise));
  await prisma.campaignBooking.update({ where: { id: bookingId }, data: { totalPaise: pricing.totalPaise } });
  await prisma.campaignTracking.upsert({
    where: { bookingId },
    create: { bookingId, landingUrl: "https://example.com/festive-box", couponCode: "MASALA10" },
    update: { landingUrl: "https://example.com/festive-box", couponCode: "MASALA10" },
  });

  console.log(`marketplace fixture ready — creator ${creator.email}, client ${client.email} (password from DEV_SEED_PASSWORD), campaign ${bookingId}`);
  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
