import { prisma, type Prisma } from "@dashmani/db";
import { type CampaignRateCardUpsertInput, PLATFORM_FORMATS, basePriceForType, type CampaignPlatform, type CampaignFormat } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { resolveDuplicateAssetIds } from "../meta-oauth/meta-channels.service";
import { createSingleFlightMemo } from "../../utils/single-flight-memo";
import { LINK_DELIVERY_MINUTES, campaignConfig } from "./config";
import { profileUrl as creatorProfileUrl, usablePageWhere } from "../creator/creator-view";
import { CREATOR_BOOKABLE_KINDS, CREATOR_KIND_PLATFORM } from "@dashmani/shared/src/validators/creator";
import { typicalViewsFor } from "@dashmani/shared/src/campaign/stats";
import { freshStats, getTargetProfiles, profileKey, statsSummary } from "./target-stats.service";
type CreatorBookableKind = (typeof CREATOR_BOOKABLE_KINDS)[number];

// Rate cards (our price per account per format) and the client-facing catalogue built from
// them. A "target" is either a connected Meta asset (Facebook Page / Instagram account) or a
// tracked social_accounts row (YouTube channel or Snapchat profile — not publishable through
// Meta; Snapchat is always posted by staff, it has no posting API).
//
// ⚠️ The catalogue is served to CLIENTS. It returns explicit fields only: never earnings,
// tokens, connection ids or anything else from meta_assets beyond what is listed below.
//
// Creator pages (creator portal Phase B/C) are a third target type, "creator_asset" =
// creator_assets.id. They are read from the creator tables ONLY — never from meta_assets — and
// are bookable while the creator is approved and staff have switched the page on. Their prices
// live in this same table, set by staff on the internal portal's creator page. A creator card's
// creator_payout_paise (what we pay the creator) never leaves the server towards a client.

export type TargetType = "meta_asset" | "social_account" | "creator_asset";

export interface CatalogueTarget {
  targetType: TargetType;
  /** network = one of our own accounts; creator = a creator's page (they accept each post). */
  source: "network" | "creator";
  targetId: string;
  platform: CampaignPlatform;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  followers: number | null;
  views28d: number | null;
  engagements28d: number | null;
  /** engagements ÷ views over Meta's last 28 days, as a percentage. null when unknown. */
  engagementRatePct: number | null;
  profileUrl: string | null;
}

const big = (v: bigint | null | undefined) => (v == null ? null : Number(v));

function engagementRate(eng: number | null, views: number | null): number | null {
  if (eng == null || views == null || views <= 0) return null;
  return Math.round((eng / views) * 10_000) / 100;
}

function metaProfileUrl(kind: string, metaId: string, username: string | null): string | null {
  if (kind === "FACEBOOK_PAGE") return /^\d+$/.test(metaId) ? `https://www.facebook.com/${metaId}` : null;
  return username ? `https://www.instagram.com/${encodeURIComponent(username)}/` : null;
}

/**
 * Every account that can be put on a rate card: live, monitored Meta assets (duplicates
 * suppressed, as everywhere else) and active YouTube channels and Snapchat profiles.
 */
