import { Router, Request, Response } from "express";
import fs from "fs";
import { prisma } from "@dashmani/db";
import {
  campaignInfoSchema,
  campaignCreativeSchema,
  campaignItemsSchema,
  campaignItemOverridesSchema,
  campaignItemResendSchema,
  campaignUploadInitSchema,
} from "@dashmani/shared";
import { authenticateClient } from "../middleware/client-auth";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/error-handler";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import * as booking from "../services/campaign/booking.service";
import * as media from "../services/campaign/media.service";
import * as payment from "../services/campaign/payment.service";
import { getCatalogue } from "../services/campaign/rate-card.service";
import { linksEnabled } from "../services/campaign/tracking.service";
import { getResults } from "../services/campaign/delivery.service";
import { resendToCreator } from "../services/campaign/creator-resend.service";
import { renderIdOfVariant, signedMediaPath, verifyMediaSignature } from "../services/campaign/media-url";
import { renderPath } from "../services/campaign/media.service";
import { getClientInvoice, listClientInvoices } from "../services/sales/client-invoices.service";
import { renderInvoicePdf } from "../services/sales/pdf.service";

// Client portal: self-serve campaign booking. Every query is scoped to the signed-in client;
// another client's booking or upload is a 404.

const router = Router();
const clientId = (req: Request) => (req as any).client.id as string;

// ── Invoices (the client's own bills, from the sales portal) ────────────────────

router.get("/client/invoices", authenticateClient, asyncHandler(async (req, res) => {
  const bookingId = typeof req.query.bookingId === "string" && req.query.bookingId ? req.query.bookingId : undefined;
  res.set("Cache-Control", "no-store");
  return success(res, await listClientInvoices(clientId(req), { bookingId }));
}));

