// Shapes of the creator API (see the Phase A contract). Kept here, not in @dashmani/shared,
// because only this app reads them.
import type { CreatorStatus, CreatorAssetKind } from "@dashmani/shared/src/validators/creator";

export type { CreatorStatus, CreatorAssetKind };

export interface CreatorMe {
  id: string;
  email: string;
  name: string;
  country: string | null;
  phone: string | null;
  status: CreatorStatus;
  emailVerified: boolean;
  termsAccepted: boolean;
  submittedAt: string | null;
  /** Only present when the account is rejected or suspended. */
  reviewNote: string | null;
  createdAt: string;
  /** Whether we post accepted bookings for creators. While false, the creator posts every one. */
  autoPost?: boolean;
  /** How they are paid (G72): GST or PAN, masked; null until added in Settings. */
  tax?: { route: "gst" | "pan"; hint: string | null } | null;
  /** Booking requests on WhatsApp. `available` is false until we have switched the feature on. */
  /** `signInHint`: the verified number "Continue with WhatsApp" signs in with (kept after requests stop). */
  whatsapp?: { available: boolean; connected: boolean; numberHint: string | null; signInHint?: string | null };
}

export interface CreatorChecklist {
  emailVerified: boolean;
  connected: boolean;
  publishablePages: number;
  /** Pages added by link (Instagram / YouTube / X). */
  linkPages?: number;
  /** Pages that can publish and carry at least one price of the creator's (onboarding step 4). */
  pricedPublishablePages?: number;
  /** Connected pages, and how many of them are already Digital Sukoon network pages (never bookable). */
  connectedPages?: number;
  networkPages?: number;
  submitted: boolean;
  /** Pages our team switched on, and how many of those have at least one price of yours. */
  enabledPages?: number;
  pricedPages?: number;
  pricesSet?: boolean;
}

export type CreatorMeWithChecklist = CreatorMe & { checklist: CreatorChecklist };

export interface CreatorSession {
  accessToken: string;
  refreshToken: string;
  creator: CreatorMe;
}

export interface CreatorAssetView {
  id: string;
  kind: CreatorAssetKind;
  metaId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  profileUrl: string | null;
  followerCount: number | null;
  mediaCount: number | null;
  canPublish: boolean;
  publishProbeError: string | null;
  networkDuplicate: boolean;
  enabled: boolean;
  disconnected: boolean;
  views28d: number | null;
  engagements28d: number | null;
  metricsFetchedAt: string | null;
  /** "meta" (Facebook login) or "link" (profile link + a code in the bio). */
  source?: "meta" | "link";
  /** Link pages: verified, waiting for the bio code, or (X) waiting for our team. */
  linkStatus?: "verified" | "needs_code" | "staff_check" | null;
  verifyCode?: string | null;
  verifyError?: string | null;
}

export interface ConnectionView {
  /** ACTIVE | PARTIAL_SCOPE | NEEDS_REAUTH_SOON | NEEDS_REAUTH | REVOKED */
  status: string;
  metaUserName: string | null;
  grantedScopes: string[];
  missingScopes: string[];
  tokenExpiresAt: string | null;
  dataAccessExpiresAt: string | null;
  /** pending | running | done | failed */
  discoveryState: string;
  lastError: string | null;
  connectedAt: string;
}

export interface ConnectionPayload {
  connection: ConnectionView | null;
  assets: CreatorAssetView[];
}

/** A booked post offered to this creator (GET /v1/creator/offers[/:id]). No client identity, no client price. */
export interface CreatorOffer {
  id: string;
  status: string;
  platform: "instagram" | "facebook";
  format: string;
  formatLabel: string;
  page: { id: string; name: string; handle: string | null };
  campaign: { name: string; brand: string; type: string; launchFrom: string | null; launchTo: string | null; postAt?: string | null; songTrack: string | null; brief?: string | null };
  caption: string;
  hashtags: string[];
  userTags: string[];
  collaborators: string[];
  payoutPaise: number | null;
  offeredAt: string | null;
  respondBy: string | null;
  decidedAt: string | null;
  declineReason: string | null;
  scheduledFor: string | null;
  permalink: string | null;
  postedAt: string | null;
  /** Why you post this one yourself, when there is a reason specific to it (shown while you post it). */
  note: string | null;
  /** Whether we post accepted bookings for creators at all right now. */
  autoPost?: boolean;
  canAccept: boolean;
  canDecline: boolean;
  canRecordPost: boolean;
  /** A link you recorded can still be corrected. */
  canCorrectPost?: boolean;
  /** Only on GET /creator/offers/:id: the exact files that would be posted, as signed paths. */
  files?: Array<{ kind: string; role: string; ready: boolean; url: string }>;
}

export interface CreatorOfferList {
  offers: CreatorOffer[];
  autoPost?: boolean;
  counts: { waiting: number; toPost: number; payoutAcceptedPaise: number };
}

/** GET /v1/creator/prices — the creator's own price per page and format (= their payout). */
export interface CreatorPagePrices {
  assetId: string;
  kind?: string;
  platform: "instagram" | "facebook" | "youtube" | "x";
  /** False for X: priced, but brands can't book X yet. */
  bookableKind?: boolean;
  name: string;
  username: string | null;
  enabled: boolean;
  /** listed: brands can book this format now (your price + our team's pricing, page switched on). */
  prices: Array<{ format: "reel" | "post" | "carousel"; pricePaise: number | null; updatedAt: string | null; listed?: boolean }>;
}
