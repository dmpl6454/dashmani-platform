import { prisma } from "@dashmani/db";
import { decryptToken } from "../../utils/token-crypto";
import { oauthGraphFetch, oauthGraphPost, type OauthGraphResult } from "../meta-oauth/oauth-graph";
import { metaGraphVersion } from "../meta-oauth/meta-config";
import { campaignConfig } from "./config";
import { signedMediaPath } from "./media-url";
import { itemText, logBookingEvent, resolveItemFiles, settleBooking, type Actor } from "./booking.service";
import { sendDeliveryEmail, sendItemLiveEmail } from "./delivery.service";
import { activeConnectionForChannel, channelIdForSocialAccount, youtubeOauthConfig } from "./youtube.service";
import { postTracking } from "./tracking.service";
import { postText } from "@dashmani/shared/src/campaign/links";
import { renderedFile, youtubeDescription, youtubeTitle, ytStep } from "./youtube-publish";

// Phase 2 — publish approved campaign items on our connected Instagram accounts and Facebook
// Pages through the Meta API. Switched OFF unless CAMPAIGN_PUBLISH_ENABLED=1.
//
// ⚠️ THE RULES THIS FILE EXISTS TO KEEP:
//  • Never post twice. A create/publish call that times out (status 0) may have succeeded, so
//    it is NEVER blindly repeated: Instagram is re-checked through its container status, and a
//    Facebook post that Meta didn't confirm goes to staff ("check the Page first").
//  • Never fail a paid item silently. Anything the API can't do — a missing permission, a token
//    that needs reconnecting, song audio (the API cannot add a song), five failed attempts —
//    hands the item to staff as `manual_pending` with the reason. Only staff mark an item
//    failed / refunded.
//  • Never publish before the launch day: an item is due from launch day CAMPAIGN_PUBLISH_HOUR_IST
//    (IST), or immediately when staff press "Publish now".
//  • A container id is saved the moment it exists, so a retry reuses it instead of creating a
//    second one.
//
// Phase 3 adds YouTube (youtube-publish.ts) behind its OWN switch, CAMPAIGN_YOUTUBE_PUBLISH_ENABLED:
// a YouTube item never depends on the Meta switch and a Meta item never on the YouTube one. The
// resumable upload session is the YouTube "container" ("yt:<url>"), saved before any byte is sent.

const SYSTEM: Actor = { type: "system" };
const IG_SCOPE = "instagram_content_publish";
const FB_SCOPE = "pages_manage_posts";
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [2, 10, 30, 120, 360].map((m) => m * 60_000);
const LOCK_MS = 10 * 60_000;
/** Instagram containers come back IN_PROGRESS while Meta fetches and processes a video. */
const CONTAINER_POLL_MS = 60_000;
/** After a publish call went unanswered, wait before re-checking so Meta can settle. */
const AMBIGUOUS_RECHECK_MS = 2 * 60_000;
/** A container still processing after this long is treated as stuck. */
const CONTAINER_STUCK_MS = 6 * 3600_000;

// ── Eligibility ─────────────────────────────────────────────────────────────────

export interface PublishTarget {
  platform: "instagram" | "facebook";
  metaId: string;
  token: string;
}

export interface YoutubePublishTarget {
  platform: "youtube";
  channelId: string;
  connectionId: string;
}

type Eligibility = { ok: true; target: PublishTarget | YoutubePublishTarget } | { ok: false; reason: string };

interface ItemLike {
  targetType: string;
  /** Creator pages: the creator the post was offered to (frozen at the offer). */
  creatorId?: string | null;
  targetId: string;
  platform: string;
  format: string;
  /** Set once a video exists on YouTube for this item — it must never be uploaded again. */
  remotePostId?: string | null;
}
interface BookingLike {
  audioIntegration: boolean;
  /** Every attached file; role "thumbnail" is the client's cover image, the rest the creative. */
  media: Array<{ kind: string; role?: string }>;
}

