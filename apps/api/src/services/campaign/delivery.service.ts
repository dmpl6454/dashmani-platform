import { prisma } from "@dashmani/db";
import { canonicalKey, CAMPAIGN_TYPE_LABELS, clientDecline, fmtIstMoment, formatLabelFor, formatPaise, LIVE_ITEM_STATUSES, SETTLED_ITEM_STATUSES, type CampaignType, type ItemStatus } from "@dashmani/shared";
import { sendEmail, notifyAdminByEmail } from "../email.service";
import { campaignConfig } from "./config";
import { teamEmailRecipients } from "../client-team.service";
import { bookingTrackingView, itemLinkView, loadTrackingContext, withLazyLinks } from "./tracking.service";
import { expectedViewsOf, itemStatsCovers, itemStatsWillMeasure, loadItemStats, statsGaveUp, statsViewOf } from "./item-stats.service";

/**
 * The company's team logins that chose campaign emails, as a cc (the owner stays the "to").
 * A lookup failure never stops the owner's email.
 */
async function teamCc(clientId: string, ownerEmail: string | null): Promise<{ cc?: string }> {
  const team = await teamEmailRecipients(clientId, "campaigns").catch(() => [] as string[]);
  const cc = team.filter((e) => e !== ownerEmail?.toLowerCase());
  return cc.length ? { cc: cc.join(", ") } : {};
}

// Client emails for the campaign lifecycle, and the results the client sees in the portal.
//
// ⚠️ The delivery email (every post's link) is sent ONCE per booking, guarded by an atomic
// claim on campaign_bookings.delivered_at. A "post is live" email is sent once per item, guarded
// by campaign_booking_items.notified_at. Staff can explicitly resend the delivery email.

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const PLATFORM_LABEL: Record<string, string> = { instagram: "Instagram", facebook: "Facebook", youtube: "YouTube", snapchat: "Snapchat" };

function fmtIST(d: Date | null): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d) + " IST";
}

function shell(title: string, body: string) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#f5f5f5;font-family:'Segoe UI',Arial,sans-serif;color:#1a1a1a">
<div style="max-width:640px;margin:0 auto;background:#fff">
<div style="background:#1a1a1a;color:#fff;padding:20px 28px"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.7">Digital Sukoon</div><h1 style="margin:6px 0 0;font-size:19px;font-weight:600">${esc(title)}</h1></div>
<div style="padding:24px 28px;font-size:14px;line-height:1.55">${body}</div>
<div style="padding:16px 28px;font-size:12px;color:#777;border-top:1px solid #eee">Questions? Just reply to this email.</div>
</div></body></html>`;
}

function button(href: string, label: string) {
  return `<a href="${esc(href)}" style="display:inline-block;background:#1a1a1a;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600">${esc(label)}</a>`;
}

async function bookingWithClient(bookingId: string) {
  return prisma.campaignBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      name: true,
      brand: true,
      status: true,
      totalPaise: true,
      paidAt: true,
      reviewNote: true,
      campaignType: true,
      audioIntegration: true,
      audioTrack: true,
      launchFrom: true,
      launchTo: true,
      postTiming: true,
      postAt: true,
      client: { select: { id: true, email: true, contactName: true, companyName: true } },
      items: {
        orderBy: { createdAt: "asc" },
        select: { id: true, platform: true, format: true, accountName: true, accountHandle: true, status: true, permalink: true, postedAt: true, pricePaise: true },
      },
    },
  });
}

const portalLink = (id: string) => `${campaignConfig.clientAppUrl()}/campaigns/${id}`;

/** launch_from / launch_to are @db.Date (midnight UTC): format them in UTC, never as IST instants. */
const dateOnly = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const isLive = (status: string) => (LIVE_ITEM_STATUSES as readonly string[]).includes(status as ItemStatus);

/** paidOnline = the booking has a paidAt; without one nothing was charged, so nothing is "refunded". */
function itemStatusText(status: string, paidOnline: boolean): string {
  switch (status) {
    case "posted_manual":
    case "published":
      return "Live";
    case "refunded":
      return paidOnline ? "Not posted — refunded" : "Not posted — not charged";
    case "failed":
      return "Not posted";
    default:
      return "Scheduled";
  }
}

/**
 * A client email that did not go out (SMTP off, or the send failed: sendEmail returns null) is
 * written to the booking's history, so staff never read "sent" for an email nobody received.
 * Direct insert, not logBookingEvent (booking.service imports this file). Never throws.
 */
export async function noteEmailNotSent(bookingId: string, what: string, to: string | null): Promise<void> {
  try {
    await prisma.campaignBookingEvent.create({ data: { bookingId, actorType: "system", note: `Email not sent: ${what} → ${to ?? "the client has no email on file"}` } });
  } catch (e) {
    console.warn(`[campaign] could not record an unsent email for ${bookingId}:`, e instanceof Error ? e.message : e);
  }
}

/** Every post with its link — sent once the last item has settled. Resolves true only when the client's copy went out. */
export async function sendDeliveryEmail(bookingId: string, opts: { force?: boolean } = {}): Promise<boolean> {
  if (!opts.force) {
    const claim = await prisma.campaignBooking.updateMany({
      where: { id: bookingId, deliveredAt: null, status: { in: ["completed", "partially_published"] } },
      data: { deliveredAt: new Date() },
    });
    if (claim.count !== 1) return false;
  }
  const b = await bookingWithClient(bookingId);
  if (!b) return false;

  const rows = b.items
    .map((i) => {
      const acct = i.accountHandle ? `${esc(i.accountName)} <span style="color:#777">@${esc(i.accountHandle)}</span>` : esc(i.accountName);
      const link = i.permalink
        ? `<a href="${esc(i.permalink)}" style="color:#1a56db;font-weight:600">View post</a>`
        : isLive(i.status) ? "Live — link to follow" : esc(itemStatusText(i.status, Boolean(b.paidAt)));
      return `<tr>
