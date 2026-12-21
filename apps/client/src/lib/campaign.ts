import useSWR from "swr";
import { apiFetch } from "@/lib/api";
import { basePriceForType } from "@dashmani/shared/src/validators/campaign";
import type { TypicalViews } from "@dashmani/shared/src/campaign/stats";

// Campaign booking — types, SWR hooks and the resumable chunked uploader for the client portal.

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/v1";
/** Origin of the API (signed media URLs are returned as /v1/… paths). */
export const API_ORIGIN = API_URL.replace(/\/v1\/?$/, "");

export interface CampaignMedia {
  id: string;
  position: number;
  kind: "image" | "video";
  /** creative = part of the post; thumbnail = the client's cover image for a video. */
  role: "creative" | "thumbnail";
  originalName: string;
  mime: string | null;
  bytes: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  uploadStatus: string;
  rejectReason: string | null;
  renderStatus: string;
  renderError: string | null;
}

export interface CampaignItem {
  id: string;
  rateCardId: string;
  platform: "instagram" | "facebook" | "youtube" | "snapchat";
  format: string;
  accountName: string;
  accountHandle: string | null;
  pricePaise: number;
  audioAddonPaise: number;
  /** Per-account text — null means "same as the campaign". superTextOverride "" = no overlay. */
  captionOverride: string | null;
  hashtagsOverride: string[];
  superTextOverride: string | null;
  superTextStyleOverride: string | null;
  /** State of this account's own renders (null when it posts the campaign's default files). */
  renderStatus: "queued" | "done" | "failed" | null;
  status: string;
  permalink: string | null;
  postedAt: string | null;
  /** "creator_asset" = an independent creator's page (they confirm the post); "meta_asset" / "social_account" = our network. */
  targetType?: string;
  /** Creator page, while the creator is deciding: when they have to answer by (ISO). */
  creatorRespondBy?: string | null;
  /** A creator declined this post: their reason (null for older declines), or that they never answered. */
  creatorDecline?: { reason: string | null; noAnswer: boolean } | null;
  /** With targetType: the account a per-account coupon code is set on (PUT …/tracking/coupon). */
  targetId?: string;
  /**
   * This account's own coupon code (null = it uses the campaign's). Once the campaign is approved
   * every account's code is frozen, so it then equals the campaign's unless one was set.
   */
  accountCoupon?: string | null;
  /** The typical views this account was bought on, frozen at checkout. null before checkout or with no figure. */
  expectedViews?: ExpectedViews | null;
}

/** The typical views an account was bought on (an estimate from its recent posts, never a promise). */
export interface ExpectedViews {
  views: number | null;
  /** "format" | "feed" | "all" — which of its posts the figure came from. */
  basis: string | null;
  /** How many posts the figure is the median of. */
  posts: number | null;
}

/** The brand's landing link and campaign coupon code. null on a campaign when neither is set. */
export interface CampaignTracking {
  landingUrl: string | null;
  /** The landing link's site ("yourbrand.com"). */
  destinationHost: string | null;
  couponCode: string | null;
}

export interface Campaign {
  /** Subtotal + GST + total (GST is charged on top of the rate-card prices). Null with no accounts picked. */
  pricing?: CampaignPricing | null;
  id: string;
  name: string;
  brand: string;
  objective: string | null;
  launchFrom: string | null;
  launchTo: string | null;
  /** now | schedule | window (see postingWhen in the shared validator). */
  postTiming: "now" | "schedule" | "window";
  postAt: string | null;
  format: string | null;
  campaignType: "brand" | "entertainment" | "event";
  audioIntegration: boolean;
  audioTrack: string | null;
  caption: string | null;
  hashtags: string[];
  userTags: string[];
  collaborators: string[];
  superText: string | null;
  superTextStyle: string | null;
  status: string;
  totalPaise: number | null;
  reviewNote: string | null;
  paidAt: string | null;
  /** "razorpay" opens the gateway at checkout; "offline" submits for review, amount settled by hand. */
  paymentMode?: "razorpay" | "offline";
  deliveredAt: string | null;
  /** The creative (never the thumbnail). */
  media: CampaignMedia[];
  /** The client's cover image for a video, if they supplied one. */
  thumbnail: CampaignMedia | null;
  items: CampaignItem[];
  /** Landing link + campaign coupon code (PUT …/tracking). null when neither is set. */
  tracking?: CampaignTracking | null;
  /** The link and codes can be changed only before approval (409 TRACKING_LOCKED afterwards). */
  trackingEditable?: boolean;
  /** false while tracked links are switched off on our side: only a coupon code can be set (409 LINKS_OFF). */
  linksAvailable?: boolean;
  /** How long each account's tracked link will be (null while links are off): the preview fits the caption with a stand-in this long. */
  trackedLinkLength?: number | null;
}

