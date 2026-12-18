import express, { Router, type RequestHandler } from "express";
import {
  campaignReviewNoteSchema,
  clientBillingProfileSchema,
  creditNoteCreateSchema,
  invoiceCancelSchema,
  invoiceIssueSchema,
  invoiceUpsertSchema,
  orderItemStatusSchema,
  orderUpsertSchema,
  paymentAllocateSchema,
  paymentCreateSchema,
  paymentVoidSchema,
  refundCreateSchema,
  quoteUpsertSchema,
  recurringUpsertSchema,
  salesClientCreateSchema,
  salesClientQuickCreateSchema,
  salesClientUpdateSchema,
  salesClientEmailSchema,
  salesClientProfileSchema,
  sellerProfileSchema,
  clientValidators,
} from "@dashmani/shared";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/error-handler";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { listSalesEvents, type SalesEntity } from "../services/sales/common";
import { admin, companyOf, companyQuery, ENTITY_TYPES, manage, sendDownload, staffId, str, view } from "./sales-route-kit";
import { getSellerProfile, getSignature, saveSellerProfile, sellerFallback, sellerMissingFields, SIGNATURE_MAX_BYTES, storeSignature } from "../services/sales/settings.service";
import { listInventory } from "../services/sales/inventory.service";
import {
  createSalesClient,
  createSalesQuickClient,
  setFirstSalesClientEmail,
  updateSalesClient,
  updateSalesClientProfile,
  changeSalesClientEmail, getClientProjects, getClientStatement, getSalesClient, inviteClientLogin, listClientLogins, listSalesClients,
  removeClientLogin, resendClientLogin, setClientLoginEnabled, upsertClientBilling,
} from "../services/sales/clients.service";
import * as docs from "../services/sales/documents.service";
import * as invoices from "../services/sales/invoices.service";
import * as recurring from "../services/sales/recurring.service";
import * as payments from "../services/sales/payments.service";
import { getSalesDashboard } from "../services/sales/dashboard.service";
import { getBooking, listBookings } from "../services/sales/bookings.service";
import { bookingMediaUrls } from "../services/campaign/media-urls.service";
import * as campaignReview from "../services/campaign/review.service";
import { retryEInvoice } from "../services/sales/einvoice.service";
import { renderCreditNotePdf, renderInvoicePdf } from "../services/sales/pdf.service";
import { emailInvoice } from "../services/sales/invoice-email.service";
import { setLinkPageVerified } from "../services/creator/creator-link-pages.service";
import * as creatorReview from "../services/creator/creator-admin.service";
import {
  creatorReviewSchema,
  creatorReviewNoteRequiredSchema,
  creatorAssetToggleSchema,
  creatorLinkVerifySchema,
} from "@dashmani/shared/src/validators/creator";

// sales.digitalsukoon.com — staff only. `sales.view` reads; `sales.manage` writes (the Sales
// role and both admin roles hold both, see packages/db/prisma/seed.ts). Every money action is
// logged to sales_events by the service it lives in. The gates and request helpers live in
// sales-route-kit.ts (shared with the smart-invoicing feature routers, spec-00 §2.1).
//
// Smart invoicing (spec-00 §4): features add NO routes here — each has its own router
// (sales-accounts / sales-tally / sales-import / sales-bank .routes.ts), mounted right after this one.

const router = Router();

// ── Dashboard, settings, inventory ─────────────────────────────────────────────

router.get("/sales/dashboard", ...view, asyncHandler(async (req, res) => success(res, await getSalesDashboard(companyOf(req)))));

router.get("/sales/settings/seller", ...view, asyncHandler(async (req, res) => {
  const company = companyOf(req);
  const profile = await getSellerProfile(company);
  return success(res, { company, profile: profile ?? sellerFallback(company), saved: !!profile, missing: sellerMissingFields(profile) });
}));

router.put("/sales/settings/seller", ...admin, validate(sellerProfileSchema), asyncHandler(async (req, res) => {
  const company = companyOf(req);
  const profile = await saveSellerProfile(req.body, staffId(req), company);
  return success(res, { company, profile, saved: true, missing: sellerMissingFields(profile) });
}));