<td style="padding:10px 8px;border-bottom:1px solid #eee">${esc(PLATFORM_LABEL[i.platform] ?? i.platform)}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eee">${acct}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eee">${esc(formatLabelFor(i.platform, i.format))}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eee;white-space:nowrap">${esc(i.postedAt ? fmtIST(i.postedAt) : "—")}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eee">${link}</td></tr>`;
    })
    .join("");
  // Decided by status, never by the link: a post the API published but whose link Meta didn't
  // return yet IS live, and must not be reported as "could not be made".
  const notLive = b.items.filter((i) => !isLive(i.status));
  const refundNote = notLive.length
    ? `<p style="color:#8a4b00">${notLive.length} post${notLive.length === 1 ? "" : "s"} could not be made. ${
        notLive.some((i) => i.status === "refunded")
          ? b.paidAt
            ? "The amount for those has been refunded to your original payment method."
            : "They will not be charged — our team will confirm the final amount with you."
          : "Our team will contact you about them."
      }</p>`
    : "";

  const anyLive = b.items.some((i) => isLive(i.status));
  const html = shell(anyLive ? `Your campaign "${b.name}" is live` : `Update on your campaign "${b.name}"`, `
<p>Hi ${esc(b.client.contactName)},</p>
<p>${anyLive ? `Your campaign for <strong>${esc(b.brand)}</strong> has been delivered. Here is every post:` : `Here is the final status of your campaign for <strong>${esc(b.brand)}</strong>:`}</p>
<table style="width:100%;border-collapse:collapse;font-size:13px;margin:12px 0">
<thead><tr style="text-align:left;color:#777;font-size:12px"><th style="padding:6px 8px">Platform</th><th style="padding:6px 8px">Account</th><th style="padding:6px 8px">Format</th><th style="padding:6px 8px">Posted</th><th style="padding:6px 8px">Link</th></tr></thead>
<tbody>${rows}</tbody></table>
${refundNote}
<p>You can also see these links, and views and likes as they come in, in your portal.</p>
<p>${button(portalLink(b.id), "See campaign results")}</p>`);

  const sent = b.client.email && await sendEmail({ to: b.client.email, ...(await teamCc(b.client.id, b.client.email)), subject: anyLive ? `Delivered: ${b.name} — your post links` : `Delivered: ${b.name} — final status`, html, fromName: "Digital Sukoon", replyTo: campaignConfig.teamEmail() });
  if (!sent) await noteEmailNotSent(b.id, "delivery email with every post link", b.client.email);
  await sendEmail({ to: campaignConfig.teamEmail(), subject: `[Copy] Delivered: ${b.name} (${b.client.companyName})`, html, fromName: "Digital Sukoon" });
  return Boolean(sent);
}

/** "Your post is live on @account" — once per item. */
export async function sendItemLiveEmail(itemId: string): Promise<boolean> {
  const pre = await prisma.campaignBookingItem.findUnique({ where: { id: itemId }, select: { bookingId: true } });
  if (!pre) return false;
  const pb = await prisma.campaignBooking.findUnique({ where: { id: pre.bookingId }, select: { deliveredAt: true, items: { select: { status: true } } } });
  if (!pb) return false;
  // The last item of a multi-item booking: the delivery email (every link) follows immediately,
  // so this one is skipped — decided BEFORE claiming, so the claim is never spent on a skip. A
  // link that arrives AFTER delivery (a post the API published without a readable link) is
  // still sent on its own: the delivery email told the client "link to follow".
  // (Also for a one-post campaign: it used to get "Live on @x" and "Delivered: …" seconds apart.)
  if (!pb.deliveredAt && pb.items.every((i) => (SETTLED_ITEM_STATUSES as readonly string[]).includes(i.status))) return false;
  const claim = await prisma.campaignBookingItem.updateMany({
    where: { id: itemId, notifiedAt: null, permalink: { not: null } },
    data: { notifiedAt: new Date() },
  });
  if (claim.count !== 1) return false;
  const item = await prisma.campaignBookingItem.findUnique({ where: { id: itemId }, select: { bookingId: true, accountName: true, accountHandle: true, platform: true, format: true, permalink: true, postedAt: true } });
  if (!item?.permalink) return false;
  const b = await bookingWithClient(item.bookingId);
  if (!b) return false;
  const where = item.accountHandle ? `@${item.accountHandle}` : item.accountName;
  const html = shell(`Your post is live on ${where}`, `