export interface ItemPreviewFile {
  mediaId: string;
  kind: "image" | "video";
  role: "creative" | "thumbnail";
  status: string;
  url: string | null;
}

export interface CampaignPricing {
  subtotalPaise: number;
  gstRateBp: number;
  taxMode: "intra" | "inter" | "none";
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  gstPaise: number;
  roundOffPaise: number;
  totalPaise: number;
}

export interface CampaignListRow {
  id: string;
  name: string;
  brand: string;
  status: string;
  format: string | null;
  totalPaise: number | null;
  launchFrom: string | null;
  launchTo: string | null;
  postTiming: "now" | "schedule" | "window";
  postAt: string | null;
  updatedAt: string;
  itemCount: number;
  liveCount: number;
  tracking?: CampaignTracking | null;
}

/** What a typical-views figure is the median of (see typicalViewsFor in the shared stats module). */
export type ViewsBasis = "format" | "feed" | "all";

export interface CatalogueOffer {
  rateCardId: string;
  format: string;
  pricePaise: number;
  entertainmentPricePaise: number | null;
  eventPricePaise?: number | null;
  audioAddonPaise: number | null;
  /**
   * What a post of this format usually gets on the page: the median of its recent posts of that
   * kind. An estimate, never a promise. null = not known (or measured too long ago).
   */
  typicalViews: number | null;
  typicalViewsBasis: ViewsBasis | null;
  /** How many posts the figure is the median of. */
  typicalViewsPosts: number | null;
}

export interface CatalogueEntry {
  targetType: string;
  /** "creator" = an independent creator's page: they confirm each post before it goes live. */
  source?: "network" | "creator";
  targetId: string;
  platform: "instagram" | "facebook" | "youtube" | "snapchat";
  name: string;
  username: string | null;
  pictureUrl: string | null;
  followers: number | null;
  engagementRatePct: number | null;
  views28d: number | null;
  category: string | null;
  /** Content languages (codes from the shared languages module). Empty = not set. */
  languages: string[];
  profileUrl: string | null;
  /** About how long after posting the link is ready. Null on a creator's page. */
  linkDeliveryMinutes: { min: number; max: number } | null;
  /** Creator pages only: the most hours the creator has to accept after our team approves. */
  creatorResponseHours?: number | null;
  offers: CatalogueOffer[];
}

/** One account's tracked link in the results. null for an account whose link isn't active. */
export interface ItemLink {
  /** The tracked link; null when the brand set no landing link (coupon only) or links are off. */
  url: string | null;
  /** People who opened it; null when there is no working link to open. */
  clicks: number | null;
  /** The code this account mentions (its own, else the campaign's). */
  coupon: string | null;
  /** false on Instagram, YouTube Shorts and Facebook reels: a link in the post can't be tapped there. */
  tappable: boolean;
}

/** A post's numbers. Unknown = null (renders "—"), never 0. */
export interface PostMetrics {
  views: number | null;
  likes: number | null;
  comments: number | null;
  measuredAt: string | null;
  /** true once we stopped measuring it again (the figure is final). */
  final?: boolean;
}

export interface CampaignResults {
  id: string;
  status: string;
  deliveredAt: string | null;
  /** The campaign's link + code with the clicks on every working link. null when neither is set. */
  tracking?: (CampaignTracking & { totalClicks: number | null }) | null;
  items: Array<{
    id: string;
    platform: string;
    format: string;
    accountName: string;
    accountHandle: string | null;
    status: string;
    permalink: string | null;
    postedAt: string | null;
    /** When an automatic post is due (only while it waits). Absent on older API responses. */
    scheduledFor?: string | null;
    targetType?: string;
    creatorRespondBy?: string | null;
    /** false = this page's stats never reach us (Snapchat, X, a post we couldn't find): don't wait for them. */
    metricsAvailable?: boolean;
    metrics: PostMetrics | null;
    /** The typical views this account was bought on (frozen at checkout). */
    expectedViews?: ExpectedViews | null;
    link?: ItemLink | null;
  }>;
}

// ── Budget planner (POST /client/campaigns/:id/plan) ────────────────────────────

export interface CampaignPlanRequest {
  /** What the brand wants to spend, in paise. */
  budgetPaise: number;
  /** true = the budget is what they pay, GST included; false = before GST. */
  budgetIncludesGst: boolean;
  /** Accounts already picked that the plan keeps (their prices come off the budget first). */
  keepRateCardIds: string[];
  platforms?: string[];
  source: "all" | "network" | "creator";
  /** A language code; null = any. */
  language: string | null;
  /** A category (matched like the category tabs); null = any. */
  category: string | null;
}

