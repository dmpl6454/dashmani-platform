import { z } from "zod";
import { safeString, isHttpUrl, HTTP_URL_MESSAGE } from "../utils/sanitize";
import { addDaysIST, dateToIST, todayIST } from "../utils/date";

// Self-serve campaign booking (client portal "Start a campaign"). Shared by the API (input
// validation) and the client / internal portals (forms). Import this module BY PATH from the
// frontends ("@dashmani/shared/src/validators/campaign") — never through the barrel.

// ── Vocabularies ────────────────────────────────────────────────────────────────

export const CAMPAIGN_PLATFORMS = ["instagram", "facebook", "youtube", "snapchat"] as const;
export type CampaignPlatform = (typeof CAMPAIGN_PLATFORMS)[number];

/** reel = IG Reel / FB Reel / YouTube Short; post = feed photo or video (YouTube: long video). */
export const CAMPAIGN_FORMATS = ["reel", "story", "post", "carousel"] as const;
export type CampaignFormat = (typeof CAMPAIGN_FORMATS)[number];

/**
 * Which formats each platform can carry. YouTube has no stories or carousels; Snapchat carries a
 * Spotlight (stored as "reel") and a Story, nothing else.
 */
export const PLATFORM_FORMATS: Record<CampaignPlatform, readonly CampaignFormat[]> = {
  instagram: ["reel", "story", "post", "carousel"],
  facebook: ["reel", "story", "post", "carousel"],
  youtube: ["reel", "post"],
  snapchat: ["reel", "story"],
};

/** Video length limits a platform sets below our format limit (seconds). Snapchat Spotlight: 60 s. */
export const PLATFORM_VIDEO_MAX_SEC: Partial<Record<CampaignPlatform, Partial<Record<CampaignFormat, number>>>> = {
  snapchat: { reel: 60 },
};

export function platformVideoMaxSec(platform: string, format: string): number | null {
  return PLATFORM_VIDEO_MAX_SEC[platform as CampaignPlatform]?.[format as CampaignFormat] ?? null;
}

/** What a format is called on a platform (a Snapchat "reel" is a Spotlight, a YouTube one a Short). */
export function formatLabelFor(platform: string, format: string): string {
  if (format === "reel" && platform === "snapchat") return "Spotlight";
  if (format === "reel" && platform === "youtube") return "Short";
  if (format === "post" && platform === "youtube") return "Video";
  return FORMAT_LABELS[format as CampaignFormat] ?? format;
}

/**
 * Formats clients can book today (owner decision 2026-10-08: reel, post and carousel — no
 * stories). CAMPAIGN_FORMATS keeps "story" so stored data and a later re-launch stay valid.
 */
export const BOOKABLE_FORMATS: readonly CampaignFormat[] = ["reel", "post", "carousel"];

/**
 * brand = a product / brand promotion (Brand price); entertainment = film, OTT, music or show
 * promotion; event = a launch, screening, appearance or other event (Event price, owner sheet
 * 2026-11-18); audio = the client gives only a song and we put it on OUR footage (owner,
 * 2026-12-31): no upload, reels only, our own pages only, charged the page's audio price alone.
 */
export const CAMPAIGN_TYPES = ["brand", "entertainment", "event", "audio"] as const;
export type CampaignType = (typeof CAMPAIGN_TYPES)[number];
export const CAMPAIGN_TYPE_LABELS: Record<CampaignType, string> = {
  brand: "Brand promotion",
  entertainment: "Entertainment (film, OTT, music)",
  event: "Event (launch, screening, appearance)",
  audio: "Song only (on our footage)",
};
/** Short labels for lists ("Brand", "Entertainment", "Event"). */
export const CAMPAIGN_TYPE_SHORT: Record<CampaignType, string> = {
  brand: "Brand",
  entertainment: "Entertainment",
  event: "Event",
  audio: "Song only",
};

/**
 * The base price of one rate card for a campaign type: Brand → pricePaise, Entertainment →
 * entertainmentPricePaise, Event → eventPricePaise, Song only → audioAddonPaise (stored on reel
 * cards only). null = the card does not offer that type.
 * The ONE rule, shared by the API (priceFor), the client portal and the sales portal.
 */