export async function listBookableTargets(): Promise<CatalogueTarget[]> {
  const [assets, hidden, tracked] = await Promise.all([
    prisma.metaAsset.findMany({
      where: { disconnectedAt: null, selected: true },
      select: {
        id: true,
        kind: true,
        metaId: true,
        name: true,
        username: true,
        pictureUrl: true,
        followerCount: true,
        views28d: true,
        engagements28d: true,
      },
    }),
    resolveDuplicateAssetIds(),
    prisma.socialAccount.findMany({
      where: { status: "ACTIVE", platform: { slug: { in: ["youtube", "snapchat"] } } },
      select: {
        id: true, handle: true, displayName: true, followerCount: true, profileUrl: true,
        platform: { select: { slug: true } },
      },
    }),
  ]);
  const out: CatalogueTarget[] = [];
  for (const a of assets) {
    if (hidden.has(a.id)) continue;
    const views = big(a.views28d);
    const eng = big(a.engagements28d);
    out.push({
      targetType: "meta_asset",
      source: "network",
      targetId: a.id,
      platform: a.kind === "FACEBOOK_PAGE" ? "facebook" : "instagram",
      name: a.name,
      username: a.username,
      pictureUrl: a.pictureUrl,
      followers: a.followerCount,
      views28d: views,
      engagements28d: eng,
      engagementRatePct: engagementRate(eng, views),
      profileUrl: metaProfileUrl(a.kind, a.metaId, a.username),
    });
  }
  for (const s of tracked) {
    const handle = s.handle.replace(/^@/, "");
    const platform = s.platform.slug === "snapchat" ? "snapchat" : "youtube";
    out.push({
      targetType: "social_account",
      source: "network",
      targetId: s.id,
      platform,
      name: s.displayName,
      username: handle,
      pictureUrl: null,
      // A 0 is "not known" (Snapchat withholds the count on some profiles), never a real zero.
      followers: s.followerCount > 0 ? s.followerCount : null,
      views28d: null,
      engagements28d: null,
      engagementRatePct: null,
      // Snapchat's stored /p/ and /t/ links are dead (404 since 2026-09); /@<handle> is the live page.
      profileUrl: platform === "snapchat" ? (handle ? `https://www.snapchat.com/@${encodeURIComponent(handle)}` : null) : s.profileUrl,
    });
  }
  return out;
}

/**
 * Creator pages that may be booked now: the creator is approved, staff switched the page on,
 * it is still connected through a live grant, we can publish there, and it is not one of our
 * own pages. Every condition is in the query, so a suspend, a disconnect or a lapsed grant takes
 * the page out of the catalogue (and out of checkout) at once.
 */
/** A creator page brands may book (it still needs an active price card to be listed). */
export const creatorBookableWhere = {
  enabled: true,
  disconnectedAt: null,
  networkDuplicateOf: null,
  creator: { status: "approved" },
  // X pages can be added, verified and priced, but campaigns can't book X yet.
  kind: { in: [...CREATOR_BOOKABLE_KINDS] },
  ...usablePageWhere,
} satisfies Prisma.CreatorAssetWhereInput;

export async function listCreatorTargets(): Promise<CatalogueTarget[]> {
  const rows = await prisma.creatorAsset.findMany({
    where: creatorBookableWhere,
    select: {
      id: true, kind: true, metaId: true, name: true, username: true, pictureUrl: true, profileUrl: true,
      followerCount: true, views28d: true, engagements28d: true,
    },
  });
  return rows.map((a) => {
    const views = big(a.views28d);
    const eng = big(a.engagements28d);
    return {
      targetType: "creator_asset" as const,
      source: "creator" as const,
      targetId: a.id,
      platform: CREATOR_KIND_PLATFORM[a.kind as CreatorBookableKind] as "facebook" | "instagram" | "youtube",
      name: a.name,
      username: a.username,
      pictureUrl: a.pictureUrl,
      followers: a.followerCount,
      views28d: views,
      engagements28d: eng,
      engagementRatePct: engagementRate(eng, views),
      profileUrl: creatorProfileUrl(a),
    };
  });
}

/** Resolve the given targets to their live catalogue entries (missing = no longer bookable). */
export async function resolveCatalogueTargets(keys: Array<{ targetType: string; targetId: string }>) {
  const wanted = new Set(keys.map((k) => `${k.targetType}:${k.targetId}`));
  const needCreators = keys.some((k) => k.targetType === "creator_asset");
  const needNetwork = keys.some((k) => k.targetType !== "creator_asset");
  const all = [
    ...(needNetwork ? await listBookableTargets() : []),
    ...(needCreators ? await listCreatorTargets() : []),
  ];
  const map = new Map<string, CatalogueTarget>();
  for (const t of all) {
    const k = `${t.targetType}:${t.targetId}`;
    if (wanted.has(k)) map.set(k, t);
  }
  return map;
}

