// Shapes of the creator API (see the Phase A contract). Kept here, not in @dashmani/shared,
// because only this app reads them.
import type { CreatorStatus, CreatorAssetKind } from "@dashmani/shared/src/validators/creator";
import type { TypicalViews } from "@dashmani/shared/src/campaign/stats";

export type { CreatorStatus, CreatorAssetKind, TypicalViews };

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

/**
 * The brand's tracked link and code on a booked post (2026-12-14). null = the campaign has neither.
 * Before you accept only `destinationHost` is set (the site the link opens — null when the brand
 * set only a code); after you accept, your own `link` and `coupon` (each null when not set).
 */
export interface OfferTracking {
  destinationHost: string | null;
  link: string | null;
  coupon: string | null;
}

/** How a live post is doing. Each figure is null when the platform doesn't publish it (never 0 for unknown). */
export interface OfferStats {
  views: number | null;
  likes: number | null;
  comments: number | null;
  /** When we last read the numbers. */
  measuredAt: string;
  /** We stopped re-reading them: these are the post's final figures. */
  final: boolean;
}

/** A booked post offered to this creator (GET /v1/creator/offers[/:id]). No client identity, no client price. */
export interface CreatorOffer {
  id: string;
  status: string;
  /** instagram | facebook | youtube (any platform a creator page is booked on). */
  platform: string;
  format: string;
  formatLabel: string;
  page: { id: string; name: string; handle: string | null };
  campaign: { name: string; brand: string; type: string; launchFrom: string | null; launchTo: string | null; postAt?: string | null; songTrack: string | null; brief?: string | null };
  caption: string;
  hashtags: string[];
  /** Everything to paste into the post, exactly as we would publish it (from the API). */
  postText?: string | null;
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
  /** Tracked link and code (see OfferTracking). The caption already carries the "Use code …" line. */
  tracking?: OfferTracking | null;
  /** Numbers of the live post; null until we first measure it (and for posts that aren't live). */
  stats?: OfferStats | null;
}

export interface CreatorOfferList {
  offers: CreatorOffer[];
  autoPost?: boolean;
  counts: { waiting: number; toPost: number; payoutAcceptedPaise: number };
}

/** Where a page's typical views stand (one fixed sentence each on the Prices page). Never the raw error. */
export type PageStatsState = "ok" | "measuring" | "too_few_posts" | "no_views" | "failed";

/** A page's typical views, as the page's own creator sees them (with their date). */
export interface PageStatsSummary {
  /** Per kind of post: what a post of that kind usually gets on the page (null = not known). */
  typicalViews: Record<"reel" | "post" | "carousel", TypicalViews | null>;
  medianViews: number | null;
  medianEngagements: number | null;
  postsSampled: number;
  viewPosts: number;
  newestPostAt: string | null;
  /** When the figures were measured ("as of"). */
  fetchedAt: string | null;
  source: string | null;
  /** Brands see these figures (measured within the last 7 days); false = brands see "—" until we measure again. */
  fresh: boolean;
}

/** Why no suggested price is shown for a format (no chip then). */
export type SuggestionMissing = "no_rate" | "no_views" | "too_small";

export interface CreatorPagePrice {
  format: "reel" | "post" | "carousel";
  pricePaise: number | null;
  updatedAt: string | null;
  /** Brands can book this format now (your price + our team's pricing, page switched on). */
  listed?: boolean;
  /** A price from this page's typical views × our standard rate. Never saved by itself. capped = the most a price can be. */
  suggestion?: { pricePaise: number; capped: boolean } | null;
  suggestionMissing?: SuggestionMissing | null;
}