<p>Hi ${esc(b.client.contactName)},</p>
<p>Your ${esc(formatLabelFor(item.platform, item.format))} for <strong>${esc(b.name)}</strong> is now live on ${esc(PLATFORM_LABEL[item.platform] ?? item.platform)} (${esc(where)}), posted ${esc(fmtIST(item.postedAt))}.</p>
<p>${button(item.permalink, "View post")}</p>
${pb.deliveredAt ? "" : `<p style="color:#777">We'll send every link together once the whole campaign is live.</p>`}`);
  const sent = b.client.email && await sendEmail({ to: b.client.email, ...(await teamCc(b.client.id, b.client.email)), subject: `Live on ${where}: ${b.name}`, html, fromName: "Digital Sukoon", replyTo: campaignConfig.teamEmail() });
  if (!sent) await noteEmailNotSent(b.id, `"post is live" email for ${item.accountName}`, b.client.email);
  return Boolean(sent);
}

/**
 * A creator declined (or did not answer in time) one of the campaign's posts: the client is told
 * at once, with what happens next — before this they kept reading "Approved. Your posts will go
 * live between …" with no word that one page had fallen out. Once per item (creator_notified_at
 * would be a schema change; the decided_at stamp plus the status is the guard: decline and expiry
 * each set creator_declined exactly once). Never throws.
 */
export async function sendCreatorDeclinedEmail(itemId: string, why: "declined" | "expired"): Promise<boolean> {
  const item = await prisma.campaignBookingItem.findUnique({
    where: { id: itemId },
    select: { bookingId: true, status: true, accountName: true, accountHandle: true, platform: true, format: true, pricePaise: true, creatorDeclineReason: true, creatorDecidedAt: true },
  });
  if (!item || item.status !== "creator_declined") return false;
  const decline = clientDecline(item);
  const b = await bookingWithClient(item.bookingId);
  if (!b) return false;
  const where = item.accountHandle ? `${item.accountName} (@${item.accountHandle})` : item.accountName;
  const paidOnline = Boolean(b.paidAt);
  const html = shell(`A creator couldn't take one of your posts`, `