// ── Pricing (the ONE place a booking price is decided) ───────────────────────────

export interface PricedCard {
  pricePaise: number;
  entertainmentPricePaise: number | null;
  eventPricePaise?: number | null;
  audioAddonPaise: number | null;
}

/**
 * The price of one account for a booking: the campaign type picks the base (Brand,
 * Entertainment or Event column — basePriceForType), and a reel with song audio integration adds the account's audio
 * add-on. null = this account does not offer what the booking asks for.
 */
export function priceFor(
  card: PricedCard,
  booking: { campaignType: string; audioIntegration: boolean; format: string | null },
): { base: number; addon: number; total: number } | null {
  const base = basePriceForType(card, booking.campaignType);
  if (base == null) return null;
  let addon = 0;
  if (booking.audioIntegration && booking.format === "reel") {
    if (card.audioAddonPaise == null) return null;
    addon = card.audioAddonPaise;
  }
  return { base, addon, total: base + addon };
}

// ── Admin: the rate-card grid ───────────────────────────────────────────────────

/**
 * Our own accounts only — creator pages are priced on their creator's page in the portal.
 * Staff also see each account's languages and typical views (with their date and source, and the
 * reason the last measurement failed): staff judge an old figure themselves, so it is not hidden
 * after STATS_FRESH_DAYS the way it is for brands (`stats.fresh` says whether brands see it).
 */
export async function listRateCardGrid() {
  const [targets, cards] = await Promise.all([
    listBookableTargets(),
    prisma.campaignRateCard.findMany({ where: { targetType: { not: "creator_asset" } } }),
  ]);
  const byTarget = new Map<string, typeof cards>();
  for (const c of cards) {
    const k = `${c.targetType}:${c.targetId}`;
    byTarget.set(k, [...(byTarget.get(k) ?? []), c]);
  }
  // Fail-open: a profile read that fails shows no figures, never a failed grid.
  const profiles = await getTargetProfiles(targets.map((t) => ({ targetType: t.targetType, targetId: t.targetId })));
  const now = new Date();
  return targets
    .map((t) => {
      const own = byTarget.get(`${t.targetType}:${t.targetId}`) ?? [];
      const profile = profiles.get(profileKey(t.targetType, t.targetId));
      return {
        ...t,
        category: own.find((c) => c.category)?.category ?? null,
        languages: profile?.languages ?? [],
        /** Median views of every recent post (null = not known). Per kind of post: `stats.typicalViews`. */
        typicalViews: profile?.stats?.medianViews ?? null,
        statsFetchedAt: profile?.statsFetchedAt ? profile.statsFetchedAt.toISOString() : null,
        stats: statsSummary(profile, now),
        statsError: profile?.statsError ?? null,
        formats: PLATFORM_FORMATS[t.platform],
        cards: own.map((c) => ({
          id: c.id,
          format: c.format,
          pricePaise: c.pricePaise,
          entertainmentPricePaise: c.entertainmentPricePaise,
          eventPricePaise: c.eventPricePaise,
          audioAddonPaise: c.audioAddonPaise,
          active: c.active,
        })),
      };
    })
    .sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0) || a.name.localeCompare(b.name));
}

