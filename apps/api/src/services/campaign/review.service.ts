import { itemGstPaise, snapshotPricing } from "./gst";
import { prisma } from "@dashmani/db";
import { isPlatformPostUrl, platformPostLinkError, SETTLED_ITEM_STATUSES, todayIST, type CampaignPlatform } from "@dashmani/shared";
import { notifyAdminByEmail } from "../email.service";
import { AppError } from "../../middleware/error-handler";
import { transitionBooking, settleBooking, logBookingEvent, itemText } from "./booking.service";
import { refundBookingInFull, refundPaymentRow, capturedPaymentFor } from "./payment.service";
import { sendDeliveryEmail, sendItemLiveEmail, sendStatusEmail } from "./delivery.service";
import { campaignConfig } from "./config";
import { notifyStaffBell } from "./staff-bell";
import { checkEligibility, dueAtFor, planPublishing } from "./publish.service";
import { queueWhatsappOffers } from "../creator/creator-whatsapp.service";
import { CREATOR_ENGAGED_STATUSES, notifyCreatorsOfOffers, notifyCreatorsWithdrawn, offerCreatorItems, type OfferedItem } from "../creator/creator-offers.service";
import { bookingTrackingView, ensureLinksInTx, invalidateLinkCache, itemLinkView, loadTrackingContext, trackingTextFor, turnedOffLink, withLazyLinks } from "./tracking.service";
import { assertPostLinkFree, samePost } from "./post-link";
import { loadItemStats, restartItemStats, statsViewOf } from "./item-stats.service";

// Staff side: the review queue, booking detail, approve / reject / request changes, and the
// per-item actions (mark posted with its link, mark failed, refund one item).

const staff = (id: string) => ({ type: "staff" as const, id });
const SYSTEM = { type: "system" as const };

/**
 * Owner decision (2026-12-01): a booking whose posts are ALL on creator pages skips our staff
 * review — the creator who owns each page reviews it (WhatsApp, email, portal) and nothing is
 * posted without their Approve. A booking with any of our own network pages still waits for
 * staff. Called right after the booking reaches paid_pending_review (offline submit or the
 * payment webhook). Returns true when it approved. Never throws.
 */
export async function autoApproveCreatorOnly(bookingId: string): Promise<boolean> {
  try {
    const items = await prisma.campaignBookingItem.findMany({ where: { bookingId }, select: { targetType: true } });
    if (items.length === 0 || items.some((i) => i.targetType !== "creator_asset")) return false;
    await approve(bookingId, null);
    await logBookingEvent(bookingId, SYSTEM, "Creator pages only — sent straight to the creators for their approval (no staff review)");
    return true;
  } catch (e) {
    console.error(`[campaign] auto-approve of ${bookingId} failed — it stays in the staff queue:`, e instanceof Error ? e.message : e);
    return false;
  }
}
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

const QUEUE_ORDER = ["paid_pending_review", "approved", "publishing", "changes_requested", "partially_published", "awaiting_payment", "completed", "rejected", "refunded"];

