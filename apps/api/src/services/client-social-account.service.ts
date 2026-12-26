import { prisma, type Prisma } from "@dashmani/db";
import { todayIST, istMidnight, dateToIST } from "@dashmani/shared";
import { AppError } from "../middleware/error-handler";
import { thumbnailIfFresh } from "./top-posts.service";

/**
 * Everything the platform holds for ONE connected social account, for the client portal.
 *
 * ⚠️ OWNERSHIP: a client may read an account only when it is linked (project_accounts) to one
 * of THEIR projects. Anything else — another client's account, an unlinked network page, a
 * made-up id — answers the same 404, so the endpoint never confirms that an id exists.
 *
 * Scoping inside the payload:
 *   - content posts and campaign posts are filtered to THIS client as well, so a network page
 *     linked to two clients' projects never shows one client the other's briefs or bookings;
 *   - profile, follower history and channel metrics describe the page itself (public-facing
 *     numbers about the profile the client is linked to);
 *   - "Recent posts" (Meta posts, with reach / saves / views) follow the same rule as the
 *     published links below: all of them on a page only this client holds, only this client's
 *     own campaign posts on a shared one;
 *   - "Published posts" (daily-report links) carry no client tag of their own. When the page is
 *     linked ONLY to this client's projects they are all shown; when another client's project
 *     also holds the page, only links that are this client's campaign deliverables (permalink
 *     on one of their bookings) are shown, so one client never sees the other's posts;
 *   - nothing internal leaves: no staff names/emails, no assignment rows, no tokens, no sync
 *     error strings, and no staff-written link notes (report_links.description).
 */

export const CLIENT_ACCOUNT_HISTORY_DAYS = 90;
const DAILY_DAYS = 30;
const POSTS_LIMIT = 24;
const CONTENT_LIMIT = 50;
const LINKS_LIMIT = 50;
const DEMOGRAPHIC_TOP = 6;

function num(v: bigint | number | null | undefined): number | null {
  if (v == null) return null;
  return typeof v === "bigint" ? Number(v) : v;
}

/** A @db.Date column as its calendar day (Prisma hands it back as UTC midnight of that day). */
function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Throws 404 unless the account is linked to one of the client's projects. Returns those
 * projects, and whether another client's project also holds the account.
 */
async function assertClientOwnsAccount(clientId: string, accountId: string) {
  const links = await prisma.projectAccount.findMany({
    where: { accountId },
    select: { project: { select: { id: true, name: true, status: true, clientId: true } } },
  });
  const own = links.filter((l) => l.project.clientId === clientId);
  if (own.length === 0) throw new AppError(404, "NOT_FOUND", "Account not found");
  return {
    projects: own.map(({ project: { clientId: _c, ...p } }) => p),
    sharedWithOtherClient: own.length < links.length,
  };
}

/** The client's connected social accounts (every account linked to one of their projects). */
export async function listClientSocialAccounts(clientId: string) {
  const accounts = await prisma.socialAccount.findMany({
    where: { projectAccounts: { some: { project: { clientId } } } },
    select: {
      id: true,
      handle: true,
      displayName: true,
      status: true,
      profileUrl: true,
      followerCount: true,
      lastSyncedAt: true,
      platform: { select: { name: true, slug: true } },
    },
    orderBy: [{ followerCount: "desc" }, { displayName: "asc" }],
  });
  return accounts.map((a) => ({
    ...a,
    followerCount: a.followerCount > 0 ? a.followerCount : null,
    lastSyncedAt: a.lastSyncedAt?.toISOString() ?? null,
  }));
}

