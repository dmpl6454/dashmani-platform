import useSWR from "swr";
import { apiFetch, apiFetchBlob, downloadBlob } from "@/lib/api";
import type { MarketplaceSettings } from "@dashmani/shared/src/campaign/marketplace";
import type { AudienceHint, TypicalViews } from "@dashmani/shared/src/campaign/stats";

// Creator marketplace (2026-12-14) as the staff portal sees it: the payout desk, the marketplace
// settings, typical views and tags on pages, tracked links on bookings. EVERY new API shape the
// staff screens read lives here, so the API builders' contracts can be checked in one place.
// Admin/Super Admin only on the API (payout routes also re-check the user in the database).

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/v1";

// ── Fetching (keeps the API's error code) ─────────────────────────────────────────────────────

export class MarketplaceApiError extends Error {
  code: string | null;
  status: number;
  details: Array<{ field: string; message: string }>;
  constructor(message: string, code: string | null, status: number, details: Array<{ field: string; message: string }> = []) {
    super(message);
    this.name = "MarketplaceApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * Like lib/api's apiFetch, but keeps the API's error code, status and field details (apiFetch
 * keeps only the message, and the payout desk must react to codes such as
 * PAYOUT_ACCOUNT_CHANGED). Same token key. A 401 is handed to apiFetch, which refreshes the
 * session once and retries the request (or sends the person to /login): the session rules stay
 * in one place. Returns the envelope's `data`.
 */
export async function mpFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
    });
  } catch {
    throw new MarketplaceApiError("We couldn't reach the server. Check your connection and try again.", "NETWORK", 0);
  }
  if (res.status === 401) {
    const r = await apiFetch<{ data: T }>(path, init);
    return r.data;
  }
  let body: { success?: boolean; data?: T; error?: { code?: string; message?: string; details?: unknown } } | null = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON — a gateway error page */
  }
  if (!body || body.success !== true) {
    const e = body?.error;
    const details = Array.isArray(e?.details) ? (e!.details as Array<{ field: string; message: string }>) : [];
    const fallback = res.status >= 500 ? "Something went wrong on our side. Try again in a minute." : "That didn't work.";
    throw new MarketplaceApiError(e?.message || fallback, e?.code ?? null, res.status, details);
  }
  return body.data as T;
}

const get = <T,>(path: string) => mpFetch<T>(path);

/** A plain sentence for an error from mpFetch (or anything else). */
export function errorText(e: unknown, fallback = "That didn't work."): string {
  if (e instanceof MarketplaceApiError && e.status === 403) return "Only administrators can do this.";
  return e instanceof Error && e.message ? e.message : fallback;
}

// ── Small helpers ─────────────────────────────────────────────────────────────────────────────

