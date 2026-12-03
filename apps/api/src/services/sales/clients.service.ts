import crypto from "crypto";
import { hash } from "bcrypt";
import { prisma } from "@dashmani/db";
import type { ClientBillingProfileInput } from "@dashmani/shared";
import { receiptBalance } from "./payments.service";
import { AppError } from "../../middleware/error-handler";
import { logSalesEvent, dateToDay, type Tx } from "./common";
import { clearProfileTan, setTan } from "./recon/tan";
import { deriveInvoice, invoiceSummarySelect } from "./invoices.service";
import { todayIST, type CompanyKey, type SalesClientQuickCreateInput } from "@dashmani/shared";
import * as team from "../client-team.service";
import { listClientProjects } from "../pipeline/projects.service";

// Clients as the sales team sees them: the existing clients row plus its billing profile and
// money position. Creating a client here never hands out a login — the row gets an unusable
// random password (the Google sign-in path's convention), and the client can still claim the
// account later through invite or "forgot password".

const billingSelect = {
  legalName: true, gstin: true, pan: true, addressLine1: true, addressLine2: true, city: true, state: true,
  stateCode: true, pincode: true, country: true, billingEmail: true, billingPhone: true, notes: true, tan: true, updatedAt: true,
} as const;

/**
 * The TAN on a billing save (reconcile, spec §6.6): never spread into the profile row — it goes
 * through setTan() so "a TAN belongs to one deductor" holds. undefined = untouched; null = cleared.
 */
function splitTan<T extends { tan?: string | null }>(b: T): { data: Omit<T, "tan">; tan: string | null | undefined } {
  const { tan, ...data } = b;
  return { data, tan };
}
async function applyProfileTan(tx: Tx, clientId: string, tan: string | null | undefined, actorId: string) {
  if (tan === undefined) return;
  if (tan === null) return clearProfileTan(tx, clientId);
  await setTan(tx, { tan, clientId, kind: "client", source: "profile", actorId });
}

const clientSelect = {
  id: true, companyName: true, contactName: true, email: true, phone: true, status: true, createdAt: true,
  billingProfile: { select: billingSelect },
} as const;

async function outstandingByClient(clientIds?: string[]): Promise<Map<string, number>> {
  const rows = await prisma.salesInvoice.groupBy({
    by: ["clientId"],
    where: { status: "issued", kind: "tax_invoice", ...(clientIds ? { clientId: { in: clientIds } } : {}) },
    _sum: { totalPaise: true, paidPaise: true, tdsPaise: true, creditedPaise: true },
  });
  const m = new Map<string, number>();
  for (const r of rows) {
    m.set(r.clientId, (r._sum.totalPaise ?? 0) - (r._sum.paidPaise ?? 0) - (r._sum.tdsPaise ?? 0) - (r._sum.creditedPaise ?? 0));
  }
  return m;
}

/** The whole client list feeds the pickers on the invoice, quote, order, recurring and payment
 *  screens. It was capped at 500 and, sorted by name, every client after ~"Su" (607 on prod,
 *  2026-12-03) could not be picked. Keep the cap well above the real count. */
export const SALES_CLIENT_LIST_MAX = 5000;

export async function listSalesClients(q?: string) {
  const term = q?.trim();
  const clients = await prisma.client.findMany({
    where: term
      ? {
          OR: [
            { companyName: { contains: term, mode: "insensitive" } },
            { contactName: { contains: term, mode: "insensitive" } },
            { email: { contains: term, mode: "insensitive" } },
            { billingProfile: { legalName: { contains: term, mode: "insensitive" } } },
          ],
        }
      : {},
    orderBy: { companyName: "asc" },
    take: SALES_CLIENT_LIST_MAX,
    select: clientSelect,
  });
  const outstanding = await outstandingByClient(clients.map((c) => c.id));
  return clients.map((c) => ({ ...c, outstandingPaise: outstanding.get(c.id) ?? 0 }));
}

