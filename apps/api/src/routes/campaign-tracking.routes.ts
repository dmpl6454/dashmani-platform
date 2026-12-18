import { Router, Request } from "express";
import { z } from "zod";
import { accountCouponSchema, campaignTrackingSchema } from "@dashmani/shared/src/validators/marketplace";
import { authenticateClient } from "../middleware/client-auth";
import { authenticate } from "../middleware/auth";
import { requireInternalUser } from "../middleware/require-internal-user";
import { requireAdminRole } from "../middleware/require-admin-role";
import { validate } from "../middleware/validate";
import { asyncHandler } from "../utils/async-handler";
import { success } from "../utils/response";
import { getClientBooking } from "../services/campaign/booking.service";
import { getBookingForStaff } from "../services/campaign/review.service";
import { setAccountCoupon, setAdminTracking, setTracking } from "../services/campaign/tracking.service";

// Creator marketplace — tracked links (F3): the brand's landing link and coupon codes.
//  • The client sets them while the campaign can still be edited (before approval); after that
//    409 TRACKING_LOCKED ("write to us to change them"). Every query is scoped to the signed-in
//    client: another client's campaign is a 404.
//  • An admin can change them at any time (a dead landing page after approval); clearing the
//    link of an approved campaign needs disableLinks: true (409 LINKS_LIVE otherwise).
// Each answer is the campaign as that portal shows it, so the screen can refresh from it.

const router = Router();
const clientId = (req: Request) => (req as any).client.id as string;
const staffGate = [authenticate, requireInternalUser, requireAdminRole];

const adminTrackingSchema = campaignTrackingSchema.extend({
  /** Left out = keep the campaign's code as it is. */
  couponCode: campaignTrackingSchema.shape.couponCode.optional(),
  /** Needed to clear the landing link of an approved campaign: every tracked link stops working. */
  disableLinks: z.boolean().optional(),
});

router.put("/client/campaigns/:id/tracking", authenticateClient, validate(campaignTrackingSchema), asyncHandler(async (req, res) => {
  await setTracking(clientId(req), req.params.id, req.body);
  res.set("Cache-Control", "no-store");
  return success(res, await getClientBooking(clientId(req), req.params.id));
}));

router.put("/client/campaigns/:id/tracking/coupon", authenticateClient, validate(accountCouponSchema), asyncHandler(async (req, res) => {
  await setAccountCoupon(clientId(req), req.params.id, req.body);
  res.set("Cache-Control", "no-store");
  return success(res, await getClientBooking(clientId(req), req.params.id));
}));

router.put("/admin/campaigns/:id/tracking", ...staffGate, validate(adminTrackingSchema), asyncHandler(async (req, res) => {
  await setAdminTracking(req.user!.userId, req.params.id, req.body);
  return success(res, await getBookingForStaff(req.params.id));
}));

export default router;