export function basePriceForType(
  card: { pricePaise: number; entertainmentPricePaise?: number | null; eventPricePaise?: number | null; audioAddonPaise?: number | null },
  campaignType: string,
): number | null {
  if (campaignType === "entertainment") return card.entertainmentPricePaise ?? null;
  if (campaignType === "event") return card.eventPricePaise ?? null;
  if (campaignType === "audio") return card.audioAddonPaise ?? null;
  return card.pricePaise;
}

/**
 * What one account costs for a booking, before GST. Shared by the API (priceFor, which decides)
 * and the client portal (which only shows it). null = the account doesn't offer this.
 * Song charge (owner, 2026-12-31): on OUR pages the audio price is charged only for a "song only"
 * campaign (our footage); a client's own video with a song costs the normal price. A creator's
 * page still adds its song charge, which is paid to the creator, and takes no "song only" booking.
 */
export function campaignPrice(
  card: Parameters<typeof basePriceForType>[0],
  booking: { campaignType: string; audioIntegration: boolean; format: string | null },
  creatorPage: boolean,
): { base: number; addon: number; total: number } | null {
  const songOnly = booking.campaignType === "audio";
  if (songOnly && creatorPage) return null;
  const base = basePriceForType(card, booking.campaignType);
  if (base == null) return null;
  let addon = 0;
  if (!songOnly && booking.audioIntegration && booking.format === "reel") {
    // No audio price = the page doesn't do songs at all.
    if (card.audioAddonPaise == null) return null;
    if (creatorPage) addon = card.audioAddonPaise;
  }
  return { base, addon, total: base + addon };
}

export const FORMAT_LABELS: Record<CampaignFormat, string> = {
  reel: "Reel",
  story: "Story",
  post: "Post",
  carousel: "Carousel",
};

