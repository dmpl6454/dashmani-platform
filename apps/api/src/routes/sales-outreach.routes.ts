// Outreach (sales portal /outreach) — routes under /v1/sales/outreach/*.
// Spec: docs/superpowers/specs/2026-12-02-sales-outreach-design.md.
//
// Gates: `view` reads, `manage` writes, `admin` (sales:approve) saves settings. WHO MAY APPROVE a
// message is decided in the service (settings.approver), never by a route gate alone.
// ⚠️ No route here calls Meta, fetches a website or sends an email: routes only queue work for the
// background reader and the email sender. The one outside call a request can wait on is the AI
// writer behind POST …/variants with `ai: true` (60 s ceiling, fail-open to the templates).
import { Router } from "express";
import { outreachValidators as v } from "@dashmani/shared";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { validate } from "../middleware/validate";
import { admin, manage, staffId, str, view } from "./sales-route-kit";
import * as leads from "../services/outreach/leads.service";
import * as parties from "../services/outreach/parties.service";
import * as messages from "../services/outreach/messages.service";
import * as watch from "../services/outreach/watch.service";
import { capabilitiesFor, getOutreachSettings, saveOutreachSettings } from "../services/outreach/settings";
import { discoveryStatus } from "../services/outreach/discovery.worker";
import { emailHold } from "../services/outreach/email.worker";

