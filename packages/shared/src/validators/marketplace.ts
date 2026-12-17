import { z } from "zod";
import { safeString } from "../utils/sanitize";
import { CAMPAIGN_LIMITS, CAMPAIGN_PLATFORMS } from "./campaign";
import { CONTENT_LANGUAGE_CODES, MAX_PAGE_LANGUAGES, normalizeLanguages } from "../campaign/languages";
import { couponProblem, landingUrlProblem } from "../campaign/links";
import { PAYOUT_MODES, payoutAccountProblem } from "../campaign/marketplace";
import { TDS_SECTIONS } from "../sales/tds";

// Creator marketplace growth (2026-12-14): views-based numbers, payouts, tracked links, the budget
// planner. Shared by the API (input validation) and the portals (forms). Import BY PATH from the
// frontends ("@dashmani/shared/src/validators/marketplace") — never through the barrel.

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day ("2026-02-31" would otherwise be stored as 3 March). */
const isRealDay = (s: string) => {
  const t = Date.parse(`${s}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
};
const realDay = (msg: string) => z.string().regex(YMD_RE, msg).refine(isRealDay, "That date does not exist");
/** One payment record is at most this much (Postgres INT, like every sales document). */
export const PAYOUT_MAX_PAISE = 2_147_483_647;
/** The creator marketplace opened in November 2026: no creator was paid before this day. */
export const PAYOUT_FLOOR_DAY = "2026-11-01";
/** ₹1 … ₹1,00,000 per 1,000 views. */
const rate = z.number().int().min(100, "At least ₹1").max(10_000_000, "At most ₹1,00,000").nullable();
const category = safeString.pipe(z.string().trim().max(60, "Keep the category under 60 characters"));

export const marketplaceSettingsSchema = z.object({
  ratePerThousand: z.object({ reel: rate, post: rate, carousel: rate }),
  categoryRates: z
    .array(z.object({ category: category.pipe(z.string().min(1, "Name the category")), reel: rate, post: rate, carousel: rate }))
    .max(50, "At most 50 category rates")
    .default([]),
  payoutDays: z.number().int().min(1, "At least 1 day").max(90, "At most 90 days").nullable(),
});
export type MarketplaceSettingsInput = z.infer<typeof marketplaceSettingsSchema>;

export const targetTagsSchema = z.object({
  languages: z
    .array(z.string().trim().toLowerCase())
    .max(MAX_PAGE_LANGUAGES, `Pick at most ${MAX_PAGE_LANGUAGES} languages`)
    .refine((codes) => codes.every((c) => CONTENT_LANGUAGE_CODES.includes(c)), "Pick languages from the list")
    .transform((codes) => normalizeLanguages(codes)),
  /** Omitted = leave as is; null or "" = clear. */
  category: category.nullable().optional().transform((c) => (c === undefined ? undefined : c ? c : null)),
});
export type TargetTagsInput = z.infer<typeof targetTagsSchema>;

export const TARGET_TYPES = ["meta_asset", "social_account", "creator_asset"] as const;

export const staffTargetTagsSchema = targetTagsSchema.and(
  z.object({ targetType: z.enum(TARGET_TYPES), targetId: z.string().trim().min(1).max(36) }),
);

export const payoutAccountSchema = z
  .object({
    kind: z.enum(["upi", "bank"]),
    vpa: z.string().max(130).optional().nullable(),
    holderName: safeString.pipe(z.string().max(120)).optional().nullable(),
    accountNumber: z.string().max(40).optional().nullable(),
    ifsc: z.string().max(20).optional().nullable(),
    bankName: safeString.pipe(z.string().max(80)).optional().nullable(),
  })
  .superRefine((v, ctx) => {
    const p = payoutAccountProblem(v);
    if (p) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [p.field], message: p.message });
  });
export type PayoutAccountInput = z.infer<typeof payoutAccountSchema>;

const money = z.number().int().min(0).max(1_000_000_000);
const shortText = (max: number, msg: string) => safeString.pipe(z.string().trim().max(max, msg));

export const recordPayoutSchema = z
  .object({
    creatorId: z.string().uuid(),
    items: z
      .array(
        z.object({
          itemId: z.string().uuid(),
          /** Omitted = the post's full payout. Less = a reduction (needs adjustReason); 0 = withheld. */
          amountPaise: money.optional(),
          /** Why this post is paid less than its payout. Shown to the creator. */
          adjustReason: shortText(300, "Keep the reason under 300 characters").optional().nullable(),
        }),
      )
      .min(1, "Pick at least one post")
      .max(200, "At most 200 posts in one payment")
      .refine((rows) => new Set(rows.map((r) => r.itemId)).size === rows.length, "A post is listed twice"),
    /** Posts from the desk's "needs a decision" list must be confirmed one by one. */
    confirmItemIds: z.array(z.string().uuid()).max(200).optional().default([]),
    paidOn: realDay("Pick the day the money was sent"),
    mode: z.enum(PAYOUT_MODES),
    reference: shortText(80, "Keep the reference under 80 characters").optional().nullable(),
    gstPaise: money.default(0),
    tdsPaise: money.default(0),
    tdsSection: z.enum(TDS_SECTIONS).optional().nullable(),
    /** The creator's own invoice — needed when we pay GST on top. */
    invoiceRef: shortText(120, "Keep the invoice number under 120 characters").optional().nullable(),
    invoiceDate: realDay("Pick the invoice date").optional().nullable(),
    /**
     * When the creator's payout details last changed, as the admin saw them on the desk (ISO), or
     * null if none were on file. The record is refused if they changed since — the money may have
     * gone to an account the creator no longer uses.
     */
    payoutAccountSeenAt: z.string().datetime().nullable(),
    /**
     * When the creator's tax details last changed, as the admin saw them on the desk (ISO;
     * `taxChangedAt`), or null. The record is refused if they changed since: it freezes the tax
     * route and number, and GST and TDS were worked out from the ones on screen.
     */
    taxSeenAt: z.string().datetime().nullable().optional(),
    /**
     * Required (true) when the creator's payout or tax details changed in the last 7 days: the
     * admin confirmed the new details with the creator on a channel we already had.
     */
    confirmedRecentChange: z.boolean().optional().default(false),
    note: shortText(300, "Keep the note under 300 characters").optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.tdsPaise > 0 && !v.tdsSection) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tdsSection"], message: "Pick the TDS section" });
    if (v.gstPaise > 0 && !v.invoiceRef) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["invoiceRef"], message: "Add the creator's invoice number" });
    if (v.gstPaise > 0 && !v.invoiceDate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["invoiceDate"], message: "Add the invoice date" });
    if (v.paidOn < PAYOUT_FLOOR_DAY) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["paidOn"], message: "That day is before creator payments began" });
  });
export type RecordPayoutInput = z.infer<typeof recordPayoutSchema>;

/** The reason is for our team only — the creator sees a fixed sentence. */
export const voidPayoutSchema = z.object({
  reason: safeString.pipe(z.string().trim().min(5, "Say why, in a few words").max(300)),
});

const landingUrl = z
  .string()
  .max(1000)
  .nullable()
  .superRefine((v, ctx) => {
    if (v == null || v.trim() === "") return;
    const p = landingUrlProblem(v);
    if (p) ctx.addIssue({ code: z.ZodIssueCode.custom, message: p });
  })
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()));

const coupon = z
  .string()
  .max(100)
  .nullable()
  .superRefine((v, ctx) => {
    if (v == null || v.trim() === "") return;
    const p = couponProblem(v);
    if (p) ctx.addIssue({ code: z.ZodIssueCode.custom, message: p });
  })
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()));

export const campaignTrackingSchema = z.object({ landingUrl, couponCode: coupon });
export type CampaignTrackingInput = z.infer<typeof campaignTrackingSchema>;

export const accountCouponSchema = z.object({
  targetType: z.enum(TARGET_TYPES),
  targetId: z.string().trim().min(1).max(36),
  couponCode: coupon,
});
export type AccountCouponInput = z.infer<typeof accountCouponSchema>;

export const campaignPlanSchema = z.object({
  /** ₹100 … ₹1.8 crore (before GST that still fits one campaign's total with 18% GST added). */
  budgetPaise: z
    .number()
    .int()
    .min(10_000, "Enter a budget of at least ₹100")
    .max(1_800_000_000, "For a budget above ₹1.8 crore, talk to us"),
  platforms: z.array(z.enum(CAMPAIGN_PLATFORMS)).max(CAMPAIGN_PLATFORMS.length).optional(),
  /** true (default) = the budget is what the brand will pay, GST included; false = before GST. */
  budgetIncludesGst: z.boolean().optional().default(true),
  /** Accounts the brand already picked and wants to keep; their prices come off the budget first. */
  keepRateCardIds: z.array(z.string().uuid()).max(CAMPAIGN_LIMITS.itemsMax).optional().default([]),
  source: z.enum(["all", "network", "creator"]).optional().default("all"),
  language: z.string().trim().toLowerCase().max(8).nullable().optional(),
  category: z.string().max(60).nullable().optional(),
});
export type CampaignPlanInput = z.infer<typeof campaignPlanSchema>;
