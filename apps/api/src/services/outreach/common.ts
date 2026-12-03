// Outreach — small shared plumbing: the activity trail, the job queue rows, people's names, the
// do-not-contact index and IST day helpers.
import { prisma, Prisma } from "@dashmani/db";
import type { outreach as O } from "@dashmani/shared";

export type Db = Prisma.TransactionClient | typeof prisma;

/**
 * What an approved email's card says once its check before sending has failed three times in a row
 * with a server error. The sender writes it; it is cleared wherever it stops being true (the check
 * passed, the approval was taken back, the email was cancelled).
 */
export const OUTREACH_RECHECK_NOTE = "The checks before sending keep failing with a server error, so this email is waiting. It is tried again every hour. If it stays, tell the tech team.";
/** `lastError: null` when the card still carries that note. */
export const withoutRecheckNote = (lastError: string | null | undefined): { lastError?: null } => (lastError === OUTREACH_RECHECK_NOTE ? { lastError: null } : {});

/** One row on a lead's activity trail; also moves the lead up the list. */
export async function logOutreachEvent(
  db: Db,
  e: { campaignId?: string | null; partyId?: string | null; messageId?: string | null; actorId?: string | null; action: string; note?: string | null },
): Promise<void> {
  await db.outreachEvent.create({
    data: { campaignId: e.campaignId ?? null, partyId: e.partyId ?? null, messageId: e.messageId ?? null, actorId: e.actorId ?? null, action: e.action.slice(0, 40), note: e.note?.slice(0, 4000) ?? null },
  });
  if (e.campaignId) await db.outreachCampaign.updateMany({ where: { id: e.campaignId }, data: { lastActivityAt: new Date() } });
}

export type JobKind = "profile" | "post" | "site";

/** Queue (or re-queue) background work for one subject. One row per (kind, subject). */
export async function queueJob(kind: JobKind, refId: string, db: Db = prisma): Promise<void> {
  await db.outreachJob.upsert({
    where: { kind_refId: { kind, refId } },
    create: { kind, refId, state: "queued" },
    update: { state: "queued", attempts: 0, nextAttemptAt: null, leaseUntil: null, lastError: null },
  });
}

export const jobView = (j: { state: string; lastError: string | null; updatedAt: Date } | null | undefined): O.JobView | null =>
  j ? { state: j.state as O.JobView["state"], error: j.lastError, updatedAt: j.updatedAt.toISOString() } : null;

/** kind:refId → job, for a set of subjects. */
export async function jobsFor(pairs: Array<{ kind: JobKind; refId: string }>): Promise<Map<string, O.JobView>> {
  const out = new Map<string, O.JobView>();
  if (!pairs.length) return out;
  const rows = await prisma.outreachJob.findMany({
    where: { OR: [...new Set(pairs.map((p) => p.kind))].map((kind) => ({ kind, refId: { in: pairs.filter((p) => p.kind === kind).map((p) => p.refId) } })) },
    select: { kind: true, refId: true, state: true, lastError: true, updatedAt: true },
  });
  for (const r of rows) out.set(`${r.kind}:${r.refId}`, jobView(r)!);
  return out;
}

/** user id → display name (ids are soft links: there is no FK into users). */
export async function namesOf(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const out = new Map<string, string>();
  if (!wanted.length) return out;
  const rows = await prisma.user.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
  for (const r of rows) out.set(r.id, r.name);
  return out;
}

// ── Do-not-contact ────────────────────────────────────────────────────────────────────────
export interface SuppressionIndex {
  emails: Set<string>;
  domains: Set<string>;
  handles: Set<string>;
}

export async function loadSuppressions(db: Db = prisma): Promise<SuppressionIndex> {
  const rows = await db.outreachSuppression.findMany({ select: { kind: true, value: true }, take: 20_000 });
  const idx: SuppressionIndex = { emails: new Set(), domains: new Set(), handles: new Set() };
  // A domain row is matched without "www." (the form now refuses to store one; this covers older rows).
  for (const r of rows) (r.kind === "email" ? idx.emails : r.kind === "domain" ? idx.domains : idx.handles).add(r.kind === "domain" ? r.value.replace(/^www\./, "") : r.value);
  return idx;
}

/** An address is off limits when it, its domain or any parent domain is listed. */
export function emailSuppressed(email: string | null | undefined, idx: SuppressionIndex): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  if (idx.emails.has(e)) return true;
  const at = e.lastIndexOf("@");
  if (at < 0) return false;
  const labels = e.slice(at + 1).split(".");
  for (let i = 0; i < labels.length - 1; i++) if (idx.domains.has(labels.slice(i).join("."))) return true;
  return false;
}
export const handleSuppressed = (handle: string | null | undefined, idx: SuppressionIndex): boolean => Boolean(handle && idx.handles.has(handle.toLowerCase()));

// ── IST days ──────────────────────────────────────────────────────────────────────────────
const IST_MS = 330 * 60_000;
/** The IST calendar day of an instant (YYYY-MM-DD). */
export const istDay = (d: Date): string => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
/** The instant an IST day starts. */
export const istStart = (day: string): Date => new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_MS);
/** YYYY-MM-DD ↔ a @db.Date column. */
export const dayToDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
export const dateToDay = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);
/** Minutes since IST midnight, and the IST weekday (0 = Sunday). */
export function istClock(d: Date): { minutes: number; weekday: number } {
  const ist = new Date(d.getTime() + IST_MS);
  return { minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(), weekday: ist.getUTCDay() };
}