/** Can this item be published by the API right now? Reason is shown to staff when not. */
export async function checkEligibility(item: ItemLike, booking: BookingLike): Promise<Eligibility> {
  if (item.platform === "youtube" && item.targetType === "social_account") return checkYoutubeEligibility(item, booking);
  if (item.targetType === "creator_asset") return checkCreatorEligibility(item, booking);
  if (!campaignConfig.publishEnabled()) return { ok: false, reason: "Auto-publishing is switched off." };
  if (item.targetType !== "meta_asset" || (item.platform !== "instagram" && item.platform !== "facebook")) {
    return { ok: false, reason: "This platform is posted by hand." };
  }
  if (booking.audioIntegration && item.format === "reel") {
    return { ok: false, reason: "Song audio integration has to be added in the app — the API cannot attach a song." };
  }
  if (item.format === "story") return { ok: false, reason: "Stories are posted by hand." };
  const creative = booking.media.filter((m) => m.role !== "thumbnail");
  const hasThumbnail = booking.media.some((m) => m.role === "thumbnail");
  if (creative.length === 0) return { ok: false, reason: "No prepared media." };
  if (item.platform === "facebook" && item.format === "carousel" && creative.some((m) => m.kind === "video")) {
    return { ok: false, reason: "Facebook carousels can only hold images through the API." };
  }
  if (item.platform === "facebook" && hasThumbnail && creative.some((m) => m.kind === "video")) {
    // The Graph API takes a video thumbnail only as a multipart file upload, which this
    // publisher does not do; Instagram takes a cover_url. Honour the client's cover by hand.
    return { ok: false, reason: "The client chose a thumbnail — Facebook can't take it through the API, so post it by hand with the thumbnail." };
  }

  const asset = await prisma.metaAsset.findUnique({
    where: { id: item.targetId },
    select: {
      kind: true, metaId: true, pageTokenEnc: true, disconnectedAt: true, selected: true, connectionId: true, parentPageId: true,
      connection: { select: { userTokenEnc: true, grantedScopes: true, status: true, revokedAt: true, tokenExpiresAt: true } },
    },
  });
  if (!asset || asset.disconnectedAt || !asset.selected) return { ok: false, reason: "The account is no longer connected." };
  const conn = asset.connection;
  if (!conn || conn.revokedAt || conn.status === "REVOKED") {
    return { ok: false, reason: "The Meta connection for this account needs reconnecting." };
  }
  // NEEDS_REAUTH means the LOGIN token (or data access) has lapsed. Page tokens have no timer and
  // usually still work, so Facebook posts and Instagram-via-its-Page are still tried; a token Meta
  // rejects hands the item to staff at once (failure() → authInvalid), and nothing was posted.
  const loginLapsed = conn.status === "NEEDS_REAUTH" || (conn.tokenExpiresAt != null && conn.tokenExpiresAt.getTime() <= Date.now());
  const scopes = new Set((conn.grantedScopes ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const needed = item.platform === "instagram" ? IG_SCOPE : FB_SCOPE;
  if (!scopes.has(needed)) return { ok: false, reason: `The connected account didn't grant publishing (${needed}).` };

  try {
    if (item.platform === "instagram") {
      if (asset.kind !== "INSTAGRAM_ACCOUNT") return { ok: false, reason: "No Instagram token for this account." };
      // The connecting person's user token is what has published every live post so far. Once
      // it has lapsed (~60 days after connecting) the linked Facebook Page's token — which has no
      // timer — takes over, so posting doesn't stop until someone reconnects. The link to the
      // Page (parentPageId) is recorded by discovery and by the daily token-health backfill.
      if (conn.userTokenEnc && !loginLapsed) {
        return { ok: true, target: { platform: "instagram", metaId: asset.metaId, token: decryptToken(conn.userTokenEnc) } };
      }
      const page = asset.parentPageId
        ? await prisma.metaAsset.findFirst({
            where: { connectionId: asset.connectionId, kind: "FACEBOOK_PAGE", metaId: asset.parentPageId, disconnectedAt: null, pageTokenEnc: { not: null } },
            select: { pageTokenEnc: true },
          })
        : null;
      if (page?.pageTokenEnc) return { ok: true, target: { platform: "instagram", metaId: asset.metaId, token: decryptToken(page.pageTokenEnc) } };
      if (conn.userTokenEnc) return { ok: false, reason: "The Meta login for this account has expired — reconnect Meta (Account Growth → Connect) to resume posting." };
      return { ok: false, reason: "No Instagram token for this account." };
    }
    if (asset.kind !== "FACEBOOK_PAGE" || !asset.pageTokenEnc) return { ok: false, reason: "No Page token for this Page." };
    return { ok: true, target: { platform: "facebook", metaId: asset.metaId, token: decryptToken(asset.pageTokenEnc) } };
  } catch {
    return { ok: false, reason: "The stored token could not be read — reconnect the account." };
  }
}

/** What a post needs whichever page it goes on (song audio, stories, FB carousel/thumbnail limits). */
function contentReason(item: ItemLike, booking: BookingLike): string | null {
  if (booking.audioIntegration && item.format === "reel") {
    return "Song audio integration has to be added in the app — the API cannot attach a song.";
  }
  if (item.format === "story") return "Stories are posted by hand.";
  const creative = booking.media.filter((m) => m.role !== "thumbnail");
  if (creative.length === 0) return "No prepared media.";
  if (item.platform === "facebook" && item.format === "carousel" && creative.some((m) => m.kind === "video")) {
    return "Facebook carousels can only hold images through the API.";
  }
  if (item.platform === "facebook" && booking.media.some((m) => m.role === "thumbnail") && creative.some((m) => m.kind === "video")) {
    return "The client chose a thumbnail — Facebook can't take it through the API, so post it by hand with the thumbnail.";
  }
  return null;
}

/**
 * Creator pages (marketplace): publish through the CREATOR's own grant — never a staff token, and
 * never from meta_assets. The page must still belong to the creator the post was offered to,
 * still be switched on by staff, and the creator must still be approved; otherwise the post goes
 * to staff instead (a page that changed hands must never publish under someone else's deal).
 */
/** A creator page added by link: we have no token for it, so the creator always posts. */
export const LINK_PAGE_REASON = "This creator page was added by link (no Facebook login), so the creator posts it themselves.";

async function checkCreatorEligibility(item: ItemLike, booking: BookingLike): Promise<Eligibility> {
  // A page added by link (Instagram / YouTube / X, 2026-11-30) has no token: the creator posts it.
  const linkPage = (await prisma.creatorAsset.findUnique({ where: { id: item.targetId }, select: { source: true } }))?.source === "link";
  if (!linkPage && item.platform !== "instagram" && item.platform !== "facebook") return { ok: false, reason: "This platform is posted by hand." };
  // Content reasons first: they hold whatever the switch, and the creator is told about them
  // (song, cover image…) rather than only that auto-posting is off.
  const content = contentReason(item, booking);
  if (content) return { ok: false, reason: content };
  if (linkPage) return { ok: false, reason: LINK_PAGE_REASON };
  if (!campaignConfig.creatorPublishEnabled()) {
    return { ok: false, reason: "Auto-posting on creator pages is switched off — post it on the page and paste the link." };
  }

  const asset = await prisma.creatorAsset.findUnique({
    where: { id: item.targetId },
    select: {
      kind: true, metaId: true, pageTokenEnc: true, parentPageId: true, connectionId: true, creatorId: true,
      enabled: true, disconnectedAt: true, canPublish: true, networkDuplicateOf: true,
      creator: { select: { status: true } },
      connection: { select: { userTokenEnc: true, grantedScopes: true, status: true, revokedAt: true, tokenExpiresAt: true } },
    },
  });
  if (!asset || asset.disconnectedAt) return { ok: false, reason: "The creator's page is no longer connected." };
  if (!item.creatorId || asset.creatorId !== item.creatorId) {
    return { ok: false, reason: "This page now belongs to a different creator account — check with the creator before posting." };
  }
  if (asset.creator.status !== "approved") return { ok: false, reason: "The creator's account is not active." };
  if (!asset.enabled) return { ok: false, reason: "Staff switched this creator page off." };
  if (asset.networkDuplicateOf) return { ok: false, reason: "This page is also one of our own pages." };
  const conn = asset.connection;
  if (!conn || conn.revokedAt || conn.status === "REVOKED" || conn.status === "NEEDS_REAUTH") {
    return { ok: false, reason: "The creator's Facebook connection needs reconnecting." };
  }
  const scopes = new Set((conn.grantedScopes ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  const needed = item.platform === "instagram" ? IG_SCOPE : FB_SCOPE;
  if (!scopes.has(needed)) return { ok: false, reason: `The creator didn't grant publishing (${needed}).` };
  const loginLapsed = conn.tokenExpiresAt != null && conn.tokenExpiresAt.getTime() <= Date.now();

  try {
    if (item.platform === "instagram") {
      if (asset.kind !== "instagram_account") return { ok: false, reason: "No Instagram account behind this page." };
      if (conn.userTokenEnc && !loginLapsed) {
        return { ok: true, target: { platform: "instagram", metaId: asset.metaId, token: decryptToken(conn.userTokenEnc) } };
      }
      // The linked Facebook Page's token (from the same creator grant) has no timer.
      const page = asset.parentPageId
        ? await prisma.creatorAsset.findFirst({
            where: { connectionId: asset.connectionId, kind: "facebook_page", metaId: asset.parentPageId, disconnectedAt: null, pageTokenEnc: { not: null } },
            select: { pageTokenEnc: true },
          })
        : null;
      if (page?.pageTokenEnc) return { ok: true, target: { platform: "instagram", metaId: asset.metaId, token: decryptToken(page.pageTokenEnc) } };
      return { ok: false, reason: "The creator's Facebook login has expired — they must reconnect it." };
    }
    if (asset.kind !== "facebook_page" || !asset.pageTokenEnc) return { ok: false, reason: "No Page token for this creator page." };
    return { ok: true, target: { platform: "facebook", metaId: asset.metaId, token: decryptToken(asset.pageTokenEnc) } };
  } catch {
    return { ok: false, reason: "The creator's stored token could not be read — they must reconnect." };
  }
}

/** YouTube (Phase 3): one rendered video, a Short (reel) or a video (post), on a connected channel. */
async function checkYoutubeEligibility(item: ItemLike, booking: BookingLike): Promise<Eligibility> {
  if (!campaignConfig.youtubePublishEnabled()) return { ok: false, reason: "YouTube auto-upload is switched off." };
  if (!youtubeOauthConfig.configured()) return { ok: false, reason: "YouTube uploading is not set up on the server." };
  if (item.remotePostId) return { ok: false, reason: `Already uploaded to YouTube (video ${item.remotePostId}) — paste its link instead of uploading again.` };
  if (item.format !== "reel" && item.format !== "post") return { ok: false, reason: "Only Shorts and videos are uploaded to YouTube automatically." };
  if (booking.audioIntegration && item.format === "reel") {
    return { ok: false, reason: "Song audio integration has to be added by hand — the API cannot attach a song." };
  }
  const creative = booking.media.filter((m) => m.role !== "thumbnail");
  if (creative.length !== 1 || creative[0].kind !== "video") return { ok: false, reason: "YouTube takes one video — this campaign's media has to be posted by hand." };
  const channelId = await channelIdForSocialAccount(item.targetId);
  if (!channelId) return { ok: false, reason: "We don't know this channel's YouTube id yet (the follower sync records it)." };
  const conn = await activeConnectionForChannel(channelId);
  if (!conn) return { ok: false, reason: "This YouTube channel isn't connected for uploading (Campaigns → YouTube)." };
  return { ok: true, target: { platform: "youtube", channelId, connectionId: conn.id } };
}

/** When an item becomes due: launch day at CAMPAIGN_PUBLISH_HOUR_IST (IST), never in the past. */
export function launchAt(launchFrom: Date | null, now = new Date()): Date {
  if (!launchFrom) return now;
  // launchFrom is stored as the IST calendar day at 00:00 UTC.
  const at = new Date(launchFrom.getTime() + campaignConfig.publishHourIST() * 3600_000 - 5.5 * 3600_000);
  return at > now ? at : now;
}

/**
 * When a booking's posts become due (2026-11-30): "now" → at approval; "schedule" → the exact time
 * the client picked (or at once if approval came later); the window (null) → launchAt.
 */
export function dueAtFor(b: { launchFrom: Date | null; postTiming?: string | null; postAt?: Date | null }, now = new Date()): Date {
  if (b.postTiming === "now") return now;
  if (b.postTiming === "schedule" && b.postAt) return b.postAt > now ? b.postAt : now;
  return launchAt(b.launchFrom, now);
}

/**
 * Decide, for every pending item of a booking being approved, whether it is auto-published
 * (queued) or posted by staff (manual_pending). Pure apart from the eligibility reads.
 */
export async function planPublishing(bookingId: string) {
  const b = await prisma.campaignBooking.findUnique({
    where: { id: bookingId },
    select: {
      launchFrom: true,
      postTiming: true,
      postAt: true,
      audioIntegration: true,
      media: { where: { purgedAt: null }, select: { kind: true, role: true } },
      items: { where: { status: "pending" }, select: { id: true, targetType: true, targetId: true, platform: true, format: true, accountName: true } },
    },
  });
  if (!b) return [];
  const at = dueAtFor(b);
  const plan: Array<{ itemId: string; accountName: string; auto: boolean; reason?: string; at?: Date }> = [];
  for (const item of b.items) {
    // Creator pages are offered to their creator on approval (creator-offers.service); the
    // creator's accept decides between queued and posting by hand.
    if (item.targetType === "creator_asset") continue;
    const e = await checkEligibility(item, b);
    plan.push(e.ok ? { itemId: item.id, accountName: item.accountName, auto: true, at } : { itemId: item.id, accountName: item.accountName, auto: false, reason: e.reason });
  }
  return plan;
}

// ── One publish step ────────────────────────────────────────────────────────────

export type Outcome =
  | { kind: "published"; remotePostId: string; permalink: string | null; note?: string }
  | { kind: "wait"; delayMs: number; containerId: string | null }
  | { kind: "retry"; error: string; containerId: string | null; delayMs?: number }
  /** remotePostId: a video that exists (e.g. YouTube kept it private) — recorded so it is never re-uploaded. */
  | { kind: "manual"; reason: string; remotePostId?: string };

interface PublishJob {
  itemId: string;
  format: string;
  containerId: string | null;
  caption: string;
  userTags: string[];
  collaborators: string[];
  /** The creative files for THIS account, each with the signed URL Meta downloads it from. */
  media: Array<{ id: string; kind: string; url: string }>;
  /** The client's cover image (rendered), when they supplied one. Instagram reels only. */
  coverUrl: string | null;
}

/**
 * The caption we post: the client's caption (with its tracking line), then the hashtags not
 * already in it, whole tags only, within Instagram's 2,200 characters. The same shared rule builds
 * the creator's "Copy caption & hashtags", the staff's post text and the brand's preview.
 */
export function buildCaption(caption: string, hashtags: string[]): string {
  return postText(caption, hashtags);
}

function mediaUrl(mediaId: string, renderId: string | null): string {
  return `${campaignConfig.apiPublicUrl()}${signedMediaPath(mediaId, renderId ? `v-${renderId}` : "preview", campaignConfig.publishMediaTtlSec())}`;
}

/** Map a failed Graph call to an outcome. `ambiguous` decides what a status-0 means. */
function failure(res: OauthGraphResult, what: string, containerId: string | null): Outcome {
  if (res.authInvalid) return { kind: "manual", reason: "The Meta connection needs reconnecting (token rejected)." };
  const code = res.errorCode ?? 0;
  if (code === 10 || (code >= 200 && code < 300)) return { kind: "manual", reason: `No permission to publish here: ${res.error ?? what}` };
  if (res.rateLimited) return { kind: "retry", error: `Meta rate limit (${what})`, containerId, delayMs: 30 * 60_000 };
  return { kind: "retry", error: `${what}: ${res.error ?? `HTTP ${res.status}`}`, containerId };
}

// ── Instagram ──

async function igPermalink(id: string, token: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    const r = await oauthGraphFetch<{ permalink?: string }>(id, { fields: "permalink" }, token, { label: "campaign-ig-permalink" });
    if (r.ok && r.data?.permalink) return r.data.permalink;
  }
  return null;
}

/** After an unanswered media_publish: find the post among the account's newest media. */
async function igFindRecent(target: PublishTarget, caption: string): Promise<{ id: string; permalink: string | null } | null> {
  const probe = caption.slice(0, 80).trim();
  if (!probe) return null;
  const r = await oauthGraphFetch<{ data?: Array<{ id: string; caption?: string; permalink?: string }> }>(
    `${target.metaId}/media`, { fields: "id,caption,permalink,timestamp", limit: 10 }, target.token, { label: "campaign-ig-recent" },
  );
  const hit = r.ok ? r.data?.data?.find((m) => (m.caption ?? "").trim().startsWith(probe)) : undefined;
  return hit ? { id: hit.id, permalink: hit.permalink ?? null } : null;
}

async function igCreate(target: PublishTarget, job: PublishJob): Promise<Outcome> {
  const quota = await oauthGraphFetch<{ data?: Array<{ quota_usage?: number; config?: { quota_total?: number } }> }>(
    `${target.metaId}/content_publishing_limit`, { fields: "quota_usage,config" }, target.token, { label: "campaign-ig-quota" },
  );
  const q = quota.ok ? quota.data?.data?.[0] : undefined;
  if (q?.quota_usage != null && q.config?.quota_total != null && q.quota_usage >= q.config.quota_total) {
    return { kind: "wait", delayMs: 60 * 60_000, containerId: null };
  }

  const caption = job.caption;
  const collaborators = job.collaborators.length ? JSON.stringify(job.collaborators.slice(0, 3)) : undefined;
  const path = `${target.metaId}/media`;

  if (job.format === "carousel") {
    // Children first. Their ids are kept (prefix "c:") until every child has processed, then
    // the parent is created from them.
    const ids: string[] = [];
    for (const m of job.media.slice(0, 10)) {
      const r = await oauthGraphPost<{ id?: string }>(
        path,
        m.kind === "video"
          ? { media_type: "VIDEO", is_carousel_item: true, video_url: m.url }
          : { is_carousel_item: true, image_url: m.url },
        target.token,
        { label: "campaign-ig-child", timeoutMs: 30_000 },
      );
      if (!r.ok || !r.data?.id) return failure(r, "carousel item", null);
      ids.push(r.data.id);
    }
    return { kind: "wait", delayMs: 15_000, containerId: `c:${ids.join(",")}` };
  }

  const m = job.media[0];
  const params: Record<string, string | number | boolean | undefined> =
    m.kind === "video"
      ? {
          media_type: "REELS",
          video_url: m.url,
          cover_url: job.coverUrl ?? undefined,
          caption,
          share_to_feed: true,
          collaborators,
          user_tags: job.userTags.length ? JSON.stringify(job.userTags.slice(0, 20).map((username) => ({ username }))) : undefined,
        }
      : {
          image_url: m.url,
          caption,
          collaborators,
          user_tags: job.userTags.length ? JSON.stringify(job.userTags.slice(0, 20).map((username) => ({ username, x: 0.5, y: 0.5 }))) : undefined,
        };
  const r = await oauthGraphPost<{ id?: string }>(path, params, target.token, { label: "campaign-ig-container", timeoutMs: 30_000 });
  // A container is not a post: an unanswered create is safe to retry (the stray container expires).
  if (!r.ok || !r.data?.id) return failure(r, "container", null);
  return { kind: "wait", delayMs: m.kind === "video" ? CONTAINER_POLL_MS : 5_000, containerId: r.data.id };
}

async function igStep(target: PublishTarget, job: PublishJob): Promise<Outcome> {
  if (!job.containerId) return igCreate(target, job);

  // Carousel children still processing → wait; all finished → create the parent.
  if (job.containerId.startsWith("c:")) {
    const ids = job.containerId.slice(2).split(",").filter(Boolean);
    for (const id of ids) {
      const s = await oauthGraphFetch<{ status_code?: string }>(id, { fields: "status_code" }, target.token, { label: "campaign-ig-status" });
      if (!s.ok) return failure(s, "carousel item status", job.containerId);
      if (s.data?.status_code === "ERROR" || s.data?.status_code === "EXPIRED") {
        return { kind: "retry", error: `A carousel item could not be processed (${s.data.status_code}).`, containerId: null };
      }
      if (s.data?.status_code !== "FINISHED") return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: job.containerId };
    }
    const parent = await oauthGraphPost<{ id?: string }>(
      `${target.metaId}/media`,
      {
        media_type: "CAROUSEL",
        children: ids.join(","),
        caption: job.caption,
        collaborators: job.collaborators.length ? JSON.stringify(job.collaborators.slice(0, 3)) : undefined,
      },
      target.token,
      { label: "campaign-ig-container", timeoutMs: 30_000 },
    );
    if (!parent.ok || !parent.data?.id) return failure(parent, "carousel", job.containerId);
    return { kind: "wait", delayMs: 5_000, containerId: parent.data.id };
  }

  const st = await oauthGraphFetch<{ status_code?: string; status?: string }>(
    job.containerId, { fields: "status_code,status" }, target.token, { label: "campaign-ig-status" },
  );
  if (!st.ok) return failure(st, "container status", job.containerId);
  switch (st.data?.status_code) {
    case "IN_PROGRESS":
      // Instagram expires an unfinished container after 24 h (→ EXPIRED → a fresh one).
      return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: job.containerId };
    case "ERROR":
    case "EXPIRED":
      // Make a fresh container next time.
      return { kind: "retry", error: `Instagram could not process the media (${st.data.status_code}${st.data.status ? `: ${st.data.status}` : ""}).`, containerId: null };
    case "PUBLISHED": {
      // An earlier media_publish went through but its answer was lost. Find the post.
      const found = await igFindRecent(target, job.caption);
      if (found) return { kind: "published", remotePostId: found.id, permalink: found.permalink ?? (await igPermalink(found.id, target.token)) };
      return { kind: "manual", reason: "Instagram published the post but we couldn't read its link — open the profile and paste it." };
    }
    case "FINISHED":
      break;
    default:
      return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: job.containerId };
  }

  const pub = await oauthGraphPost<{ id?: string }>(
    `${target.metaId}/media_publish`, { creation_id: job.containerId }, target.token, { label: "campaign-ig-publish", timeoutMs: 60_000 },
  );
  if (pub.ok && pub.data?.id) {
    return { kind: "published", remotePostId: pub.data.id, permalink: await igPermalink(pub.data.id, target.token) };
  }
  // ⚠️ Unanswered: it may have published. Re-check the container (→ PUBLISHED) before any retry.
  if (pub.status === 0) return { kind: "wait", delayMs: AMBIGUOUS_RECHECK_MS, containerId: job.containerId };
  if (pub.errorCode === 9007) return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: job.containerId }; // media not ready
  return failure(pub, "publish", job.containerId);
}

