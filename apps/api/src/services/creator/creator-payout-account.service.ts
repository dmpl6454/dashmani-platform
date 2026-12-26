/**
 * Where we pay a creator (creator marketplace F2, 2026-12-14): one UPI id or one bank account per
 * creator, in creator_payout_accounts.
 *
 * ⚠️ THE RULES THIS FILE EXISTS TO KEEP
 *  • Encrypted at rest (token-crypto, META_TOKEN_ENC_KEY; no key → 503 PAYOUT_DETAILS_OFF). The
 *    ciphertext carries the creator id and the kind, so a row copied onto another creator (or
 *    edited by hand) reads as an error on the payout desk instead of showing someone else's account.
 *  • The creator only ever gets the hint back ("UPI ri••••@okhdfc", "A/c ••••4321 · HDFC0001234").
 *    The full details reach admins on the payout desk only (readPayoutAccountForAdmin) — never the
 *    creator portal, never getCreatorDetail (also served to the Sales role), never a log line.
 *  • Changing where the money goes is the classic account-takeover move, so: a verified email is
 *    needed (that is where the notice goes), at most 3 changes per creator per rolling 24 h, every
 *    set / change / remove emails the creator, and the desk makes an admin confirm details that
 *    changed in the last 7 days before recording a payment.
 *  • A suspended creator keeps (and may change) these: we still owe them money. A closed creator's
 *    row is deleted once nothing is owed (purgeUnneededPayoutAccounts, run by the daily creator job).
 */
import { prisma } from "@dashmani/db";
import {
  bankHint,
  normalizeAccountNumber,
  normalizeIfsc,
  normalizeUpi,
  payoutAccountProblem,
  upiHint,
  type PayoutAccountInput,
} from "@dashmani/shared/src/campaign/marketplace";
import { LIVE_ITEM_STATUSES } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { decryptToken, encryptToken, tokenCryptoConfigured } from "../../utils/token-crypto";
import { CREATOR_SUPPORT_EMAIL, sendDetailsChangedNotice } from "./creator-email";

/** Details changed within this long ago count as "changed recently" on the payout desk. */
export const PAYOUT_DETAILS_RECENT_MS = 7 * 24 * 3600_000;
/** Changes a creator may make to their payout details (and, separately, tax details) per rolling 24 h. */
export const DETAILS_CHANGES_PER_DAY = 3;
const DAY_MS = 24 * 3600_000;

export type PayoutAccountDetails =
  | { kind: "upi"; vpa: string }
  | { kind: "bank"; holderName: string; accountNumber: string; ifsc: string; bankName: string | null };

/** What the creator (and the due list) sees: never the full details. */
export interface PayoutAccountView {
  kind: "upi" | "bank";
  hint: string;
  updatedAt: Date;
}

/** The payout desk's view: the decrypted details, or why they can't be shown. Admin only. */
export interface AdminPayoutAccount extends PayoutAccountView {
  changedRecently: boolean;
  details: PayoutAccountDetails | null;
  detailsError: string | null;
}

const UNREADABLE = "The saved payout details can't be read — ask the creator to enter them again.";
const MISMATCH = "The saved payout details don't match this creator's record — ask the creator to enter them again.";

// ── A small rolling-window limiter (in memory: the API is one process) ───────────────────────

export function rollingLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  const recent = (key: string, now: number) => (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  return {
    allowed(key: string, now = Date.now()): boolean {
      return recent(key, now).length < max;
    },
    record(key: string, now = Date.now()): void {
      const list = recent(key, now);
      list.push(now);
      hits.set(key, list);
      // Keep the map bounded: drop keys whose every hit is outside the window.
      if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
    },
    reset(): void {
      hits.clear();
    },
  };
}

/** Payout-detail changes (set, change, remove) per creator. */
export const payoutDetailsChanges = rollingLimiter(DETAILS_CHANGES_PER_DAY, DAY_MS);
/** Tax-detail changes per creator (used by creator-tax.service). */
export const taxDetailsChanges = rollingLimiter(DETAILS_CHANGES_PER_DAY, DAY_MS);

export function __resetDetailsChangeLimitsForTesting(): void {
  payoutDetailsChanges.reset();
  taxDetailsChanges.reset();
}