export interface CampaignPlanAccount {
  rateCardId: string;
  targetType: string;
  targetId: string;
  /** network = one of our pages; creator = a creator's page (the creator accepts first). */
  source: "network" | "creator";
  name: string;
  username: string | null;
  platform: string;
  /** What this account costs for this campaign, before GST (campaign type and song included). */
  pricePaise: number;
  /** Typical views for the campaign's format (null only for a kept pick with no figure). */
  typicalViews: number | null;
  typicalViewsBasis: ViewsBasis | null;
  typicalViewsPosts: number | null;
}

/**
 * The server's suggestion (POST …/plan). It never changes the campaign: the screen ticks the
 * suggested accounts and the usual Continue saves them.
 */
export interface CampaignPlan {
  /** Ready for PUT …/items: the kept picks still offered, then the accounts the plan adds. */
  rateCardIds: string[];
  /** The accounts the plan adds, most expected views first. */
  accounts: CampaignPlanAccount[];
  /** The brand's own picks (keepRateCardIds) still offered for this campaign. */
  kept: CampaignPlanAccount[];
  /** keepRateCardIds no longer offered for this campaign (left out). */
  keptMissing: string[];
  /** The kept picks alone already cost more than the budget: nothing was added. */
  keptOverBudget: boolean;
  /** The whole plan (kept + added) before GST. */
  pricePaise: number;
  /** Expected views of the whole plan from the accounts with a figure; null when none has one. */
  views: number | null;
  /** How many of the plan's accounts `views` is made of. */
  viewsFrom: number;
  /** Money left on the budget's own basis (incl. GST when the budget includes it); null when GST can't be worked out. */
  leftoverPaise: number | null;
  /** Accounts the plan could choose from. */
  considered: number;
  /** Accounts left out because they have no typical-views figure yet (or only an old one). */
  noViews: number;
  /** Pages with a figure but no language set, left out by the language filter. */
  noLanguage: number;
  /** More accounts would have fitted than a campaign holds. */
  capped: boolean;
  /** The cheapest account the plan could have chosen (before GST), for "nothing fits". */
  cheapestPaise: number | null;
  /** Creators' pages among the accounts the plan adds. */
  creatorPages: number;
  /** GST and total of the whole plan, as checkout works them out; null when empty or not workable. */
  gstPaise: number | null;
  totalPaise: number | null;
  taxMode: "intra" | "inter" | "none" | null;
  budgetPaise: number;
  budgetIncludesGst: boolean;
  /** What the plan was made on before GST. */
  budgetBeforeGstPaise: number;
}

const unwrap = async <T,>(url: string) => (await apiFetch<T>(url)).data;

export function useCampaigns() {
  return useSWR<CampaignListRow[]>("/client/campaigns", unwrap, { revalidateOnFocus: true });
}

/** Polls while a render or payment confirmation is pending, so the page moves on by itself. */
export function useCampaign(id: string | null) {
  return useSWR<Campaign>(id ? `/client/campaigns/${id}` : null, unwrap, {
    refreshInterval: (c) => (c && (renderPending(c) || c.status === "awaiting_payment") ? 5000 : 0),
  });
}

export function useCatalogue(enabled: boolean) {
  return useSWR<CatalogueEntry[]>(enabled ? "/client/campaigns/catalogue" : null, unwrap, { revalidateOnFocus: false, dedupingInterval: 60_000 });
}

/** What step 1 of a new campaign needs before any draft exists (a campaign carries the same on itself). */
export interface CampaignOptions {
  /** false while tracked links are switched off on our side: only a coupon code can be set. */
  linksAvailable: boolean;
}

export function useCampaignOptions() {
  return useSWR<CampaignOptions>("/client/campaign-options", unwrap, { revalidateOnFocus: false });
}

export function useResults(id: string | null, enabled: boolean) {
  return useSWR<CampaignResults>(id && enabled ? `/client/campaigns/${id}/results` : null, unwrap, { revalidateOnFocus: true, refreshInterval: 120_000 });
}

/** Any file (creative, thumbnail or a per-account variant) still being prepared. */
export function renderPending(c: Campaign): boolean {
  const files = c.thumbnail ? [...c.media, c.thumbnail] : c.media;
  return files.some((m) => m.renderStatus === "queued" || m.renderStatus === "rendering") || c.items.some((i) => i.renderStatus === "queued");
}