// The signature printed on invoices and credit notes. It arrives as the raw body (image/png or
// image/jpeg), after the admin gate, so an unauthorised upload is never buffered. The bytes are
// sniffed again in storeSignature; the Content-Type only decides whether the parser reads it.
const signatureParser = express.raw({ type: ["image/png", "image/jpeg"], limit: SIGNATURE_MAX_BYTES });
const signatureBody: RequestHandler = (req, res, next) =>
  signatureParser(req, res, (err?: unknown) => {
    const e = err as { type?: string } | undefined;
    if (e?.type === "entity.too.large") return next(new AppError(413, "FILE_TOO_LARGE", "That image is larger than 300 KB. Crop it to the signature, or save it smaller."));
    if (err) return next(new AppError(400, "INVALID_UPLOAD", "The image didn't arrive in one piece — try again."));
    if (!Buffer.isBuffer(req.body)) return next(new AppError(400, "UNSUPPORTED_IMAGE", "Upload the signature as a PNG or JPEG image."));
    next();
  });

router.post("/sales/settings/signature", ...admin, signatureBody, asyncHandler(async (req, res) => {
  return success(res, await storeSignature(req.body as Buffer, staffId(req), companyOf(req)), undefined, 201);
}));

router.get("/sales/settings/signature/:id", ...view, asyncHandler(async (req, res) => {
  const sig = await getSignature(req.params.id);
  if (!sig) throw new AppError(404, "NOT_FOUND", "Signature not found");
  return sendDownload(res, sig.bytes, { contentType: sig.contentType, filename: `signature.${sig.contentType === "image/png" ? "png" : "jpg"}`, inline: true });
}));

router.get("/sales/inventory", ...view, asyncHandler(async (_req, res) => success(res, await listInventory())));

// ── Clients ─────────────────────────────────────────────────────────────────────

router.get("/sales/clients", ...view, asyncHandler(async (req, res) => success(res, await listSalesClients(str(req.query.q)))));
router.post("/sales/clients", ...manage, validate(salesClientCreateSchema), asyncHandler(async (req, res) => success(res, await createSalesClient(req.body, staffId(req)), undefined, 201)));
// Quick add (name + phone, email optional) — the New project sheet's short form.
router.post("/sales/clients/quick", ...manage, validate(salesClientQuickCreateSchema), asyncHandler(async (req, res) => success(res, await createSalesQuickClient(req.body, staffId(req)), undefined, 201)));
router.get("/sales/clients/:id", ...view, asyncHandler(async (req, res) => success(res, await getSalesClient(req.params.id))));
router.put("/sales/clients/:id/profile", ...manage, validate(salesClientProfileSchema), asyncHandler(async (req, res) => success(res, await updateSalesClientProfile(req.params.id, req.body, staffId(req)))));
router.put("/sales/clients/:id", ...manage, validate(salesClientUpdateSchema), asyncHandler(async (req, res) => success(res, await updateSalesClient(req.params.id, req.body, staffId(req)))));
// The client's email is the owner's portal sign-in: sales admins only (see changeSalesClientEmail).
router.put("/sales/clients/:id/email", ...admin, validate(salesClientEmailSchema), asyncHandler(async (req, res) => success(res, await changeSalesClientEmail(req.params.id, req.body.email, staffId(req)))));
// A quick-added client's FIRST real email: sales staff (no login exists behind the placeholder).
router.put("/sales/clients/:id/first-email", ...manage, validate(salesClientEmailSchema), asyncHandler(async (req, res) => success(res, await setFirstSalesClientEmail(req.params.id, req.body.email, staffId(req)))));
router.put("/sales/clients/:id/billing", ...manage, validate(clientBillingProfileSchema), asyncHandler(async (req, res) => success(res, await upsertClientBilling(req.params.id, req.body, staffId(req)))));
// Portal logins: further people who sign in to the client portal as this company.
router.get("/sales/clients/:id/logins", ...view, asyncHandler(async (req, res) => success(res, await listClientLogins(req.params.id))));
router.post("/sales/clients/:id/logins", ...manage, validate(clientValidators.clientTeamInviteSchema), asyncHandler(async (req, res) => success(res, await inviteClientLogin(req.params.id, req.body, staffId(req)), undefined, 201)));
router.post("/sales/clients/:id/logins/:memberId/resend", ...manage, asyncHandler(async (req, res) => success(res, await resendClientLogin(req.params.id, req.params.memberId, staffId(req)))));
router.post("/sales/clients/:id/logins/:memberId/disable", ...manage, asyncHandler(async (req, res) => success(res, await setClientLoginEnabled(req.params.id, req.params.memberId, false, staffId(req)))));
router.post("/sales/clients/:id/logins/:memberId/enable", ...manage, asyncHandler(async (req, res) => success(res, await setClientLoginEnabled(req.params.id, req.params.memberId, true, staffId(req)))));
router.delete("/sales/clients/:id/logins/:memberId", ...manage, asyncHandler(async (req, res) => success(res, await removeClientLogin(req.params.id, req.params.memberId, staffId(req)))));
router.get("/sales/clients/:id/projects", ...view, asyncHandler(async (req, res) => success(res, await getClientProjects(req.params.id))));
router.get("/sales/clients/:id/statement", ...view, asyncHandler(async (req, res) => success(res, await getClientStatement(req.params.id, companyQuery(req)))));