export async function listQueue(filter: { status?: string } = {}) {
  const where = filter.status ? { status: filter.status } : { status: { notIn: ["draft", "cancelled", "expired"] } };
  const rows = await prisma.campaignBooking.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: 300,
    select: {
      id: true,
      name: true,
      brand: true,
      status: true,
      format: true,
      campaignType: true,
      audioIntegration: true,
      totalPaise: true,
      launchFrom: true,
      launchTo: true,
      postTiming: true,
      postAt: true,
      paidAt: true,
      submittedAt: true,
      updatedAt: true,
      client: { select: { companyName: true } },
      items: { select: { status: true, targetType: true, creatorRespondBy: true } },
    },
  });
  const today = todayIST();
  return rows
    .map((r) => ({
      id: r.id,
      name: r.name,
      brand: r.brand,
      client: r.client.companyName,
      status: r.status,
      format: r.format,
      campaignType: r.campaignType,
      audioIntegration: r.audioIntegration,
      totalPaise: r.totalPaise,
      launchFrom: ymd(r.launchFrom),
      launchTo: ymd(r.launchTo),
      postTiming: r.postTiming ?? "window",
      postAt: r.postAt,
      paidAt: r.paidAt,
      updatedAt: r.updatedAt,
      itemCount: r.items.length,
      liveCount: r.items.filter((i) => i.status === "posted_manual" || i.status === "published").length,
      // The last posting day is over and some posts are still open.
      overdue: isWindowPassed(r.status, ymd(r.launchTo), r.items, today),
      // When the client sent it for review: the review clock ("usually within one working day").
      submittedAt: r.submittedAt,
      ...queueCounts(r.items),
    }))
    .sort((a, b) => {
      const d = QUEUE_ORDER.indexOf(a.status) - QUEUE_ORDER.indexOf(b.status);
      if (d !== 0) return d;
      // Reviews: the one waiting longest first. Everything else: most recently touched first.
      if (a.status === "paid_pending_review") return +(a.submittedAt ?? a.updatedAt) - +(b.submittedAt ?? b.updatedAt);
      return +b.updatedAt - +a.updatedAt;
    });
}

const SETTLED = SETTLED_ITEM_STATUSES as readonly string[];

/**
 * Per-booking work split (G50): what staff must post, what sits with a creator, and what a
 * creator turned down. A creator page is the creator's to post once accepted, so it is never
 * counted as "to post" for staff.
 */
export function queueCounts(items: Array<{ status: string; targetType?: string | null; creatorRespondBy?: Date | null }>) {
  const creator = (i: { targetType?: string | null }) => i.targetType === "creator_asset";
  const open = ["manual_pending", "queued"];
  const deadlines = items
    .filter((i) => creator(i) && i.status === "awaiting_creator" && i.creatorRespondBy)
    .map((i) => +i.creatorRespondBy!);
  return {
    toPostCount: items.filter((i) => !creator(i) && open.includes(i.status)).length,
    waitingOnCreatorCount: items.filter((i) => creator(i) && (i.status === "awaiting_creator" || open.includes(i.status))).length,
    creatorDeclinedCount: items.filter((i) => i.status === "creator_declined").length,
    nextCreatorDeadline: deadlines.length ? new Date(Math.min(...deadlines)) : null,
  };
}

/** Approved or going live, the last posting day (an IST day key) is before today, and a post is still open. */
export function isWindowPassed(status: string, launchTo: string | null, items: Array<{ status: string }>, today = todayIST()): boolean {
  return ["approved", "publishing"].includes(status) && !!launchTo && launchTo < today && items.some((i) => !SETTLED.includes(i.status));
}

const WINDOW_TAG = "[window-passed]";

/**
 * Once per booking: staff are emailed when an approved campaign's posting window has closed with
 * posts still open (a creator who never posted, a hand-post nobody made). The record is a booking
 * event carrying WINDOW_TAG, written before the email. ≤50 per run. Never throws per booking.
 */
export async function alertPassedWindows(today = todayIST()): Promise<number> {
  const rows = await prisma.campaignBooking.findMany({
    where: { status: { in: ["approved", "publishing"] }, launchTo: { lt: new Date(`${today}T00:00:00Z`) } },
    select: { id: true, name: true, brand: true, launchTo: true, status: true, client: { select: { companyName: true } }, items: { select: { status: true, accountName: true } } },
    orderBy: { launchTo: "asc" },
    take: 200,
  });
  let sent = 0;
  for (const b of rows) {
    if (sent >= 50) break;
    if (!isWindowPassed(b.status, ymd(b.launchTo), b.items, today)) continue;
    const done = await prisma.campaignBookingEvent.findFirst({ where: { bookingId: b.id, note: { contains: WINDOW_TAG } }, select: { id: true } });
    if (done) continue;
    const open = b.items.filter((i) => !SETTLED.includes(i.status));
    try {
      await logBookingEvent(b.id, { type: "system" }, `Posting window closed on ${ymd(b.launchTo)} with ${open.length} post${open.length === 1 ? "" : "s"} still open ${WINDOW_TAG}`);
      await notifyStaffBell(b.id, `Posting window passed: ${b.name}`, `The last posting day was ${ymd(b.launchTo)} and ${open.length} post${open.length === 1 ? " is" : "s are"} still open: ${open.map((i) => i.accountName).join(", ")}.`);
      await notifyAdminByEmail(
        `Posting window passed: ${b.name}`,
        [
          { label: "Client", value: b.client.companyName },
          { label: "Brand", value: b.brand },
          { label: "Last posting day", value: ymd(b.launchTo) ?? "" },
          { label: "Still open", value: open.map((i) => `${i.accountName} (${i.status.replace(/_/g, " ")})`).join(", ") },
        ],
        `/campaigns/${b.id}`,
      );
      sent++;
    } catch (e) {
      console.warn(`[campaign] window-passed alert failed for ${b.id}:`, e instanceof Error ? e.message : e);
    }
  }
  return sent;
}