// ── Facebook ──

async function fbPermalink(id: string, token: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    const r = await oauthGraphFetch<{ permalink_url?: string }>(id, { fields: "permalink_url" }, token, { label: "campaign-fb-permalink" });
    const p = r.ok ? r.data?.permalink_url : undefined;
    if (p) return p.startsWith("http") ? p : `https://www.facebook.com${p.startsWith("/") ? "" : "/"}${p}`;
  }
  return null;
}

const FB_UNCONFIRMED = "Meta didn't confirm the Facebook post — check the Page before posting again, then paste the link.";

async function fbStep(target: PublishTarget, job: PublishJob): Promise<Outcome> {
  const page = target.metaId;
  const message = job.caption;

  // Reels: start → upload (Meta fetches file_url) → finish, then wait until it is live.
  if (job.format === "reel") {
    const m = job.media[0];
    if (!job.containerId) {
      const start = await oauthGraphPost<{ video_id?: string }>(`${page}/video_reels`, { upload_phase: "start" }, target.token, { label: "campaign-fb-reel" });
      if (!start.ok || !start.data?.video_id) return failure(start, "reel start", null); // nothing posted yet
      const videoId = start.data.video_id;
      const up = await oauthGraphPost<{ success?: boolean }>(
        `https://rupload.facebook.com/video-upload/${metaGraphVersion()}/${videoId}`, {}, target.token,
        { label: "campaign-fb-reel-upload", tokenInHeader: true, headers: { file_url: m.url }, timeoutMs: 120_000 },
      );
      if (!up.ok) return failure(up, "reel upload", null); // an unfinished upload is never shown
      const fin = await oauthGraphPost<{ success?: boolean }>(
        `${page}/video_reels`, { upload_phase: "finish", video_id: videoId, video_state: "PUBLISHED", description: message },
        target.token, { label: "campaign-fb-reel", timeoutMs: 60_000 },
      );
      if (fin.ok || fin.status === 0) {
        // Finished (or unanswered): from here only the video's own status decides.
        // The start time rides along so a reel stuck in processing can be handed to staff.
        return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: `reel:${videoId}:${Date.now()}` };
      }
      return failure(fin, "reel finish", null);
    }
    const [, videoId, startedRaw] = job.containerId.split(":");
    const startedAt = Number(startedRaw) || Date.now();
    const st = await oauthGraphFetch<{ status?: { video_status?: string; publishing_phase?: { status?: string } } }>(
      videoId, { fields: "status" }, target.token, { label: "campaign-fb-reel-status" },
    );
    if (!st.ok) return failure(st, "reel status", job.containerId);
    const vs = st.data?.status?.video_status;
    const ps = st.data?.status?.publishing_phase?.status;
    if (vs === "error" || ps === "error") return { kind: "manual", reason: "Facebook could not process the reel — post it by hand." };
    // Meta's docs spell the finished phase both "complete" and "completed"; accept either.
    if (ps === "complete" || ps === "completed") return { kind: "published", remotePostId: videoId, permalink: await fbPermalink(videoId, target.token) };
    if (Date.now() - startedAt > CONTAINER_STUCK_MS) {
      return { kind: "manual", reason: "Facebook is still processing the reel after hours — check the Page and paste the link." };
    }
    return { kind: "wait", delayMs: CONTAINER_POLL_MS, containerId: job.containerId };
  }

  if (job.format === "carousel") {
    // A multi-photo post: each photo uploaded unpublished, then one feed post.
    const fbids: string[] = [];
    for (const m of job.media.slice(0, 10)) {
      const r = await oauthGraphPost<{ id?: string }>(`${page}/photos`, { url: m.url, published: false }, target.token, { label: "campaign-fb-photo", timeoutMs: 60_000 });
      if (!r.ok || !r.data?.id) return failure(r, "carousel photo", null); // unpublished photos are never shown
      fbids.push(r.data.id);
    }
    const params: Record<string, string> = { message };
    fbids.forEach((id, i) => (params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
    const post = await oauthGraphPost<{ id?: string }>(`${page}/feed`, params, target.token, { label: "campaign-fb-feed", timeoutMs: 60_000 });
    if (post.ok && post.data?.id) return { kind: "published", remotePostId: post.data.id, permalink: await fbPermalink(post.data.id, target.token) };
    if (post.status === 0) return { kind: "manual", reason: FB_UNCONFIRMED };
    return failure(post, "post", null);
  }

  // A single post: photo or video.
  const m = job.media[0];
  const r =
    m.kind === "video"
      ? await oauthGraphPost<{ id?: string }>(`${page}/videos`, { file_url: m.url, description: message }, target.token, { label: "campaign-fb-video", timeoutMs: 120_000 })
      : await oauthGraphPost<{ id?: string; post_id?: string }>(`${page}/photos`, { url: m.url, caption: message }, target.token, { label: "campaign-fb-photo", timeoutMs: 60_000 });
  if (r.ok && r.data?.id) {
    const postId = (r.data as { post_id?: string }).post_id ?? r.data.id;
    return { kind: "published", remotePostId: postId, permalink: await fbPermalink(postId, target.token) };
  }
  if (r.status === 0) return { kind: "manual", reason: FB_UNCONFIRMED };
  return failure(r, "post", null);
}

// ── The worker ──────────────────────────────────────────────────────────────────

/** Run one step for one item and record the result. Exported for tests. */
export async function publishItem(itemId: string): Promise<Outcome | null> {
  const item = await prisma.campaignBookingItem.findUnique({
    where: { id: itemId },
    select: {
      id: true, bookingId: true, status: true, targetType: true, targetId: true, platform: true, format: true,
      accountName: true, attempts: true, containerId: true, captionOverride: true, hashtagsOverride: true, remotePostId: true,
      creatorId: true, creatorDecidedAt: true,
      booking: {
        select: {
          name: true, brand: true, status: true, caption: true, hashtags: true, userTags: true, collaborators: true, audioIntegration: true,
          media: { where: { purgedAt: null, uploadStatus: "complete" }, orderBy: { position: "asc" }, select: { id: true, kind: true, role: true } },
        },
      },
    },
  });
  if (!item || item.status !== "queued") return null;
  if (!["approved", "publishing"].includes(item.booking.status)) return null;

  let outcome: Outcome;
  // A creator page is never posted without its creator's accept (belt and braces: only an
  // accept moves a creator item to queued).
  const e = item.targetType === "creator_asset" && !item.creatorDecidedAt
    ? ({ ok: false, reason: "The creator has not accepted this post." } as const)
    : await checkEligibility(item, item.booking);
  if (!e.ok) {
    outcome = { kind: "manual", reason: e.reason };
  } else {
    // The files THIS account posts: its own render when it customised the overlay. A render
    // still in progress is waited for, never skipped (the checkout gate makes this rare).
    const files = (await resolveItemFiles(item.bookingId)).get(item.id) ?? [];
    if (files.some((f) => f.status === "failed")) {
      await applyOutcome(item, { kind: "manual", reason: "One of this account's files could not be prepared — post it by hand." });
      return { kind: "manual", reason: "render failed" };
    }
    if (files.some((f) => f.status !== "done")) {
      const o: Outcome = { kind: "wait", delayMs: 60_000, containerId: item.containerId };
      await applyOutcome(item, o);
      return o;
    }
    // The account's tracking line ("Use code X", the tracked link where it can be tapped) goes on
    // the caption; never the placeholder — nothing when the link isn't active or anything fails.
    const text = itemText(item.booking, item, await postTracking(item.id));
    const cover = files.find((f) => f.role === "thumbnail");
    if (e.target.platform === "youtube") {
      // The title comes from the caption WITHOUT the tracking line: a campaign with no caption
      // must not get "Use code X" as its video title.
      outcome = await youtubeOutcome(e.target, item, files, text, itemText(item.booking, item).caption);
      await applyOutcome(item, outcome);
      return outcome;
    }
    const job: PublishJob = {
      itemId: item.id,
      format: item.format,
      containerId: item.containerId,
      caption: buildCaption(text.caption, text.hashtags),
      userTags: item.booking.userTags,
      collaborators: item.booking.collaborators,
      media: files.filter((f) => f.role !== "thumbnail").map((f) => ({ id: f.mediaId, kind: f.kind, url: mediaUrl(f.mediaId, f.renderId) })),
      coverUrl: cover ? mediaUrl(cover.mediaId, cover.renderId) : null,
    };
    try {
      outcome = e.target.platform === "instagram" ? await igStep(e.target, job) : await fbStep(e.target, job);
    } catch (err) {
      outcome = { kind: "retry", error: err instanceof Error ? err.message : String(err), containerId: item.containerId };
    }
  }
  await applyOutcome(item, outcome);
  return outcome;
}

async function youtubeOutcome(
  target: YoutubePublishTarget,
  item: { id: string; format: string; containerId: string | null; booking: { name: string; brand: string } },
  files: Array<{ mediaId: string; kind: string; role: string; renderId: string | null }>,
  text: { caption: string; hashtags: string[]; line?: string },
  titleCaption: string,
): Promise<Outcome> {
  const video = files.find((f) => f.role !== "thumbnail" && f.kind === "video");
  const file = video ? await renderedFile(video) : null;
  if (!file) return { kind: "manual", reason: "The prepared video file is missing on the server — post it by hand." };
  const thumb = files.find((f) => f.role === "thumbnail");
  const thumbFile = thumb ? await renderedFile(thumb) : null;
  const caption = buildCaption(text.caption, text.hashtags);
  try {
    return await ytStep({
      itemId: item.id,
      connectionId: target.connectionId,
      format: item.format,
      containerId: item.containerId,
      title: youtubeTitle(titleCaption, item.booking.name || item.booking.brand),
      description: youtubeDescription(caption, item.format, text.line ?? null),
      file,
      thumbnail: thumbFile ? { path: thumbFile.path } : null,
    });
  } catch (err) {
    return { kind: "retry", error: err instanceof Error ? err.message : String(err), containerId: item.containerId };
  }
}

async function applyOutcome(
  item: { id: string; bookingId: string; accountName: string; format: string; attempts: number },
  o: Outcome,
): Promise<void> {
  const now = new Date();
  const where = { id: item.id, status: "queued" };
  if (o.kind === "published") {
    const res = await prisma.campaignBookingItem.updateMany({
      where,
      data: {
        status: "published", remotePostId: o.remotePostId, permalink: o.permalink, postedAt: now,
        lastError: o.permalink ? null : "Published — the link could not be read yet. Paste it from the profile.",
        lockedUntil: null, nextAttemptAt: null,
      },
    });
    if (res.count !== 1) return;
    await logBookingEvent(item.bookingId, SYSTEM, `Auto-published on ${item.accountName} (${item.format})${o.permalink ? `: ${o.permalink}` : ""}`);
    if (o.note) await logBookingEvent(item.bookingId, SYSTEM, o.note);
    if (o.permalink) void sendItemLiveEmail(item.id).catch((err) => console.error("[campaign-publish] live email failed", err));
    const finished = await settleBooking(item.bookingId, SYSTEM);
    if (finished) void sendDeliveryEmail(item.bookingId).catch((err) => console.error("[campaign-publish] delivery email failed", err));
    return;
  }
  if (o.kind === "wait") {
    await prisma.campaignBookingItem.updateMany({
      where,
      data: { containerId: o.containerId, nextAttemptAt: new Date(now.getTime() + o.delayMs), lockedUntil: null },
    });
    return;
  }
  if (o.kind === "retry") {
    const attempts = item.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      return applyOutcome(item, { kind: "manual", reason: `Auto-publish failed ${attempts} times — post by hand. Last error: ${o.error}` });
    }
    await prisma.campaignBookingItem.updateMany({
      where,
      data: {
        attempts, lastError: o.error.slice(0, 500), containerId: o.containerId,
        nextAttemptAt: new Date(now.getTime() + (o.delayMs ?? BACKOFF_MS[attempts - 1])), lockedUntil: null,
      },
    });
    return;
  }
  const res = await prisma.campaignBookingItem.updateMany({
    where,
    data: {
      status: "manual_pending", lastError: o.reason.slice(0, 500), lockedUntil: null, nextAttemptAt: null,
      ...(o.remotePostId ? { remotePostId: o.remotePostId, containerId: null } : {}),
    },
  });
  if (res.count === 1) await logBookingEvent(item.bookingId, SYSTEM, `Handed to staff for ${item.accountName}: ${o.reason}`);
}