export async function upsertRateCards(input: CampaignRateCardUpsertInput, staffId: string) {
  // The schema allows only our own target types; creator prices go through creator-pricing.
  const targets = await resolveCatalogueTargets(input.cards);
  let upserted = 0;
  let deleted = 0;
  await prisma.$transaction(async (tx) => {
    for (const c of input.cards) {
      const t = targets.get(`${c.targetType}:${c.targetId}`);
      if (!t) throw new AppError(400, "UNKNOWN_ACCOUNT", "One of the accounts is not connected any more. Refresh the page.");
      if (!(PLATFORM_FORMATS[t.platform] as readonly CampaignFormat[]).includes(c.format)) {
        throw new AppError(400, "FORMAT_NOT_SUPPORTED", `${t.platform} has no ${c.format} format.`);
      }
      const where = { targetType_targetId_format: { targetType: c.targetType, targetId: c.targetId, format: c.format } };
      if (c.pricePaise == null) {
        const r = await tx.campaignRateCard.deleteMany({ where: { targetType: c.targetType, targetId: c.targetId, format: c.format } });
        deleted += r.count;
        continue;
      }
      await tx.campaignRateCard.upsert({
        where,
        create: {
          targetType: c.targetType,
          targetId: c.targetId,
          platform: t.platform,
          format: c.format,
          pricePaise: c.pricePaise,
          entertainmentPricePaise: c.entertainmentPricePaise ?? null,
          eventPricePaise: c.eventPricePaise ?? null,
          audioAddonPaise: c.format === "reel" ? c.audioAddonPaise ?? null : null,
          active: c.active ?? true,
          category: c.category ?? null,
          updatedById: staffId,
        },
        update: {
          pricePaise: c.pricePaise,
          ...(c.entertainmentPricePaise !== undefined ? { entertainmentPricePaise: c.entertainmentPricePaise } : {}),
          ...(c.eventPricePaise !== undefined ? { eventPricePaise: c.eventPricePaise } : {}),
          ...(c.audioAddonPaise !== undefined ? { audioAddonPaise: c.format === "reel" ? c.audioAddonPaise : null } : {}),
          active: c.active ?? true,
          ...(c.category !== undefined ? { category: c.category } : {}),
          updatedById: staffId,
        },
      });
      upserted++;
    }
    // Category is per account: keep it the same on every format of that account.
    for (const c of input.cards) {
      if (c.category === undefined) continue;
      await tx.campaignRateCard.updateMany({
        where: { targetType: c.targetType, targetId: c.targetId },
        data: { category: c.category },
      });
    }
  });
  invalidateCatalogueCache();
  return { upserted, deleted };
}

// ── The staff category (what brands and the planner see) ──────────────────────────────────────

/** True when the page or account has at least one rate card (active or not). */
export async function targetHasCards(targetType: TargetType, targetId: string): Promise<boolean> {
  return (await prisma.campaignRateCard.count({ where: { targetType, targetId } })) > 0;
}

/** The staff category of a page or account (from its rate cards), or null. */
export async function targetCategoryOf(targetType: TargetType, targetId: string): Promise<string | null> {
  const card = await prisma.campaignRateCard.findFirst({ where: { targetType, targetId, category: { not: null } }, select: { category: true } });
  return card?.category ?? null;
}

/**
 * Staff set the category brands see on every format's rate card of one page or account (ours or a
 * creator's). A category lives on the cards, so a page with no card can't hold one yet: the caller
 * checks targetHasCards first. Returns the number of cards changed.
 */
export async function setTargetCategory(targetType: TargetType, targetId: string, category: string | null): Promise<number> {
  const r = await prisma.campaignRateCard.updateMany({ where: { targetType, targetId }, data: { category } });
  invalidateCatalogueCache();
  return r.count;
}

// ── Client: the catalogue ───────────────────────────────────────────────────────

const catalogueMemo = createSingleFlightMemo({ ttlMs: 60_000, maxEntries: 10 });
export function invalidateCatalogueCache() {
  catalogueMemo.clear();
}

