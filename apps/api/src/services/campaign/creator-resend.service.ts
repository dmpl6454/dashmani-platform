import { prisma } from "@dashmani/db";
import { CREATOR_RESEND_MAX, type CampaignItemResendInput } from "@dashmani/shared/src/validators/campaign";
import { AppError } from "../../middleware/error-handler";
import { getClientBooking, logBookingEvent } from "./booking.service";
import { notifyStaffBell } from "./staff-bell";
import { notifyCreatorsOfOffers, offerCreatorItems, type OfferedItem } from "../creator/creator-offers.service";
import { queueWhatsappOffers } from "../creator/creator-whatsapp.service";

// A creator declined one post of an approved campaign (2026-12-01, owner ask): the client reads
// the creator's reason, changes that account's caption / hashtags, and sends it back to the SAME
// creator, who decides again. Text only — the files, the printed text, the page and the price
// are fixed once the campaign is approved. Staff can still refund the post instead; every step
// is a conditional write on the item's status, so a staff refund and a client resend race cleanly.

/** The booking statuses in which a declined creator post can still go out. */
const RESENDABLE_BOOKING = ["approved", "publishing"];
/** Booking-event prefix; also how the per-item resend count is read back. */
const resendNote = (accountName: string, format: string) => `Client sent ${accountName} (${format}) back to the creator`;

export async function resendToCreator(clientId: string, bookingId: string, itemId: string, input: CampaignItemResendInput) {
  const b = await prisma.campaignBooking.findFirst({
    where: { id: bookingId, clientId },
    select: { id: true, status: true, caption: true, hashtags: true },
  });
  if (!b) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  const item = await prisma.campaignBookingItem.findFirst({
    where: { id: itemId, bookingId },
    select: { id: true, status: true, targetType: true, accountName: true, format: true, captionOverride: true, hashtagsOverride: true },
  });
  if (!item) throw new AppError(404, "NOT_FOUND", "Account not found on this campaign");
  if (item.targetType !== "creator_asset" || item.status !== "creator_declined") {
    throw new AppError(409, "NOT_DECLINED", "Only a post a creator declined can be sent back.");
  }
  if (!RESENDABLE_BOOKING.includes(b.status)) {
    throw new AppError(409, "INVALID_STATE", "This campaign can no longer change. Write to hello@digitalsukoon.com.");
  }
  const note = resendNote(item.accountName, item.format);
  const sentBefore = await prisma.campaignBookingEvent.count({ where: { bookingId, note: { startsWith: note } } });
  if (sentBefore >= CREATOR_RESEND_MAX) {
    throw new AppError(409, "RESEND_LIMIT", `This post has been sent back ${CREATOR_RESEND_MAX} times. Our team will offer it on another page or drop it.`);
  }

  // The text the creator will see; "same as the campaign" is stored as null, like the Text-per-account editor.
  const sameAsCampaign = input.caption == null;
  const caption = sameAsCampaign ? null : input.caption;
  const hashtags = sameAsCampaign ? [] : input.hashtags ?? [];

  let offered: OfferedItem[] = [];
  let toStaff: Array<{ accountName: string; reason: string }> = [];
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM campaign_bookings WHERE id = ${bookingId} FOR UPDATE`;
    const res = await tx.campaignBookingItem.updateMany({
      // Still declined: a staff refund or drop in the meantime wins.
      where: { id: itemId, bookingId, status: "creator_declined" },
      data: { status: "pending", captionOverride: caption, hashtagsOverride: hashtags, lastError: null },
    });
    if (res.count !== 1) throw new AppError(409, "ALREADY_CHANGED", "This post changed while you were looking — refresh.");
    // The same offer path as staff approval: the page's current owner, a fresh answer-by time,
    // or straight to staff (manual_pending + reason) when the page can no longer be booked.
    ({ offered, toStaff } = await offerCreatorItems(tx, bookingId));
  });

  // The creator first (email and WhatsApp), before the History lines: those can be slow or fail.
  if (offered.length) {
    void notifyCreatorsOfOffers(offered);
    void queueWhatsappOffers(offered);
  }
  const changed = caption !== item.captionOverride || hashtags.join(" ") !== item.hashtagsOverride.join(" ");
  await logBookingEvent(bookingId, { type: "client", id: clientId }, `${note}${changed ? " with a new caption" : " unchanged"}`);
  for (const t of toStaff) await logBookingEvent(bookingId, { type: "system" }, `Creator page unavailable — ${t.accountName}: ${t.reason}`);
  if (offered.length) {
    void notifyStaffBell(bookingId, "A client sent a declined post back to the creator", `${item.accountName}: no refund needed unless the creator declines again.`);
  } else if (toStaff.length) {
    void notifyStaffBell(bookingId, "A creator page couldn't be offered", `${toStaff.map((t) => `${t.accountName}: ${t.reason}`).join("; ")}. Post it another way, or refund it.`);
  }
  return getClientBooking(clientId, bookingId);
}