export async function getSalesClient(id: string) {
  const client = await prisma.client.findUnique({ where: { id }, select: clientSelect });
  if (!client) throw new AppError(404, "NOT_FOUND", "Client not found");
  const [quotes, orders, invoices, outstanding] = await Promise.all([
    prisma.salesQuote.count({ where: { clientId: id } }),
    prisma.salesOrder.count({ where: { clientId: id } }),
    prisma.salesInvoice.count({ where: { clientId: id } }),
    outstandingByClient([id]),
  ]);
  return { ...client, counts: { quotes, orders, invoices }, outstandingPaise: outstanding.get(id) ?? 0 };
}

const EMAIL_IN_USE = "This email already signs in to the client portal (as a client or a team login)";

export async function createSalesClient(
  input: { companyName: string; contactName: string; email: string | null; phone?: string | null; billing?: ClientBillingProfileInput | null },
  actorId: string,
) {
  if (input.email && (await team.emailInUse(input.email))) throw new AppError(409, "EMAIL_EXISTS", EMAIL_IN_USE);
  const passwordHash = await hash(crypto.randomBytes(32).toString("hex"), 12);
  const client = await prisma.$transaction(async (tx) => {
    const created = await tx.client.create({
      data: { companyName: input.companyName, contactName: input.contactName, email: input.email, phone: input.phone ?? null, passwordHash, status: "ACTIVE" },
      select: { id: true },
    });
    await logSalesEvent(tx, { entityType: "client", entityId: created.id, actorId, action: "client_created" });
    if (input.billing) {
      const { data: b, tan } = splitTan(input.billing);
      await tx.clientBillingProfile.create({ data: { clientId: created.id, ...b, gstin: b.gstin ?? null, pan: b.pan ?? null } });
      await applyProfileTan(tx, created.id, tan, actorId);
      await logSalesEvent(tx, { entityType: "client", entityId: created.id, actorId, action: "billing_profile_saved" });
    }
    return tx.client.findUniqueOrThrow({ where: { id: created.id }, select: clientSelect });
  });
  return { ...client, counts: { quotes: 0, orders: 0, invoices: 0 }, outstandingPaise: 0 };
}

/**
 * Quick add: name + contact number, email optional (owner ask 2026-11-26 — at the start nobody
 * has the full details). The name is both the company and the contact person until someone
 * fills the full profile. No email = NULL (never a made-up address); like every sales-created
 * client the row gets an unusable random password, so no login exists either way.
 */
export async function createSalesQuickClient(input: SalesClientQuickCreateInput, actorId: string) {
  return createSalesClient({ companyName: input.name, contactName: input.name, email: input.email ?? null, phone: input.phone }, actorId);
}

/**
 * The FIRST email of a client added without one (sales staff, not only admins): no login can
 * exist behind a NULL email, so nothing moves. A client that already has an email changes it
 * through changeSalesClientEmail (sales admins only) — 409 HAS_EMAIL here.
 */
export async function setFirstSalesClientEmail(id: string, email: string, actorId: string) {
  const existing = await prisma.client.findUnique({ where: { id }, select: { id: true, email: true } });
  if (!existing) throw new AppError(404, "NOT_FOUND", "Client not found");
  if (existing.email) throw new AppError(409, "HAS_EMAIL", "This client already has an email — ask a sales admin to change it");
  if (await team.emailInUse(email)) throw new AppError(409, "EMAIL_EXISTS", EMAIL_IN_USE);
  await prisma.$transaction(async (tx) => {
    await tx.client.update({ where: { id }, data: { email } });
    await logSalesEvent(tx, { entityType: "client", entityId: id, actorId, action: "client_email_changed", note: `(none) → ${email}` });
  });
  return getSalesClient(id);
}

/** Company name, contact person and phone. Never the email — see changeSalesClientEmail. */
export async function updateSalesClient(
  id: string,
  input: { companyName?: string; contactName?: string; phone?: string | null },
  actorId: string,
) {
  const existing = await prisma.client.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw new AppError(404, "NOT_FOUND", "Client not found");
  const data: { companyName?: string; contactName?: string; phone?: string | null } = {};
  if (input.companyName !== undefined) data.companyName = input.companyName;
  if (input.contactName !== undefined) data.contactName = input.contactName;
  if (input.phone !== undefined) data.phone = input.phone ?? null;
  await prisma.client.update({ where: { id }, data });
  await logSalesEvent(prisma, { entityType: "client", entityId: id, actorId, action: "client_updated", note: Object.keys(data).join(", ") });
  return getSalesClient(id);
}