<p>Hi ${esc(b.client.contactName)},</p>
<p>The creator behind <strong>${esc(where)}</strong> ${why === "expired" ? "didn't answer in time" : "couldn't take"} the ${esc(formatLabelFor(item.platform, item.format))} booked in <strong>${esc(b.name)}</strong>, so it won't be posted on that page.</p>
${decline?.reason ? `<p>The creator's reason:</p><blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #c2410c;background:#fff7ed">${esc(decline.reason)}</blockquote>
<p>You can change the caption and hashtags for this page and send it back to the creator from your campaign page. Otherwise our team will offer the post on another page, or drop it.</p>` : `<p>You can send it back to the creator from your campaign page (with a new caption if you like). Otherwise our team will offer the post on another page, or drop it.</p>`}
<p>${
    paidOnline
      ? `If it is dropped, the amount for that post (${esc(formatPaise(item.pricePaise))} plus its GST) is refunded to your original payment method.`
      : `If it is dropped, you won't be charged for it — the final amount is confirmed with you before payment.`
  } The rest of your campaign is not affected.</p>
<p>${button(portalLink(b.id), "Open campaign")}</p>`);
  if (!b.client.email) {
    await noteEmailNotSent(b.id, `"a creator couldn't take a post" email`, null);
    return true;
  }
  await sendEmail({ to: b.client.email, ...(await teamCc(b.client.id, b.client.email)), subject: `Update on ${b.name}: a creator couldn't take a post`, html, fromName: "Digital Sukoon", replyTo: campaignConfig.teamEmail() });
  return true;
}

export async function sendStatusEmail(bookingId: string, kind: "paid" | "approved" | "changes_requested" | "rejected") {
  const b = await bookingWithClient(bookingId);
  if (!b) return;
  // The checkout total includes GST (charged on top of the rate-card prices).
  const total = b.totalPaise != null ? `${formatPaise(b.totalPaise)} (incl. GST)` : "";
  // paidAt is set only by the Razorpay webhook; a booking submitted without online payment
  // (offline mode) has none, and its money wording must not claim a payment or a refund.
  const paidOnline = Boolean(b.paidAt);
  const copy: Record<typeof kind, { subject: string; title: string; body: string }> = {
    paid: paidOnline
      ? {
          subject: `Payment received: ${b.name}`,
          title: "Payment received — we're reviewing your campaign",
          body: `<p>We received your payment of <strong>${esc(total)}</strong> for <strong>${esc(b.name)}</strong>. Our team will review your campaign, usually within one working day, and let you know.</p>`,
        }
      : {
          subject: `Submitted for review: ${b.name}`,
          title: "We've got your campaign — we're reviewing it",
          body: `<p><strong>${esc(b.name)}</strong> has been submitted. The campaign total is <strong>${esc(total)}</strong>; our team will confirm the amount and the payment details with you, review your campaign (usually within one working day), and let you know.</p>`,
        },
    approved: {
      subject: `Approved: ${b.name}`,
      title: "Your campaign is approved",
      body: `<p><strong>${esc(b.name)}</strong> is approved and scheduled. You'll get an email with the link as each post goes live.</p>${
        b.postTiming === "now"
          ? "<p>We're posting them now.</p>"
          : b.postTiming === "schedule" && b.postAt
            ? `<p>The posts are set to go live at ${esc(fmtIstMoment(b.postAt))} IST.</p>`
            : b.launchFrom && b.launchTo ? `<p>Your go-live window is ${esc(dateOnly(b.launchFrom))} – ${esc(dateOnly(b.launchTo))}.</p>` : ""
      }`,
    },
    changes_requested: {
      subject: `Changes needed: ${b.name}`,
      title: "A small change is needed",
      body: `<p>Our team reviewed <strong>${esc(b.name)}</strong> and needs a change before it can go live:</p><blockquote style="margin:12px 0;padding:10px 14px;background:#f7f7f7;border-left:3px solid #1a1a1a">${esc(b.reviewNote ?? "")}</blockquote>${paidOnline ? "<p>Your payment is safe — make the change in the portal and resubmit.</p>" : "<p>Make the change in the portal and resubmit.</p>"}<p style="color:#555">Dates, accounts, the format and the song are fixed once a campaign is submitted. If the change needs one of them, reply to this email.</p>`,
    },
    rejected: {
      subject: `Not approved: ${b.name}`,
      title: "We couldn't run this campaign",
      body: `<p>We're sorry — we can't run <strong>${esc(b.name)}</strong> on our network.</p>${b.reviewNote ? `<blockquote style="margin:12px 0;padding:10px 14px;background:#f7f7f7;border-left:3px solid #1a1a1a">${esc(b.reviewNote)}</blockquote>` : ""}${
        paidOnline
          ? `<p>The full amount (${esc(total)}) is being refunded to your original payment method. Refunds usually arrive in 5–7 working days.</p>`
          : "<p>Nothing has been charged for this campaign. If you have already paid us for it, our team will arrange the refund with you.</p>"
      }`,
    },
  };
  const c = copy[kind];
  const sent = b.client.email && await sendEmail({
    to: b.client.email,
    ...(await teamCc(b.client.id, b.client.email)),
    subject: c.subject,
    html: shell(c.title, `<p>Hi ${esc(b.client.contactName)},</p>${c.body}<p>${button(portalLink(b.id), "Open campaign")}</p>`),
    fromName: "Digital Sukoon",
    replyTo: campaignConfig.teamEmail(),
  });
  if (!sent) await noteEmailNotSent(b.id, `"${c.subject}" email`, b.client.email);
}