export interface CatalogueEntry {
  targetType: TargetType;
  source: "network" | "creator";
  targetId: string;
  platform: CampaignPlatform;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  followers: number | null;
  engagementRatePct: number | null;
  views28d: number | null;
  /** The category staff typed on the rate card (a creator's own suggestion is never shown to brands). */
  category: string | null;
  /** Content languages (codes from packages/shared campaign/languages). Empty = not set. */
  languages: string[];
  profileUrl: string | null;
  /**
   * How long after posting the link is ready (approximate), for our own pages. Null for a
   * creator's page: the creator accepts first and usually posts it by hand, so we can't promise it.
   */
  linkDeliveryMinutes: { min: number; max: number } | null;
  /** Creator pages only: the most hours the creator has to accept after our team approves the campaign. */
  creatorResponseHours: number | null;
  /**
   * pricePaise = brand price; entertainment / event / audio prices null when not offered.
   * typicalViews = what a post of this format usually gets on the page (the median of its recent
   * posts of that kind — an estimate, not a promise); null when not known or measured more than
   * STATS_FRESH_DAYS ago. typicalViewsBasis says what it is the median of; typicalViewsPosts of how many.
   */
  offers: Array<{
    rateCardId: string;
    format: CampaignFormat;
    pricePaise: number;
    entertainmentPricePaise: number | null;
    eventPricePaise: number | null;
    audioAddonPaise: number | null;
    typicalViews: number | null;
    typicalViewsBasis: "format" | "feed" | "all" | null;
    typicalViewsPosts: number | null;
  }>;
}

/** Bookable accounts with at least one active price. Only the listed fields leave the server. */
export async function getCatalogue(): Promise<CatalogueEntry[]> {
  return catalogueMemo.memo("all", async () => {
    const [network, creators, cards] = await Promise.all([
      listBookableTargets(),
      listCreatorTargets(),
      prisma.campaignRateCard.findMany({ where: { active: true } }),
    ]);
    const targets = [...network, ...creators];
    const byTarget = new Map<string, typeof cards>();
    for (const c of cards) {
      const k = `${c.targetType}:${c.targetId}`;
      byTarget.set(k, [...(byTarget.get(k) ?? []), c]);
    }
    // Languages and typical views of the listed accounts only. Fail-open: a profile read that
    // fails (a slow query, the table not there yet) lists every account without them.
    const listed = targets.filter((t) => byTarget.get(`${t.targetType}:${t.targetId}`)?.length);
    const profiles = await getTargetProfiles(listed.map((t) => ({ targetType: t.targetType, targetId: t.targetId })));
    const now = new Date();
    const out: CatalogueEntry[] = [];
    for (const t of listed) {
      const own = byTarget.get(`${t.targetType}:${t.targetId}`)!;
      const profile = profiles.get(profileKey(t.targetType, t.targetId));
      // Figures measured more than STATS_FRESH_DAYS ago are "—" for brands.
      const stats = freshStats(profile, now);
      out.push({
        targetType: t.targetType,
        source: t.source,
        targetId: t.targetId,
        platform: t.platform,
        name: t.name,
        username: t.username,
        pictureUrl: t.pictureUrl,
        followers: t.followers,
        engagementRatePct: t.engagementRatePct,
        views28d: t.views28d,
        category: own.find((c) => c.category)?.category ?? null,
        languages: profile?.languages ?? [],
        profileUrl: t.profileUrl,
        linkDeliveryMinutes: t.source === "creator" ? null : { ...LINK_DELIVERY_MINUTES },
        creatorResponseHours: t.source === "creator" ? campaignConfig.creatorResponseHours() : null,
        offers: own
          .filter((c) => (PLATFORM_FORMATS[t.platform] as readonly string[]).includes(c.format))
          .map((c) => {
            const typical = typicalViewsFor(stats, c.format);
            return {
              rateCardId: c.id,
              format: c.format as CampaignFormat,
              pricePaise: c.pricePaise,
              entertainmentPricePaise: c.entertainmentPricePaise,
              eventPricePaise: c.eventPricePaise,
              audioAddonPaise: c.audioAddonPaise,
              typicalViews: typical?.views ?? null,
              typicalViewsBasis: typical?.basis ?? null,
              typicalViewsPosts: typical?.posts ?? null,
            };
          }),
      });
    }
    return out.sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0) || a.name.localeCompare(b.name));
  });
}