/** Details + billing profile in one transaction — the Edit client profile page's save. */
export async function updateSalesClientProfile(
  id: string,
  input: { companyName: string; contactName: string; phone?: string | null; billing?: ClientBillingProfileInput | null },
  actorId: string,
) {
  const existing = await prisma.client.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw new AppError(404, "NOT_FOUND", "Client not found");
  await prisma.$transaction(async (tx) => {
    await tx.client.update({ where: { id }, data: { companyName: input.companyName, contactName: input.contactName, phone: input.phone ?? null } });
    await logSalesEvent(tx, { entityType: "client", entityId: id, actorId, action: "client_updated", note: "profile" });
    if (input.billing) {
      const { data: b, tan } = splitTan(input.billing);
      const data = { ...b, gstin: b.gstin ?? null, pan: b.pan ?? null };
      await tx.clientBillingProfile.upsert({ where: { clientId: id }, create: { clientId: id, ...data }, update: data });
      await applyProfileTan(tx, id, tan, actorId);
      await logSalesEvent(tx, { entityType: "client", entityId: id, actorId, action: "billing_profile_saved" });
    }
  });
  return getSalesClient(id);
}

/**
 * The client row's email is the OWNER'S portal sign-in, so changing it moves the login: whoever
 * controls the new address can reset the password. Sales admins only (route), the new address
 * must be free across owners and team logins, and the owner's refresh tokens are revoked so a
 * session opened under the old address does not outlive the change.
 */
export async function changeSalesClientEmail(id: string, email: string, actorId: string) {
  const existing = await prisma.client.findUnique({ where: { id }, select: { id: true, email: true } });
  if (!existing) throw new AppError(404, "NOT_FOUND", "Client not found");
  if (existing.email?.toLowerCase() === email.toLowerCase()) return getSalesClient(id);
  if (await team.emailInUse(email)) throw new AppError(409, "EMAIL_EXISTS", EMAIL_IN_USE);
  await prisma.$transaction(async (tx) => {
    await tx.client.update({ where: { id }, data: { email } });
    await tx.clientRefreshToken.deleteMany({ where: { clientId: id, clientUserId: null } });
    await logSalesEvent(tx, { entityType: "client", entityId: id, actorId, action: "client_email_changed", note: `${existing.email ?? "(none)"} → ${email}` });
  });
  return getSalesClient(id);
}

export async function upsertClientBilling(clientId: string, input: ClientBillingProfileInput, actorId: string) {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
  if (!client) throw new AppError(404, "NOT_FOUND", "Client not found");
  const { data: b, tan } = splitTan(input);
  const data = { ...b, gstin: b.gstin ?? null, pan: b.pan ?? null };
  return prisma.$transaction(async (tx) => {
    await tx.clientBillingProfile.upsert({ where: { clientId }, create: { clientId, ...data }, update: data });
    await applyProfileTan(tx, clientId, tan, actorId);
    await logSalesEvent(tx, { entityType: "client", entityId: clientId, actorId, action: "billing_profile_saved" });
    return tx.clientBillingProfile.findUniqueOrThrow({ where: { clientId }, select: billingSelect });
  });
}