/** Today as YYYY-MM-DD in the browser's own calendar (IST for our staff) — never toISOString(). */
export function localTodayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "14 Dec 2026" for a YYYY-MM-DD day (or the day part of an ISO time). "—" when missing. */
export function fmtDay(ymd: string | null | undefined): string {
  if (!ymd) return "—";
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return "—";
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** "14 Dec 2026" for an instant, in the browser's calendar. */
export function fmtInstantDay(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "—" : t.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * Rupees typed by a person → paise. "" → null (empty); anything that isn't a non-negative amount
 * with at most 2 decimals → undefined (invalid). Commas, spaces and ₹ are ignored.
 */
export function parseRupees(raw: string): number | null | undefined {
  const t = raw.replace(/[,₹\s]/g, "");
  if (t === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return undefined;
  const paise = Math.round(Number(t) * 100);
  return Number.isSafeInteger(paise) ? paise : undefined;
}

/** Paise → the text an input shows ("1234.5", no grouping). Empty for null. */
export function rupeesText(paise: number | null | undefined): string {
  if (paise == null) return "";
  const r = paise / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

/** Round paise to the nearest whole rupee. */
export const roundToRupee = (paise: number) => Math.round(paise / 100) * 100;

/** Whole days from one instant to another (floored, never negative). null when either is missing. */
export function daysBetween(fromIso: string | null | undefined, toIso: string | null | undefined): number | null {
  if (!fromIso || !toIso) return null;
  const a = new Date(fromIso).getTime();
  const b = new Date(toIso).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, Math.floor((b - a) / 86_400_000));
}

/** "measured 3 days after posting" / "measured on the day it went up". null without both times. */
export function measuredAfterText(postedAt: string | null | undefined, measuredAt: string | null | undefined): string | null {
  const d = daysBetween(postedAt, measuredAt);
  if (d == null) return null;
  return d === 0 ? "measured on the day it went up" : `measured ${d} day${d === 1 ? "" : "s"} after posting`;
}

/** Copy text to the clipboard; false when the browser refused. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// ── Marketplace settings (GET/PUT /admin/marketplace/settings — Builder A) ────────────────────

export type { MarketplaceSettings };

export function useMarketplaceSettings(enabled: boolean) {
  return useSWR<MarketplaceSettings>(enabled ? "/admin/marketplace/settings" : null, get, { revalidateOnFocus: false });
}

export function saveMarketplaceSettings(body: MarketplaceSettings) {
  return mpFetch<MarketplaceSettings>("/admin/marketplace/settings", { method: "PUT", body: JSON.stringify(body) });
}

// ── Typical views and tags (Builder A: getCreatorDetail assets, listRateCardGrid rows) ─────────

/** statsSummary() in target-stats.service: per kind of post, plus the overall figures and their date. */
export interface StaffStatsSummary {
  typicalViews: { reel: TypicalViews | null; post: TypicalViews | null; carousel: TypicalViews | null };
  /** Median of every recent post (reels and feed posts mixed) — staff ratios only. */
  medianViews: number | null;
  medianEngagements: number | null;
  postsSampled: number;
  viewPosts: number;
  newestPostAt: string | null;
  /** "as of". */
  fetchedAt: string | null;
  source: string | null;
  /** false = older than 7 days: brands see "—" for it. */
  fresh: boolean;
}

/** What getCreatorDetail adds to each creator page (staff only). Every field optional: older API. */
export interface AdminAssetMarketplace {
  listedFormats?: string[];
  verifyError?: string | null;
  languages?: string[];
  /** The creator's own category suggestion — brands never see it. */
  profileCategory?: string | null;
  /** The category on the page's rate cards — what brands see. */
  staffCategory?: string | null;
  stats?: StaffStatsSummary | null;
  statsError?: string | null;
  statsAttemptedAt?: string | null;
  /** e.g. the business-discovery reel views label. */
  statsNote?: string | null;
  hints?: AudienceHint[];
  hintText?: string[];
}

/** What listRateCardGrid adds to each network account row. */
export interface RateGridMarketplace {
  languages?: string[];
  /** Overall median views of recent posts (null = not known). */
  typicalViews?: number | null;
  statsFetchedAt?: string | null;
  stats?: StaffStatsSummary | null;
  statsError?: string | null;
}

/** PUT /admin/campaign-targets/tags answer. */
export interface TargetTagsResult {
  targetType: string;
  targetId: string;
  platform: string;
  languages: string[];
  staffCategory: string | null;
  profileCategory: string | null;
  tagsUpdatedAt: string | null;
}

export function saveTargetTags(body: { targetType: string; targetId: string; languages: string[]; category?: string | null }) {
  return mpFetch<TargetTagsResult>("/admin/campaign-targets/tags", { method: "PUT", body: JSON.stringify(body) });
}

/** The rate-card grid's "Set languages" for every ticked account (replaces their languages). */
export function saveTargetLanguages(targets: Array<{ targetType: string; targetId: string }>, languages: string[]) {
  return mpFetch<{ updated: number }>("/admin/campaign-targets/languages", { method: "PUT", body: JSON.stringify({ targets, languages }) });
}

export const BUSINESS_DISCOVERY_NOTE = "Reel views from Instagram may include Facebook views of reels shared to Facebook.";

// ── Tracked links and post numbers on the staff booking (Builder C) ───────────────────────────

export interface StaffBookingTracking {
  landingUrl: string | null;
  destinationHost: string | null;
  couponCode: string | null;
  /** Clicks on every working link; null when no link can be opened. */
  totalClicks: number | null;
}

export interface ItemLink {
  /** null when the brand set only a code, or links are off. */
  url: string | null;
  clicks: number | null;
  /** The code this account mentions (its own, else the campaign's). */
  coupon: string | null;
  /** false on Instagram, YouTube Shorts and Facebook reels. */
  tappable: boolean;
}

export interface StaffItemStats {
  views: number | null;
  likes: number | null;
  comments: number | null;
  measuredAt: string | null;
  /** The results job stopped re-reading it after a success. */
  final: boolean;
  source: string | null;
  error: string | null;
  nextFetchAt: string | null;
}

/** The caption to post on this account, with the tracking line. */
export interface ItemPostText {
  caption: string;
  hashtags: string[];
  custom: boolean;
  /** Everything the post carries, exactly as published (hashtags, YouTube's rules). */
  text?: string;
}

// ── Payouts (Builder B: routes/creator-payouts.routes.ts) ─────────────────────────────────────

export type TaxRoute = "gst" | "pan";

export interface DueCreator {
  creator: { id: string; name: string | null; email: string | null; status: string | null };
  posts: number;
  grossPaise: number;
  checkingPosts: number;
  oldestPostedAt: string | null;
  expectedBy: string | null;
  daysLate: number | null;
  /** taxSummary(): the hint can be missing on an old record. */
  tax: { route: TaxRoute; hint: string | null } | null;
  payoutAccount: { kind: "upi" | "bank"; hint: string; updatedAt: string; changedRecently: boolean } | null;
}

export type PayoutDetails =
  | { kind: "upi"; vpa: string }
  | { kind: "bank"; holderName: string; accountNumber: string; ifsc: string; bankName: string | null };

export interface DeskPostStats {
  views: number | null;
  likes: number | null;
  comments: number | null;
  measuredAt: string | null;
  error: string | null;
}

export interface DeskItem {
  itemId: string;
  bookingId: string;
  campaign: { name: string; brand: string };
  page: { id: string; name: string; handle: string | null };
  platform: string;
  format: string;
  formatLabel: string;
  postedAt: string | null;
  permalink: string | null;
  /** The post's frozen payout (what we owe in full). */
  payoutPaise: number | null;
  expectedBy: string | null;
  daysLive: number | null;
  stats: DeskPostStats | null;
  suggestedGstPaise: number;
}

export type DecisionReasonCode = "booking_closed" | "declined_before_live" | "no_link" | "no_amount" | "same_link";

export interface DecisionItem extends DeskItem {
  reasonCode: DecisionReasonCode;
  reason: string;
}

export interface FyTotals {
  fyStart: string;
  grossPaise: number;
  gstPaise: number;
  tdsPaise: number;
  netPaise: number;
  payments: number;
}

export interface PayoutDesk {
  creator: { id: string; name: string; email: string; status: string; country: string | null; emailVerified: boolean };
  tax: { route: TaxRoute; gstin: string | null; pan: string; legalName: string; hint: string } | null;
  taxError: string | null;
  taxChangedAt: string | null;
  payoutAccount: {
    kind: "upi" | "bank";
    hint: string;
    /** Send this back as payoutAccountSeenAt. */
    updatedAt: string;
    changedRecently: boolean;
    details: PayoutDetails | null;
    detailsError: string | null;
  } | null;
  /** Payout OR tax details changed in the last 7 days: the record needs confirmedRecentChange. */
  changedRecently: boolean;
  payoutDays: number | null;
  today: string;
  suggestedGstBp: number;
  suggestedGstPaise: number;
  tdsHint: { section: string; rateBp: number; label: string } | null;
  items: DeskItem[];
  needsDecision: DecisionItem[];
  itemsTruncated: boolean;
  fy: { current: FyTotals; previous: FyTotals };
  warnings: string[];
}

export interface PayoutRecord {
  id: string;
  code: string;
  creatorId: string;
  paidOn: string;
  mode: string;
  modeLabel: string;
  reference: string | null;
  grossPaise: number;
  gstPaise: number;
  tdsPaise: number;
  netPaise: number;
  /** Staff note — the creator never sees it. */
  note: string | null;
  taxRoute: string | null;
  taxHint: string | null;
  tdsSection: string | null;
  tdsRateBp: number | null;
  invoiceRef: string | null;
  invoiceDate: string | null;
  paidToKind: string | null;
  paidToHint: string | null;
  paidToUpdatedAt: string | null;
  accountChangeConfirmed: boolean;
  status: "recorded" | "voided";
  /** Staff only — the creator sees a fixed sentence. */
  voidReason: string | null;
  voidedAt: string | null;
  voidedById: string | null;
  createdById: string;
  emailedAt: string | null;
  createdAt: string;
  creator: { id: string; name: string; email: string } | null;
  posts: number;
}

export interface RecordPayoutBody {
  creatorId: string;
  items: Array<{ itemId: string; amountPaise: number; adjustReason: string | null }>;
  confirmItemIds: string[];
  paidOn: string;
  mode: "bank_transfer" | "upi" | "other";
  reference: string | null;
  gstPaise: number;
  tdsPaise: number;
  tdsSection: string | null;
  invoiceRef: string | null;
  invoiceDate: string | null;
  payoutAccountSeenAt: string | null;
  /** The desk's taxChangedAt, sent back: the record is refused if the tax details changed since. */
  taxSeenAt: string | null;
  confirmedRecentChange: boolean;
  note: string | null;
}

export function useDueCreators(enabled: boolean) {
  return useSWR<DueCreator[]>(enabled ? "/admin/creator-payouts/due" : null, get, { revalidateOnFocus: false });
}

export const deskKey = (creatorId: string) => `/admin/creator-payouts/due/${creatorId}`;

/**
 * One creator's desk. Each read decrypts their bank / UPI and tax details and writes an audit
 * row on the API, so it is never re-read on focus, reconnect or a timer — only when opened or
 * when the admin presses reload.
 */
export function usePayoutDesk(creatorId: string | null) {
  return useSWR<PayoutDesk>(creatorId ? deskKey(creatorId) : null, get, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    dedupingInterval: 1000,
  });
}

export interface HistoryFilter {
  creatorId?: string;
  from?: string;
  to?: string;
}

function historyQuery(f: HistoryFilter): string {
  const p = new URLSearchParams();
  if (f.creatorId) p.set("creatorId", f.creatorId);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}

export function usePayoutHistory(f: HistoryFilter, enabled: boolean) {
  return useSWR<PayoutRecord[]>(enabled ? `/admin/creator-payouts${historyQuery(f)}` : null, get, { revalidateOnFocus: false, keepPreviousData: true });
}

/** True for any SWR key of the history list (to revalidate after a record or a void). */
export const isHistoryKey = (key: unknown) => typeof key === "string" && /^\/admin\/creator-payouts(\?|$)/.test(key);

export function recordPayout(body: RecordPayoutBody) {
  return mpFetch<PayoutRecord & { items: Array<{ itemId: string; amountPaise: number; fullPaise: number; adjustReason: string | null }> }>(
    "/admin/creator-payouts",
    { method: "POST", body: JSON.stringify(body) },
  );
}

export function voidPayout(id: string, reason: string) {
  return mpFetch<PayoutRecord & { warning?: string | null }>(`/admin/creator-payouts/${id}/void`, { method: "POST", body: JSON.stringify({ reason }) });
}

/** The accountants' CSV for a date range: fetched with the token, then saved (different origins). */
export async function downloadPayoutsCsv(f: HistoryFilter): Promise<void> {
  const { blob, filename } = await apiFetchBlob(`/admin/creator-payouts.csv${historyQuery(f)}`);
  downloadBlob(blob, filename ?? `creator-payouts-${f.from ?? "start"}-to-${f.to ?? localTodayYmd()}.csv`);
}

/**
 * The record endpoint's refusals in words for the desk. `reload` = the desk must be re-read
 * before trying again (the creator's details or posts changed underneath).
 */
export function payoutErrorText(e: unknown): { text: string; reload: boolean } {
  if (!(e instanceof MarketplaceApiError)) return { text: errorText(e), reload: false };
  switch (e.code) {
    case "PAYOUT_ACCOUNT_CHANGED":
      return { text: "The creator changed their payout details while this was open. Reload the details, check them, then record the payment.", reload: true };
    case "TAX_DETAILS_CHANGED":
      return { text: "The creator changed their tax details while this was open. Reload the details, check the GST and TDS, then record the payment.", reload: true };
    case "CONFIRM_DETAILS":
      return { text: "The creator's payout or tax details changed in the last 7 days. Confirm the new details with them on a channel you already had, then tick the box.", reload: false };
    case "NEEDS_DECISION":
      return { text: `${e.message} Posts from "Needs a decision" must be ticked there to be included.`, reload: false };
    case "ALREADY_PAID":
      return { text: "A post on this payment has already been paid in another record. Reload the details to see what is still owed.", reload: true };
    case "NOT_PAYABLE":
      return { text: `${e.message}`, reload: true };
    case "GST_NOT_REGISTERED":
      return { text: "This creator isn't GST registered, so we don't pay GST to them. Set GST to 0.", reload: false };
    case "TAX_DETAILS_UNREADABLE":
      return { text: "The creator's tax details can't be read. Ask them to save their GSTIN or PAN again, then record the payment.", reload: false };
    case "NO_PAYOUT_ACCOUNT":
      return { text: `${e.message}`, reload: false };
    case "PAYOUT_DETAILS_UNREADABLE":
      return { text: "The creator's payout details can't be read. Ask them to enter them again, or record this with mode Other.", reload: false };
    case "AMOUNT_TOO_LARGE":
      return { text: "That is more than one payment record can hold. Split it into two payments.", reload: false };
    default:
      return { text: errorText(e), reload: false };
  }
}