export async function notifyStaffPaid(bookingId: string) {
  const b = await bookingWithClient(bookingId);
  if (!b) return;
  const paidOnline = Boolean(b.paidAt);
  await notifyAdminByEmail(
    paidOnline ? `New paid campaign to review: ${b.name}` : `New campaign to review (payment to be collected): ${b.name}`,
    [
      { label: "Client", value: b.client.companyName },
      { label: "Brand", value: b.brand },
      { label: "Type", value: CAMPAIGN_TYPE_LABELS[b.campaignType as CampaignType] ?? b.campaignType },
      ...(b.audioIntegration ? [{ label: "Song audio", value: b.audioTrack ?? "yes" }] : []),
      { label: "Accounts", value: String(b.items.length) },
      { label: paidOnline ? "Paid" : "Amount (not yet collected)", value: b.totalPaise != null ? `${formatPaise(b.totalPaise)} incl. GST` : "—" },
    ],
    `/campaigns/${b.id}`,
  );
}

/** The client sent a campaign back after "changes requested": it is in the review queue again. */
export async function notifyStaffResubmitted(bookingId: string) {
  const b = await bookingWithClient(bookingId);
  if (!b) return;
  await notifyAdminByEmail(
    `Changes resubmitted — review again: ${b.name}`,
    [
      { label: "Client", value: b.client.companyName },
      { label: "Brand", value: b.brand },
      { label: "Your note was", value: b.reviewNote ?? "—" },
    ],
    `/campaigns/${b.id}`,
  );
}

/** A client withdrew a submitted campaign before approval (G8): take it off the review queue. */
export async function notifyStaffWithdrawn(bookingId: string) {
  const b = await bookingWithClient(bookingId);
  if (!b) return;
  await notifyAdminByEmail(
    `Campaign withdrawn by the client: ${b.name}`,
    [
      { label: "Client", value: b.client.companyName },
      { label: "Brand", value: b.brand },
      { label: "What happens", value: "Nothing to review or post. No online payment was taken." },
    ],
    `/campaigns/${b.id}`,
  );
}

// ── Results (portal) ────────────────────────────────────────────────────────────