export async function getBookingForStaff(id: string) {
  const b = await prisma.campaignBooking.findUnique({
    where: { id },
    include: {
      client: { select: { id: true, companyName: true, contactName: true, email: true, phone: true } },
      media: { where: { purgedAt: null }, orderBy: { position: "asc" } },
      items: { orderBy: [{ createdAt: "asc" }, { accountName: "asc" }, { id: "asc" }] },
      payments: { orderBy: { createdAt: "asc" } },
      events: { orderBy: { createdAt: "desc" }, take: 100 },
    },
  });
  if (!b) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  const ctx = await withLazyLinks(await loadTrackingContext([b.id]), [b]);
  const stats = await loadItemStats(b.items.map((i) => i.id));
  return {
    ...b,
    items: b.items.map((i) => {
      const s = stats.get(i.id);
      // A failed post may still be posted by hand: its link and text are shown as they will be then.
      const asPosted = i.status === "failed" ? { ...i, status: "posted_manual" } : i;
      return {
        ...i,
        // This account's tracked link, its clicks and code (null until it can be used).
        link: itemLinkView(ctx, b, asPosted),
        // The post-results job's numbers for this post (staff also see why it couldn't measure).
        stats: s
          ? {
              views: s.views,
              likes: s.likes,
              comments: s.comments,
              measuredAt: s.fetchedAt,
              final: statsViewOf(s)?.final ?? false,
              source: s.source,
              error: s.error,
              nextFetchAt: s.nextFetchAt,
            }
          : null,
        // What to post on this account: its caption with the tracking line ("Use code X" and, where
        // a link can be tapped, the tracked link — a placeholder until the link can be used).
        postText: itemText(b, i, trackingTextFor(ctx, b, asPosted, { placeholder: true })),
      };
    }),
    tracking: bookingTrackingView(ctx, b, b.items),
    // Staff only: the link that was turned off (and when), so it can be turned back on.
    linksTurnedOff: await turnedOffLink(b.id),
    autoPublish: { enabled: campaignConfig.anyPublishEnabled(), dueAt: dueAtFor(b) },
    launchFrom: ymd(b.launchFrom),
    launchTo: ymd(b.launchTo),
    media: b.media.map((m) => ({
      id: m.id,
      position: m.position,
      kind: m.kind,
      role: m.role,
      originalName: m.originalName,
      mime: m.mime,
      bytes: Number(m.bytes),
      durationMs: m.durationMs,
      width: m.width,
      height: m.height,
      uploadStatus: m.uploadStatus,
      renderStatus: m.renderStatus,
      renderError: m.renderError,
    })),
    payments: b.payments.map((p) => ({
      id: p.id,
      razorpayOrderId: p.razorpayOrderId,
      razorpayPaymentId: p.razorpayPaymentId,
      amountPaise: p.amountPaise,
      refundedPaise: p.refundedPaise,
      status: p.status,
      createdAt: p.createdAt,
    })),
  };
}

/**
 * staffId null = approved by the system: a booking on creator pages only goes straight to its
 * creators (autoApproveCreatorOnly) — the creator who owns the page is the reviewer.
 */