/** GET /v1/creator/prices — the creator's own price per page and format (= their payout). Also PUT /creator/pages/:id/tags. */
export interface CreatorPagePrices {
  assetId: string;
  kind?: string;
  platform: "instagram" | "facebook" | "youtube" | "x";
  /** False for X: priced, but brands can't book X yet. */
  bookableKind?: boolean;
  name: string;
  username: string | null;
  enabled: boolean;
  /** Content languages (codes, at most 4). Brands can filter by them. */
  languages?: string[];
  /** Your own category suggestion. Our team reads it; brands see `staffCategory`. */
  category?: string | null;
  /** The category our team set: what brands see this page under. null = not set yet. */
  staffCategory?: string | null;
  /** Typical views of this page. null = not measured yet. */
  stats?: PageStatsSummary | null;
  /** Where the typical views stand. null = we don't measure this kind of page (X). */
  statsState?: PageStatsState | null;
  prices: CreatorPagePrice[];
}

// ── Earnings and payouts (2026-12-14) ─────────────────────────────────────────────────────────

/** GET /v1/creator/me/payout-account — where we pay you. A masked hint only, never the full number. */
export interface PayoutAccountView {
  kind: "upi" | "bank";
  /** "UPI ri••••@okhdfc" or "A/c ••••4321 · HDFC0001234". */
  hint: string;
  updatedAt: string;
}

/**
 * upcoming: accepted, not live yet · waiting: live, waiting for payment · checking: live, our team
 * has to look at it first · paid · not_paid: a payment record withheld it.
 */
export type EarningStatus = "upcoming" | "waiting" | "checking" | "paid" | "not_paid";

/** One booked post on the Earnings page: the brand and the format, never the campaign's own name. */
export interface EarningPost {
  itemId: string;
  status: EarningStatus;
  page: { name: string; handle: string | null };
  platform: string;
  format: string;
  formatLabel: string;
  campaign: { brand: string };
  postedAt: string | null;
  permalink: string | null;
  /** The post's payout as booked. null = not set. */
  payoutPaise: number | null;
  /** What the payment paid for this post (0 = not paid); null until a payment covers it. */
  amountPaise: number | null;
  /** "Our team is checking this post." for checking posts; the reason when a post was paid less or not at all. */
  note: string | null;
  /** The day we aim to pay by (YYYY-MM-DD) — waiting posts only, once our team has set a pay time. */
  expectedBy: string | null;
  /** That day has passed. */
  late: boolean;
  payment: { id: string; code: string; paidOn: string | null } | null;
}

/** One payment we recorded. Every detail is as it was when it was recorded. */
export interface EarningPayment {
  id: string;
  code: string;
  /** YYYY-MM-DD. */
  paidOn: string | null;
  mode: string;
  modeLabel: string;
  reference: string | null;
  grossPaise: number;
  gstPaise: number;
  tdsPaise: number;
  netPaise: number;
  status: "recorded" | "voided";
  /** The fixed sentence for a cancelled record; null otherwise. */
  note: string | null;
  /** Where we sent it ("UPI ri••••@okhdfc"), as it was then. */
  paidToHint: string | null;
  taxHint: string | null;
  tdsSection: string | null;
  /** Your GST invoice the payment was made against. */
  invoiceRef: string | null;
  /** YYYY-MM-DD. */
  invoiceDate: string | null;
  posts: number;
}

/** Where a GST-registered creator sends their invoice: our principal GST registration. */
export interface InvoiceTo {
  legalName: string;
  gstin: string | null;
  address: string | null;
  email: string;
}

/** GET /v1/creator/earnings. Totals cover every post; the lists are capped (300 posts, 100 payments). */
export interface CreatorEarnings {
  payoutAccount: PayoutAccountView | null;
  tax: { route: "gst" | "pan"; hint: string | null } | null;
  /** GST-registered creators only. */
  invoiceTo: InvoiceTo | null;
  /** Days after a post goes live by which we aim to pay. null = no date promised yet. */
  payoutDays: number | null;
  totals: {
    waitingPaise: number;
    waitingPosts: number;
    upcomingPaise: number;
    upcomingPosts: number;
    checkingPosts: number;
    /** Recorded payments with a payment date in the current Indian financial year (from 1 April). */
    fy: { fyStart: string; grossPaise: number; gstPaise: number; tdsPaise: number; netPaise: number };
  };
  posts: EarningPost[];
  payments: EarningPayment[];
}
