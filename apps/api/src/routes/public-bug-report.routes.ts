import { Router, Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import { bugReportSchema, type BugReportInput } from "@dashmani/shared/src/support/bug-report";
import { validate } from "../middleware/validate";
import { success, error } from "../utils/response";
import { submitBugReport } from "../services/site-bug-report.service";

const router = Router();

// Keyed on (edge ip, email) like the enquiry form: one reporter can't flood the inbox.
const bugLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "";
    return `bug:${req.ip ?? "unknown"}:${email}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: "RATE_LIMIT", message: "Too many reports, please try again later" } },
});

// POST /public/bug-reports — from digitalsukoon.com/report-bug (no auth)
router.post("/public/bug-reports", bugLimiter, validate(bugReportSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = req.body as BugReportInput;
    if (input.website) return success(res, { received: true }, undefined, 201); // honeypot
    if (!(await submitBugReport(input))) {
      return error(res, "REPORT_NOT_SENT", "We couldn't send your report right now. Please email hello@digitalsukoon.com or message us on WhatsApp.", 503);
    }
    return success(res, { received: true }, undefined, 201);
  } catch (err) {
    next(err);
  }
});

export default router;
