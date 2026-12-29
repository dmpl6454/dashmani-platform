import express, { Router, Request, Response } from "express";
import { AppError } from "../middleware/error-handler";
import { handleWhatsappWebhook, verifyWebhookChallenge } from "../services/creator/creator-whatsapp.service";
import { whatsappConfig } from "../services/creator/creator-whatsapp-config";

// WhatsApp Cloud API webhook (creator booking requests). ⚠️ Mounted in app.ts BEFORE the global
// JSON parser: Meta's signature is an HMAC of the exact raw bytes.
//
// GET  = the one-time verification when the URL is saved in the Meta dashboard (echo the challenge).
// POST = messages and delivery receipts. 200 means "received" — Meta retries anything else for
// days, so a processing error on one message is logged inside the handler and still answered 200;
// only a bad signature (400) or the feature being off (503) is refused.

const router = Router();

router.get("/", (req: Request, res: Response) => {
  try {
    const challenge = verifyWebhookChallenge(req.query["hub.mode"], req.query["hub.verify_token"], req.query["hub.challenge"]);
    return res.status(200).type("text/plain").send(challenge);
  } catch {
    return res.status(403).json({ success: false, error: { code: "FORBIDDEN", message: "Verification failed" } });
  }
});

// Meta batches up to 3 MB of updates in one delivery (statuses of the employee posting alerts
// share this number); a delivery over the limit was answered 500 and retried for days.
const rawBody = express.raw({ type: () => true, limit: "4mb" });

// Meta signs every delivery. One without a well-formed signature is refused before its body is
// read, so nobody can make the API hold megabytes for an unsigned request (this path skips the
// rate limiter). A wrong but well-formed signature is refused by the handler, which says so in
// the log (a wrong WHATSAPP_APP_SECRET looks exactly like that).
function signedBody(req: Request, res: Response, next: (err?: unknown) => void) {
  if (whatsappConfig.enabled() && !/^sha256=[0-9a-f]{64}$/i.test(req.header("x-hub-signature-256") ?? "")) {
    // Its own code: a missing header is not a wrong secret (BAD_SIGNATURE, from the handler).
    return res.status(400).json({ success: false, error: { code: "MISSING_SIGNATURE", message: "No well-formed X-Hub-Signature-256 header" } });
  }
  rawBody(req, res, (err?: unknown) => {
    if (!err) return next();
    const tooLarge = (err as { type?: string }).type === "entity.too.large";
    return res.status(tooLarge ? 413 : 400).json({ success: false, error: { code: tooLarge ? "TOO_LARGE" : "BAD_BODY", message: "The body could not be read" } });
  });
}

router.post("/", signedBody, async (req: Request, res: Response) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await handleWhatsappWebhook(raw, req.header("x-hub-signature-256") ?? undefined);
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof AppError) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
    console.error("[whatsapp-webhook] failed:", err instanceof Error ? err.message : err);
    return res.status(200).json({ success: true, data: { handled: 0 } });
  }
});

export default router;