/**
 * Each booked post with its link and its views / likes / comments, the tracked link of each
 * account (with its clicks and code) and the campaign's tracking summary.
 *
 * Numbers: the post-results job (campaign_item_stats) first, for every item; then, for our own
 * pages, what the Meta posts sync measured. ⚠️ A number nobody measured is null ("Collecting…"),
 * never 0. Every metrics block carries `measuredAt` and `final` (the job stopped re-reading after
 * a success) so the portal can say "measured N days after posting" / "final".
 */

/**
 * A post's numbers for the brand, from the post-results job and (our own pages) the Meta posts
 * sync, each number from the source that has it best:
 *  • views: the job's, unless the sync read views later than the job (its insights pass re-reads
 *    a new post every 12 h) — never once the job's figure is final — or the job has none. Only a
 *    sync row whose last insights read worked (`metricsStatus` "ok") says when its views were
 *    read: a failed re-read stamps the time but leaves older views, which only fill a gap;
 *  • likes and comments: the job's (it reads them by id on every read); the sync's freeze once a
 *    post leaves its newest-25 window, so they only fill a number the job lacks.
 * `measuredAt` is the time of the views shown, and `final` is true only when every number shown
 * came from the job's final read (a number filled from the sync is never "final").
 */
export function mergedMetrics(
  measured: { views: number | null; likes: number | null; comments: number | null; measuredAt: Date; final: boolean } | null,
  synced: { views: number | null; likes: number | null; comments: number | null; metricsFetchedAt: Date | null; metricsStatus?: string | null } | null,
) {
  if (!measured && !synced) return null;
  if (!measured) return { views: synced!.views, likes: synced!.likes, comments: synced!.comments, measuredAt: synced!.metricsFetchedAt, final: false };
  if (!synced) return { views: measured.views, likes: measured.likes, comments: measured.comments, measuredAt: measured.measuredAt, final: measured.final };
  const syncAt = synced.metricsStatus === "ok" ? synced.metricsFetchedAt : null;
  const viewsFromSync =
    synced.views != null && (measured.views == null || (!measured.final && !!syncAt && syncAt.getTime() > measured.measuredAt.getTime()));
  const likesFromSync = measured.likes == null && synced.likes != null;
  const commentsFromSync = measured.comments == null && synced.comments != null;
  return {
    views: viewsFromSync ? synced.views : measured.views,
    likes: likesFromSync ? synced.likes : measured.likes,
    comments: commentsFromSync ? synced.comments : measured.comments,
    measuredAt: viewsFromSync ? synced.metricsFetchedAt : measured.measuredAt,
    final: measured.final && !viewsFromSync && !likesFromSync && !commentsFromSync,
  };
}