export async function getClientSocialAccountDetail(clientId: string, accountId: string) {
  const { projects, sharedWithOtherClient } = await assertClientOwnsAccount(clientId, accountId);

  const account = await prisma.socialAccount.findUnique({
    where: { id: accountId },
    select: {
      id: true,
      handle: true,
      displayName: true,
      status: true,
      profileUrl: true,
      followerCount: true,
      followersPrecision: true,
      lastSyncedAt: true,
      syncSource: true,
      totalViews: true,
      videoCount: true,
      recentViews: true,
      recentViewsCovered: true,
      recentPostsSeen: true,
      metricsFetchedAt: true,
      createdAt: true,
      platform: { select: { name: true, slug: true } },
    },
  });
  if (!account) throw new AppError(404, "NOT_FOUND", "Account not found");

  const today = istMidnight(todayIST());
  const historySince = new Date(today.getTime() - CLIENT_ACCOUNT_HISTORY_DAYS * 86_400_000);
  const dailySince = new Date(today.getTime() - DAILY_DAYS * 86_400_000);
  const isMeta = account.platform.slug === "instagram" || account.platform.slug === "facebook";

  const [snapshots, assets, contentPosts, contentByStatus, campaignItems] =
    await Promise.all([
      prisma.accountGrowthSnapshot.findMany({
        // ⚠️ For Instagram/Facebook only connected-Meta snapshots are comparable (the growth
        // service reads the same subset): splicing old scraper points onto OAuth points
        // renders a measurement change as growth.
        where: { accountId, date: { gte: historySince }, ...(isMeta ? { source: "meta_oauth" } : {}) },
        select: { date: true, followerCount: true, followingCount: true, postCount: true, engagementRate: true, totalViews: true },
        orderBy: { date: "asc" },
      }),

      prisma.metaAsset.findMany({
        where: { socialAccountId: accountId, disconnectedAt: null },
        select: {
          id: true,
          kind: true,
          name: true,
          username: true,
          followerCount: true,
          postCount: true,
          views28d: true,
          engagements28d: true,
          profileViews28d: true,
          reach28d: true,
          reactions28d: true,
          metricsFetchedAt: true,
          lastPostSyncAt: true,
          windowMetrics: {
            select: {
              window: true, views: true, reach: true, engagements: true, profileViews: true,
              reactions: true, followerDelta: true, follows: true, unfollows: true,
            },
          },
          daily: {
            where: { date: { gte: dailySince } },
            select: {
              date: true, views: true, reach: true, engagements: true, profileViews: true,
              reactions: true, follows: true, unfollows: true, saves: true, shares: true,
            },
            orderBy: { date: "asc" },
          },
          demographics: {
            where: { audience: "follower" },
            select: { dimension: true, bucket: true, value: true, fetchedAt: true },
            orderBy: { value: "desc" },
          },
        },
        orderBy: { followerCount: "desc" },
      }),

      prisma.contentPost.findMany({
        where: { accountId, project: { clientId } },
        select: {
          id: true, title: true, status: true, format: true, scheduledAt: true, publishedAt: true,
          createdAt: true, mediaUrls: true, project: { select: { id: true, name: true } },
        },
        orderBy: [{ scheduledAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
        take: CONTENT_LIMIT,
      }),

      prisma.contentPost.groupBy({
        by: ["status"],
        where: { accountId, project: { clientId } },
        _count: { _all: true },
      }),

      prisma.campaignBookingItem.findMany({
        where: {
          booking: { clientId },
          targetType: "social_account",
          targetId: accountId,
        },
        select: {
          id: true, status: true, format: true, permalink: true, postedAt: true, pricePaise: true,
          booking: { select: { id: true, name: true, brand: true, status: true, launchFrom: true, launchTo: true } },
        },
        orderBy: { createdAt: "desc" },
        take: CONTENT_LIMIT,
      }),
    ]);

  const assetIds = assets.map((a) => a.id);

  // On a page another client's project also holds, "this client's posts" are the permalinks
  // of their own campaign deliverables. Read first: both the Meta post list and the
  // published links below are narrowed to it.
  const ownPermalinks = sharedWithOtherClient
    ? (
        await prisma.campaignBookingItem.findMany({
          where: {
            booking: { clientId },
            permalink: { not: null },
            OR: [
              { targetType: "social_account", targetId: accountId },
              ...(assetIds.length ? [{ targetType: "meta_asset", targetId: { in: assetIds } }] : []),
            ],
          },
          select: { permalink: true },
        })
      ).map((i) => i.permalink!)
    : null;

  const [metaPosts, assetCampaignItems] = await Promise.all([
    // ⚠️ These rows carry private insights (reach, saves, views). On a shared page they are
    // narrowed like the published links, or one client would read the other's post numbers.
    assetIds.length && (!ownPermalinks || ownPermalinks.length)
      ? prisma.metaPost.findMany({
          where: { assetId: { in: assetIds }, ...(ownPermalinks ? { permalink: { in: ownPermalinks } } : {}) },
          select: {
            id: true, assetId: true, permalink: true, caption: true, mediaType: true, mediaProductType: true,
            postedAt: true, thumbnailUrl: true, views: true, likes: true, comments: true, shares: true,
            saves: true, reach: true, metricsStatus: true, metricsFetchedAt: true,
          },
          orderBy: { postedAt: { sort: "desc", nulls: "last" } },
          take: POSTS_LIMIT,
        })
      : Promise.resolve([]),
    // Campaign items can also point at the connected Meta asset of this account.
    assetIds.length
      ? prisma.campaignBookingItem.findMany({
          where: { booking: { clientId }, targetType: "meta_asset", targetId: { in: assetIds } },
          select: {
            id: true, status: true, format: true, permalink: true, postedAt: true, pricePaise: true,
            booking: { select: { id: true, name: true, brand: true, status: true, launchFrom: true, launchTo: true } },
          },
          orderBy: { createdAt: "desc" },
          take: CONTENT_LIMIT,
        })
      : Promise.resolve([]),
  ]);

  // Report links have no client of their own — see the header note on shared pages.
  const linkWhere: Prisma.ReportLinkWhereInput = ownPermalinks
    ? { accountId, url: { in: ownPermalinks } }
    : { accountId, url: { not: null } };
  const [reportLinks, totalReportLinks] = await Promise.all([
    prisma.reportLink.findMany({
      where: linkWhere,
      select: {
        id: true, url: true, platform: true, firstSeenAt: true,
        isScheduled: true, scheduledFor: true,
        latestMetric: { select: { views: true, likes: true, comments: true, shares: true, fetchedAt: true }, orderBy: { fetchedAt: "desc" }, take: 1 },
      },
      orderBy: { firstSeenAt: "desc" },
      take: LINKS_LIMIT,
    }),
    prisma.reportLink.count({ where: linkWhere }),
  ]);

  const now = Date.now();
  const followers = account.followerCount > 0 ? account.followerCount : null;

  // Follower change over the history window — two DISTINCT days needed, and a move smaller
  // than the platform's rounding step (YouTube) is noise, never a real 0.
  let followerChange: number | null = null;
  const withFollowers = snapshots.filter((s) => s.followerCount > 0);
  if (withFollowers.length >= 2) {
    const first = withFollowers[0];
    const last = withFollowers[withFollowers.length - 1];
    if (first.date < last.date) {
      const raw = last.followerCount - first.followerCount;
      const step = account.followersPrecision ?? 0;
      followerChange = step > 0 && Math.abs(raw) < step ? null : raw;
    }
  }

  const statusCounts: Record<string, number> = {};
  for (const g of contentByStatus) statusCounts[g.status] = g._count._all;

  const campaignPosts = [...campaignItems, ...assetCampaignItems]
    .sort((a, b) => (b.postedAt?.getTime() ?? 0) - (a.postedAt?.getTime() ?? 0))
    .map((i) => ({
      id: i.id,
      status: i.status,
      format: i.format,
      permalink: i.permalink,
      postedAt: i.postedAt?.toISOString() ?? null,
      pricePaise: i.pricePaise,
      campaign: {
        id: i.booking.id,
        name: i.booking.name,
        brand: i.booking.brand,
        status: i.booking.status,
        launchFrom: i.booking.launchFrom ? dayKey(i.booking.launchFrom) : null,
        launchTo: i.booking.launchTo ? dayKey(i.booking.launchTo) : null,
      },
    }));

  return {
    account: {
      id: account.id,
      handle: account.handle,
      displayName: account.displayName,
      status: account.status,
      profileUrl: account.profileUrl,
      platform: account.platform,
      followerCount: followers,
      followersRounded: (account.followersPrecision ?? 0) > 0,
      lastSyncedAt: account.lastSyncedAt?.toISOString() ?? null,
      syncSource: account.syncSource,
      totalViews: num(account.totalViews),
      videoCount: account.videoCount,
      recentViews: num(account.recentViews),
      recentViewsCovered: account.recentViewsCovered,
      recentPostsSeen: account.recentPostsSeen,
      metricsFetchedAt: account.metricsFetchedAt?.toISOString() ?? null,
      connectedSince: dateToIST(account.createdAt),
    },
    projects,
    growth: {
      days: CLIENT_ACCOUNT_HISTORY_DAYS,
      followerChange,
      snapshots: snapshots.map((s) => ({
        date: dayKey(s.date),
        followerCount: s.followerCount > 0 ? s.followerCount : null,
        followingCount: s.followingCount,
        postCount: s.postCount,
        engagementRate: s.engagementRate,
        totalViews: num(s.totalViews),
      })),
    },
    channels: assets.map((a) => {
      const byDim: Record<string, { bucket: string; value: number }[]> = {};
      let demographicsAt: Date | null = null;
      for (const d of a.demographics) {
        const list = (byDim[d.dimension] ??= []);
        if (list.length < DEMOGRAPHIC_TOP) list.push({ bucket: d.bucket, value: d.value });
        if (!demographicsAt || d.fetchedAt > demographicsAt) demographicsAt = d.fetchedAt;
      }
      const windows: Record<string, Record<string, number | null>> = {};
      for (const w of a.windowMetrics) {
        windows[w.window] = {
          views: num(w.views), reach: num(w.reach), engagements: num(w.engagements),
          profileViews: num(w.profileViews), reactions: num(w.reactions),
          followerDelta: w.followerDelta, follows: w.follows, unfollows: w.unfollows,
        };
      }
      return {
        id: a.id,
        kind: a.kind,
        name: a.name,
        username: a.username,
        followerCount: a.followerCount,
        postCount: a.postCount,
        last28d: {
          views: num(a.views28d),
          engagements: num(a.engagements28d),
          profileViews: num(a.profileViews28d),
          reach: num(a.reach28d),
          reactions: num(a.reactions28d),
        },
        windows,
        metricsFetchedAt: a.metricsFetchedAt?.toISOString() ?? null,
        lastPostSyncAt: a.lastPostSyncAt?.toISOString() ?? null,
        daily: a.daily.map((d) => ({
          date: dayKey(d.date),
          views: num(d.views), reach: num(d.reach), engagements: num(d.engagements),
          profileViews: num(d.profileViews), reactions: num(d.reactions),
          follows: d.follows, unfollows: d.unfollows, saves: d.saves, shares: d.shares,
        })),
        demographics: {
          fetchedAt: demographicsAt ? (demographicsAt as Date).toISOString() : null,
          country: byDim.country ?? [],
          city: byDim.city ?? [],
          age: byDim.age ?? [],
          gender: byDim.gender ?? [],
        },
      };
    }),
    recentPosts: metaPosts.map((p) => ({
      id: p.id,
      permalink: p.permalink,
      caption: p.caption,
      mediaType: p.mediaProductType || p.mediaType,
      postedAt: p.postedAt?.toISOString() ?? null,
      thumbnailUrl: thumbnailIfFresh(p.thumbnailUrl, now),
      views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, saves: p.saves, reach: p.reach,
      metricsStatus: p.metricsStatus,
      metricsFetchedAt: p.metricsFetchedAt?.toISOString() ?? null,
    })),
    content: {
      total: Object.values(statusCounts).reduce((s, n) => s + n, 0),
      byStatus: statusCounts,
      posts: contentPosts.map((c) => ({
        id: c.id,
        title: c.title,
        status: c.status,
        format: c.format,
        scheduledAt: c.scheduledAt?.toISOString() ?? null,
        publishedAt: c.publishedAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        thumbnailUrl: c.mediaUrls[0] ?? null,
        project: c.project,
      })),
    },
    campaignPosts,
    links: {
      total: totalReportLinks,
      items: reportLinks.map((l) => {
        const m = l.latestMetric[0];
        return {
          id: l.id,
          url: l.url,
          platform: l.platform,
          postedOn: dateToIST(l.firstSeenAt),
          postedAt: l.firstSeenAt.toISOString(),
          scheduledFor: l.isScheduled ? l.scheduledFor?.toISOString() ?? null : null,
          views: m?.views ?? null,
          likes: m?.likes ?? null,
          comments: m?.comments ?? null,
          shares: m?.shares ?? null,
          metricsAt: m?.fetchedAt.toISOString() ?? null,
        };
      }),
    },
  };
}
