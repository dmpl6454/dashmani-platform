import { Router, Request, Response } from "express";
import { LINK_BUSY_PAGE, LINK_NOT_FOUND_PAGE, resolveVisit } from "../services/campaign/tracking.service";

// Creator marketplace — tracked links (F3): the public redirect behind go.digitalsukoon.com.
// nginx maps go.digitalsukoon.com/<code> → /v1/go/<code> and sets req.ip from Cloudflare's ranges.
//
// ⚠️ Public and unauthenticated, mounted FIRST in routes/index.ts, skipped by the global limiter
// (app.ts): one post can send thousands of people here in minutes, and they must never be shown
// a 429. The service limits per visitor (300/min) and serves the last good answer instead of an
// error when over it or when the database is slow. The destination is ONLY the stored landing link
// of an approved campaign — nothing in the request (query string, headers) can change it.
// No router.use here: this router sees every request of the API.

const router = Router();

function sendPage(res: Response, status: number, html: string) {
  res.status(status).set("Content-Type", "text/html; charset=utf-8").send(html);
}

async function handle(req: Request, res: Response) {
  res.set({
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    // The brand's page may read where its visitors came from (the referrer is go.digitalsukoon.com).
    "Referrer-Policy": "no-referrer-when-downgrade",
  });
  try {
    const code = String(req.params.code ?? "").trim().toLowerCase();
    const visit = await resolveVisit(code, { ip: req.ip ?? "", userAgent: req.get("user-agent"), method: req.method });
    if (visit.kind === "redirect") return res.redirect(302, visit.url);
    if (visit.kind === "busy") {
      res.set("Retry-After", "60");
      return sendPage(res, 503, LINK_BUSY_PAGE);
    }
    return sendPage(res, 404, LINK_NOT_FOUND_PAGE);
  } catch (err) {
    console.warn(`[tracked-links] redirect failed: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
    if (!res.headersSent) {
      res.set("Retry-After", "60");
      sendPage(res, 503, LINK_BUSY_PAGE);
    }
  }
}

// HEAD requests reach this handler too (Express answers them with the GET route); the service
// redirects them without counting a click.
router.get("/go/:code", (req, res) => {
  void handle(req, res);
});

export default router;
