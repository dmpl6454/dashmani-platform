import type { Creator, CreatorAsset, CreatorConnection, Prisma } from "@dashmani/db";
import { campaignConfig } from "../campaign/config";
import { taxSummary } from "./creator-tax.service";
import { whatsappSummary } from "./creator-whatsapp-config";

// The ONE place a creator row becomes JSON. ⚠️ Never return a token column (*_enc), the
// password hash, or payout details from anywhere else — every endpoint goes through these.

/** Scopes a creator connection must grant for publishing to work. */
export const CREATOR_REQUIRED_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts",
  "instagram_basic",
  "instagram_content_publish",
] as const;

/**
 * Connection statuses whose tokens still work. NEEDS_REAUTH (the token or the grant is gone)
 * and REVOKED are not: a page on such a connection cannot be submitted, enabled or booked.
 */
export const LIVE_CONNECTION_STATUSES = ["ACTIVE", "PARTIAL_SCOPE", "NEEDS_REAUTH_SOON"] as const;
/** Prisma filter for a CreatorAsset whose connection is live (see LIVE_CONNECTION_STATUSES). */
export const liveConnectionWhere = { revokedAt: null, status: { in: [...LIVE_CONNECTION_STATUSES] } };

/**
 * ⚠️ The ONE rule for "a page we can book" as a Prisma filter (2026-11-30): a page from Facebook
 * login that we can publish to, on a live connection — OR a page added by link whose ownership is
 * proven (the code in its bio, or an X page checked by staff). Spread it into a where object that
 * has no OR of its own (it carries one). `isPublishable` below is the same rule for a loaded row.
 */
export const usablePageWhere = {
  OR: [
    { source: "meta", canPublish: true, connection: { is: liveConnectionWhere } },
    { source: "link", verifiedAt: { not: null } },
  ],
} satisfies Prisma.CreatorAssetWhereInput;

/** Kinds a page can be; link pages are instagram_account / youtube_channel / x_account. */
export const LINK_PAGE_KINDS = ["instagram_account", "youtube_channel", "x_account"] as const;

/**
 * Discovery is fire-and-forget; an API restart mid-pass leaves discovery_state "running" for
 * good. Past this age (measured from the row's updatedAt, which the "running" write stamps) it
 * reads as interrupted, and Refresh is allowed again.
 */
export const DISCOVERY_STALE_MS = 10 * 60 * 1000;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const num = (b: bigint | number | null | undefined) => (b == null ? null : Number(b));

export function toCreatorMe(c: Creator) {
  return {
    id: c.id,
    email: c.email,
    name: c.name,
    country: c.country,
    phone: c.phone,
    status: c.status,
    emailVerified: c.emailVerifiedAt != null,
    termsAccepted: c.termsAcceptedAt != null,
    submittedAt: iso(c.submittedAt),
    // Only shown to the creator when it explains their current state.
    reviewNote: c.status === "rejected" || c.status === "suspended" ? c.reviewNote : null,
    createdAt: c.createdAt.toISOString(),
    // Whether we post accepted bookings for the creator (CREATOR_PUBLISH_ENABLED). While it is
    // off the creator posts every accepted booking themselves, and the portal must say so.
    autoPost: campaignConfig.creatorPublishEnabled(),
    // How they are paid (G72): GST or PAN, masked. Null until the creator adds it in Settings.
    tax: taxSummary(c),
    // Booking requests on WhatsApp: whether it is on for this account (never the full number).
    whatsapp: whatsappSummary(c),
  };
}
export type CreatorMe = ReturnType<typeof toCreatorMe>;

export function profileUrl(a: Pick<CreatorAsset, "kind" | "metaId" | "username"> & { profileUrl?: string | null }): string | null {
  if (a.kind === "facebook_page") return `https://www.facebook.com/${a.metaId}`;
  if (a.kind === "youtube_channel") return a.profileUrl ?? `https://www.youtube.com/channel/${encodeURIComponent(a.metaId)}`;
  if (a.kind === "x_account") return `https://x.com/${encodeURIComponent(a.username ?? a.metaId)}`;
  return a.username ? `https://www.instagram.com/${encodeURIComponent(a.username)}/` : null;
}

/** Where a link page stands: proven, waiting for the bio code, or (X) waiting for our team. */
export function linkStatus(a: Pick<CreatorAsset, "source" | "kind" | "verifiedAt" | "verifyCode">) {
  if (a.source !== "link") return null;
  if (a.verifiedAt) return "verified" as const;
  return a.kind === "x_account" ? ("staff_check" as const) : ("needs_code" as const);
}

export function toAssetView(a: CreatorAsset) {
  return {
    id: a.id,
    kind: a.kind as "facebook_page" | "instagram_account" | "youtube_channel" | "x_account",
    /** "meta" (Facebook login) or "link" (profile link + bio code). */
    source: a.source as "meta" | "link",
    /** Link pages only: verified / needs_code / staff_check; null for Facebook-login pages. */
    linkStatus: linkStatus(a),
    /** The code to put in the bio — only while it is still needed. */
    verifyCode: a.source === "link" && !a.verifiedAt ? a.verifyCode : null,
    verifyError: a.source === "link" && !a.verifiedAt ? a.verifyError : null,
    metaId: a.metaId,
    name: a.name,
    username: a.username,
    pictureUrl: a.pictureUrl,
    profileUrl: profileUrl(a),
    followerCount: a.followerCount,
    mediaCount: a.mediaCount,
    canPublish: a.canPublish,
    publishProbeError: a.publishProbeError,
    networkDuplicate: a.networkDuplicateOf != null,
    enabled: a.enabled,
    disconnected: a.disconnectedAt != null,
    views28d: num(a.views28d),
    engagements28d: num(a.engagements28d),
    metricsFetchedAt: iso(a.metricsFetchedAt),
  };
}
export type CreatorAssetView = ReturnType<typeof toAssetView>;

export function toConnectionView(c: CreatorConnection, now: Date = new Date()) {
  const granted = c.grantedScopes ? c.grantedScopes.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const interrupted = c.discoveryState === "running" && now.getTime() - c.updatedAt.getTime() >= DISCOVERY_STALE_MS;
  return {
    status: c.status,
    metaUserName: c.metaUserName,
    grantedScopes: granted,
    missingScopes: CREATOR_REQUIRED_SCOPES.filter((s) => !granted.includes(s)),
    tokenExpiresAt: iso(c.tokenExpiresAt),
    dataAccessExpiresAt: iso(c.dataAccessExpiresAt),
    discoveryState: interrupted ? "failed" : c.discoveryState,
    lastError: interrupted ? "Checking your pages was interrupted. Press “Check pages again”." : c.lastError,
    connectedAt: c.createdAt.toISOString(),
  };
}
export type ConnectionView = ReturnType<typeof toConnectionView>;

/** A page that can be submitted for review / offered for booking (see usablePageWhere). */
export const isPublishable = (a: Pick<CreatorAsset, "canPublish" | "networkDuplicateOf" | "disconnectedAt" | "source" | "verifiedAt">) =>
  (a.source === "link" ? a.verifiedAt != null : a.canPublish) && a.networkDuplicateOf == null && a.disconnectedAt == null;