/** Throws 429 TOO_MANY_CHANGES, or claims one change. Synchronous: check and claim can't interleave. */
export function claimDetailsChange(limiter: ReturnType<typeof rollingLimiter>, creatorId: string, what: "payout" | "tax"): void {
  if (!limiter.allowed(creatorId)) {
    throw new AppError(
      429,
      "TOO_MANY_CHANGES",
      `You've changed your ${what} details ${DETAILS_CHANGES_PER_DAY} times in the last 24 hours. Try again tomorrow, or write to ${CREATOR_SUPPORT_EMAIL}.`,
    );
  }
  limiter.record(creatorId);
}

// ── Details ──────────────────────────────────────────────────────────────────────────────────

/** The stored form: UPI ids lowercased, IFSC uppercased, account numbers digits only. */
export function normalizePayoutDetails(input: PayoutAccountInput): PayoutAccountDetails {
  if (input.kind === "upi") return { kind: "upi", vpa: normalizeUpi(input.vpa ?? "") };
  return {
    kind: "bank",
    holderName: (input.holderName ?? "").trim().replace(/\s+/g, " "),
    accountNumber: normalizeAccountNumber(input.accountNumber ?? ""),
    ifsc: normalizeIfsc(input.ifsc ?? ""),
    bankName: (input.bankName ?? "").trim() || null,
  };
}

export function payoutHintOf(d: PayoutAccountDetails): string {
  return d.kind === "upi" ? upiHint(d.vpa) : bankHint(d.accountNumber, d.ifsc);
}

function sameDetails(a: PayoutAccountDetails, b: PayoutAccountDetails): boolean {
  if (a.kind === "upi" && b.kind === "upi") return a.vpa === b.vpa;
  if (a.kind === "bank" && b.kind === "bank") {
    return a.holderName === b.holderName && a.accountNumber === b.accountNumber && a.ifsc === b.ifsc && (a.bankName ?? null) === (b.bankName ?? null);
  }
  return false;
}

/**
 * Decrypt one stored row. The details must belong to this row's creator, be of this row's kind,
 * still be valid, and give back the stored hint — otherwise `error` says why and `details` is null.
 */
export function readPayoutAccountRow(row: { creatorId: string; kind: string; hint: string; detailsEnc: string }): {
  details: PayoutAccountDetails | null;
  error: string | null;
} {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(decryptToken(row.detailsEnc)) as Record<string, unknown>;
  } catch {
    // Never log the value: only that this creator's row could not be read.
    console.warn(`[creator-payouts] payout details of creator ${row.creatorId} could not be decrypted`);
    return { details: null, error: UNREADABLE };
  }
  if (!parsed || typeof parsed !== "object" || parsed.creatorId !== row.creatorId || parsed.kind !== row.kind) {
    return { details: null, error: MISMATCH };
  }
  const details: PayoutAccountDetails =
    parsed.kind === "upi"
      ? { kind: "upi", vpa: String(parsed.vpa ?? "") }
      : {
          kind: "bank",
          holderName: String(parsed.holderName ?? ""),
          accountNumber: String(parsed.accountNumber ?? ""),
          ifsc: String(parsed.ifsc ?? ""),
          bankName: parsed.bankName == null ? null : String(parsed.bankName),
        };
  if (payoutAccountProblem(details) || payoutHintOf(details) !== row.hint) return { details: null, error: MISMATCH };
  return { details, error: null };
}

export const changedRecently = (updatedAt: Date | null | undefined, now = new Date()) =>
  !!updatedAt && now.getTime() - updatedAt.getTime() < PAYOUT_DETAILS_RECENT_MS;

const toView = (row: { kind: string; hint: string; updatedAt: Date }): PayoutAccountView => ({
  kind: row.kind as "upi" | "bank",
  hint: row.hint,
  updatedAt: row.updatedAt,
});

// ── The creator's side ───────────────────────────────────────────────────────────────────────

export async function getPayoutAccountView(creatorId: string): Promise<PayoutAccountView | null> {
  const row = await prisma.creatorPayoutAccount.findUnique({ where: { creatorId }, select: { kind: true, hint: true, updatedAt: true } });
  return row ? toView(row) : null;
}

