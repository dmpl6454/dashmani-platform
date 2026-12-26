import { Router, Request } from "express";
import { campaignPlanSchema } from "@dashmani/shared/src/validators/marketplace";
import { authenticateClient } from "../middleware/client-auth";
import { validate } from "../middleware/validate";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { planCampaignBudget } from "../services/campaign/plan.service";

// Creator marketplace — budget planner (F4): POST /client/campaigns/:id/plan.
//  • The brand types a budget (incl. GST by default) and we suggest the accounts with the most
//    expected views that fit it, keeping the accounts they already picked.
//  • Read-only: it never changes the booking. The client applies `rateCardIds` with the existing
//    PUT /client/campaigns/:id/items, which prices every account from the rate card again.
//  • Scoped to the signed-in client: another client's campaign is a 404.

const router = Router();
const clientId = (req: Request) => (req as any).client.id as string;

router.post("/client/campaigns/:id/plan", authenticateClient, validate(campaignPlanSchema), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  return success(res, await planCampaignBudget(clientId(req), req.params.id, req.body));
}));

export default router;