export async function approve(id: string, staffId: string | null) {
  const by = staffId ? staff(staffId) : SYSTEM;
  // Phase 2: items the API can publish are queued for the launch day; everything else (and
  // everything while CAMPAIGN_PUBLISH_ENABLED is off) is posted by our team, as in Phase 1.
  const plan = await planPublishing(id);
  let offered: OfferedItem[] = [];
  let creatorToStaff: Array<{ accountName: string; reason: string }> = [];
  await prisma.$transaction(async (tx) => {
    await transitionBooking(id, ["paid_pending_review"], "approved", by, {
      tx,
      data: { approvedAt: new Date(), reviewedById: staffId, reviewNote: null },
    });
    // Tracked links + codes frozen BEFORE the offers and WhatsApp requests go out, so the first
    // thing a creator sees already carries their link. Inside a savepoint: a failure here never
    // stops the approval (readers create missing rows later).
    await ensureLinksInTx(tx, id);
    for (const p of plan) {
      await tx.campaignBookingItem.updateMany({
        where: { id: p.itemId, status: "pending" },
        // A hand-posted item carries its reason on the row itself ("Auto-publishing is switched
        // off", "the API cannot attach a song", …), so staff never have to dig through History.
        data: p.auto
          ? { status: "queued", nextAttemptAt: p.at, attempts: 0, containerId: null, lastError: null }
          : { status: "manual_pending", lastError: p.reason ? p.reason.slice(0, 500) : null },
      });
    }
    // Creator pages: offered to their creator, who accepts or declines before anything is posted.
    ({ offered, toStaff: creatorToStaff } = await offerCreatorItems(tx, id));
    // Anything the plan didn't see (it can't miss any, but never leave an item pending).
    await tx.campaignBookingItem.updateMany({ where: { bookingId: id, status: "pending" }, data: { status: "manual_pending" } });
  });
  invalidateLinkCache();
  for (const p of plan.filter((x) => !x.auto)) {
    await logBookingEvent(id, by, `Post by hand on ${p.accountName}: ${p.reason}`);
  }
  for (const o of offered) await logBookingEvent(id, by, `Offered to the creator: ${o.accountName}`);
  for (const c of creatorToStaff) await logBookingEvent(id, by, `Creator page unavailable — ${c.accountName}: ${c.reason}`);
  if (creatorToStaff.length) {
    void notifyStaffBell(
      id,
      creatorToStaff.length === 1 ? "A creator page couldn't be offered" : `${creatorToStaff.length} creator pages couldn't be offered`,
      `${creatorToStaff.map((c) => `${c.accountName}: ${c.reason}`).join("; ")}. Post it another way, or refund it.`,
    );
  }
  void notifyCreatorsOfOffers(offered);
  // The same offers on WhatsApp for creators who connected it: queued here, sent by the worker.
  void queueWhatsappOffers(offered);
  void sendStatusEmail(id, "approved").catch((e) => console.error("[campaign] approved email failed", e));
  return getBookingForStaff(id);
}

export async function requestChanges(id: string, staffId: string, note: string) {
  await transitionBooking(id, ["paid_pending_review"], "changes_requested", staff(staffId), {
    note,
    data: { reviewNote: note, reviewedById: staffId },
  });
  void sendStatusEmail(id, "changes_requested").catch((e) => console.error("[campaign] changes email failed", e));
  return getBookingForStaff(id);
}