/**
 * How much is still being prepared: files (creative + thumbnail default renders) and accounts
 * with their own printed text (variant renders). Drives the "Preparing your preview: …" line.
 */
export function renderPendingCounts(c: Campaign): { files: number; accounts: number } {
  const files = (c.thumbnail ? [...c.media, c.thumbnail] : c.media).filter((m) => m.renderStatus === "queued" || m.renderStatus === "rendering").length;
  const accounts = c.items.filter((i) => i.renderStatus === "queued").length;
  return { files, accounts };
}

/** "Where you left off" for a draft row on the campaign list and the home page. null once submitted. */
export function nextStepHint(r: Pick<CampaignListRow, "status" | "format" | "itemCount">): string | null {
  if (r.status !== "draft") return null;
  // Mode-neutral on purpose: list rows carry no paymentMode, and step 4 is "Review & submit"
  // offline but "Review & pay" with Razorpay.
  return !r.format ? "Next: add your video or image" : r.itemCount === 0 ? "Next: choose accounts" : "Next: review your campaign";
}

/**
 * Discard an upload the client cancelled or never saved (frees one of the 3 in-flight upload
 * slots at once instead of waiting for it to go stale). Fire-and-forget: never throws.
 * `keepalive` lets it outlive a closing tab, but browsers may drop a keepalive request that
 * needs a CORS preflight — it is best-effort; the server stops counting a stale upload anyway.
 */
