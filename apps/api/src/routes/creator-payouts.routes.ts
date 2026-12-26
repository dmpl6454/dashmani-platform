import { Router, Request, Response, NextFunction } from "express";
import { payoutAccountSchema, recordPayoutSchema, voidPayoutSchema } from "@dashmani/shared/src/validators/marketplace";
import { authenticate } from "../middleware/auth";
import { requireInternalUser } from "../middleware/require-internal-user";
import { requireAdminRole } from "../middleware/require-admin-role";
import { requireCreatorsEnabled, authenticateCreator, creatorOf } from "../middleware/creator-auth";
import { AppError } from "../middleware/error-handler";
import { validate } from "../middleware/validate";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { sendDownload } from "./sales-route-kit";
import * as payouts from "../services/creator/creator-payouts.service";
import * as account from "../services/creator/creator-payout-account.service";

// Creator marketplace — earnings and payouts (F2, 2026-12-14): the creator's Earnings page and
// "where we pay you" details, and the admin payout desk (record a payment against live posts,
// void a mistaken record, history and the accountants' CSV).
// ⚠️ Gates are per route (no router.use: this router is mounted without a path prefix).
//  • Creator routes: signed in only — NOT requireActiveCreator. A suspended creator is still owed
//    money, so they keep reading Earnings and may keep (and change) their payout details.
//  • Admin routes show full bank / UPI and tax numbers and record money, so on top of the JWT gate
//    the user is re-checked in the DATABASE (active, not deleted, Admin / Super Admin), and every
//    answer — errors included — is `Cache-Control: no-store`.
//  • Declared before any `/admin/creator-payouts/:id…` route: `.csv` and `/due`.
const router = Router();

/** No cache anywhere for payout data (set first, so 401 / 403 answers carry it too). */
function noStore(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

const activeAdminInDb = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const id = req.user?.userId;
  if (!id || !(await payouts.isActivePayoutAdmin(id))) throw new AppError(403, "FORBIDDEN", "Admin role required");
  next();
});

const signedIn = [noStore, requireCreatorsEnabled, authenticateCreator];
const gate = [noStore, authenticate, requireInternalUser, requireAdminRole, activeAdminInDb];
const staffOf = (req: Request) => ({ id: req.user!.userId, ip: req.ip ?? null });

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (s: string) => YMD_RE.test(s) && new Date(`${s}T00:00:00.000Z`).toISOString().slice(0, 10) === s;

/** ?creatorId=&from=&to= (days inclusive, YYYY-MM-DD) for the history and the CSV. */
function filterOf(req: Request): payouts.PayoutFilter {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const creatorId = str(req.query.creatorId);
  const from = str(req.query.from);
  const to = str(req.query.to);
  const details: Array<{ field: string; message: string }> = [];
  if (creatorId && creatorId.length > 36) details.push({ field: "creatorId", message: "Unknown creator" });
  if (from && !isRealDay(from)) details.push({ field: "from", message: "Pick a real day (YYYY-MM-DD)" });
  if (to && !isRealDay(to)) details.push({ field: "to", message: "Pick a real day (YYYY-MM-DD)" });
  if (!details.length && from && to && from > to) details.push({ field: "to", message: "The end day is before the start day" });
  if (details.length) throw new AppError(400, "VALIDATION_ERROR", "Invalid request data", details);
  return { creatorId, from, to };
}

// ── Creator: Earnings and "where we pay you" ───────────────────────────────────────────────────

router.get(
  "/creator/earnings",
  ...signedIn,
  asyncHandler(async (req: Request, res: Response) => success(res, await payouts.getEarnings(creatorOf(req).id))),
);

/** `{ kind, hint, updatedAt }` or null — never the full UPI id or account number. */
router.get(
  "/creator/me/payout-account",
  ...signedIn,
  asyncHandler(async (req: Request, res: Response) => success(res, await account.getPayoutAccountView(creatorOf(req).id))),
);

router.put(
  "/creator/me/payout-account",
  ...signedIn,
  validate(payoutAccountSchema),
  asyncHandler(async (req: Request, res: Response) => success(res, await account.setPayoutAccount(creatorOf(req).id, req.body))),
);

router.delete(
  "/creator/me/payout-account",
  ...signedIn,
  asyncHandler(async (req: Request, res: Response) => success(res, await account.removePayoutAccount(creatorOf(req).id))),
);

// ── Admin: the payout desk ─────────────────────────────────────────────────────────────────────

/** For the accountants: every recorded and voided payment in the filter, from the frozen columns. */
router.get(
  "/admin/creator-payouts.csv",
  ...gate,
  asyncHandler(async (req: Request, res: Response) => {
    const { body, filename } = await payouts.payoutsCsv(filterOf(req), staffOf(req));
    return sendDownload(res, body, { contentType: "text/csv; charset=utf-8", filename });
  }),
);

router.get(
  "/admin/creator-payouts/due",
  ...gate,
  asyncHandler(async (_req: Request, res: Response) => success(res, await payouts.listDueCreators())),
);

/** One creator's desk: decrypted payout + tax details (audit-logged), payable posts, posts that need a decision. */
router.get(
  "/admin/creator-payouts/due/:creatorId",
  ...gate,
  asyncHandler(async (req: Request, res: Response) => success(res, await payouts.getPayoutDesk(req.params.creatorId, staffOf(req)))),
);

router.get(
  "/admin/creator-payouts",
  ...gate,
  asyncHandler(async (req: Request, res: Response) => success(res, await payouts.listPayoutHistory(filterOf(req)))),
);

router.post(
  "/admin/creator-payouts",
  ...gate,
  validate(recordPayoutSchema),
  asyncHandler(async (req: Request, res: Response) => success(res, await payouts.recordPayout(req.body, staffOf(req)), undefined, 201)),
);

router.post(
  "/admin/creator-payouts/:id/void",
  ...gate,
  validate(voidPayoutSchema),
  asyncHandler(async (req: Request, res: Response) => success(res, await payouts.voidPayout(req.params.id, req.body.reason, staffOf(req)))),
);

export default router;