/** Reject and refund in full. The booking moves to `refunded` once Razorpay confirms. */
export async function reject(id: string, staffId: string, note: string) {
  // An approved booking may have a post mid-publish (the worker holds its lease): refunding it
  // under the worker's feet would record as refunded a post Meta publishes seconds later.
  const publishing = await prisma.campaignBookingItem.count({ where: { bookingId: id, status: "queued", lockedUntil: { gt: new Date() } } });
  if (publishing > 0) throw new AppError(409, "PUBLISHING_NOW", "A post is being published right now — try again in a minute.");
  // Creators already asked to post (as the items were before the reject) are told once it commits.
  const engaged = await prisma.campaignBookingItem.findMany({
    where: { bookingId: id, creatorId: { not: null }, status: { in: CREATOR_ENGAGED_STATUSES } },
    select: { id: true, creatorId: true, status: true, accountName: true },
  });
  await transitionBooking(id, ["paid_pending_review", "changes_requested", "approved"], "rejected", staff(staffId), {
    note,
    data: { reviewNote: note, reviewedById: staffId },
  });
  await prisma.campaignBookingItem.updateMany({
    where: { bookingId: id, status: { in: ["pending", "manual_pending", "queued", "awaiting_creator", "creator_declined"] } },
    data: { status: "refunded", lastError: null },
  });
  // The campaign's tracked links stop working now (the redirect re-checks the booking).
  invalidateLinkCache();
  let refundError: string | null = null;
  try {
    await refundBookingInFull(id, staff(staffId));
  } catch (err) {
    refundError = err instanceof Error ? err.message : String(err);
  }
  void sendStatusEmail(id, "rejected").catch((e) => console.error("[campaign] rejected email failed", e));
  // Only items the reject actually moved (one posted in between kept its status).
  const moved = engaged.length
    ? new Set((await prisma.campaignBookingItem.findMany({ where: { id: { in: engaged.map((e) => e.id) }, status: "refunded" }, select: { id: true } })).map((r) => r.id))
    : new Set<string>();
  void notifyCreatorsWithdrawn(engaged.filter((e) => moved.has(e.id)));
  return { ...(await getBookingForStaff(id)), refundError };
}

async function itemOf(bookingId: string, itemId: string) {
  const item = await prisma.campaignBookingItem.findFirst({ where: { id: itemId, bookingId } });
  if (!item) throw new AppError(404, "NOT_FOUND", "Item not found");
  return item;
}

async function afterItemChange(bookingId: string, staffId: string) {
  const finished = await settleBooking(bookingId, staff(staffId));
  if (finished) void sendDeliveryEmail(bookingId).catch((e) => console.error("[campaign] delivery email failed", e));
}

/** Staff posted it by hand: record the link. The link must point at the item's platform. */
export async function markPosted(bookingId: string, itemId: string, staffId: string, url: string) {
  const item = await itemOf(bookingId, itemId);
  if (!isPlatformPostUrl(item.platform as CampaignPlatform, url)) {
    throw new AppError(400, "WRONG_PLATFORM", platformPostLinkError(item.platform as CampaignPlatform, url));
  }
  // Nothing goes on a creator's page without that creator's accept — staff can't post there for them.
  // A decline also sets creatorDecidedAt (and the reason), and "Mark failed" leaves both in place.
  if (item.targetType === "creator_asset" && (!item.creatorDecidedAt || item.creatorDeclineReason)) {
    throw new AppError(409, "CREATOR_NOT_ACCEPTED", "The creator hasn't accepted this post. Refund it or arrange another page instead.");
  }
  const b = await prisma.campaignBooking.findUnique({ where: { id: bookingId }, select: { status: true } });
  if (!b || !["approved", "publishing", "completed", "partially_published"].includes(b.status)) {
    throw new AppError(409, "INVALID_STATE", "Approve the campaign before recording posts.");
  }
  const editingLink = item.status === "posted_manual" || item.status === "published";
  // Another post (not the same post written another way, nor the first link of an auto-published
  // post whose link Meta never returned): its numbers are read again, and the old platform id
  // must not stand in for it.
  const otherPost = editingLink && !!item.permalink && !samePost(url, item.permalink);
  const res = await prisma.$transaction(async (tx) => {
    // One post is one booking's: the same post already recorded on this page is refused.
    await assertPostLinkFree(tx, item, url);
    return tx.campaignBookingItem.updateMany({
    // Not "queued": the worker may be publishing it — staff switch it to "post by hand" first,
    // so a hand-made post and an API post can never both go out.
    where: { id: itemId, status: { in: ["manual_pending", "failed", "posted_manual", "published"] } },
    data: {
      status: editingLink ? item.status : "posted_manual",
      permalink: url,
      postedAt: item.postedAt ?? new Date(),
      postedById: staffId,
      lastError: null,
      // e.g. the auto-post was deleted and posted again by hand.
      ...(otherPost ? { remotePostId: null } : {}),
    },
    });
  }, { maxWait: 20_000, timeout: 20_000 });
  if (res.count !== 1) {
    throw new AppError(409, "INVALID_STATE", item.status === "queued"
      ? "This account is set to auto-publish. Choose \"Post by hand instead\" first."
      : "This item can't be marked posted (it may have been refunded).");
  }
  // A failed item's link starts working now: the redirect must not keep its "inactive" answer.
  if (item.status === "failed") invalidateLinkCache();
  await logBookingEvent(bookingId, staff(staffId), `${editingLink ? "Link updated" : "Posted"} on ${item.accountName} (${item.format}): ${url}`);
  if (otherPost) await restartItemStats(itemId);
  if (editingLink && !item.permalink) {
    // Auto-published, but Meta never returned the link: the client hasn't been told it is live.
    void sendItemLiveEmail(itemId).catch((e) => console.error("[campaign] live email failed", e));
  }
  if (!editingLink) {
    void sendItemLiveEmail(itemId).catch((e) => console.error("[campaign] live email failed", e));
    await afterItemChange(bookingId, staffId);
  }
  return getBookingForStaff(bookingId);
}

