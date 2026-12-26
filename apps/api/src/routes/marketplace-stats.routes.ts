import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  marketplaceSettingsSchema,
  staffTargetTagsSchema,
  targetTagsSchema,
  TARGET_TYPES,
} from "@dashmani/shared/src/validators/marketplace";
import { authenticate } from "../middleware/auth";
import { requireInternalUser } from "../middleware/require-internal-user";
import { requireAdminRole } from "../middleware/require-admin-role";
import { requireCreatorsEnabled, authenticateCreator, requireActiveCreator, creatorOf } from "../middleware/creator-auth";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/error-handler";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { getMarketplaceSettings, saveMarketplaceSettings } from "../services/campaign/marketplace-settings.service";
import { setTargetLanguages, setTargetTags, targetInfo, type TargetType } from "../services/campaign/target-stats.service";
import { setTargetCategory, targetCategoryOf, targetHasCards } from "../services/campaign/rate-card.service";
import { assertOwnPricedPage, getOwnPriceRow } from "../services/creator/creator-pricing.service";

// Creator marketplace — views-based numbers (F1, DESIGN-CHANGES C0/C3/C4).
//  • Staff (Admin/Super Admin, internal users only): the standard rate per 1,000 views and the
//    payout days (marketplace settings), a page's languages and STAFF category, and languages on
//    many accounts at once (the rate-card grid).
//  • Creators: languages and a category SUGGESTION on their own pages (Prices screen).
// ⚠️ Gates are per route — no router.use: this router is mounted without a path, so a router-level
// middleware would run for every request that reaches it.

const router = Router();
const staffGate = [authenticate, requireInternalUser, requireAdminRole];
const staffId = (req: Request) => req.user!.userId;

// ── Marketplace settings ────────────────────────────────────────────────────────────────────

router.get(
  "/admin/marketplace/settings",
  ...staffGate,
  asyncHandler(async (_req: Request, res: Response) => success(res, await getMarketplaceSettings())),
);

router.put(
  "/admin/marketplace/settings",
  ...staffGate,
  validate(marketplaceSettingsSchema),
  asyncHandler(async (req: Request, res: Response) => success(res, await saveMarketplaceSettings(req.body, staffId(req)))),
);

// ── Page tags: staff ────────────────────────────────────────────────────────────────────────

/**
 * One page or account (network or creator): its languages (on its profile) and, when `category`
 * is sent, the STAFF category brands see — stored on the page's rate cards. Clearing (null / "")
 * is always allowed; setting a category needs at least one rate card (409 NO_RATE_CARD).
 */
router.put(
  "/admin/campaign-targets/tags",
  ...staffGate,
  validate(staffTargetTagsSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof staffTargetTagsSchema>;
    const targetType = body.targetType as TargetType;
    const { targetId, languages, category } = body;
    await targetInfo(targetType, targetId); // 404 before anything is written
    if (category && !(await targetHasCards(targetType, targetId))) {
      throw new AppError(409, "NO_RATE_CARD", "Add a price for this account first — its category is saved with its prices.");
    }
    const view = await setTargetTags(targetType, targetId, { languages }, `staff:${staffId(req)}`);
    if (category !== undefined) await setTargetCategory(targetType, targetId, category);
    return success(res, {
      targetType,
      targetId,
      platform: view.platform,
      languages: view.languages,
      staffCategory: await targetCategoryOf(targetType, targetId),
      profileCategory: view.category,
      tagsUpdatedAt: view.tagsUpdatedAt,
    });
  }),
);

const bulkLanguagesSchema = z.object({
  targets: z
    .array(z.object({ targetType: z.enum(TARGET_TYPES), targetId: z.string().trim().min(1).max(36) }))
    .min(1, "Pick at least one account")
    .max(500, "At most 500 accounts at once"),
  languages: targetTagsSchema.shape.languages,
});

/** The rate-card grid's "Set languages": the same languages on every ticked account. */
router.put(
  "/admin/campaign-targets/languages",
  ...staffGate,
  validate(bulkLanguagesSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof bulkLanguagesSchema>;
    const targets = body.targets.map((t) => ({ targetType: t.targetType as TargetType, targetId: t.targetId }));
    return success(res, await setTargetLanguages(targets, body.languages, staffId(req)));
  }),
);

// ── Page tags: creators ─────────────────────────────────────────────────────────────────────

/**
 * A creator's own page: languages and their category suggestion (staff see "Creator suggests: …";
 * brands see the staff category). Answers the page's row of GET /creator/prices.
 */
router.put(
  "/creator/pages/:assetId/tags",
  requireCreatorsEnabled,
  authenticateCreator,
  requireActiveCreator,
  validate(targetTagsSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const creatorId = creatorOf(req).id;
    const assetId = req.params.assetId;
    await assertOwnPricedPage(creatorId, assetId); // 404 for another creator's or a disconnected page
    const body = req.body as z.infer<typeof targetTagsSchema>;
    await setTargetTags("creator_asset", assetId, { languages: body.languages, category: body.category }, `creator:${creatorId}`);
    return success(res, await getOwnPriceRow(creatorId, assetId));
  }),
);

export default router;