export async function getResults(clientId: string, bookingId: string) {
  const b = await prisma.campaignBooking.findFirst({
    where: { id: bookingId, clientId },
    select: {
      id: true,
      status: true,
      deliveredAt: true,
      reviewedById: true,
      pricingSnapshot: true,
      items: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true, platform: true, format: true, accountName: true, accountHandle: true, status: true, permalink: true, postedAt: true,
          remotePostId: true, nextAttemptAt: true, attempts: true, containerId: true, targetType: true, targetId: true, creatorRespondBy: true,
          creatorDecidedAt: true, creatorDeclineReason: true,
        },
      },
    },
  });
  if (!b) return null;

  const matchIds = new Map<string, string>(); // itemId → matchId
  for (const i of b.items) {
    if (!i.permalink) continue;
    const key = canonicalKey(i.permalink);
    const id = key.includes(":") && !key.startsWith("raw:") ? key.slice(key.indexOf(":") + 1) : null;
    if (id) matchIds.set(i.id, id);
  }
  // The Meta posts sync reads only our own pages: its numbers are this item's only when the post is
  // on the very page the item booked (a link to another page's post — ours or not — must never
  // bring that post's numbers). Pages are compared by their Meta id: one Page connected twice is
  // two asset rows, and the sync reads it through one of them.
  const ours = b.items.filter((i) => i.targetType === "meta_asset");
  const assets = ours.length
    ? await prisma.metaAsset.findMany({ where: { id: { in: [...new Set(ours.map((i) => i.targetId))] } }, select: { id: true, metaId: true } })
    : [];
  const pageOf = new Map(assets.map((a) => [a.id, a.metaId]));
  const remoteIds = ours.map((i) => i.remotePostId).filter((x): x is string => Boolean(x));
  const ourMatchIds = ours.flatMap((i) => (matchIds.has(i.id) ? [matchIds.get(i.id)!] : []));
  const pageIds = [...new Set(assets.map((a) => a.metaId))];
  const posts = pageIds.length && (ourMatchIds.length || remoteIds.length)
    ? await prisma.metaPost.findMany({
        where: { asset: { metaId: { in: pageIds } }, OR: [{ matchId: { in: ourMatchIds } }, { metaPostId: { in: remoteIds } }] },
        select: { matchId: true, metaPostId: true, views: true, likes: true, comments: true, metricsStatus: true, metricsFetchedAt: true, asset: { select: { metaId: true } } },
        orderBy: { updatedAt: "desc" },
        take: 500,
      })
    : [];
  const byMatch = new Map<string, (typeof posts)[number]>();
  const byRemote = new Map<string, (typeof posts)[number]>();
  for (const p of posts) {
    const page = p.asset.metaId;
    if (p.matchId && !byMatch.has(`${page}|${p.matchId}`)) byMatch.set(`${page}|${p.matchId}`, p);
    if (!byRemote.has(`${page}|${p.metaPostId}`)) byRemote.set(`${page}|${p.metaPostId}`, p);
  }
  const stats = await loadItemStats(b.items.map((i) => i.id));
  const ctx = await withLazyLinks(await loadTrackingContext([b.id]), [b]);

  const autoOn = campaignConfig.anyPublishEnabled();
  return {
    id: b.id,
    status: b.status,
    deliveredAt: b.deliveredAt,
    tracking: bookingTrackingView(ctx, b, b.items),
    items: b.items.map((i) => {
      const page = i.targetType === "meta_asset" ? pageOf.get(i.targetId) : undefined;
      const p = page
        ? (i.remotePostId && byRemote.get(`${page}|${i.remotePostId}`)) || (matchIds.has(i.id) ? byMatch.get(`${page}|${matchIds.get(i.id)!}`) : undefined)
        : undefined;
      const synced = p && p.metricsStatus !== "pending" ? p : null;
      const stat = stats.get(i.id);
      const measured = statsViewOf(stat);
      // Whether numbers can come at all: the post-results job reads creator pages (their own
      // grant), YouTube and our own pages; Snapchat / X never. A post the job gave up on (it
      // couldn't find it), one older than the job ever reads, or any while the job is switched
      // off says "not available" rather than "Collecting…" for ever. Our own pages always have the
      // Meta posts sync as well.
      const metricsAvailable = measured || synced
        ? true
        : statsGaveUp(stat)
          ? false
          : i.targetType === "meta_asset"
            ? itemStatsCovers(i)
            : itemStatsWillMeasure(i, Boolean(stat));
      return {
        id: i.id,
        platform: i.platform,
        format: i.format,
        accountName: i.accountName,
        accountHandle: i.accountHandle,
        status: i.status,
        permalink: i.permalink,
        postedAt: i.postedAt,
        // When an automatic post is due — only for its FIRST scheduled run with the publisher on.
        // Retry / processing times are not a promise, and with auto-publishing switched off a
        // queued post will not go out by itself, so no time is shown then.
        scheduledFor: autoOn && i.status === "queued" && i.attempts === 0 && !i.containerId ? i.nextAttemptAt : null,
        targetType: i.targetType,
        creatorRespondBy: i.creatorRespondBy,
        metricsAvailable,
        metrics: mergedMetrics(measured, synced),
        /** The typical views this account was bought on (brand only; never shown to a creator). */
        expectedViews: expectedViewsOf(b.pricingSnapshot, i.id),
        /** This account's tracked link, clicks and code; null when the campaign has none or the post isn't live-able. */
        link: itemLinkView(ctx, b, i),
      };
    }),
  };
}
