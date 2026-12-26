/**
 * How a creator is paid (owner decision 2026-11-12, G72; payer = Digital Sukoon Private Limited, G74).
 *
 *  - GST registered → the creator gives their GSTIN, invoices us with GST, and we pay their price + GST.
 *  - Not registered → the creator gives their PAN, and TDS is deducted from the payout.
 *
 * Stored in the creators table's reserved payout columns (no schema change):
 *   payout_method      = "gst" | "pan"
 *   payout_currency    = "INR"
 *   payout_details_enc = encrypted JSON { route, gstin?, pan, legalName } (token-crypto, META_TOKEN_ENC_KEY)
 *   payout_details_hint= "GSTIN ••••1Z5" | "PAN ••••34F"
 * ⚠️ The full numbers are never returned to the creator portal (only the hint) — staff read them on
 * the internal creator page, behind the admin gate.
 *
 * Since 2026-12-14 (creator payouts, F2) the encrypted JSON also carries `changedAt` (ISO). It is
 * read only by readCreatorTaxRecord (the payout desk's "changed in the last 7 days" check) and is
 * never part of what readCreatorTax returns. Every change emails the creator a notice (old hint →
 * new hint) and is limited to 3 per creator per rolling 24 hours, like the payout details.
 */
import { prisma } from "@dashmani/db";
import { AppError } from "../../middleware/error-handler";
import { decryptToken, encryptToken, tokenCryptoConfigured } from "../../utils/token-crypto";
import { sendDetailsChangedNotice } from "./creator-email";
import { claimDetailsChange, taxDetailsChanges } from "./creator-payout-account.service";

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export type CreatorTaxRoute = "gst" | "pan";
export type CreatorTaxInput = { route: CreatorTaxRoute; gstin?: string; pan?: string; legalName: string };
export type CreatorTaxDetails = { route: CreatorTaxRoute; gstin: string | null; pan: string; legalName: string };

const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, "").toUpperCase();

export function hintFor(d: CreatorTaxDetails): string {
  return d.route === "gst" ? `GSTIN ••••${d.gstin!.slice(-3)}` : `PAN ••••${d.pan.slice(-3)}`;
}

/** Validate and normalise. A GSTIN carries the PAN in characters 3–12, so the PAN is derived from it. */
export function parseCreatorTax(input: CreatorTaxInput): CreatorTaxDetails {
  const legalName = (input.legalName ?? "").replace(/<[^>]*>/g, "").trim();
  if (legalName.length < 2 || legalName.length > 120) {
    throw new AppError(400, "INVALID_NAME", "Enter the name exactly as it appears on your GST certificate or PAN card.");
  }
  if (input.route === "gst") {
    const gstin = clean(input.gstin);
    if (!GSTIN_RE.test(gstin)) throw new AppError(400, "INVALID_GSTIN", "That GSTIN doesn't look right — it is 15 characters, like 27ABCDE1234F1Z5.");
    return { route: "gst", gstin, pan: gstin.slice(2, 12), legalName };
  }
  if (input.route === "pan") {
    const pan = clean(input.pan);
    if (!PAN_RE.test(pan)) throw new AppError(400, "INVALID_PAN", "That PAN doesn't look right — it is 10 characters, like ABCDE1234F.");
    return { route: "pan", gstin: null, pan, legalName };
  }
  throw new AppError(400, "INVALID_ROUTE", "Choose whether you are GST registered.");
}

/**
 * The stored tax details with the time they were last changed:
 *  - none: nothing on file;
 *  - unreadable: something is on file but can't be decrypted or isn't valid (never treat this as
 *    "no tax details" — the payout desk refuses to record a payment until the creator saves again);
 *  - ok: the details (exactly the four fields) and changedAt (null for rows saved before 2026-12-14).
 */
export type CreatorTaxRecord =
  | { state: "none" }
  | { state: "unreadable" }
  | { state: "ok"; details: CreatorTaxDetails; changedAt: Date | null };