export async function markFailed(bookingId: string, itemId: string, staffId: string, note: string) {
  const item = await itemOf(bookingId, itemId);
  const res = await prisma.campaignBookingItem.updateMany({
    // A queued item mid-publish (locked) can't be failed under the worker's feet.
    where: { id: itemId, status: { in: ["manual_pending", "queued", "creator_declined"] }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date() } }] },
    data: { status: "failed", lastError: note.slice(0, 500) },
  });
  if (res.count !== 1) throw new AppError(409, "INVALID_STATE", "Only an item that is waiting to be posted can be marked failed.");
  invalidateLinkCache();
  await logBookingEvent(bookingId, staff(staffId), `Could not post on ${item.accountName}: ${note}`);
  void notifyCreatorsWithdrawn([item]);
  await afterItemChange(bookingId, staffId);
  return getBookingForStaff(bookingId);
}

/** Refund one item that wasn't (and won't be) posted. */
export async function refundItem(bookingId: string, itemId: string, staffId: string) {
  const item = await itemOf(bookingId, itemId);
  // awaiting_creator: staff may withdraw an offer the creator hasn't answered (the claim below
  // races the creator's accept on the same status, so only one wins).
  if (!["manual_pending", "failed", "queued", "pending", "awaiting_creator", "creator_declined"].includes(item.status)) {
    throw new AppError(409, "INVALID_STATE", "Only an item that wasn't posted can be refunded.");
  }
  const pay = await capturedPaymentFor(bookingId, item.pricePaise);
  if (!pay) {
    // A booking submitted without online payment has no payment row at all: the item is
    // dropped from the amount to collect, and the money (if any changed hands) is settled by
    // hand. A booking that DOES have an online payment which can't cover the item is a real
    // conflict and stays an error.
    const online = await prisma.campaignPayment.count({ where: { bookingId, razorpayPaymentId: { not: null } } });
    if (online > 0) throw new AppError(409, "NOTHING_TO_REFUND", "There is no captured payment that can cover this refund.");
  }
  // Claim the item first so two clicks cannot refund it twice.
  const claim = await prisma.campaignBookingItem.updateMany({
    where: { id: itemId, status: item.status, OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date() } }] },
    // The hand-post reason no longer applies to an item that will not be posted.
    data: { status: "refunded", lastError: null },
  });
  if (claim.count !== 1) throw new AppError(409, "INVALID_STATE", "This item changed — refresh and try again.");
  invalidateLinkCache();
  if (!pay) {
    await logBookingEvent(bookingId, staff(staffId), `${item.accountName} removed from the booking (${item.pricePaise} paise) — no online payment on this booking; settle by hand if the client has already paid.`);
    void notifyCreatorsWithdrawn([item]);
    await afterItemChange(bookingId, staffId);
    return getBookingForStaff(bookingId);
  }
  try {
    // The post's price plus the GST charged on it, never more than is left on the payment.
    const snap = await prisma.campaignBooking.findUnique({ where: { id: bookingId }, select: { pricingSnapshot: true } });
    const left = pay.amountPaise - pay.refundedPaise;
    const amount = Math.min(left, item.pricePaise + itemGstPaise(item.pricePaise, snapshotPricing(snap?.pricingSnapshot)));
    await refundPaymentRow(pay.id, amount, `item:${itemId.slice(0, 30)}`, staff(staffId));
  } catch (err) {
    await prisma.campaignBookingItem.update({ where: { id: itemId }, data: { status: item.status } });
    throw err;
  }
  void notifyCreatorsWithdrawn([item]);
  await afterItemChange(bookingId, staffId);
  return getBookingForStaff(bookingId);
}