// ── Creators (creator portal review queue) — the SAME service as /admin/creators, so the rules
// (guarded status transitions, the live network-duplicate re-check before a page is turned on,
// the emails to the creator) live in one place. Reading needs sales:view, deciding sales:manage.
router.get("/sales/creators", ...view, asyncHandler(async (req, res) => success(res, await creatorReview.listCreators({ status: str(req.query.status), q: str(req.query.q) }))));
router.get("/sales/creators/:id", ...view, asyncHandler(async (req, res) => success(res, await creatorReview.getCreatorDetail(req.params.id, { fullTax: false }))));
router.post("/sales/creators/:id/approve", ...manage, validate(creatorReviewSchema), asyncHandler(async (req, res) => success(res, await creatorReview.reviewCreator(req.params.id, "approve", staffId(req), req.body.note, { fullTax: false }))));
router.post("/sales/creators/:id/reject", ...manage, validate(creatorReviewNoteRequiredSchema), asyncHandler(async (req, res) => success(res, await creatorReview.reviewCreator(req.params.id, "reject", staffId(req), req.body.note, { fullTax: false }))));
router.post("/sales/creators/:id/suspend", ...manage, validate(creatorReviewNoteRequiredSchema), asyncHandler(async (req, res) => success(res, await creatorReview.reviewCreator(req.params.id, "suspend", staffId(req), req.body.note, { fullTax: false }))));
router.post("/sales/creators/:id/reinstate", ...manage, validate(creatorReviewSchema), asyncHandler(async (req, res) => success(res, await creatorReview.reviewCreator(req.params.id, "reinstate", staffId(req), req.body.note, { fullTax: false }))));
router.put("/sales/creators/:id/assets/:assetId", ...manage, validate(creatorAssetToggleSchema), asyncHandler(async (req, res) => success(res, await creatorReview.setAssetEnabled(req.params.id, req.params.assetId, req.body.enabled, staffId(req)))));
// A page the creator added by link: mark it verified (X — we can't read X bios) or undo it.
router.put("/sales/creators/:id/assets/:assetId/verified", ...manage, validate(creatorLinkVerifySchema), asyncHandler(async (req, res) => {
  await setLinkPageVerified(req.params.id, req.params.assetId, req.body.verified, staffId(req));
  return success(res, await creatorReview.getCreatorDetail(req.params.id, { fullTax: false }));
}));

// ── Campaign bookings (client self-serve, reviewed in the staff portal) — read-only here ──