/** Add or replace where we pay this creator. Returns the hint view only. */
export async function setPayoutAccount(creatorId: string, input: PayoutAccountInput): Promise<PayoutAccountView> {
  const c = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: { id: true, email: true, name: true, status: true, emailVerifiedAt: true },
  });
  if (!c) throw new AppError(404, "NOT_FOUND", "Account not found");
  if (!c.emailVerifiedAt) {
    throw new AppError(409, "EMAIL_NOT_VERIFIED", "Confirm your email first — we send payment notices there.");
  }
  if (!tokenCryptoConfigured()) {
    throw new AppError(503, "PAYOUT_DETAILS_OFF", `We can't save payout details right now. Write to ${CREATOR_SUPPORT_EMAIL}.`);
  }
  // The route validates with payoutAccountSchema; this repeats the rule for any other caller.
  const problem = payoutAccountProblem(input);
  if (problem) throw new AppError(400, "VALIDATION_ERROR", problem.message, [problem]);
  const details = normalizePayoutDetails(input);
  const hint = payoutHintOf(details);

  const existing = await prisma.creatorPayoutAccount.findUnique({ where: { creatorId } });
  if (existing) {
    const current = readPayoutAccountRow(existing);
    // Saving the same details again changes nothing: no new "changed" time, no notice, no count.
    if (current.details && sameDetails(current.details, details)) return toView(existing);
  }
  claimDetailsChange(payoutDetailsChanges, creatorId, "payout");

  const detailsEnc = encryptToken(JSON.stringify({ creatorId, ...details }));
  const row = await prisma.creatorPayoutAccount.upsert({
    where: { creatorId },
    create: { creatorId, kind: details.kind, detailsEnc, hint },
    update: { kind: details.kind, detailsEnc, hint },
    select: { kind: true, hint: true, updatedAt: true },
  });
  void sendDetailsChangedNotice({
    creator: c,
    what: "payout",
    action: existing ? "changed" : "set",
    oldHint: existing?.hint ?? null,
    newHint: hint,
    at: row.updatedAt,
  });
  return toView(row);
}

/** Remove the creator's payout details. Idempotent: nothing on file → `{ removed: false }`. */
export async function removePayoutAccount(creatorId: string): Promise<{ removed: boolean }> {
  const c = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true, email: true, name: true, status: true } });
  if (!c) throw new AppError(404, "NOT_FOUND", "Account not found");
  const existing = await prisma.creatorPayoutAccount.findUnique({ where: { creatorId }, select: { hint: true } });
  if (!existing) return { removed: false };
  claimDetailsChange(payoutDetailsChanges, creatorId, "payout");
  const res = await prisma.creatorPayoutAccount.deleteMany({ where: { creatorId } });
  if (res.count === 0) return { removed: false };
  void sendDetailsChangedNotice({ creator: c, what: "payout", action: "removed", oldHint: existing.hint, newHint: null, at: new Date() });
  return { removed: true };
}

// ── Staff ────────────────────────────────────────────────────────────────────────────────────

/** The payout desk's view with the decrypted details. Admin routes only — the caller writes the audit row. */
export async function readPayoutAccountForAdmin(creatorId: string, now = new Date()): Promise<AdminPayoutAccount | null> {
  const row = await prisma.creatorPayoutAccount.findUnique({ where: { creatorId } });
  if (!row) return null;
  const read = readPayoutAccountRow(row);
  return { ...toView(row), changedRecently: changedRecently(row.updatedAt, now), details: read.details, detailsError: read.error };
}

/**
 * A closed creator keeps their payout details only while we still owe them something: a live post
 * not yet paid or decided (payable or "needs a decision"), or an accepted post that may still go
 * live. Everyone else's row is deleted. Run by the daily creator job; never throws.
 */
export async function purgeUnneededPayoutAccounts(): Promise<number> {
  try {
    const live = [...LIVE_ITEM_STATUSES];
    const n = await prisma.$executeRaw`
      DELETE FROM creator_payout_accounts a
       USING creators c
       WHERE c.id = a.creator_id
         AND c.status = 'closed'
         AND NOT EXISTS (
           SELECT 1
             FROM campaign_booking_items i
             LEFT JOIN creator_payout_items pi ON pi.active_item_id = i.id
            WHERE i.creator_id = a.creator_id
              AND i.target_type = 'creator_asset'
              AND pi.id IS NULL
              AND (
                i.status = ANY(${live}::text[])
                OR (i.status IN ('queued', 'manual_pending') AND i.creator_decided_at IS NOT NULL AND i.creator_decline_reason IS NULL)
              )
         )`;
    if (n > 0) console.log(`[creator-payouts] removed the payout details of ${n} closed creator account(s) with nothing owed`);
    return n;
  } catch (e) {
    console.warn(`[creator-payouts] payout details purge failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}