/** Every money document for one client, with balances — the account statement. */
/** The client's account with one company (both, when no company is given — each row says whose). */
export async function getClientStatement(clientId: string, company?: CompanyKey) {
  const c = company ? { companyKey: company } : {};
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: clientSelect });
  if (!client) throw new AppError(404, "NOT_FOUND", "Client not found");
  const today = todayIST();
  const [invoices, payments, creditNotes] = await Promise.all([
    prisma.salesInvoice.findMany({ where: { ...c, clientId, status: { not: "draft" } }, orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }], select: invoiceSummarySelect }),
    prisma.salesPayment.findMany({ where: { ...c, clientId }, orderBy: { paidOn: "desc" }, include: { allocations: { select: { invoiceId: true, amountPaise: true, tdsPaise: true } }, refunds: true } }),
    prisma.salesCreditNote.findMany({ where: { clientId, ...(company ? { invoice: c } : {}) }, orderBy: { issueDate: "desc" }, include: { invoice: { select: { companyKey: true } } } }),
  ]);
  const derived = invoices.map((i) => deriveInvoice(i, today));
  const live = payments.filter((p) => p.status === "recorded");
  const refundedPaise = live.flatMap((p) => p.refunds).filter((r) => r.status === "issued").reduce((s, r) => s + r.amountPaise, 0);
  const totals = {
    invoicedPaise: derived.filter((i) => i.kind === "tax_invoice" && i.status !== "cancelled").reduce((s, i) => s + i.totalPaise, 0),
    // Voided receipts never happened; refunds are money that went back out.
    collectedPaise: live.reduce((s, p) => s + p.amountPaise, 0) - refundedPaise,
    tdsPaise: live.reduce((s, p) => s + p.tdsPaise, 0),
    refundedPaise,
    /** Money received but on no invoice and not refunded (advances, credit released by credit notes): apply it or refund it. */
    unappliedPaise: live.reduce((s, p) => { const b = receiptBalance(p); return s + b.unallocatedPaise + b.unallocatedTdsPaise; }, 0),
    creditedPaise: creditNotes.filter((c) => c.status === "issued").reduce((s, c) => s + c.totalPaise, 0),
    // Proformas are not receivables (the client list's outstanding never counted them either).
    outstandingPaise: derived.filter((i) => i.kind === "tax_invoice" && (i.derivedStatus === "issued" || i.derivedStatus === "partially_paid" || i.derivedStatus === "overdue")).reduce((s, i) => s + i.balancePaise, 0),
    overduePaise: derived.filter((i) => i.kind === "tax_invoice" && i.derivedStatus === "overdue").reduce((s, i) => s + i.balancePaise, 0),
  };
  return {
    client,
    invoices: derived,
    payments: payments.map((p) => ({ ...p, paidOn: dateToDay(p.paidOn), refunds: p.refunds.map((r) => ({ ...r, refundedOn: dateToDay(r.refundedOn) })), ...receiptBalance(p) })),
    creditNotes,
    totals,
  };
}

// ── Portal logins (team) ──
// Staff can add, re-invite, switch off and remove further logins for a client company — the
// same operations the company's owner has under Team on the client portal.

async function staffLabel(actorId: string) {
  const u = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
  return `${u?.name ?? "Our team"} (Digital Sukoon)`;
}

export async function listClientLogins(clientId: string) {
  return team.listTeam(clientId);
}

export async function inviteClientLogin(clientId: string, input: { email: string; name: string }, actorId: string) {
  const r = await team.inviteMember(clientId, input, await staffLabel(actorId));
  await logSalesEvent(prisma, { entityType: "client", entityId: clientId, actorId, action: "login_added", note: input.email });
  return r;
}

export async function resendClientLogin(clientId: string, memberId: string, actorId: string) {
  return team.resendInvite(clientId, memberId, await staffLabel(actorId));
}

export async function setClientLoginEnabled(clientId: string, memberId: string, enabled: boolean, actorId: string) {
  const m = enabled ? await team.enableMember(clientId, memberId) : await team.disableMember(clientId, memberId);
  await logSalesEvent(prisma, { entityType: "client", entityId: clientId, actorId, action: enabled ? "login_enabled" : "login_disabled", note: m.email });
  return m;
}

export async function removeClientLogin(clientId: string, memberId: string, actorId: string) {
  const r = await team.removeMember(clientId, memberId);
  await logSalesEvent(prisma, { entityType: "client", entityId: clientId, actorId, action: "login_removed" });
  return r;
}


/** Pipeline projects linked to this client (read-only; created and edited on the board). */
export async function getClientProjects(clientId: string) {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
  if (!client) throw new AppError(404, "NOT_FOUND", "Client not found");
  return listClientProjects(clientId);
}