router.get("/sales/bookings", ...view, asyncHandler(async (req, res) => success(res, await listBookings({ stage: str(req.query.stage), q: str(req.query.q), clientId: str(req.query.clientId) }))));
// Signed preview links for the booking's creative (the same ones the staff portal gets).
router.get("/sales/bookings/:id/media-urls", ...view, asyncHandler(async (req, res) => success(res, await bookingMediaUrls(req.params.id))));
router.get("/sales/bookings/:id", ...view, asyncHandler(async (req, res) => success(res, await getBooking(req.params.id))));
// Review a client booking from the sales portal (sales:manage). The SAME review.service calls the
// staff portal's /admin/campaigns/:id/* routes make — state machine, refunds, publishing plan and
// client emails are shared; only the answer is the sales booking shape (+ refundError on reject).
router.post("/sales/bookings/:id/approve", ...manage, asyncHandler(async (req, res) => {
  await campaignReview.approve(req.params.id, staffId(req));
  return success(res, await getBooking(req.params.id));
}));
router.post("/sales/bookings/:id/request-changes", ...manage, validate(campaignReviewNoteSchema), asyncHandler(async (req, res) => {
  await campaignReview.requestChanges(req.params.id, staffId(req), req.body.note);
  return success(res, await getBooking(req.params.id));
}));
router.post("/sales/bookings/:id/reject", ...manage, validate(campaignReviewNoteSchema), asyncHandler(async (req, res) => {
  const r = await campaignReview.reject(req.params.id, staffId(req), req.body.note);
  return success(res, { ...(await getBooking(req.params.id)), refundError: r.refundError });
}));

// ── Quotes ──────────────────────────────────────────────────────────────────────

router.get("/sales/quotes", ...view, asyncHandler(async (req, res) => success(res, await docs.listQuotes({ status: str(req.query.status), clientId: str(req.query.clientId), q: str(req.query.q), companyKey: companyQuery(req) }))));
router.post("/sales/quotes", ...manage, validate(quoteUpsertSchema), asyncHandler(async (req, res) => success(res, await docs.createQuote(req.body, staffId(req)), undefined, 201)));
router.get("/sales/quotes/:id", ...view, asyncHandler(async (req, res) => success(res, await docs.getQuote(req.params.id))));
router.put("/sales/quotes/:id", ...manage, validate(quoteUpsertSchema), asyncHandler(async (req, res) => success(res, await docs.updateQuote(req.params.id, req.body, staffId(req)))));
router.delete("/sales/quotes/:id", ...manage, asyncHandler(async (req, res) => { await docs.deleteQuote(req.params.id); return success(res, { deleted: true }); }));
for (const action of ["send", "accept", "decline", "reopen"] as const) {
  router.post(`/sales/quotes/:id/${action}`, ...manage, asyncHandler(async (req, res) => success(res, await docs.transitionQuote(req.params.id, action, staffId(req)))));
}
router.post("/sales/quotes/:id/convert", ...manage, asyncHandler(async (req, res) => success(res, await docs.convertQuote(req.params.id, staffId(req)), undefined, 201)));

// ── Orders ──────────────────────────────────────────────────────────────────────

router.get("/sales/orders", ...view, asyncHandler(async (req, res) => success(res, await docs.listOrders({ status: str(req.query.status), clientId: str(req.query.clientId), q: str(req.query.q), companyKey: companyQuery(req) }))));
router.post("/sales/orders", ...manage, validate(orderUpsertSchema), asyncHandler(async (req, res) => success(res, await docs.createOrder(req.body, staffId(req)), undefined, 201)));
router.get("/sales/orders/:id", ...view, asyncHandler(async (req, res) => success(res, await docs.getOrder(req.params.id))));
router.put("/sales/orders/:id", ...manage, validate(orderUpsertSchema), asyncHandler(async (req, res) => success(res, await docs.updateOrder(req.params.id, req.body, staffId(req)))));
for (const action of ["confirm", "start", "deliver", "close", "cancel"] as const) {
  router.post(`/sales/orders/:id/${action}`, ...manage, asyncHandler(async (req, res) => success(res, await docs.transitionOrder(req.params.id, action, staffId(req), str(req.body?.note)))));
}
router.patch("/sales/orders/:id/items/:itemId", ...manage, validate(orderItemStatusSchema), asyncHandler(async (req, res) => success(res, await docs.updateOrderItem(req.params.id, req.params.itemId, req.body, staffId(req)))));
router.post("/sales/orders/:id/invoice", ...manage, asyncHandler(async (req, res) => success(res, await invoices.createInvoiceFromOrder(req.params.id, staffId(req)), undefined, 201)));

// ── Invoices ────────────────────────────────────────────────────────────────────