export const BOOKING_STATUSES = [
  "draft",
  "awaiting_payment",
  "paid_pending_review",
  "changes_requested",
  "approved",
  "publishing",
  "completed",
  "partially_published",
  "rejected",
  "refunded",
  "cancelled",
  "expired",
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

/** Client-editable states: content, accounts and media can change only here. */
export const EDITABLE_BOOKING_STATUSES: readonly BookingStatus[] = ["draft", "awaiting_payment", "changes_requested"];

export const ITEM_STATUSES = [
  "pending", // booked, not yet approved
  "manual_pending", // approved — staff post it by hand (Phase 1, YouTube)
  "posted_manual", // staff posted it and recorded the link
  "queued", // approved — Meta auto-publish (Phase 2)
  "published", // auto-published by the API
  "failed",
  "refunded",
  "awaiting_creator", // creator page: approved by staff, waiting for the creator to accept
  "creator_declined", // creator page: the creator declined (or did not answer) — staff refund it
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
/** An item that is live on the platform with a link. */
export const LIVE_ITEM_STATUSES: readonly ItemStatus[] = ["posted_manual", "published"];
/** An item that will not change again (live, failed or refunded). */
export const SETTLED_ITEM_STATUSES: readonly ItemStatus[] = ["posted_manual", "published", "failed", "refunded"];

export const BOOKING_STATUS_LABELS: Record<BookingStatus, string> = {
  draft: "Draft",
  awaiting_payment: "Awaiting payment",
  paid_pending_review: "In review",
  changes_requested: "Changes requested",
  approved: "Approved — scheduling",
  publishing: "Going live",
  completed: "Live",
  partially_published: "Partly live",
  rejected: "Rejected",
  refunded: "Refunded",
  cancelled: "Cancelled",
  expired: "Expired",
};

/** Overlay-text styles. A preset KEY is stored; the renderer maps it to fixed font / box params. */
export const SUPER_TEXT_STYLES = ["top", "center", "bottom"] as const;
export type SuperTextStyle = (typeof SUPER_TEXT_STYLES)[number];

// ── Limits (Instagram's are the strictest, so they apply to every platform) ─────

export const CAMPAIGN_LIMITS = {
  captionMax: 2200,
  hashtagsMax: 30,
  mentionsMax: 20,
  collaboratorsMax: 3,
  userTagsMax: 20,
  carouselMin: 2,
  carouselMax: 10,
  superTextMax: 120,
  superTextLinesMax: 3,
  /** Distinct per-account overlays one booking may carry (each is one extra render of every file). */
  customOverlaysMax: 8,
  launchWindowMaxDays: 60,
  itemsMax: 50,
  videoMaxBytes: 500 * 1024 * 1024,
  imageMaxBytes: 20 * 1024 * 1024,
  /** Seconds. */
  reelMaxSec: 90,
  storyMaxSec: 60,
  postVideoMaxSec: 600,
  carouselVideoMaxSec: 60,
} as const;

/** Max video length (seconds) for a format, or null for no limit (images). The API and the upload step share it. */
export function durationLimitSec(format: string, kind: string): number | null {
  if (kind !== "video") return null;
  if (format === "reel") return CAMPAIGN_LIMITS.reelMaxSec;
  if (format === "story") return CAMPAIGN_LIMITS.storyMaxSec;
  if (format === "carousel") return CAMPAIGN_LIMITS.carouselVideoMaxSec;
  return CAMPAIGN_LIMITS.postVideoMaxSec;
}

export const CAMPAIGN_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export const CAMPAIGN_UPLOAD_MIME = {
  image: ["image/jpeg", "image/png"],
  video: ["video/mp4", "video/quicktime"],
} as const;

// ── Helpers ─────────────────────────────────────────────────────────────────────

/** An Instagram username without the "@" — the UI checks tags with this before saving. */
export const HANDLE_RE = /^[A-Za-z0-9._]{1,30}$/;
/** One hashtag without the "#" (no `g` flag: safe to reuse with .test()). */
export const HASHTAG_RE = /^[\p{L}\p{N}_]{1,100}$/u;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Hashtags written inside the caption plus the separate list, de-duplicated case-insensitively. */
export function countHashtags(caption: string, extra: readonly string[] = []): number {
  const set = new Set<string>();
  for (const m of caption.matchAll(/#([\p{L}\p{N}_]+)/gu)) set.add(m[1].toLowerCase());
  for (const h of extra) set.add(h.replace(/^#/, "").toLowerCase());
  return set.size;
}

export function countMentions(caption: string): number {
  return new Set([...caption.matchAll(/@([A-Za-z0-9._]{1,30})/g)].map((m) => m[1].toLowerCase())).size;
}

/** Whole days from a to b ("YYYY-MM-DD"); used for the launch-window limit on both sides. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Rupees display for paise. 150000 → "₹1,500". */
export function formatPaise(paise: number): string {
  const rupees = paise / 100;
  return `₹${rupees.toLocaleString("en-IN", { maximumFractionDigits: rupees % 1 === 0 ? 0 : 2 })}`;
}

const handle = z
  .string()
  .trim()
  .transform((s) => s.replace(/^@/, ""))
  .pipe(z.string().regex(HANDLE_RE, "Use an Instagram username (letters, numbers, . and _)"));

// ── Schemas ─────────────────────────────────────────────────────────────────────

// ── When the posts go live (owner ask, 2026-11-30) ─────────────────────────────
/**
 * now      = post as soon as our team approves the campaign;
 * schedule = post at one exact time the client picks (postAt);
 * window   = any time between two dates (the original form; every booking before this has it).
 */
export const POST_TIMINGS = ["now", "schedule", "window"] as const;
export type PostTiming = (typeof POST_TIMINGS)[number];
/** "Post now" keeps a short window open behind it, so the late-post alert and the creators' "post
 *  between" still have dates; it is re-anchored on today at submission. */
export const POST_NOW_WINDOW_DAYS = 3;
/** A scheduled time must be at least this far ahead when it is saved. */
export const POST_SCHEDULE_MIN_LEAD_MIN = 30;

/** The stored dates for a timing: "now" → today … +3 days; "schedule" → the IST day of postAt. */
export function postingDates(
  v: { postTiming?: PostTiming | null; postAt?: string | Date | null; launchFrom?: string | null; launchTo?: string | null },
  now = new Date(),
): { postTiming: PostTiming; postAt: Date | null; launchFrom: string; launchTo: string } {
  const timing = v.postTiming ?? "window";
  if (timing === "now") {
    const today = dateToIST(now);
    return { postTiming: "now", postAt: null, launchFrom: today, launchTo: addDaysIST(today, POST_NOW_WINDOW_DAYS) };
  }
  if (timing === "schedule") {
    const at = v.postAt instanceof Date ? v.postAt : new Date(String(v.postAt));
    const day = dateToIST(at);
    return { postTiming: "schedule", postAt: at, launchFrom: day, launchTo: day };
  }
  return { postTiming: "window", postAt: null, launchFrom: String(v.launchFrom), launchTo: String(v.launchTo) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "5 Dec, 6:00 pm" in IST — fixed English, never toLocale* (same on server, browsers and emails). */
export function fmtIstMoment(at: string | Date): string {
  const d = new Date(new Date(at).getTime() + 5.5 * 3600_000);
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${h % 12 || 12}:${m} ${h < 12 ? "am" : "pm"}`;
}
const fmtYmd = (ymd: string) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;

/**
 * One line for when a campaign posts: "As soon as it's approved", "5 Dec, 6:00 pm IST" or
 * "5 Dec – 12 Dec". null when no dates are set yet.
 */
export function postingWhen(b: { postTiming?: string | null; postAt?: string | Date | null; launchFrom?: string | null; launchTo?: string | null }): string | null {
  if (b.postTiming === "now") return "As soon as it's approved";
  if (b.postTiming === "schedule" && b.postAt) return `${fmtIstMoment(b.postAt)} IST`;
  if (!b.launchFrom || !b.launchTo) return null;
  return b.launchFrom === b.launchTo ? fmtYmd(b.launchFrom) : `${fmtYmd(b.launchFrom)} – ${fmtYmd(b.launchTo)}`;
}

export const campaignInfoSchema = z
  .object({
    name: safeString.pipe(z.string().min(2, "Give the campaign a name").max(200)),
    brand: safeString.pipe(z.string().min(2, "Enter the brand").max(200)),
    objective: safeString.pipe(z.string().max(2000)).optional().nullable(),
    campaignType: z.enum(CAMPAIGN_TYPES).optional().default("brand"),
    postTiming: z.enum(POST_TIMINGS).optional().default("window"),
    /** ISO instant (schedule only). */
    postAt: z.string().datetime({ offset: true, message: "Pick a date and time" }).optional().nullable(),
    launchFrom: z.string().regex(YMD_RE, "Pick a start date").optional().nullable(),
    launchTo: z.string().regex(YMD_RE, "Pick an end date").optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.postTiming === "now") return;
    if (v.postTiming === "schedule") {
      if (!v.postAt) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["postAt"], message: "Pick the date and time to post" });
        return;
      }
      const at = Date.parse(v.postAt);
      if (at < Date.now() + POST_SCHEDULE_MIN_LEAD_MIN * 60_000) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["postAt"], message: `Pick a time at least ${POST_SCHEDULE_MIN_LEAD_MIN} minutes from now` });
      } else if (daysBetween(todayIST(), dateToIST(new Date(at))) > CAMPAIGN_LIMITS.launchWindowMaxDays) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["postAt"], message: `Pick a time within the next ${CAMPAIGN_LIMITS.launchWindowMaxDays} days` });
      }
      return;
    }
    if (!v.launchFrom || !v.launchTo) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [v.launchFrom ? "launchTo" : "launchFrom"], message: v.launchFrom ? "Pick an end date" : "Pick a start date" });
      return;
    }
    if (v.launchFrom < todayIST()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["launchFrom"], message: "The start date can't be in the past" });
    }
    if (v.launchTo < v.launchFrom) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["launchTo"], message: "The end date must be on or after the start" });
    } else if (daysBetween(v.launchFrom, v.launchTo) > CAMPAIGN_LIMITS.launchWindowMaxDays) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["launchTo"],
        message: `The launch window can be at most ${CAMPAIGN_LIMITS.launchWindowMaxDays} days`,
      });
    }
  });
export type CampaignInfoInput = z.infer<typeof campaignInfoSchema>;

export const campaignCreativeSchema = z
  .object({
    format: z.enum(CAMPAIGN_FORMATS),
    mediaIds: z.array(z.string().uuid()).max(CAMPAIGN_LIMITS.carouselMax),
    caption: safeString.pipe(z.string().max(CAMPAIGN_LIMITS.captionMax)).optional().default(""),
    hashtags: z
      .array(
        z
          .string()
          .trim()
          .transform((s) => s.replace(/^#/, ""))
          .pipe(z.string().regex(HASHTAG_RE, "Hashtags use letters, numbers and _")),
      )
      .max(CAMPAIGN_LIMITS.hashtagsMax)
      .optional()
      .default([]),
    userTags: z.array(handle).max(CAMPAIGN_LIMITS.userTagsMax).optional().default([]),
    collaborators: z.array(handle).max(CAMPAIGN_LIMITS.collaboratorsMax).optional().default([]),
    superText: safeString
      .transform((s) => s.normalize("NFC"))
      .pipe(z.string().max(CAMPAIGN_LIMITS.superTextMax))
      .optional()
      .nullable(),
    superTextStyle: z.enum(SUPER_TEXT_STYLES).optional().nullable(),
    /** Reel only: integrate the client's song audio (see campaignPrice for what it costs). */
    audioIntegration: z.boolean().optional().default(false),
    audioTrack: safeString.pipe(z.string().max(300)).optional().nullable(),
    /** Optional cover image (JPG / PNG upload) for a video. null = the platform picks a frame. */
    thumbnailMediaId: z.string().uuid().optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.thumbnailMediaId && v.mediaIds.includes(v.thumbnailMediaId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["thumbnailMediaId"], message: "The thumbnail must be a separate image from the creative" });
    }
    if (v.thumbnailMediaId && v.format === "carousel") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["thumbnailMediaId"], message: "Carousels take no thumbnail" });
    }
    if (v.audioIntegration) {
      if (v.format !== "reel") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["audioIntegration"], message: "A song can be added to reels only" });
      }
      if (!v.audioTrack || v.audioTrack.trim().length < 2) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["audioTrack"], message: "Tell us which song to use (name or link)" });
      }
    }
    if (v.format === "carousel") {
      if (v.mediaIds.length < CAMPAIGN_LIMITS.carouselMin) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mediaIds"], message: "A carousel needs at least 2 images or videos" });
      }
    } else if (v.mediaIds.length === 0) {
      // Only a "song only" campaign has no file; updateCreative checks the type.
      if (!(v.format === "reel" && v.audioIntegration)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mediaIds"], message: "Upload your video or image" });
      }
    } else if (v.mediaIds.length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mediaIds"], message: "Upload exactly one file for this format" });
    }
    if (countHashtags(v.caption ?? "", v.hashtags) > CAMPAIGN_LIMITS.hashtagsMax) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hashtags"], message: "Instagram allows at most 30 hashtags" });
    }
    if (countMentions(v.caption ?? "") > CAMPAIGN_LIMITS.mentionsMax) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["caption"], message: "Instagram allows at most 20 @mentions" });
    }
    if (v.superText) {
      if (v.superText.split("\n").length > CAMPAIGN_LIMITS.superTextLinesMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["superText"], message: "Keep the printed text to 3 lines" });
      }
      // The renderer receives the text through a file, but control characters still break the
      // layout, so reject them here (newlines are allowed).
      if (/[\u0000-\u0009\u000B-\u001F\u007F]/.test(v.superText)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["superText"], message: "The printed text contains unsupported characters" });
      }
    }
  });
export type CampaignCreativeInput = z.infer<typeof campaignCreativeSchema>;

/**
 * Per-account text (one booked account). null = use the booking's value. An empty superText
 * means "no overlay on this account"; an empty caption means a caption of just the hashtags.
 */
export const campaignItemOverridesSchema = z
  .object({
    caption: safeString.pipe(z.string().max(CAMPAIGN_LIMITS.captionMax)).nullable(),
    hashtags: z
      .array(
        z
          .string()
          .trim()
          .transform((s) => s.replace(/^#/, ""))
          .pipe(z.string().regex(HASHTAG_RE, "Hashtags use letters, numbers and _")),
      )
      .max(CAMPAIGN_LIMITS.hashtagsMax)
      .optional()
      .default([]),
    superText: safeString
      .transform((s) => s.normalize("NFC"))
      .pipe(z.string().max(CAMPAIGN_LIMITS.superTextMax))
      .nullable(),
    superTextStyle: z.enum(SUPER_TEXT_STYLES).optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.caption != null) {
      if (countHashtags(v.caption, v.hashtags) > CAMPAIGN_LIMITS.hashtagsMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hashtags"], message: "Instagram allows at most 30 hashtags" });
      }
      if (countMentions(v.caption) > CAMPAIGN_LIMITS.mentionsMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["caption"], message: "Instagram allows at most 20 @mentions" });
      }
    }
    if (v.superText) {
      if (v.superText.split("\n").length > CAMPAIGN_LIMITS.superTextLinesMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["superText"], message: "Keep the printed text to 3 lines" });
      }
      if (/[\u0000-\u0009\u000B-\u001F\u007F]/.test(v.superText)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["superText"], message: "The printed text contains unsupported characters" });
      }
    }
  });
export type CampaignItemOverridesInput = z.infer<typeof campaignItemOverridesSchema>;

/**
 * A creator declined a post (2026-12-01): the client changes that account's caption / hashtags
 * and sends it back to the same creator. Text only — the files and the printed text are fixed
 * once the campaign is approved. caption null = the campaign's caption.
 */
export const campaignItemResendSchema = z
  .object({
    caption: safeString.pipe(z.string().max(CAMPAIGN_LIMITS.captionMax)).nullable(),
    hashtags: z
      .array(
        z
          .string()
          .trim()
          .transform((s) => s.replace(/^#/, ""))
          .pipe(z.string().regex(HASHTAG_RE, "Hashtags use letters, numbers and _")),
      )
      .max(CAMPAIGN_LIMITS.hashtagsMax)
      .optional()
      .default([]),
  })
  .superRefine((v, ctx) => {
    if (v.caption != null) {
      if (countHashtags(v.caption, v.hashtags) > CAMPAIGN_LIMITS.hashtagsMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hashtags"], message: "Instagram allows at most 30 hashtags" });
      }
      if (countMentions(v.caption) > CAMPAIGN_LIMITS.mentionsMax) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["caption"], message: "Instagram allows at most 20 @mentions" });
      }
    }
  });
export type CampaignItemResendInput = z.infer<typeof campaignItemResendSchema>;

/** How many times a client may send one declined post back to its creator. */
export const CREATOR_RESEND_MAX = 2;
/** The decline reason the expiry job writes (the creator never answered). */
export const CREATOR_NO_ANSWER_REASON = "No answer in time";
/**
 * From here on a creator's decline reason is shown to the brand (the creator is told so when they
 * decline). Earlier reasons were written to our team only and stay hidden.
 */
export const DECLINE_REASON_SHARED_SINCE = new Date("2026-12-01T00:00:00Z");

/**
 * What the client sees of a creator's decline (2026-12-01): the creator's reason, so the brand
 * can fix the post and send it back — only on a declined item, only for declines made since the
 * creator was told the brand reads it, and "no answer" stays a flag, never a quote.
 */
export function clientDecline(i: { status: string; creatorDeclineReason?: string | null; creatorDecidedAt?: Date | string | null }) {
  if (i.status !== "creator_declined") return null;
  const noAnswer = i.creatorDeclineReason === CREATOR_NO_ANSWER_REASON;
  const shared = !!i.creatorDecidedAt && new Date(i.creatorDecidedAt) >= DECLINE_REASON_SHARED_SINCE;
  return { noAnswer, reason: !noAnswer && shared ? i.creatorDeclineReason ?? null : null };
}

export const campaignItemsSchema = z.object({
  rateCardIds: z.array(z.string().uuid()).min(1, "Pick at least one account").max(CAMPAIGN_LIMITS.itemsMax),
});
export type CampaignItemsInput = z.infer<typeof campaignItemsSchema>;

export const campaignUploadInitSchema = z.object({
  filename: safeString.pipe(z.string().min(1).max(255)),
  size: z.number().int().positive(),
  mime: z.string().max(100),
});
export type CampaignUploadInitInput = z.infer<typeof campaignUploadInitSchema>;

export const campaignReviewNoteSchema = z.object({
  note: safeString.pipe(z.string().min(3, "Add a short note for the client").max(2000)),
});

export const campaignMarkPostedSchema = z.object({
  url: z.string().trim().url("Paste the full link to the post").max(500).refine(isHttpUrl, HTTP_URL_MESSAGE),
});

export const campaignRateCardUpsertSchema = z.object({
  cards: z
    .array(
      z.object({
        targetType: z.enum(["meta_asset", "social_account"]),
        targetId: z.string().uuid(),
        format: z.enum(CAMPAIGN_FORMATS),
        /** Brand price. null deletes the card (stops offering that format on that account). */
        pricePaise: z.number().int().min(100, "Minimum ₹1").max(100_000_000).nullable(),
        /** Entertainment price; null = not offered for entertainment campaigns. */
        entertainmentPricePaise: z.number().int().min(100, "Minimum ₹1").max(100_000_000).nullable().optional(),
        /** Event price; null = not offered for event campaigns. */
        eventPricePaise: z.number().int().min(100, "Minimum ₹1").max(100_000_000).nullable().optional(),
        /** Song audio integration add-on (reels only); null = not offered. */
        audioAddonPaise: z.number().int().min(100, "Minimum ₹1").max(100_000_000).nullable().optional(),
        active: z.boolean().optional().default(true),
        category: safeString.pipe(z.string().max(60)).optional().nullable(),
      }),
    )
    .min(1)
    .max(500),
});
export type CampaignRateCardUpsertInput = z.infer<typeof campaignRateCardUpsertSchema>;

export const CAMPAIGN_PLATFORM_LABELS: Record<CampaignPlatform, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  youtube: "YouTube",
  snapchat: "Snapchat",
};

/** Which hosts a manually recorded post link may point to, per platform. */
export const PLATFORM_POST_HOSTS: Record<CampaignPlatform, readonly string[]> = {
  instagram: ["instagram.com"],
  facebook: ["facebook.com", "fb.watch"],
  youtube: ["youtube.com", "youtu.be"],
  snapchat: ["snapchat.com"],
};

/** Hosts whose first path segment IS the post id (youtu.be/<id>, fb.watch/<id>). */
const SHORT_LINK_HOSTS = ["youtu.be", "fb.watch"];

/**
 * A link to a POST on the item's platform — never the bare site, a profile or a channel. The
 * client is emailed "your post is live" with this link and the campaign counts it as delivered,
 * so https://www.instagram.com/ or facebook.com/<page> must be refused, not accepted.
 *
 * Post links always carry an id after a path segment (/reel/<id>, /p/<id>, /<page>/posts/<id>,
 * /shorts/<id>, /spotlight/<id>) or in a query (watch?v=, photo.php?fbid=, story.php?story_fbid=);
 * profiles are one segment (/<user>, /@<handle>, /add/<user>, profile.php?id=).
 */
export function isPlatformPostUrl(platform: CampaignPlatform, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase();
  if (!PLATFORM_POST_HOSTS[platform].some((h) => host === h || host.endsWith(`.${h}`))) return false;
  const segs = u.pathname.split("/").filter(Boolean);
  if (SHORT_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return segs.length >= 1;
  const first = (segs[0] ?? "").toLowerCase();
  if (first === "profile.php" || first === "add" || first.startsWith("@")) return false;
  if (segs.length >= 2) return true;
  const q = u.searchParams;
  if (platform === "youtube") return first === "watch" && !!q.get("v");
  if (platform === "facebook") return !!(q.get("v") || q.get("fbid") || q.get("story_fbid"));
  return false;
}

/** The error a wrong post link gets, on every path that records one (staff and creator). */
export function platformPostLinkError(platform: CampaignPlatform): string {
  return `That isn't a link to a post on ${CAMPAIGN_PLATFORM_LABELS[platform]}. Open the post itself and copy its link from the share menu.`;
}