export function readCreatorTaxRecord(c: { payoutDetailsEnc: string | null }): CreatorTaxRecord {
  if (!c.payoutDetailsEnc) return { state: "none" };
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(decryptToken(c.payoutDetailsEnc)) as Record<string, unknown>;
  } catch (e) {
    console.error("[creator-tax] could not decrypt payout details", e instanceof Error ? e.message : e);
    return { state: "unreadable" };
  }
  const route = p?.route;
  const pan = typeof p?.pan === "string" ? p.pan : "";
  const gstin = typeof p?.gstin === "string" ? p.gstin : null;
  const legalName = typeof p?.legalName === "string" ? p.legalName : "";
  const valid =
    (route === "gst" && gstin != null && GSTIN_RE.test(gstin) && PAN_RE.test(pan)) ||
    (route === "pan" && PAN_RE.test(pan));
  if (!valid || !legalName) return { state: "unreadable" };
  const when = typeof p.changedAt === "string" ? new Date(p.changedAt) : null;
  return {
    state: "ok",
    details: { route: route as CreatorTaxRoute, gstin: route === "gst" ? gstin : null, pan, legalName },
    changedAt: when && !Number.isNaN(when.getTime()) ? when : null,
  };
}

/** The full details (route, GSTIN, PAN, legal name) or null — exactly those four fields. */
export function readCreatorTax(c: { payoutDetailsEnc: string | null }): CreatorTaxDetails | null {
  const r = readCreatorTaxRecord(c);
  return r.state === "ok" ? r.details : null;
}

/** What the creator portal shows: the route and a masked hint, never the full number. */
export function taxSummary(c: { payoutMethod: string | null; payoutDetailsHint: string | null; payoutDetailsEnc: string | null }) {
  if (!c.payoutDetailsEnc || (c.payoutMethod !== "gst" && c.payoutMethod !== "pan")) return null;
  return { route: c.payoutMethod as CreatorTaxRoute, hint: c.payoutDetailsHint };
}

const sameTax = (a: CreatorTaxDetails, b: CreatorTaxDetails) =>
  a.route === b.route && (a.gstin ?? null) === (b.gstin ?? null) && a.pan === b.pan && a.legalName === b.legalName;

export async function setCreatorTax(creatorId: string, input: CreatorTaxInput) {
  if (!tokenCryptoConfigured()) {
    throw new AppError(503, "TAX_DETAILS_OFF", "We can't save tax details right now. Write to creators@digitalsukoon.com.");
  }
  const details = parseCreatorTax(input);
  const before = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: { id: true, email: true, name: true, status: true, payoutMethod: true, payoutDetailsHint: true, payoutDetailsEnc: true },
  });
  if (!before) throw new AppError(404, "NOT_FOUND", "Account not found");
  const previous = readCreatorTaxRecord(before);
  // Saving the same details again changes nothing: no new "changed" time, no notice, no count.
  if (previous.state === "ok" && sameTax(previous.details, details)) return taxSummary(before);
  claimDetailsChange(taxDetailsChanges, creatorId, "tax");
  const changedAt = new Date();
  const c = await prisma.creator.update({
    where: { id: creatorId },
    data: {
      payoutMethod: details.route,
      payoutCurrency: "INR",
      payoutDetailsEnc: encryptToken(JSON.stringify({ ...details, changedAt: changedAt.toISOString() })),
      payoutDetailsHint: hintFor(details),
    },
    select: { payoutMethod: true, payoutDetailsHint: true, payoutDetailsEnc: true },
  });
  void sendDetailsChangedNotice({
    creator: before,
    what: "tax",
    action: previous.state === "none" ? "set" : "changed",
    oldHint: previous.state === "none" ? null : before.payoutDetailsHint,
    newHint: hintFor(details),
    at: changedAt,
  });
  return taxSummary(c);
}