router.get("/client/invoices/:id/pdf", authenticateClient, asyncHandler(async (req, res) => {
  const inv = await getClientInvoice(clientId(req), req.params.id);
  const pdf = await renderInvoicePdf(inv);
  const name = `${(inv.number ?? "invoice").replace(/[^\w.-]+/g, "-")}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(pdf);
}));

// ── Catalogue ───────────────────────────────────────────────────────────────────

router.get("/client/campaigns/catalogue", authenticateClient, asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "private, max-age=30");
  return success(res, await getCatalogue());
}));

// What step 1 of a NEW campaign needs before any draft exists: whether tracked links are on (a
// campaign's own page reads `linksAvailable` on the booking). Without it the new-campaign form
// offered the link field while links were off, and a typed link was refused (409 LINKS_OFF).
// Outside /client/campaigns/ on purpose (like /client/campaign-uploads): under it, the portal's
// /campaigns/<id> page would fetch this answer as a campaign for a hand-typed /campaigns/options.
router.get("/client/campaign-options", authenticateClient, asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "private, no-store");
  return success(res, { linksAvailable: linksEnabled() });
}));

// ── Uploads (chunked) ───────────────────────────────────────────────────────────

router.post("/client/campaign-uploads", authenticateClient, validate(campaignUploadInitSchema), asyncHandler(async (req, res) => {
  return success(res, await media.initUpload(clientId(req), req.body), undefined, 201);
}));

router.get("/client/campaign-uploads/:id", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await media.uploadStatus(clientId(req), req.params.id));
}));

// Raw bytes (Content-Type: application/octet-stream). The global JSON parser ignores this type,
// so the body arrives here as an untouched stream.
router.put("/client/campaign-uploads/:id/chunks/:n", authenticateClient, asyncHandler(async (req, res) => {
  const ct = String(req.headers["content-type"] ?? "");
  if (!ct.startsWith("application/octet-stream")) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the chunk as application/octet-stream");
  return success(res, await media.putChunk(clientId(req), req.params.id, Number(req.params.n), req));
}));

router.post("/client/campaign-uploads/:id/complete", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await media.completeUpload(clientId(req), req.params.id));
}));

router.delete("/client/campaign-uploads/:id", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await media.deleteUpload(clientId(req), req.params.id));
}));

/** Signed, short-lived URL for a <video>/<img> preview of the client's own file. */
router.get("/client/campaign-uploads/:id/preview-url", authenticateClient, asyncHandler(async (req, res) => {
  const m = await prisma.campaignMedia.findFirst({ where: { id: req.params.id, clientId: clientId(req), purgedAt: null, uploadStatus: "complete" }, select: { id: true } });
  if (!m) throw new AppError(404, "NOT_FOUND", "File not found");
  return success(res, { url: signedMediaPath(m.id, "preview") });
}));

// ── Bookings ────────────────────────────────────────────────────────────────────

router.get("/client/campaigns", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await booking.listClientBookings(clientId(req)));
}));

router.post("/client/campaigns", authenticateClient, validate(campaignInfoSchema), asyncHandler(async (req, res) => {
  return success(res, await booking.createBooking(clientId(req), req.body), undefined, 201);
}));

router.get("/client/campaigns/:id", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await booking.getClientBooking(clientId(req), req.params.id));
}));

router.put("/client/campaigns/:id/info", authenticateClient, validate(campaignInfoSchema), asyncHandler(async (req, res) => {
  return success(res, await booking.updateInfo(clientId(req), req.params.id, req.body));
}));

router.put("/client/campaigns/:id/creative", authenticateClient, validate(campaignCreativeSchema), asyncHandler(async (req, res) => {
  return success(res, await booking.updateCreative(clientId(req), req.params.id, req.body));
}));

router.put("/client/campaigns/:id/items", authenticateClient, validate(campaignItemsSchema), asyncHandler(async (req, res) => {
  return success(res, await booking.updateItems(clientId(req), req.params.id, req.body.rateCardIds));
}));

/** Per-account caption / hashtags / overlay (null = the campaign's). */
router.put("/client/campaigns/:id/items/:itemId/text", authenticateClient, validate(campaignItemOverridesSchema), asyncHandler(async (req, res) => {
  return success(res, await booking.updateItemOverrides(clientId(req), req.params.id, req.params.itemId, req.body));
}));

/** A creator declined this post: change its caption / hashtags and send it back to the creator. */
router.post("/client/campaigns/:id/items/:itemId/resend", authenticateClient, validate(campaignItemResendSchema), asyncHandler(async (req, res) => {
  return success(res, await resendToCreator(clientId(req), req.params.id, req.params.itemId, req.body));
}));

/** Signed preview URLs of the files ONE account will post (its own render when customised). */
router.get("/client/campaigns/:id/items/:itemId/preview-urls", authenticateClient, asyncHandler(async (req, res) => {
  const owned = await prisma.campaignBooking.count({ where: { id: req.params.id, clientId: clientId(req) } });
  if (!owned) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  const files = (await booking.resolveItemFiles(req.params.id)).get(req.params.itemId);
  if (!files) throw new AppError(404, "NOT_FOUND", "Account not found on this campaign");
  return success(
    res,
    files.map((f) => ({
      mediaId: f.mediaId,
      kind: f.kind,
      role: f.role,
      status: f.status,
      url: f.status === "done" ? signedMediaPath(f.mediaId, f.renderId ? `v-${f.renderId}` : "preview") : null,
    })),
  );
}));

router.post("/client/campaigns/:id/cancel", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await booking.cancelBooking(clientId(req), req.params.id));
}));

router.post("/client/campaigns/:id/checkout", authenticateClient, asyncHandler(async (req, res) => {
  // The total the client was shown, if the portal sends it (compared, never used as a price).
  const expected = req.body?.expectedTotalPaise;
  return success(res, await payment.checkout(clientId(req), req.params.id, Number.isInteger(expected) && expected >= 0 ? expected : undefined));
}));

router.post("/client/campaigns/:id/payment/verify", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await payment.verifyCheckout(clientId(req), req.params.id, req.body ?? {}));
}));

router.post("/client/campaigns/:id/submit-changes", authenticateClient, asyncHandler(async (req, res) => {
  return success(res, await booking.submitChanges(clientId(req), req.params.id));
}));

router.get("/client/campaigns/:id/results", authenticateClient, asyncHandler(async (req, res) => {
  const r = await getResults(clientId(req), req.params.id);
  if (!r) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  return success(res, r);
}));

// ── Signed media (no Authorization header: the URL itself carries a short-lived signature) ──

router.get("/campaign-media/:id/:variant", asyncHandler(async (req: Request, res: Response) => {
  const { id, variant } = req.params;
  if (!verifyMediaSignature(id, variant, req.query.exp as string | undefined, req.query.sig as string | undefined)) {
    throw new AppError(403, "FORBIDDEN", "This link has expired. Reload the page.");
  }
  const m = await prisma.campaignMedia.findFirst({ where: { id, purgedAt: null, uploadStatus: "complete" } });
  if (!m) throw new AppError(404, "NOT_FOUND", "File not found");
  let file: string;
  const renderId = renderIdOfVariant(variant);
  if (renderId) {
    // A per-account render: it must belong to THIS file and be finished.
    const r = await prisma.campaignMediaRender.findFirst({ where: { id: renderId, mediaId: m.id, status: "done" }, select: { renderKey: true } });
    if (!r?.renderKey) throw new AppError(404, "NOT_FOUND", "File not found");
    file = renderPath({ renderKey: r.renderKey, kind: m.kind })!;
  } else {
    file = variant === "original" ? media.origPath(m) : media.previewFile(m);
  }
  if (!fs.existsSync(file)) throw new AppError(404, "NOT_FOUND", "File not found");
  res.set("Cache-Control", "private, max-age=600");
  res.set("X-Content-Type-Options", "nosniff");
  if (variant === "original") res.attachment(m.originalName);
  else if (req.query.download === "1") {
    // The portal and the API are different origins, so an <a download> is ignored by the browser:
    // staff ask for a real attachment. The query flag is not part of the signature on purpose
    // (it only changes the disposition, never which file is served).
    const base = m.originalName.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_").slice(0, 80) || "post";
    res.attachment(`${base}${renderIdOfVariant(variant) ? "-account" : "-post"}.${m.kind === "video" ? "mp4" : "jpg"}`);
  }
  // sendFile handles Range requests, so videos can seek without downloading everything.
  res.sendFile(file, { dotfiles: "deny" });
}));

export default router;