// Recurring / retainer invoices: a template billed every period by the daily job (or "Run now").
router.get("/sales/recurring", ...view, asyncHandler(async (req, res) => success(res, await recurring.listRecurring({ company: companyQuery(req), clientId: str(req.query.clientId), status: str(req.query.status) }))));
router.get("/sales/recurring/:id", ...view, asyncHandler(async (req, res) => success(res, await recurring.getRecurring(req.params.id))));
router.post("/sales/recurring", ...manage, validate(recurringUpsertSchema), asyncHandler(async (req, res) => success(res, await recurring.createRecurring(req.body, staffId(req)), undefined, 201)));
router.put("/sales/recurring/:id", ...manage, validate(recurringUpsertSchema), asyncHandler(async (req, res) => success(res, await recurring.updateRecurring(req.params.id, req.body, staffId(req)))));
for (const action of ["pause", "resume", "end"] as const) {
  router.post(`/sales/recurring/:id/${action}`, ...manage, asyncHandler(async (req, res) => success(res, await recurring.setRecurringStatus(req.params.id, action, staffId(req)))));
}
router.post("/sales/recurring/:id/run", ...manage, asyncHandler(async (req, res) => success(res, await recurring.runRecurringNow(req.params.id, staffId(req)))));

router.get("/sales/invoices", ...view, asyncHandler(async (req, res) => success(res, await invoices.listInvoices({ status: str(req.query.status), clientId: str(req.query.clientId), q: str(req.query.q), companyKey: companyQuery(req), importId: str(req.query.importId) }))));
router.post("/sales/invoices", ...manage, validate(invoiceUpsertSchema), asyncHandler(async (req, res) => success(res, await invoices.createInvoice(req.body, staffId(req)), undefined, 201)));
router.post("/sales/invoices/from-booking/:bookingId", ...manage, asyncHandler(async (req, res) => success(res, await invoices.createInvoiceFromBooking(req.params.bookingId, staffId(req), companyOf(req)), undefined, 201)));
// Before /sales/invoices/:id, or Express would read "next-number" as an id.
router.get("/sales/invoices/next-number", ...view, asyncHandler(async (req, res) => {
  const day = str(req.query.issueDate);
  return success(res, await invoices.nextInvoiceNumber({
    company: companyQuery(req) ?? "dspl",
    kind: str(req.query.kind) === "proforma" ? "proforma" : "tax_invoice",
    clientId: str(req.query.clientId) ?? null,
    sellerGstin: str(req.query.sellerGstin) ?? null,
    issueDate: day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) ? day : null,
  }));
}));
router.get("/sales/invoices/:id", ...view, asyncHandler(async (req, res) => success(res, await invoices.getInvoice(req.params.id))));
router.put("/sales/invoices/:id", ...manage, validate(invoiceUpsertSchema), asyncHandler(async (req, res) => success(res, await invoices.updateInvoice(req.params.id, req.body, staffId(req)))));
router.post("/sales/invoices/:id/issue", ...manage, validate(invoiceIssueSchema), asyncHandler(async (req, res) => success(res, await invoices.issueInvoice(req.params.id, req.body, staffId(req)))));
router.post("/sales/invoices/:id/cancel", ...manage, validate(invoiceCancelSchema), asyncHandler(async (req, res) => success(res, await invoices.cancelInvoice(req.params.id, req.body.reason, staffId(req)))));
// An issued proforma → a draft tax invoice with the same lines; issuing it moves the proforma's payments across.
router.post("/sales/invoices/:id/convert", ...manage, asyncHandler(async (req, res) => success(res, await invoices.convertProforma(req.params.id, staffId(req)), undefined, 201)));
// E-invoice: register again after a failure (asks the IRP first, so it can never double-register).
router.post("/sales/invoices/:id/einvoice", ...manage, asyncHandler(async (req, res) => { await retryEInvoice({ invoiceId: req.params.id }, staffId(req)); return success(res, await invoices.getInvoice(req.params.id)); }));
router.post("/sales/credit-notes/:id/einvoice", ...manage, asyncHandler(async (req, res) => success(res, await retryEInvoice({ creditNoteId: req.params.id }, staffId(req)))));
// Email the invoice PDF to the client (To) and the company's billing addresses (Cc) now.
router.post("/sales/invoices/:id/email", ...manage, asyncHandler(async (req, res) => {
  const r = await emailInvoice(req.params.id, { manual: true, actorId: staffId(req) });
  if (!r.sent) throw new AppError(r.skipped?.startsWith("the email") ? 502 : 409, "EMAIL_NOT_SENT", `Not emailed: ${r.skipped}`);
  return success(res, r);
}));
router.post("/sales/invoices/:id/sent", ...manage, asyncHandler(async (req, res) => success(res, await invoices.markInvoiceSent(req.params.id, staffId(req)))));
router.get("/sales/invoices/:id/pdf", ...view, asyncHandler(async (req, res) => {
  // A draft prints as a preview (seller and buyer as issuing would freeze them, watermarked DRAFT).
  const inv = await invoices.previewInvoice(req.params.id);
  const pdf = await renderInvoicePdf(inv);
  const name = `${(inv.number ?? `preview-draft-${inv.id.slice(0, 8)}`).replace(/[^\w.-]+/g, "-")}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `${req.query.inline === "1" ? "inline" : "attachment"}; filename="${name}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(pdf);
}));

