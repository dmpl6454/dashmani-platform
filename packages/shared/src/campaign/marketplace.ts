/**
 * Marketplace settings and creator payout rules (2026-12-14).
 *
 * - The standard rate per 1,000 views that staff set: a creator's suggested price for a post is
 *   (typical views of that kind of post on the page) × rate ÷ 1,000. Staff may set a rate per
 *   category on top of the default.
 * - How long after a post goes live we aim to pay the creator (shown to creators only when set).
 * - Where we pay a creator (UPI or a bank account) and the hints shown for it.
 *
 * Pure: imported by the API and the portals BY MODULE PATH, never through the barrel.
 */

import { categoryKey } from "./categories";

export const RATE_FORMATS = ["reel", "post", "carousel"] as const;
export type RateFormat = (typeof RATE_FORMATS)[number];

export interface CategoryRate {
  category: string;
  reel: number | null;
  post: number | null;
  carousel: number | null;
}

export interface MarketplaceSettings {
  /** Standard creator price per 1,000 typical views, in paise, per kind of post. null = no suggestion. */
  ratePerThousand: Record<RateFormat, number | null>;
  /** Rates for one category (matched like the category tabs: case and spacing ignored). */
  categoryRates: CategoryRate[];
  /** Days after a post goes live by which we aim to pay. null = no date is shown to creators. */
  payoutDays: number | null;
}

export const DEFAULT_MARKETPLACE_SETTINGS: MarketplaceSettings = {
  ratePerThousand: { reel: null, post: null, carousel: null },
  categoryRates: [],
  payoutDays: null,
};

const isRate = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** The rate for a page's category and a kind of post: the category's own rate when set, else the default. */
export function rateFor(settings: MarketplaceSettings | null | undefined, category: string | null | undefined, format: string): number | null {
  if (!settings || !(RATE_FORMATS as readonly string[]).includes(format)) return null;
  const f = format as RateFormat;
  const key = categoryKey(category);
  if (key) {
    const own = settings.categoryRates.find((c) => categoryKey(c.category) === key);
    if (own && isRate(own[f])) return own[f];
  }
  const base = settings.ratePerThousand?.[f];
  return isRate(base) ? base : null;
}

/** The IST calendar day (YYYY-MM-DD) of an instant. */
export function istDay(at: Date | string): string | null {
  const t = (at instanceof Date ? at : new Date(at)).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10);
}

/** The IST day `days` after a YYYY-MM-DD day. */
export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The day we aim to pay for a post that went live at `postedAt`. null when no promise is set. */
export function expectedPayDay(postedAt: Date | string | null | undefined, payoutDays: number | null | undefined): string | null {
  if (postedAt == null || payoutDays == null || !Number.isSafeInteger(payoutDays) || payoutDays <= 0) return null;
  const day = istDay(postedAt);
  return day ? addDaysYmd(day, payoutDays) : null;
}

/** First day of the Indian financial year (1 April) that a YYYY-MM-DD day falls in. */
export function indianFyStart(ymd: string): string {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  return `${month >= 4 ? year : year - 1}-04-01`;
}

/** "2026-27" for any day of that financial year. */
export function indianFyLabel(ymd: string): string {
  const start = Number(indianFyStart(ymd).slice(0, 4));
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

// ── Payments to creators ───────────────────────────────────────────────────────────────────

export const PAYOUT_MODES = ["bank_transfer", "upi", "other"] as const;
export type PayoutMode = (typeof PAYOUT_MODES)[number];
export const PAYOUT_MODE_LABELS: Record<PayoutMode, string> = {
  bank_transfer: "Bank transfer",
  upi: "UPI",
  other: "Other",
};

/** What the creator receives: the posts' payouts, plus GST we pay on top, less TDS we deduct. */
export function payoutNetPaise(grossPaise: number, gstPaise: number, tdsPaise: number): number {
  return grossPaise + gstPaise - tdsPaise;
}

/** A UPI id, e.g. name@okhdfc. */
export const UPI_RE = /^[a-z0-9][a-z0-9._-]{1,63}@[a-z][a-z0-9.]{1,63}$/;
/** An Indian bank branch code: 4 letters, a zero, 6 letters or digits. */
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
/** A bank account number: 9 to 18 digits. */
export const ACCOUNT_NO_RE = /^[0-9]{9,18}$/;

export const normalizeUpi = (raw: string) => raw.trim().toLowerCase();
export const normalizeIfsc = (raw: string) => raw.replace(/\s+/g, "").toUpperCase();
export const normalizeAccountNumber = (raw: string) => raw.replace(/[\s-]+/g, "");

/** "UPI ri••••@okhdfc": the first two characters and the bank's handle, nothing more. */
export function upiHint(vpa: string): string {
  const v = normalizeUpi(vpa);
  const at = v.indexOf("@");
  if (at < 1) return "UPI ••••";
  return `UPI ${v.slice(0, Math.min(2, at))}••••${v.slice(at)}`;
}

/** "A/c ••••4321 · HDFC0001234". */
export function bankHint(accountNumber: string, ifsc: string): string {
  const n = normalizeAccountNumber(accountNumber);
  return `A/c ••••${n.slice(-4)} · ${normalizeIfsc(ifsc)}`;
}

export interface PayoutAccountInput {
  kind: "upi" | "bank";
  vpa?: string | null;
  holderName?: string | null;
  accountNumber?: string | null;
  ifsc?: string | null;
  bankName?: string | null;
}

/** Why these payout details can't be saved, in words for the creator. null = fine. */
export function payoutAccountProblem(input: PayoutAccountInput): { field: string; message: string } | null {
  if (input.kind === "upi") {
    const v = normalizeUpi(input.vpa ?? "");
    if (!v) return { field: "vpa", message: "Enter your UPI id, like name@okhdfc" };
    if (!UPI_RE.test(v)) return { field: "vpa", message: "That doesn't look like a UPI id. It looks like name@bank." };
    return null;
  }
  if (input.kind !== "bank") return { field: "kind", message: "Choose UPI or a bank account" };
  const holder = (input.holderName ?? "").trim();
  if (holder.length < 2) return { field: "holderName", message: "Enter the name on the bank account" };
  if (holder.length > 120) return { field: "holderName", message: "Keep the name under 120 characters" };
  const n = normalizeAccountNumber(input.accountNumber ?? "");
  if (!ACCOUNT_NO_RE.test(n)) return { field: "accountNumber", message: "Enter the account number: 9 to 18 digits" };
  const ifsc = normalizeIfsc(input.ifsc ?? "");
  if (!IFSC_RE.test(ifsc)) {
    // Say what is wrong: an 11-character code in the wrong shape is not a length problem.
    const message = ifsc.length === 11
      ? "That isn't an IFSC — it's 4 letters, then 0, then 6 letters or digits, like HDFC0001234"
      : "Enter the 11-character IFSC, like HDFC0001234";
    return { field: "ifsc", message };
  }
  if ((input.bankName ?? "").trim().length > 80) return { field: "bankName", message: "Keep the bank name under 80 characters" };
  return null;
}