let running = false;

/** One worker tick: claim up to N due items, run one step each. Never throws. */
export async function runPublishTick(): Promise<number> {
  if (running || !campaignConfig.anyPublishEnabled()) return 0;
  running = true; // claimed before the first await — a concurrent tick skips
  try {
    const now = new Date();
    // Each publisher only touches its own items: a switched-off one leaves its queue alone.
    const lanes = [
      ...(campaignConfig.publishEnabled() ? [{ targetType: "meta_asset", platform: { in: ["instagram", "facebook"] } }] : []),
      ...(campaignConfig.youtubePublishEnabled() ? [{ targetType: "social_account", platform: "youtube" }] : []),
      ...(campaignConfig.creatorPublishEnabled() ? [{ targetType: "creator_asset", platform: { in: ["instagram", "facebook"] } }] : []),
    ];
    const due = await prisma.campaignBookingItem.findMany({
      where: {
        status: "queued",
        OR: lanes,
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
        ],
        booking: { status: { in: ["approved", "publishing"] } },
      },
      orderBy: { nextAttemptAt: "asc" },
      take: campaignConfig.publishBatch(),
      select: { id: true },
    });
    let n = 0;
    for (const { id } of due) {
      const claim = await prisma.campaignBookingItem.updateMany({
        where: { id, status: "queued", OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
        data: { lockedUntil: new Date(Date.now() + LOCK_MS) },
      });
      if (claim.count !== 1) continue;
      try {
        await publishItem(id);
        n++;
      } catch (err) {
        console.error("[campaign-publish] item failed:", id, err);
        await prisma.campaignBookingItem.updateMany({ where: { id, status: "queued" }, data: { lockedUntil: null } }).catch(() => undefined);
      }
    }
    return n;
  } catch (err) {
    console.error("[campaign-publish] tick failed:", err);
    return 0;
  } finally {
    running = false;
  }
}