// ── Payments & credit notes ─────────────────────────────────────────────────────

router.get("/sales/payments", ...view, asyncHandler(async (req, res) => success(res, await payments.listPayments({ clientId: str(req.query.clientId), q: str(req.query.q), from: str(req.query.from), to: str(req.query.to), companyKey: companyQuery(req) }))));
router.post("/sales/payments", ...manage, validate(paymentCreateSchema), asyncHandler(async (req, res) => success(res, await payments.createPayment(req.body, staffId(req)), undefined, 201)));
router.post("/sales/payments/:id/allocations", ...manage, validate(paymentAllocateSchema), asyncHandler(async (req, res) => success(res, await payments.allocatePayment(req.params.id, req.body, staffId(req)))));
router.post("/sales/payments/:id/void", ...manage, validate(paymentVoidSchema), asyncHandler(async (req, res) => success(res, await payments.voidPayment(req.params.id, req.body.reason, staffId(req)))));
router.post("/sales/payments/:id/refunds", ...manage, validate(refundCreateSchema), asyncHandler(async (req, res) => success(res, await payments.createRefund(req.params.id, req.body, staffId(req)), undefined, 201)));
router.post("/sales/refunds/:id/cancel", ...manage, asyncHandler(async (req, res) => success(res, await payments.cancelRefund(req.params.id, staffId(req)))));
router.get("/sales/payments/:id", ...view, asyncHandler(async (req, res) => success(res, await payments.getPayment(req.params.id))));
router.get("/sales/credit-notes/:id/pdf", ...view, asyncHandler(async (req, res) => {
  const cn = await payments.getCreditNote(req.params.id);
  const pdf = await renderCreditNotePdf(cn);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `${req.query.inline === "1" ? "inline" : "attachment"}; filename="${cn.number.replace(/[^\w.-]+/g, "-")}.pdf"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(pdf);
}));
router.get("/sales/credit-notes", ...view, asyncHandler(async (req, res) => success(res, await payments.listCreditNotes({ invoiceId: str(req.query.invoiceId), clientId: str(req.query.clientId) }))));
router.post("/sales/credit-notes", ...manage, validate(creditNoteCreateSchema), asyncHandler(async (req, res) => success(res, await payments.createCreditNote(req.body, staffId(req)), undefined, 201)));
router.post("/sales/credit-notes/:id/cancel", ...manage, asyncHandler(async (req, res) => { await payments.cancelCreditNote(req.params.id, staffId(req)); return success(res, { cancelled: true }); }));

// ── Audit trail ─────────────────────────────────────────────────────────────────

router.get("/sales/events", ...view, asyncHandler(async (req, res) => {
  const entityType = str(req.query.entityType) as SalesEntity | undefined;
  const entityId = str(req.query.entityId);
  if (!entityType || !ENTITY_TYPES.includes(entityType) || !entityId) throw new AppError(400, "BAD_QUERY", "entityType and entityId are required");
  return success(res, await listSalesEvents(entityType, entityId));
}));

export default router;