const router = Router();
const ID = "([0-9a-fA-F-]{36})";
const int = (x: unknown) => {
  const n = Number(str(x));
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

// ── Overview and settings ──
router.get("/sales/outreach/summary", ...view, asyncHandler(async (_req, res) => success(res, { ...(await messages.getSummary(emailHold())), reader: discoveryStatus() })));
router.get("/sales/outreach/settings", ...view, asyncHandler(async (req, res) => {
  const settings = await getOutreachSettings();
  success(res, { settings, capabilities: await capabilitiesFor(staffId(req), settings) });
}));
router.put("/sales/outreach/settings", ...admin, validate(v.outreachSettingsSchema), asyncHandler(async (req, res) => {
  const settings = await saveOutreachSettings(req.body, staffId(req));
  success(res, { settings, capabilities: await capabilitiesFor(staffId(req), settings) });
}));

// ── Leads ──
router.get("/sales/outreach/leads", ...view, asyncHandler(async (req, res) =>
  success(res, await leads.listLeads({ status: str(req.query.status), classification: str(req.query.classification), source: str(req.query.source), q: str(req.query.q), page: int(req.query.page), pageSize: int(req.query.pageSize) }))));
router.post("/sales/outreach/leads", ...manage, validate(v.outreachLeadCreateSchema), asyncHandler(async (req, res) => {
  const r = await leads.createLead(req.body, staffId(req));
  // An existing lead for the same post is not an error: the portal opens it.
  success(res, r, undefined, r.created ? 201 : 200);
}));
router.post("/sales/outreach/leads/bulk", ...manage, validate(v.outreachLeadBulkSchema), asyncHandler(async (req, res) => success(res, await leads.createLeadsBulk(req.body.text, staffId(req)), undefined, 201)));
router.get(`/sales/outreach/leads/:id${ID}`, ...view, asyncHandler(async (req, res) => success(res, await leads.getLead(req.params.id))));
router.patch(`/sales/outreach/leads/:id${ID}`, ...manage, validate(v.outreachLeadUpdateSchema), asyncHandler(async (req, res) => success(res, await leads.updateLead(req.params.id, req.body, staffId(req)))));
router.delete(`/sales/outreach/leads/:id${ID}`, ...manage, asyncHandler(async (req, res) => {
  await leads.deleteLead(req.params.id);
  success(res, { deleted: true });
}));
router.put(`/sales/outreach/leads/:id${ID}/status`, ...manage, validate(v.outreachLeadStatusSchema), asyncHandler(async (req, res) => success(res, await leads.setLeadStatus(req.params.id, req.body.status, req.body.note ?? null, staffId(req)))));
router.put(`/sales/outreach/leads/:id${ID}/client`, ...manage, validate(v.outreachLeadClientSchema), asyncHandler(async (req, res) => success(res, await leads.setLeadClient(req.params.id, req.body.clientId, staffId(req)))));
router.post(`/sales/outreach/leads/:id${ID}/refresh`, ...manage, asyncHandler(async (req, res) => success(res, await leads.refreshLead(req.params.id))));

// The relationship map of one lead
router.post(`/sales/outreach/leads/:id${ID}/parties`, ...manage, validate(v.outreachLinkCreateSchema), asyncHandler(async (req, res) => success(res, await leads.addLink(req.params.id, req.body, staffId(req)), undefined, 201)));
router.patch(`/sales/outreach/leads/:id${ID}/parties/:linkId${ID}`, ...manage, validate(v.outreachLinkUpdateSchema), asyncHandler(async (req, res) => success(res, await leads.updateLink(req.params.id, req.params.linkId, req.body, staffId(req)))));
router.delete(`/sales/outreach/leads/:id${ID}/parties/:linkId${ID}`, ...manage, asyncHandler(async (req, res) => success(res, await leads.removeLink(req.params.id, req.params.linkId, staffId(req)))));

// Messages of one lead
router.post(`/sales/outreach/leads/:id${ID}/variants`, ...manage, validate(v.outreachVariantsSchema), asyncHandler(async (req, res) => success(res, await messages.getVariants(req.params.id, req.body))));
router.post(`/sales/outreach/leads/:id${ID}/messages`, ...manage, validate(v.outreachMessageCreateSchema), asyncHandler(async (req, res) => success(res, await messages.createMessage(req.params.id, req.body, staffId(req)), undefined, 201)));

// ── Messages ──
router.get("/sales/outreach/messages", ...view, asyncHandler(async (req, res) => success(res, await messages.listQueue({ status: str(req.query.status), channel: str(req.query.channel) }))));
router.post("/sales/outreach/messages/approve", ...manage, validate(v.outreachBulkApproveSchema), asyncHandler(async (req, res) => success(res, await messages.bulkApprove(req.body.items, staffId(req)))));
router.patch(`/sales/outreach/messages/:id${ID}`, ...manage, validate(v.outreachMessageUpdateSchema), asyncHandler(async (req, res) => success(res, await messages.updateMessage(req.params.id, req.body))));
router.delete(`/sales/outreach/messages/:id${ID}`, ...manage, asyncHandler(async (req, res) => {
  await messages.deleteMessage(req.params.id, staffId(req));
  success(res, { deleted: true });
}));
router.post(`/sales/outreach/messages/:id${ID}/approve`, ...manage, validate(v.outreachApproveSchema), asyncHandler(async (req, res) => success(res, await messages.approveMessage(req.params.id, req.body.ack ?? [], req.body.seen, staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/unapprove`, ...manage, asyncHandler(async (req, res) => success(res, await messages.unapproveMessage(req.params.id, staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/cancel`, ...manage, asyncHandler(async (req, res) => success(res, await messages.cancelMessage(req.params.id, staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/mark-sent`, ...manage, validate(v.outreachMarkSentSchema), asyncHandler(async (req, res) => success(res, await messages.markSent(req.params.id, req.body.note ?? null, staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/retry`, ...manage, validate(v.outreachRetrySchema), asyncHandler(async (req, res) => success(res, await messages.retryMessage(req.params.id, req.body.ack ?? [], staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/went-out`, ...manage, asyncHandler(async (req, res) => success(res, await messages.confirmWentOut(req.params.id, staffId(req)))));
router.post(`/sales/outreach/messages/:id${ID}/reply`, ...manage, validate(v.outreachReplySchema), asyncHandler(async (req, res) => success(res, await messages.logReply(req.params.id, req.body, staffId(req)))));

// ── Parties and contacts ──
router.get("/sales/outreach/parties", ...view, asyncHandler(async (req, res) => success(res, await parties.listParties({ kind: str(req.query.kind), q: str(req.query.q), page: int(req.query.page), pageSize: int(req.query.pageSize) }))));
router.post("/sales/outreach/parties", ...manage, validate(v.outreachPartyCreateSchema), asyncHandler(async (req, res) => success(res, await parties.createParty(req.body, staffId(req)), undefined, 201)));
router.get(`/sales/outreach/parties/:id${ID}`, ...view, asyncHandler(async (req, res) => success(res, await parties.getParty(req.params.id))));
router.patch(`/sales/outreach/parties/:id${ID}`, ...manage, validate(v.outreachPartyUpdateSchema), asyncHandler(async (req, res) => success(res, await parties.updateParty(req.params.id, req.body, staffId(req)))));
router.delete(`/sales/outreach/parties/:id${ID}`, ...manage, asyncHandler(async (req, res) => {
  await parties.deleteParty(req.params.id, staffId(req));
  success(res, { deleted: true });
}));
router.post(`/sales/outreach/parties/:id${ID}/lookup`, ...manage, asyncHandler(async (req, res) => {
  await parties.requestLookup(req.params.id);
  success(res, await parties.getParty(req.params.id));
}));
router.post(`/sales/outreach/parties/:id${ID}/scan-site`, ...manage, asyncHandler(async (req, res) => {
  await parties.requestSiteScan(req.params.id);
  success(res, await parties.getParty(req.params.id));
}));
router.post(`/sales/outreach/parties/:id${ID}/contacts`, ...manage, validate(v.outreachContactCreateSchema), asyncHandler(async (req, res) => success(res, await parties.addContact(req.params.id, req.body, staffId(req)), undefined, 201)));
router.patch(`/sales/outreach/contacts/:id${ID}`, ...manage, validate(v.outreachContactUpdateSchema), asyncHandler(async (req, res) => success(res, await parties.updateContact(req.params.id, req.body, staffId(req)))));
router.delete(`/sales/outreach/contacts/:id${ID}`, ...manage, asyncHandler(async (req, res) => success(res, await parties.deleteContact(req.params.id))));

// ── Do-not-contact list ──
router.get("/sales/outreach/suppressions", ...view, asyncHandler(async (_req, res) => success(res, await parties.listSuppressions())));
router.post("/sales/outreach/suppressions", ...manage, validate(v.outreachSuppressionCreateSchema), asyncHandler(async (req, res) => {
  await parties.addSuppression(req.body, staffId(req));
  success(res, await parties.listSuppressions(), undefined, 201);
}));
// Taking someone OFF the do-not-contact list is an admin's call.
router.delete(`/sales/outreach/suppressions/:id${ID}`, ...admin, asyncHandler(async (req, res) => {
  await parties.removeSuppression(req.params.id);
  success(res, await parties.listSuppressions());
}));

// ── Watchlist ──
router.get("/sales/outreach/watch", ...view, asyncHandler(async (_req, res) => success(res, { rows: await watch.listWatch(), reader: discoveryStatus() })));
router.post("/sales/outreach/watch", ...manage, validate(v.outreachWatchCreateSchema), asyncHandler(async (req, res) => success(res, await watch.addWatch(req.body, staffId(req)), undefined, 201)));
router.patch(`/sales/outreach/watch/:id${ID}`, ...manage, validate(v.outreachWatchUpdateSchema), asyncHandler(async (req, res) => success(res, await watch.updateWatch(req.params.id, req.body))));
router.delete(`/sales/outreach/watch/:id${ID}`, ...manage, asyncHandler(async (req, res) => {
  await watch.removeWatch(req.params.id);
  success(res, { deleted: true });
}));
router.post(`/sales/outreach/watch/:id${ID}/scan`, ...manage, asyncHandler(async (req, res) => success(res, await watch.scanWatchNow(req.params.id))));

export default router;