export function deleteCampaignUpload(id: string, opts: { keepalive?: boolean } = {}): Promise<void> {
  let token: string | null = null;
  try {
    token = localStorage.getItem("clientAccessToken");
  } catch {
    /* storage blocked */
  }
  return fetch(`${API_URL}/client/campaign-uploads/${id}`, {
    method: "DELETE",
    keepalive: opts.keepalive,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
    .then(() => undefined)
    .catch(() => undefined);
}

export function renderFailed(c: Campaign): boolean {
  const files = c.thumbnail ? [...c.media, c.thumbnail] : c.media;
  return files.some((m) => m.renderStatus === "failed") || c.items.some((i) => i.renderStatus === "failed");
}

export function mutateJson<T>(path: string, method: "POST" | "PUT" | "DELETE", body?: unknown) {
  return apiFetch<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => r.data);
}

export async function previewUrl(mediaId: string): Promise<string> {
  const r = (await apiFetch<{ url: string }>(`/client/campaign-uploads/${mediaId}/preview-url`)).data;
  return `${API_ORIGIN}${r.url}`;
}

// ── Chunked upload ──────────────────────────────────────────────────────────────

interface UploadInit {
  id: string;
  chunkSize: number;
  totalChunks: number;
  receivedChunks?: number[];
}

/**
 * Upload a file in 8 MB chunks, two in flight, each retried up to 4 times with backoff.
 * Resumable: pass `resumeId` (the upload id from a previous attempt) and only missing chunks
 * are sent. Returns the completed upload.
 */
export async function uploadChunked(
  file: File,
  opts: { onProgress?: (fraction: number) => void; onId?: (id: string) => void; resumeId?: string | null; signal?: AbortSignal } = {},
): Promise<CampaignMedia> {
  let init: UploadInit;
  if (opts.resumeId) {
    init = (await apiFetch<UploadInit>(`/client/campaign-uploads/${opts.resumeId}`)).data;
  } else {
    init = await mutateJson<UploadInit>("/client/campaign-uploads", "POST", { filename: file.name, size: file.size, mime: file.type || "application/octet-stream" });
  }
  opts.onId?.(init.id);

  const done = new Set(init.receivedChunks ?? []);
  const todo = [...Array(init.totalChunks).keys()].filter((n) => !done.has(n));
  let sent = done.size;
  opts.onProgress?.(sent / init.totalChunks);

  const sendOne = async (n: number) => {
    const blob = file.slice(n * init.chunkSize, Math.min(file.size, (n + 1) * init.chunkSize));
    for (let attempt = 0; ; attempt++) {
      if (opts.signal?.aborted) throw new Error("Upload cancelled");
      try {
        const token = localStorage.getItem("clientAccessToken");
        const res = await fetch(`${API_URL}/client/campaign-uploads/${init.id}/chunks/${n}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: blob,
          signal: opts.signal,
        });
        if (res.status === 401) {
          // Let apiFetch refresh the token, then retry.
          await apiFetch(`/client/campaign-uploads/${init.id}`).catch(() => undefined);
          throw new Error("auth");
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.success) {
          const msg = body?.error?.message || `Upload failed (${res.status})`;
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw Object.assign(new Error(msg), { fatal: true });
          throw new Error(msg);
        }
        sent++;
        opts.onProgress?.(sent / init.totalChunks);
        return;
      } catch (err: any) {
        if (err?.fatal || opts.signal?.aborted || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  };

  const queue = todo.slice();
  await Promise.all(
    [0, 1].map(async () => {
      while (queue.length) await sendOne(queue.shift()!);
    }),
  );
  return mutateJson<CampaignMedia>(`/client/campaign-uploads/${init.id}/complete`, "POST");
}

/**
 * Mirror of the server's priceFor(): what one account costs for this booking. The server
 * re-prices at checkout; this only drives the list and the running total.
 */
export function offerPrice(
  offer: CatalogueEntry["offers"][number],
  b: { campaignType: string; audioIntegration: boolean; format: string | null },
): { base: number; addon: number; total: number } | null {
  const base = basePriceForType(offer, b.campaignType);
  if (base == null) return null;
  let addon = 0;
  if (b.audioIntegration && b.format === "reel") {
    if (offer.audioAddonPaise == null) return null;
    addon = offer.audioAddonPaise;
  }
  return { base, addon, total: base + addon };
}

// ── Formatting ──────────────────────────────────────────────────────────────────

export function rupees(paise: number | null | undefined): string {
  if (paise == null) return "—";
  const r = paise / 100;
  // Paise always as two digits ("₹2,812.50", never "₹2,812.5"); whole rupees without them.
  const digits = r % 1 === 0 ? 0 : 2;
  return `₹${r.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function compact(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1e7) return `${(n / 1e7).toFixed(n >= 1e8 ? 0 : 1)} Cr`;
  if (n >= 1e5) return `${(n / 1e5).toFixed(n >= 1e6 ? 0 : 1)} L`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(n);
}

export const PLATFORM_LABEL: Record<string, string> = { instagram: "Instagram", facebook: "Facebook", youtube: "YouTube", snapchat: "Snapchat" };

// ── Views-based numbers (estimates — every screen says so) ──────────────────────

/** An offer's typical views as the shared TypicalViews (for typicalViewsBasisText). null when not known. */
export function typicalViewsOf(o: Pick<CatalogueOffer, "typicalViews" | "typicalViewsBasis" | "typicalViewsPosts"> | null | undefined): TypicalViews | null {
  if (!o || o.typicalViews == null || !(o.typicalViews > 0)) return null;
  return { views: o.typicalViews, basis: o.typicalViewsBasis ?? "format", posts: o.typicalViewsPosts ?? 0 };
}

/** "₹125 per 1K views" (whole rupees from ₹10 up, so a list of them stays easy to compare). */
export function cpmText(paise: number | null | undefined): string | null {
  if (paise == null) return null;
  const shown = paise >= 1000 ? Math.round(paise / 100) * 100 : paise;
  return `${rupees(shown)} per 1K views`;
}

/** Sum of the known typical views; how many of the accounts had one. views null when none did. */
export function expectedViewsSummary(values: ReadonlyArray<number | null | undefined>): { views: number | null; known: number; total: number } {
  let sum = 0;
  let known = 0;
  for (const v of values) {
    if (v != null && v > 0) {
      sum += v;
      known++;
    }
  }
  return { views: known > 0 ? sum : null, known, total: values.length };
}

/** "~1.2 L expected views" / "~1.2 L expected views from 3 of 4 accounts". null when no account has a figure. */
export function expectedViewsText(s: { views: number | null; known: number; total: number }): string | null {
  if (s.views == null) return null;
  const head = `~${compact(s.views)} expected views`;
  return s.known === s.total ? head : `${head} from ${s.known} of ${s.total} accounts`;
}

/** "measured 14 days after posting" (or the date when the post's time isn't known). */
export function measuredText(m: Pick<PostMetrics, "measuredAt" | "final">, postedAt: string | null): string | null {
  if (!m.measuredAt) return null;
  const measured = Date.parse(m.measuredAt);
  const posted = postedAt ? Date.parse(postedAt) : NaN;
  let when: string;
  if (Number.isFinite(measured) && Number.isFinite(posted) && measured >= posted) {
    const days = Math.floor((measured - posted) / 86_400_000);
    when = days < 1 ? "measured within a day of posting" : `measured ${days} day${days === 1 ? "" : "s"} after posting`;
  } else {
    when = `measured ${new Date(m.measuredAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true })}`;
  }
  return m.final ? `final, ${when}` : when;
}

/** A tracked link without its scheme ("go.digitalsukoon.com/abc23xyz"): shorter, same link. */
export function shortLink(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}
