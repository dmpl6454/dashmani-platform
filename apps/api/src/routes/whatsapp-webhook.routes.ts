import express, { Router, Request, Response } from "express";
import { AppError } from "../middleware/error-handler";
import { handleWhatsappWebhook, verifyWebhookChallenge } from "../services/creator/creator-whatsapp.service";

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

router.post("/", express.raw({ type: () => true, limit: "1mb" }), async (req: Request, res: Response) => {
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