/** Staff: publish a queued item now (skipping the launch-day wait), or move a hand-posted item
 *  to auto-publish if the API can do it. */
export async function publishNow(bookingId: string, itemId: string, staffId: string) {
  const item = await itemOf(bookingId, itemId);
  const b = await prisma.campaignBooking.findUnique({
    where: { id: bookingId },
    select: { status: true, audioIntegration: true, media: { where: { purgedAt: null }, select: { kind: true, role: true } } },
  });
  if (!b || !["approved", "publishing"].includes(b.status)) throw new AppError(409, "INVALID_STATE", "Approve the campaign first.");
  if (item.status !== "queued" && item.status !== "manual_pending") {
    throw new AppError(409, "INVALID_STATE", "Only an item that is waiting to be posted can be published.");
  }
  // A creator page is published only after its creator accepted (a decline also has a decision time).
  if (item.targetType === "creator_asset" && (!item.creatorDecidedAt || item.creatorDeclineReason)) {
    throw new AppError(409, "CREATOR_NOT_ACCEPTED", "The creator hasn't accepted this post.");
  }
  const e = await checkEligibility(item, b);
  if (!e.ok) throw new AppError(409, "NOT_PUBLISHABLE", e.reason);
  const res = await prisma.campaignBookingItem.updateMany({
    where: { id: itemId, status: item.status, OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date() } }] },
    data: item.status === "queued"
      ? { nextAttemptAt: new Date() }
      : { status: "queued", nextAttemptAt: new Date(), attempts: 0, containerId: null, lastError: null },
  });
  if (res.count !== 1) throw new AppError(409, "BUSY", "This item is being published right now — try again in a minute.");
  await logBookingEvent(bookingId, staff(staffId), `Publish now: ${item.accountName} (${item.format})`);
  return getBookingForStaff(bookingId);
}

/** Staff: stop auto-publishing an item and post it by hand instead. */
export async function switchToManual(bookingId: string, itemId: string, staffId: string) {
  const item = await itemOf(bookingId, itemId);
  const res = await prisma.campaignBookingItem.updateMany({
    where: { id: itemId, status: "queued", OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date() } }] },
    data: { status: "manual_pending", nextAttemptAt: null, lastError: "Staff chose to post this by hand." },
  });
  if (res.count !== 1) throw new AppError(409, "BUSY", "This item is being published right now — try again in a minute.");
  await logBookingEvent(bookingId, staff(staffId), `Switched to posting by hand: ${item.accountName} (${item.format})`);
  return getBookingForStaff(bookingId);
}

export async function resendDelivery(bookingId: string) {
  const b = await prisma.campaignBooking.findUnique({ where: { id: bookingId }, select: { status: true } });
  if (!b || !["completed", "partially_published"].includes(b.status)) {
    throw new AppError(409, "NOT_DELIVERED", "The delivery email goes out once every post is live.");
  }
  await prisma.campaignBooking.update({ where: { id: bookingId }, data: { deliveredAt: new Date() } });
  // The real outcome: a send that failed (or SMTP off) is reported, never "sent".
  const sent = await sendDeliveryEmail(bookingId, { force: true });
  return { sent };
}
