import { randomBytes } from "crypto";
import { isIPv6 } from "net";
import { prisma, type Prisma } from "@dashmani/db";
import { dateToIST, LIVE_ITEM_STATUSES } from "@dashmani/shared";
import {
  LINK_CODE_LENGTH,
  LINK_CODE_RE,
  TRACKED_LINK_PLACEHOLDER,
  UTM_MEDIUM,
  captionHasCode,
  couponProblem,
  isLikelyBot,
  landingHost,
  landingUrlProblem,
  linkCodeFrom,
  linkTappable,
  normalizeLandingUrl,
  utmSlug,
  withUtm,
  type TrackingText,
} from "@dashmani/shared/src/campaign/links";
import { AppError } from "../../middleware/error-handler";
import { createSingleFlightMemo } from "../../utils/single-flight-memo";
import { scrubSecrets } from "../../utils/token-crypto";
import { button, creatorLink, CREATOR_SUPPORT_EMAIL, esc, sendCreatorEmail } from "../creator/creator-email";

/**
 * Tracked campaign links (creator marketplace F3, 2026-12-14).
 *
 * A booking may carry a landing link (where the brand wants people sent) and a campaign coupon
 * code. Each account in the campaign gets ONE short link `<TRACKED_LINK_BASE_URL>/<code>`: the
 * public redirect (routes/campaign-links.routes.ts → /v1/go/:code) sends the visitor to the
 * landing link with UTM tags and counts the click (in memory, written every 30 s).
 *
 * ⚠️ THE RULES THIS FILE EXISTS TO KEEP:
 *  • The redirect target is ONLY the stored landing link of that booking, re-validated on every
 *    lookup (landingUrlProblem + our own hosts). Nothing from the request is ever a target.
 *  • A link works only while `linkActive` says so: the booking is approved (by a person for our
 *    own pages; by the creator's accept for a creator page) and the post was not refunded or
 *    failed. Every reader returns `link: null` for an inactive item and the redirect shows the
 *    "isn't active" page for it.
 *  • The client sets the landing link, the campaign coupon and per-account codes only BEFORE
 *    approval; after that 409 TRACKING_LOCKED (an admin can still change the link, or turn every
 *    link off at once). At approval every link row's code is frozen to the code in effect.
 *  • A visitor never sees a 429: over the per-visitor limit a code we resolved recently still
 *    redirects (not counted); only a code never seen gets the small 503 page.
 *  • Links are served only from TRACKED_LINK_BASE_URL. Unset in production = links are off (every
 *    `link` field is null and /go answers the 404 page). Never the API host in production.
 *  • A missing table only switches this feature off: readers catch and carry on with nulls, the
 *    approve transaction writes link rows behind a SAVEPOINT.
 * Nothing here imports booking / review / delivery (they import this file).
 */

type Tx = Prisma.TransactionClient;

const MIN = 60_000;
const envInt = (name: string, fallback: number, min = 1) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

/**
 * Booking statuses in which the client may still set the landing link and the codes: until the
 * campaign goes to our team for review, and again when changes are asked. ⚠️ Never while staff
 * review it (paid_pending_review): what they approve must be what goes live — a change made after
 * their page loaded would reach every post unseen. Every other client edit stops there too.
 */
export const TRACKING_EDITABLE_STATUSES = ["draft", "awaiting_payment", "changes_requested"] as const;
/** Booking statuses in which a tracked link can work. */
export const LINK_BOOKING_STATUSES = ["approved", "publishing", "completed", "partially_published"] as const;
const DEAD_ITEM_STATUSES = ["refunded", "failed"];

export const trackingEditable = (status: string) => (TRACKING_EDITABLE_STATUSES as readonly string[]).includes(status);

const LOCKED_MESSAGE = "Your link and codes are fixed once the campaign is approved — write to us to change them.";
const IN_REVIEW_MESSAGE = "Your link and codes are fixed while our team reviews the campaign — write to us to change them.";

// ── Warnings (one per label per 10 minutes) ────────────────────────────────────────────────

const lastWarn = new Map<string, number>();
function warnOnce(label: string, err: unknown) {
  const now = Date.now();
  if ((lastWarn.get(label) ?? 0) > now - 10 * MIN) return;
  lastWarn.set(label, now);
  console.warn(`[tracked-links] ${label}: ${scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
}

// ── Where links live ────────────────────────────────────────────────────────────────────────

/**
 * The base of every tracked link, without a trailing slash: TRACKED_LINK_BASE_URL (e.g.
 * https://go.digitalsukoon.com). Outside production the default is the local API. In production
 * without it, null — links are off.
 */
export function trackedLinkBase(): string | null {
  const raw = (process.env.TRACKED_LINK_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (raw) return /^https?:\/\/[^/\s]+/i.test(raw) ? raw : null;
  return process.env.NODE_ENV === "production" ? null : "http://localhost:4000/v1/go";
}

export const linksEnabled = () => trackedLinkBase() != null;

export function linkUrl(code: string): string | null {
  const base = trackedLinkBase();
  return base ? `${base}/${code}` : null;
}

/**
 * How long a tracked link is (null while links are off). The brand's preview fits the caption
 * with a stand-in this long, so it is shortened exactly where the published text will be.
 */
export function trackedLinkLength(): number | null {
  const base = trackedLinkBase();
  return base ? base.length + 1 + LINK_CODE_LENGTH : null;
}

/** The host of the configured link base (refused as a landing link: it would loop through /go). */
function trackedHost(): string | null {
  const raw = (process.env.TRACKED_LINK_BASE_URL ?? "").trim();
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Why a landing link can't be used (shared rules + our tracked-link host). null = fine. */
export function landingProblem(raw: string): string | null {
  const p = landingUrlProblem(raw);
  if (p) return p;
  const own = trackedHost();
  if (own) {
    const host = new URL(raw.trim()).hostname.toLowerCase();
    if (host === own || host.endsWith(`.${own}`)) return "Use your own website's address, not ours.";
  }
  return null;
}

// ── When a link works ───────────────────────────────────────────────────────────────────────

export interface LinkItemState {
  targetType: string;
  status: string;
  creatorDecidedAt: Date | null;
  creatorDeclineReason: string | null;
}
export interface LinkBookingState {
  status: string;
  reviewedById?: string | null;
}

/**
 * Does this account's link work? Booking approved or going live; the post not refunded or failed;
 * our own pages only once a PERSON approved the campaign (reviewedById); a creator's page only
 * once its creator accepted (and never after a decline).
 */
export function linkActive(item: LinkItemState, booking: LinkBookingState): boolean {
  if (!(LINK_BOOKING_STATUSES as readonly string[]).includes(booking.status)) return false;
  if (DEAD_ITEM_STATUSES.includes(item.status)) return false;
  if (item.targetType === "creator_asset") return item.creatorDecidedAt != null && !item.creatorDeclineReason;
  return !!booking.reviewedById;
}

// ── Reading tracking + link rows (fail-safe) ──────────────────────────────────────────────────

export interface TrackingRow {
  landingUrl: string | null;
  couponCode: string | null;
}
export interface LinkRow {
  id: string;
  code: string;
  bookingId: string;
  targetType: string;
  targetId: string;
  platform: string;
  handle: string | null;
  couponCode: string | null;
  clicks: number;
  lastClickAt: Date | null;
}
export interface TrackingContext {
  tracking: Map<string, TrackingRow>;
  links: Map<string, LinkRow>;
}

export const linkKey = (bookingId: string, targetType: string, targetId: string) => `${bookingId}|${targetType}|${targetId}`;

const hasTracking = (t: TrackingRow | null | undefined): t is TrackingRow => !!t && (!!t.landingUrl || !!t.couponCode);

const LINK_SELECT = {
  id: true, code: true, bookingId: true, targetType: true, targetId: true, platform: true, handle: true, couponCode: true, clicks: true, lastClickAt: true,
} satisfies Prisma.CampaignLinkSelect;

/** The tracking row of one booking, or null (none set, or the table is missing). */
export async function getTracking(bookingId: string): Promise<TrackingRow | null> {
  try {
    const t = await prisma.campaignTracking.findUnique({ where: { bookingId }, select: { landingUrl: true, couponCode: true } });
    return hasTracking(t) ? t : null;
  } catch (err) {
    warnOnce("tracking read failed", err);
    return null;
  }
}

/** Tracking rows of many bookings (one query). A failure reads as "none". */
export async function getTrackingMap(bookingIds: string[]): Promise<Map<string, TrackingRow>> {
  const out = new Map<string, TrackingRow>();
  if (!bookingIds.length) return out;
  try {
    const rows = await prisma.campaignTracking.findMany({ where: { bookingId: { in: bookingIds } }, select: { bookingId: true, landingUrl: true, couponCode: true } });
    for (const r of rows) if (hasTracking(r)) out.set(r.bookingId, { landingUrl: r.landingUrl, couponCode: r.couponCode });
  } catch (err) {
    warnOnce("tracking read failed", err);
  }
  return out;
}

async function loadLinks(bookingIds: string[]): Promise<Map<string, LinkRow>> {
  const out = new Map<string, LinkRow>();
  if (!bookingIds.length) return out;
  try {
    const rows = await prisma.campaignLink.findMany({ where: { bookingId: { in: bookingIds } }, select: LINK_SELECT });
    for (const r of rows) out.set(linkKey(r.bookingId, r.targetType, r.targetId), r);
  } catch (err) {
    warnOnce("link read failed", err);
  }
  return out;
}

/** Tracking + link rows for these bookings, in two queries. Never throws. */
export async function loadTrackingContext(bookingIds: string[]): Promise<TrackingContext> {
  const ids = [...new Set(bookingIds)];
  const tracking = await getTrackingMap(ids);
  // Every booking's rows, not only those with a link or code today: an account's own code stays
  // saved when the campaign's link and code are cleared (the client is told it isn't used). Every
  // reader of a link or code still checks hasTracking first.
  const links = await loadLinks(ids);
  return { tracking, links };
}

export interface LinkableItem extends LinkItemState {
  targetId: string;
}

/**
 * A booking whose tracking exists but some live account has no link row yet (an older approval,
 * or a write that failed at approval): create the rows now and read them back. Bounded to a few
 * bookings per call; never throws.
 */
export async function withLazyLinks(
  ctx: TrackingContext,
  bookings: Array<{ id: string; status: string; items: LinkableItem[] }>,
): Promise<TrackingContext> {
  const need = bookings.filter(
    (b) =>
      hasTracking(ctx.tracking.get(b.id)) &&
      (LINK_BOOKING_STATUSES as readonly string[]).includes(b.status) &&
      // Failed items too: they may still be posted by hand (only a refund is final).
      b.items.some((i) => i.status !== "refunded" && !ctx.links.has(linkKey(b.id, i.targetType, i.targetId))),
  );
  if (!need.length) return ctx;
  const ids = need.slice(0, 5).map((b) => b.id);
  for (const id of ids) await ensureLinks(id);
  const fresh = await loadLinks(ids);
  for (const [k, v] of fresh) ctx.links.set(k, v);
  return ctx;
}

// ── What readers show ───────────────────────────────────────────────────────────────────────

export interface ItemLinkView {
  /** The tracked link; null when the brand set no landing link (coupon only) or links are off. */
  url: string | null;
  /** People who opened it; null when there is no working link to open. */
  clicks: number | null;
  /** The code this account mentions (its own, else the campaign's). */
  coupon: string | null;
  /** false on Instagram, YouTube Shorts and Facebook reels: a link there can't be tapped. */
  tappable: boolean;
}

export interface ItemForLink extends LinkableItem {
  platform: string;
  format: string;
}

/** Per account, for the brand's results and the staff booking page. null for an inactive account. */
export function itemLinkView(ctx: TrackingContext, booking: { id: string } & LinkBookingState, item: ItemForLink): ItemLinkView | null {
  const t = ctx.tracking.get(booking.id);
  if (!hasTracking(t) || !linkActive(item, booking)) return null;
  const row = ctx.links.get(linkKey(booking.id, item.targetType, item.targetId));
  const url = t.landingUrl && row ? linkUrl(row.code) : null;
  return {
    url,
    clicks: url && row ? row.clicks : null,
    coupon: row?.couponCode ?? t.couponCode ?? null,
    tappable: linkTappable(item.platform, item.format),
  };
}

export interface BookingTrackingView {
  landingUrl: string | null;
  destinationHost: string | null;
  couponCode: string | null;
  /** Clicks on every working link of the campaign; null when no link can be opened. */
  totalClicks: number | null;
}

/** The booking-level summary (results, staff). null when no landing link and no coupon were set. */
export function bookingTrackingView(ctx: TrackingContext, booking: { id: string } & LinkBookingState, items: ItemForLink[]): BookingTrackingView | null {
  const t = ctx.tracking.get(booking.id);
  if (!hasTracking(t)) return null;
  // Summed over the links people can actually open; null (never a made-up 0) when there is none.
  let total: number | null = null;
  for (const i of items) {
    const v = itemLinkView(ctx, booking, i);
    if (v?.clicks != null) total = (total ?? 0) + v.clicks;
  }
  return { landingUrl: t.landingUrl, destinationHost: landingHost(t.landingUrl), couponCode: t.couponCode, totalClicks: t.landingUrl ? total : null };
}

/**
 * The tracking line's inputs for one account's post text. `placeholder: true` (offer and staff
 * views) shows TRACKED_LINK_PLACEHOLDER where the link will go while the link is not active yet;
 * the publisher passes false — a real post never carries the placeholder.
 */
export function trackingTextFor(
  ctx: TrackingContext,
  booking: { id: string } & LinkBookingState,
  item: LinkableItem,
  opts: { placeholder: boolean },
): TrackingText | null {
  const t = ctx.tracking.get(booking.id);
  if (!hasTracking(t)) return null;
  const row = ctx.links.get(linkKey(booking.id, item.targetType, item.targetId));
  const coupon = row?.couponCode ?? t.couponCode ?? null;
  const active = linkActive(item, booking);
  const url = active && t.landingUrl && row ? linkUrl(row.code) : null;
  const link = url ?? (opts.placeholder && t.landingUrl && !active && linksEnabled() ? TRACKED_LINK_PLACEHOLDER : null);
  return link || coupon ? { link, coupon } : null;
}

export interface OfferTrackingView {
  /** The brand's site ("yourbrand.com"), shown before and after accepting. */
  destinationHost: string | null;
  /** The creator's tracked link — only once they accepted. */
  link: string | null;
  /** The code to mention — only once they accepted (the caption already carries it). */
  coupon: string | null;
}

/** The creator's view: the brand's host before accepting; the link and code after. */
export function offerTrackingView(ctx: TrackingContext, booking: { id: string; status: string }, item: LinkableItem): OfferTrackingView | null {
  const t = ctx.tracking.get(booking.id);
  if (!hasTracking(t) || DEAD_ITEM_STATUSES.includes(item.status)) return null;
  // While links are off no link will appear after accepting, so the page must not promise one.
  const destinationHost = linksEnabled() ? landingHost(t.landingUrl) : null;
  if (!linkActive(item, booking)) return { destinationHost, link: null, coupon: null };
  const row = ctx.links.get(linkKey(booking.id, item.targetType, item.targetId));
  return {
    destinationHost,
    link: t.landingUrl && row ? linkUrl(row.code) : null,
    coupon: row?.couponCode ?? t.couponCode ?? null,
  };
}

/**
 * For the publisher: the tracking line of one queued item (real link or nothing — never the
 * placeholder). Never throws; null when there is nothing to add or anything fails.
 */
export async function postTracking(itemId: string): Promise<TrackingText | null> {
  try {
    const item = await prisma.campaignBookingItem.findUnique({
      where: { id: itemId },
      select: {
        bookingId: true, targetType: true, targetId: true, status: true, creatorDecidedAt: true, creatorDeclineReason: true,
        booking: { select: { id: true, status: true, reviewedById: true } },
      },
    });
    if (!item) return null;
    let ctx = await loadTrackingContext([item.bookingId]);
    if (!ctx.tracking.size) return null;
    ctx = await withLazyLinks(ctx, [{ id: item.booking.id, status: item.booking.status, items: [item] }]);
    return trackingTextFor(ctx, item.booking, item, { placeholder: false });
  } catch (err) {
    warnOnce("post tracking failed", err);
    return null;
  }
}

// ── Link rows ───────────────────────────────────────────────────────────────────────────────

const newCode = () => linkCodeFrom(randomBytes(LINK_CODE_LENGTH));

/**
 * Create the missing link rows of a booking (one per account not refunded) when it has a
 * landing link or a coupon, and — once the booking is approved — freeze every row's code to the
 * code in effect (its own, else the campaign's). Returns how many rows were created.
 * ⚠️ Inside the approve transaction call it through ensureLinksInTx (savepoint).
 */
async function ensureLinksTx(tx: Tx, bookingId: string): Promise<number> {
  const t = await tx.campaignTracking.findUnique({ where: { bookingId }, select: { landingUrl: true, couponCode: true } });
  if (!hasTracking(t)) return 0;
  const booking = await tx.campaignBooking.findUnique({ where: { id: bookingId }, select: { status: true } });
  if (!booking) return 0;
  // Failed items get a row too: staff may still post them by hand, with this link in the text.
  const items = await tx.campaignBookingItem.findMany({
    where: { bookingId, status: { not: "refunded" } },
    select: { targetType: true, targetId: true, platform: true, accountHandle: true },
  });
  const wanted = new Map<string, (typeof items)[number]>();
  for (const i of items) wanted.set(`${i.targetType}|${i.targetId}`, i);
  let created = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const have = await tx.campaignLink.findMany({ where: { bookingId }, select: { targetType: true, targetId: true } });
    const haveKeys = new Set(have.map((h) => `${h.targetType}|${h.targetId}`));
    const missing = [...wanted.entries()].filter(([k]) => !haveKeys.has(k)).map(([, i]) => i);
    if (!missing.length) break;
    // skipDuplicates: a row another reader made meanwhile, or (once in ~10^11) a code that is
    // already taken, is skipped without failing — the loop picks it up with a fresh code.
    const res = await tx.campaignLink.createMany({
      data: missing.map((i) => ({
        code: newCode(),
        bookingId,
        targetType: i.targetType,
        targetId: i.targetId,
        platform: i.platform,
        handle: i.accountHandle ? i.accountHandle.slice(0, 100) : null,
        couponCode: t.couponCode,
      })),
      skipDuplicates: true,
    });
    created += res.count;
    if (res.count === missing.length) break;
  }
  if ((LINK_BOOKING_STATUSES as readonly string[]).includes(booking.status) && t.couponCode) {
    await tx.campaignLink.updateMany({ where: { bookingId, couponCode: null }, data: { couponCode: t.couponCode } });
  }
  return created;
}

/**
 * Inside the approve transaction (before offers and WhatsApp requests go out): create and freeze
 * the link rows behind a SAVEPOINT, so a failure (a missing table on an old database, anything
 * else) only costs the links — the approval still commits.
 */
export async function ensureLinksInTx(tx: Tx, bookingId: string): Promise<number> {
  await tx.$executeRawUnsafe("SAVEPOINT cm_tracked_links");
  try {
    const n = await ensureLinksTx(tx, bookingId);
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT cm_tracked_links");
    return n;
  } catch (err) {
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT cm_tracked_links");
    warnOnce("links not created at approval", err);
    return 0;
  }
}

/** Outside a transaction (admin change, lazy readers). Never throws. */
export async function ensureLinks(bookingId: string): Promise<number> {
  try {
    return await prisma.$transaction((tx) => ensureLinksTx(tx, bookingId));
  } catch (err) {
    warnOnce("links not created", err);
    return 0;
  }
}

// ── The client sets the landing link and codes (before approval) ────────────────────────────

interface TrackingInput {
  landingUrl: string | null;
  couponCode: string | null;
}

function cleanLanding(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const p = landingProblem(v);
  if (p) throw new AppError(400, "INVALID_LINK", p, [{ field: "landingUrl", message: p }]);
  return normalizeLandingUrl(v);
}

function cleanCoupon(raw: string | null | undefined, field = "couponCode"): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const p = couponProblem(v);
  if (p) throw new AppError(400, "INVALID_COUPON", p, [{ field, message: p }]);
  return v;
}

/** Lock the client's booking row (one lock order with approve) and check the window. */
async function lockClientBooking(tx: Tx, clientId: string, bookingId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`SELECT id, status FROM campaign_bookings WHERE id = ${bookingId} AND client_id = ${clientId} FOR UPDATE`;
  const b = rows[0];
  if (!b) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  if (!trackingEditable(b.status)) throw new AppError(409, "TRACKING_LOCKED", b.status === "paid_pending_review" ? IN_REVIEW_MESSAGE : LOCKED_MESSAGE);
  return b;
}

interface TrackingWrite extends TrackingInput {
  previousLandingUrl?: string | null;
  linksOffAt?: Date | null;
  offAt?: Date | null;
}

async function writeTracking(tx: Tx | typeof prisma, bookingId: string, data: TrackingWrite) {
  // A row that only remembers turned-off links, or when everything was taken off, is kept
  // (readers treat it as no tracking).
  if (!data.landingUrl && !data.couponCode && !data.previousLandingUrl && !data.offAt) await tx.campaignTracking.deleteMany({ where: { bookingId } });
  else await tx.campaignTracking.upsert({ where: { bookingId }, create: { bookingId, ...data }, update: data });
}

/**
 * The client's landing link and campaign coupon (null clears). Only before approval; it never
 * resets checkout (nothing priced changes).
 */
export async function setTracking(clientId: string, bookingId: string, input: TrackingInput): Promise<void> {
  const data = { landingUrl: cleanLanding(input.landingUrl), couponCode: cleanCoupon(input.couponCode) };
  await prisma.$transaction(async (tx) => {
    await lockClientBooking(tx, clientId, bookingId);
    if (data.landingUrl && !linksEnabled()) {
      const cur = await tx.campaignTracking.findUnique({ where: { bookingId }, select: { landingUrl: true } });
      if (cur?.landingUrl !== data.landingUrl) throw linksOffError();
    }
    await writeTracking(tx, bookingId, data);
  });
  invalidateLinkCache();
}

/**
 * A landing link may be set or changed only while tracked links are switched on: link rows are
 * made at approval, so a campaign approved while links were off would later show a link (with
 * 0 clicks) that its posts never carried. An unchanged link passes, so the code can still be
 * edited after links were switched off.
 */
function linksOffError() {
  return new AppError(409, "LINKS_OFF", LINKS_OFF_MESSAGE, [{ field: "landingUrl", message: LINKS_OFF_MESSAGE }]);
}
export const LINKS_OFF_MESSAGE = "Tracked links aren't switched on yet — you can still give a coupon code.";

/**
 * One account's own code (null = use the campaign's). Only before approval, and only for an
 * account that is one of the booking's current items. Kept on the account's link row, so it
 * survives re-picking accounts.
 */
export async function setAccountCoupon(clientId: string, bookingId: string, input: { targetType: string; targetId: string; couponCode: string | null }): Promise<void> {
  const coupon = cleanCoupon(input.couponCode);
  await prisma.$transaction(async (tx) => {
    await lockClientBooking(tx, clientId, bookingId);
    const item = await tx.campaignBookingItem.findFirst({
      where: { bookingId, targetType: input.targetType, targetId: input.targetId },
      select: { platform: true, accountHandle: true },
    });
    if (!item) throw new AppError(404, "NOT_IN_CAMPAIGN", "That account isn't in this campaign.");
    const where = { bookingId_targetType_targetId: { bookingId, targetType: input.targetType, targetId: input.targetId } };
    const existing = await tx.campaignLink.findUnique({ where, select: { id: true } });
    if (existing) {
      await tx.campaignLink.update({ where: { id: existing.id }, data: { couponCode: coupon } });
      return;
    }
    if (!coupon) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await tx.campaignLink.createMany({
        data: [{ code: newCode(), bookingId, targetType: input.targetType, targetId: input.targetId, platform: item.platform, handle: item.accountHandle?.slice(0, 100) ?? null, couponCode: coupon }],
        skipDuplicates: true,
      });
      if (res.count === 1) return;
      // Skipped: a code collision (retry) or the row appeared meanwhile (set its code).
      const now = await tx.campaignLink.findUnique({ where, select: { id: true } });
      if (now) {
        await tx.campaignLink.update({ where: { id: now.id }, data: { couponCode: coupon } });
        return;
      }
    }
    throw new AppError(503, "TRY_AGAIN", "We couldn't save the code just now — try again.");
  });
  invalidateLinkCache();
}

// ── Staff change the link after approval ────────────────────────────────────────────────────

/**
 * Admin: change the landing link at any time (every account's tracked link then opens the new
 * page — the links in live posts stay the same), or clear it — the kill switch for abuse, which
 * turns every link of the booking off and needs `disableLinks: true` (else 409 LINKS_LIVE).
 * `couponCode` (when sent) changes the campaign code; codes already frozen on accounts stay.
 * Logged on the booking; creators who accepted are emailed when the destination changes.
 */
export async function setAdminTracking(
  staffId: string,
  bookingId: string,
  input: { landingUrl: string | null; couponCode?: string | null; disableLinks?: boolean },
): Promise<void> {
  const b = await prisma.campaignBooking.findUnique({ where: { id: bookingId }, select: { id: true, brand: true, status: true } });
  if (!b) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  const landing = cleanLanding(input.landingUrl);
  const couponSent = input.couponCode !== undefined;
  const coupon = couponSent ? cleanCoupon(input.couponCode) : undefined;
  const cur = await prisma.campaignTracking.findUnique({
    where: { bookingId },
    select: { landingUrl: true, couponCode: true, previousLandingUrl: true, linksOffAt: true, offAt: true },
  });
  const inLinkStatus = (LINK_BOOKING_STATUSES as readonly string[]).includes(b.status);
  if (landing && landing !== (cur?.landingUrl ?? null) && !linksEnabled()) throw linksOffError();
  if (!landing && cur?.landingUrl && input.disableLinks !== true && inLinkStatus) {
    throw new AppError(409, "LINKS_LIVE", "Clearing the link turns off every account's tracked link in this campaign at once. Tick “Turn the links off” to do that.");
  }
  const now = new Date();
  // (Not hasTracking: its type guard would narrow `cur` away in the false branch.)
  const onBefore = !!cur && (!!cur.landingUrl || !!cur.couponCode);
  const couponNext = couponSent ? coupon ?? null : cur?.couponCode ?? null;
  const next = {
    landingUrl: landing,
    couponCode: couponNext,
    // Turning the links off remembers where they went, and when: posts already up carry them, so
    // they may be turned back on later. A link in effect again needs no memory.
    previousLandingUrl: landing ? null : inLinkStatus && cur?.landingUrl ? cur.landingUrl : cur?.previousLandingUrl ?? null,
    linksOffAt: landing ? null : inLinkStatus && cur?.landingUrl ? now : cur?.linksOffAt ?? null,
    // The link and the code both gone after approval: posts that start from now on carry neither.
    offAt: landing || couponNext ? null : inLinkStatus && onBefore ? now : cur?.offAt ?? null,
  };
  // A link or code can't reach posts that may already carry their text: rows made now would report
  // a link (with 0 clicks) or a code those posts never had.
  //  • A FIRST link: every post already started lacks it.
  //  • Links turned back on: the posts that started while they were off lack them.
  //  • A campaign code: a post lacks it unless its account's own code was in its text — tracking
  //    was in effect when the post started (it still is, or the post started before the link and
  //    code were both taken off).
  // A creator's post starts when its text is fixed for the creator: when they accept it for us to
  // publish, or — at a time we don't know, so now — while they are deciding or posting it by hand.
  // Any other post whose start time is unknown (being published, or with our team to post by hand)
  // counts as started now. Every way back on is guarded like this, so a post that started while
  // tracking was off can never be credited with a link or code, and we never ADD a link or code to
  // a post a creator has in front of them or has accepted (creator terms §3 and §5). Taking them
  // away (links off, or link and code both removed) still changes a post not yet up: that is the
  // kill switch, and creators are emailed whenever it takes a link or code out of a post of theirs
  // that isn't up yet (creator terms §5; notifyTrackingChange).
  const restoresLink = !cur?.landingUrl && !!cur?.previousLandingUrl && !!landing;
  const addsLink = !cur?.landingUrl && !cur?.previousLandingUrl && !!landing;
  const addsCode = !cur?.couponCode && !!couponNext;
  if ((addsLink || restoresLink || addsCode) && inLinkStatus) {
    const started = await startedItems(bookingId);
    const startedSince = (p: StartedItem, at: Date | null) => at == null || p.postedAt == null || p.postedAt >= at;
    let lacking: StartedItem[] = [];
    let what = "";
    if (addsLink) {
      lacking = started;
      what = "a link";
    } else if (restoresLink) {
      lacking = started.filter((p) => startedSince(p, cur?.linksOffAt ?? null));
      what = "the link";
    }
    if (!lacking.length && addsCode && started.length) {
      const rows = await prisma.campaignLink.findMany({ where: { bookingId, couponCode: { not: null } }, select: { targetType: true, targetId: true } });
      const coded = new Set(rows.map((r) => `${r.targetType}|${r.targetId}`));
      const carried = (p: StartedItem) => coded.has(`${p.targetType}|${p.targetId}`) && (onBefore || (!!cur?.offAt && !startedSince(p, cur.offAt)));
      lacking = started.filter((p) => !carried(p));
      what = "a code";
    }
    if (lacking.length) {
      const n = lacking.length;
      throw new AppError(
        409,
        "POSTS_ALREADY_LIVE",
        restoresLink && what === "the link"
          ? `${n === 1 ? "A post of this campaign" : `${n} posts of this campaign`} went up (or may have) since the links were turned off, ${n === 1 ? "is" : "are"} being published, or ${n === 1 ? "is with a creator who is deciding, posting it by hand or accepted it" : "are with creators who are deciding, posting them by hand or accepted them"} since then — ${n === 1 ? "it" : "they"} might not carry the link, so the links can't be turned back on now.`
          : `${n === 1 ? "A post of this campaign is" : `${n} posts of this campaign are`} already live, being published, ${n === 1 ? "with a creator who is deciding or has accepted it" : "with creators who are deciding or have accepted them"}, or with someone to post by hand — ${n === 1 ? "it is up, or might go up," : "they are up, or might go up,"} without ${what}, so ${what} can't be added now.`,
      );
    }
  }
  await writeTracking(prisma, bookingId, next);
  invalidateLinkCache();

  const oldHost = landingHost(cur?.landingUrl ?? null);
  const newHost = landingHost(landing);
  const notes: string[] = [];
  if ((cur?.landingUrl ?? null) !== landing) {
    // Same site, another page: name the pages, or the note would say "example.com (was example.com)".
    const sameHost = !!landing && !!cur?.landingUrl && oldHost === newHost;
    notes.push(
      !landing
        ? `Tracked links turned off${oldHost ? ` (they opened ${oldHost})` : ""}`
        : sameHost
          ? `Tracked links now open ${landing} (was ${cur!.landingUrl})`
          : `Tracked links now open ${newHost ?? landing}${oldHost ? ` (was ${oldHost})` : ""}`,
    );
  }
  if (couponSent && (cur?.couponCode ?? null) !== next.couponCode) notes.push(next.couponCode ? `Campaign code set to ${next.couponCode}` : "Campaign code removed");
  if (notes.length) {
    try {
      // The column is TEXT: a same-site note names two links of up to 600 characters each.
      await prisma.campaignBookingEvent.create({ data: { bookingId, actorType: "staff", actorId: staffId, note: notes.join(" · ").slice(0, 4000) } });
    } catch (err) {
      warnOnce("tracking event not logged", err);
    }
  }
  if (inLinkStatus) await ensureLinks(bookingId);
  // Creators are told when their link opens elsewhere, is turned off or works again, and when the
  // code comes out of the campaign or back (no link either way): creator terms §5 promises an email
  // whenever a withdrawn link or code is taken out of a post that isn't up yet. A first link needs no
  // email: no creator has a post of this campaign in front of them yet (that is refused above), and
  // the publisher puts the link into the posts it makes.
  if (inLinkStatus) {
    const wasOn = !!cur?.landingUrl || !!cur?.couponCode;
    const isOn = !!landing || !!next.couponCode;
    const noLink = !landing && !cur?.landingUrl;
    const change: TrackingChange | null = restoresLink
      ? "restored"
      : oldHost && oldHost !== newHost
        ? newHost
          ? "moved"
          : "off"
        : noLink && wasOn && !isOn
          ? "code_off"
          : noLink && !wasOn && isOn
            ? "code_back"
            : null;
    if (change) {
      const before = { landingUrl: cur?.landingUrl ?? null, couponCode: cur?.couponCode ?? null };
      const after = { landingUrl: next.landingUrl, couponCode: next.couponCode };
      void notifyTrackingChange(bookingId, b.brand, newHost, change, before, after).catch((err) => warnOnce("link change email failed", err));
    }
  }
}

/**
 * Why the publisher hands a post to our team when the platform may already hold it (its caption
 * fixed): Meta didn't confirm a Facebook post. The other such hand-overs keep a container or a
 * platform id (Instagram "published but no link", a reel still processing, a YouTube upload kept
 * private). Prefix of publish.service FB_UNCONFIRMED.
 */
const MAY_BE_POSTED_PREFIXES = ["Meta didn't confirm the Facebook post"];

/** postedAt: when the post's text was fixed (went live, or a creator accepted it for us to publish); null = unknown, counts as now. */
type StartedItem = { targetType: string; targetId: string; status: string; postedAt: Date | null };

/**
 * Posts of a booking that may already carry the text they were given: live (postedAt is when it
 * went live), accepted by their creator for us to publish (postedAt is when they accepted: the
 * text they accepted is the text we must post), or — at a time we don't know — being published
 * (the platform holds the caption, or the publisher is posting it right now), handed to our team
 * after the platform may already have taken it, offered to a creator who is still deciding (the
 * WhatsApp request and the offer page show the text as it was when they were sent or opened), or
 * accepted by a creator to post by hand. We never add a link or code to a creator's post once
 * they have it in front of them (creator terms §3 and §5), even though the publisher would put
 * it into the post.
 */
async function startedItems(bookingId: string): Promise<StartedItem[]> {
  const now = new Date();
  const rows = await prisma.campaignBookingItem.findMany({
    where: {
      bookingId,
      OR: [
        { status: { in: [...LIVE_ITEM_STATUSES] } },
        { status: "queued", containerId: { not: null } },
        { status: "queued", lockedUntil: { gt: now } },
        {
          targetType: "creator_asset",
          creatorDeclineReason: null,
          OR: [{ status: "awaiting_creator" }, { status: { in: ["manual_pending", "queued"] }, creatorDecidedAt: { not: null } }],
        },
        {
          status: "manual_pending",
          targetType: { not: "creator_asset" },
          OR: [{ containerId: { not: null } }, { remotePostId: { not: null } }, ...MAY_BE_POSTED_PREFIXES.map((p) => ({ lastError: { startsWith: p } }))],
        },
      ],
    },
    select: { targetType: true, targetId: true, status: true, postedAt: true, creatorDecidedAt: true, containerId: true, lockedUntil: true },
  });
  return rows.map((r) => {
    const live = (LIVE_ITEM_STATUSES as readonly string[]).includes(r.status);
    // Accepted, waiting for us, and the publisher hasn't started: its text is the one accepted.
    const acceptedForUs =
      r.targetType === "creator_asset" && r.status === "queued" && r.creatorDecidedAt != null && r.containerId == null && !(r.lockedUntil && r.lockedUntil > now);
    return {
      targetType: r.targetType,
      targetId: r.targetId,
      status: r.status,
      postedAt: live ? r.postedAt : acceptedForUs ? r.creatorDecidedAt : null,
    };
  });
}

/**
 * For staff: the link that was turned off (and when), so it can be turned back on. null when no
 * link was turned off, or a link is in effect again. Never throws.
 */
export async function turnedOffLink(bookingId: string): Promise<{ landingUrl: string; at: Date | null } | null> {
  try {
    const t = await prisma.campaignTracking.findUnique({ where: { bookingId }, select: { landingUrl: true, previousLandingUrl: true, linksOffAt: true } });
    return t && !t.landingUrl && t.previousLandingUrl ? { landingUrl: t.previousLandingUrl, at: t.linksOffAt } : null;
  } catch (err) {
    warnOnce("tracking read failed", err);
    return null;
  }
}

type TrackingChange = "moved" | "off" | "restored" | "code_off" | "code_back";

/** Notes (publish.service) on a post handed to a person after the publisher may already have put it up. */
const MAY_BE_UP_NOTES = ["Instagram published the post", "Meta didn't confirm the Facebook post", "Facebook is still processing the reel"];

/**
 * A post whose text the platform may already hold, so a change to the link or code no longer
 * reaches it: queued with the publisher with its container made (not an Instagram carousel's
 * children, "c:…": the caption comes with the parent, made later from the text of that moment) or
 * a step under way; or handed to a person after it may already have gone up. A post handed back
 * to be posted by hand is NOT fixed, whatever container it kept: the creator copies the current
 * text from their booking page.
 */
function textFixed(
  i: { status: string; containerId: string | null; remotePostId: string | null; lockedUntil: Date | null; lastError: string | null },
  now: Date,
): boolean {
  if (i.status === "queued") {
    return (i.containerId != null && !i.containerId.startsWith("c:")) || i.remotePostId != null || (i.lockedUntil != null && i.lockedUntil > now);
  }
  if (i.status === "manual_pending") return i.remotePostId != null || MAY_BE_UP_NOTES.some((pre) => !!i.lastError?.startsWith(pre));
  return false;
}

/**
 * Creators told about a change to the campaign's tracked link or coupon code, after it was saved.
 * Each creator post's tracking line — "Use code X" unless the caption already names it, the link
 * only where it can be tapped — is compared before and after. A post whose line changes and that
 * isn't up yet gets the email creator terms §5 promises ("we may take it out of a post that isn't
 * up yet; we email you when we do"): accepted posts, and posts still waiting for the creator's
 * answer (a request they got earlier shows the old text). A post the publisher has started, or
 * that may already be up, keeps its text and is left out. Creators who accepted also hear when
 * the link itself opens elsewhere, goes off or works again (it may be in their bio, a story or a
 * post already up).
 */
async function notifyTrackingChange(bookingId: string, brand: string, host: string | null, change: TrackingChange, before: TrackingRow, after: TrackingRow) {
  const booking = await prisma.campaignBooking.findUnique({ where: { id: bookingId }, select: { id: true, status: true, reviewedById: true, caption: true } });
  if (!booking) return;
  const items = await prisma.campaignBookingItem.findMany({
    where: { bookingId, targetType: "creator_asset", creatorId: { not: null }, creatorDeclineReason: null, status: { notIn: DEAD_ITEM_STATUSES } },
    select: {
      id: true, creatorId: true, accountName: true, targetType: true, targetId: true, platform: true, format: true, status: true,
      creatorDecidedAt: true, creatorDeclineReason: true, containerId: true, remotePostId: true, lockedUntil: true, lastError: true, captionOverride: true,
    },
    orderBy: [{ createdAt: "asc" }, { accountName: "asc" }, { id: "asc" }],
  });
  if (!items.length) return;
  const links = new Map<string, LinkRow>();
  for (const r of await prisma.campaignLink.findMany({ where: { bookingId }, select: LINK_SELECT })) links.set(linkKey(bookingId, r.targetType, r.targetId), r);
  // The parts of the line we add under this post's caption, under a given link and code.
  const lineOf = (t: TrackingRow, i: (typeof items)[number]) => {
    const tt = trackingTextFor({ tracking: new Map([[bookingId, t]]), links }, booking, i, { placeholder: true });
    const caption = i.captionOverride ?? booking.caption ?? "";
    return {
      code: !!tt?.coupon && !captionHasCode(caption, tt.coupon),
      link: !!tt?.link && linkTappable(i.platform, i.format) && !caption.includes(tt.link),
    };
  };
  type Part = { pages: string[]; link: boolean; code: boolean };
  type Who = { accepted: string[]; live: boolean; ids: string[]; gone: Part; back: Part; deciding: Part };
  const part = (): Part => ({ pages: [], link: false, code: false });
  const add = (p: Part, page: string, link: boolean, code: boolean) => {
    if (!link && !code) return;
    p.pages.push(page);
    p.link ||= link;
    p.code ||= code;
  };
  const now = new Date();
  const byCreator = new Map<string, Who>();
  for (const i of items) {
    const accepted = i.creatorDecidedAt != null;
    const deciding = !accepted && i.status === "awaiting_creator";
    if (!accepted && !deciding) continue;
    const w = byCreator.get(i.creatorId!) ?? { accepted: [], live: false, ids: [], gone: part(), back: part(), deciding: part() };
    byCreator.set(i.creatorId!, w);
    w.ids.push(i.id);
    const live = (LIVE_ITEM_STATUSES as readonly string[]).includes(i.status);
    if (accepted) w.accepted.push(i.accountName);
    if (live) w.live = true;
    if (live || textFixed(i, now)) continue;
    const was = lineOf(before, i);
    const now_ = lineOf(after, i);
    if (deciding) add(w.deciding, i.accountName, was.link && !now_.link, was.code && !now_.code);
    else {
      add(w.gone, i.accountName, was.link && !now_.link, was.code && !now_.code);
      add(w.back, i.accountName, !was.link && now_.link, !was.code && now_.code);
    }
  }
  const linkNews = change === "moved" || change === "off" || change === "restored";
  const what = (p: Part) => (p.link && p.code ? "the link and the coupon code" : p.link ? "the link" : "the coupon code");
  const pagesOf = (names: string[]) => [...new Set(names)].map((n) => esc(n)).join(", ");
  const para = (text: string) => `<p style="margin:0 0 12px">${text}</p>`;
  const b = `<b>${esc(brand)}</b>`;
  const to = `<b>${esc(host ?? "the brand's page")}</b>`;
  for (const [creatorId, w] of byCreator) {
    const tellsLink = linkNews && w.accepted.length > 0;
    if (!tellsLink && !w.gone.pages.length && !w.back.pages.length && !w.deciding.pages.length) continue;
    const c = await prisma.creator.findUnique({ where: { id: creatorId }, select: { email: true, name: true, status: true } });
    if (!c || c.status === "closed") continue;
    const paras = [para(`Hi ${esc(c.name)},`)];
    const pages = pagesOf(w.accepted);
    if (tellsLink && change === "moved") {
      paras.push(para(`The tracked link in your post for ${b} on ${pages} now opens ${to}. You don't need to change anything — your link stays the same.`));
    } else if (tellsLink && change === "off") {
      paras.push(para(`The tracked link in your post for ${b} on ${pages} has been turned off. If you added it to your bio or a story, you can take it down.`));
    } else if (tellsLink && change === "restored") {
      paras.push(para(`The tracked link in your post for ${b} on ${pages} works again and opens ${to}. It is the same link: if you took it down from your bio or a story, you can put it back.`));
    } else if (change === "off") {
      paras.push(para(`${b} has turned off its tracked link.`));
    } else if (change === "code_off") {
      paras.push(para(`${b} has taken its coupon code out of the campaign.`));
    } else if (change === "code_back") {
      paras.push(para(`${b} has put its coupon code back in the campaign.`));
    }
    if (w.gone.pages.length) {
      paras.push(para(`Your post on ${pagesOf(w.gone.pages)} isn't up yet, so it goes up without ${what(w.gone)}. If you post it yourself, copy the text again from your booking page.`));
    }
    if (w.back.pages.length) paras.push(para(`Your post on ${pagesOf(w.back.pages)} isn't up yet, so it goes up with ${what(w.back)} again.`));
    if (w.deciding.pages.length) {
      paras.push(
        para(
          `You haven't answered the booking for ${b} on ${pagesOf(w.deciding.pages)} yet. If you accept, the post goes up without ${what(w.deciding)}. A request we sent you earlier may still show the old text, so check the post on your booking page first.`,
        ),
      );
    }
    if (w.live && (change === "off" || change === "code_off")) paras.push(para("Posts already up stay as they are — please don't edit them."));
    if (change === "off" || change === "code_off") paras.push(para("The rest of the booking is unchanged."));
    const codeNews = change === "code_off" || change === "code_back";
    await sendCreatorEmail(
      c.email,
      change === "moved"
        ? `The link for ${brand} now opens ${host}`
        : change === "off"
          ? `The link for ${brand} was turned off`
          : change === "restored"
            ? `The link for ${brand} works again`
            : change === "code_off"
              ? `The coupon code for ${brand} was taken out`
              : `The coupon code for ${brand} is back`,
      codeNews ? "Your coupon code changed" : "Your tracked link changed",
      `${paras.join("")}<p style="margin:18px 0">${button(creatorLink(w.ids.length === 1 ? `/offers/view?id=${w.ids[0]}` : "/offers"), "See your booking")}</p>`,
      { replyTo: CREATOR_SUPPORT_EMAIL },
    );
  }
}

// ── The redirect (/go/:code) ────────────────────────────────────────────────────────────────

export type LinkLookup = { kind: "redirect"; url: string; linkId: string } | { kind: "inactive" };
export type VisitResult = { kind: "redirect"; url: string; linkId: string; counted: boolean } | { kind: "not_found" } | { kind: "busy" };

const LOOKUP_TTL_MS = 60_000;
const LAST_GOOD_MAX = 5000;
const LAST_GOOD_FRESH_MS = 10 * MIN;
const LOOKUP_SLOW_MS = 2000;

const lookupMemo = createSingleFlightMemo({ ttlMs: LOOKUP_TTL_MS, maxEntries: 5000 });
/** Codes we resolved to a redirect, newest last (an LRU by delete + set). No TTL; served ≤10 min stale. */
const lastGood = new Map<string, { url: string; linkId: string; seenAt: number }>();

/** Clear the memo and the last-good map: after setTracking, reject, refund and an admin change. */
export function invalidateLinkCache(): void {
  lookupMemo.clear();
  lastGood.clear();
}

function rememberGood(code: string, r: { url: string; linkId: string }, now: number) {
  lastGood.delete(code);
  lastGood.set(code, { url: r.url, linkId: r.linkId, seenAt: now });
  while (lastGood.size > LAST_GOOD_MAX) {
    const oldest = lastGood.keys().next().value;
    if (oldest === undefined) break;
    lastGood.delete(oldest);
  }
}

/** One code → where it sends people now, or inactive. Re-checks everything on every lookup. */
async function lookupLink(code: string): Promise<LinkLookup> {
  const link = await prisma.campaignLink.findUnique({
    where: { code },
    select: { id: true, bookingId: true, targetType: true, targetId: true, platform: true, handle: true },
  });
  if (!link) return { kind: "inactive" };
  const [booking, tracking, item] = await Promise.all([
    prisma.campaignBooking.findUnique({ where: { id: link.bookingId }, select: { id: true, status: true, reviewedById: true, brand: true } }),
    prisma.campaignTracking.findUnique({ where: { bookingId: link.bookingId }, select: { landingUrl: true } }),
    prisma.campaignBookingItem.findFirst({
      where: { bookingId: link.bookingId, targetType: link.targetType, targetId: link.targetId },
      select: { targetType: true, status: true, creatorDecidedAt: true, creatorDeclineReason: true },
    }),
  ]);
  if (!booking || !item || !tracking?.landingUrl) return { kind: "inactive" };
  if (!linkActive(item, booking)) return { kind: "inactive" };
  // A row written by an older version must pass today's rules too.
  if (landingProblem(tracking.landingUrl)) return { kind: "inactive" };
  const url = withUtm(normalizeLandingUrl(tracking.landingUrl), {
    source: link.platform,
    medium: UTM_MEDIUM,
    campaign: `${utmSlug(booking.brand, "campaign")}-${booking.id.slice(0, 6)}`,
    content: link.handle ?? null,
  });
  return { kind: "redirect", url, linkId: link.id };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("lookup took too long")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// Per-visitor soft limit (req.ip is the visitor behind go.digitalsukoon.com — the nginx site sets
// it from Cloudflare's ranges). Bounded maps; a restart simply starts fresh.
const visitorHits = new Map<string, { start: number; n: number }>();
const VISITOR_MAX_KEYS = 20_000;
const visitorLimit = () => envInt("TRACKED_LINK_VISITOR_MAX", 300);

/**
 * Over the bound, drop the oldest keys (a Map keeps insertion order, and both maps re-insert a key
 * when its window starts again) — O(1) per visit. Expired entries are swept by sweepVisitMaps from
 * the 30-second click flush, never on the visitor's request.
 */
function trimOldest<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Drop the visitors whose minute is over and the clicks whose 30 minutes are over. */
export function sweepVisitMaps(now = Date.now()): void {
  for (const [k, v] of visitorHits) if (now - v.start >= MIN) visitorHits.delete(k);
  for (const [k, until] of recentClicks) if (until <= now) recentClicks.delete(k);
}

/**
 * Who a visitor is, for the per-visitor limit and one-click-per-visitor: the IPv4 address, or the
 * IPv6 /64 (one home or one server gets a whole /64, so rotating addresses inside it must not
 * look like new people). An IPv4-mapped IPv6 address is its IPv4 address.
 */
export function visitorKey(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim();
  if (!raw) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  if (mapped) return mapped[1];
  const addr = raw.split("%")[0].toLowerCase(); // a zone id ("fe80::1%eth0") is not part of the address
  if (!isIPv6(addr)) return raw;
  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An embedded IPv4 tail ("…:1.2.3.4") stands for two groups.
  const width = (xs: string[]) => xs.reduce((n, x) => n + (x.includes(".") ? 2 : 1), 0);
  const groups = tail == null ? left : [...left, ...Array<string>(Math.max(0, 8 - width(left) - width(right))).fill("0"), ...right];
  const prefix = groups.slice(0, 4).map((g) => (g.includes(".") ? g : parseInt(g || "0", 16).toString(16)));
  while (prefix.length < 4) prefix.push("0");
  return `${prefix.join(":")}::/64`;
}

function overVisitorLimit(key: string, now: number): boolean {
  let v = visitorHits.get(key);
  if (!v || now - v.start >= MIN) {
    visitorHits.delete(key);
    v = { start: now, n: 0 };
    visitorHits.set(key, v);
    trimOldest(visitorHits, VISITOR_MAX_KEYS);
  }
  v.n++;
  return v.n > visitorLimit();
}

// One click per (link, visitor) per 30 minutes.
const recentClicks = new Map<string, number>();
const RECENT_CLICK_MS = 30 * MIN;
const RECENT_CLICK_MAX = 50_000;

function firstVisitInWindow(linkId: string, visitor: string, now: number): boolean {
  const k = `${linkId}|${visitor}`;
  const until = recentClicks.get(k);
  if (until != null && until > now) return false;
  recentClicks.delete(k);
  recentClicks.set(k, now + RECENT_CLICK_MS);
  trimOldest(recentClicks, RECENT_CLICK_MAX);
  return true;
}

// The click buffer: linkId → IST day → { n, last click }. Written by flushClicks().
const clickBuffer = new Map<string, Map<string, { n: number; t: number }>>();
const BUFFER_MAX_LINKS = 10_000;
let lastDropWarn = 0;

function bufferClick(linkId: string, now: number): boolean {
  let days = clickBuffer.get(linkId);
  if (!days) {
    if (clickBuffer.size >= BUFFER_MAX_LINKS) {
      if (now - lastDropWarn > MIN) {
        lastDropWarn = now;
        console.warn(`[tracked-links] click buffer full (${BUFFER_MAX_LINKS} links) — clicks dropped until the next flush`);
      }
      return false;
    }
    days = new Map();
    clickBuffer.set(linkId, days);
  }
  const day = dateToIST(new Date(now));
  const cur = days.get(day);
  if (cur) {
    cur.n++;
    cur.t = Math.max(cur.t, now);
  } else days.set(day, { n: 1, t: now });
  return true;
}

/**
 * Resolve one visit. Bots and HEAD requests are redirected but not counted; over the per-visitor
 * limit a code resolved within the last 10 minutes still redirects (not counted) and any other
 * code gets the busy page; a lookup that fails or takes over 2 s falls back the same way.
 */
export async function resolveVisit(
  code: string,
  visit: { ip: string; userAgent: string | null | undefined; method: string },
  now = Date.now(),
): Promise<VisitResult> {
  if (!LINK_CODE_RE.test(code) || !linksEnabled()) return { kind: "not_found" };
  const fromLastGood = (): VisitResult => {
    const g = lastGood.get(code);
    return g && now - g.seenAt <= LAST_GOOD_FRESH_MS ? { kind: "redirect", url: g.url, linkId: g.linkId, counted: false } : { kind: "busy" };
  };
  const visitor = visitorKey(visit.ip);
  if (overVisitorLimit(visitor, now)) return fromLastGood();

  let r: LinkLookup;
  let fallback = false;
  try {
    r = await withTimeout(lookupMemo.memo(code, () => lookupLink(code)), LOOKUP_SLOW_MS);
  } catch (err) {
    warnOnce("redirect lookup failed", err);
    const g = fromLastGood();
    if (g.kind !== "redirect") return g;
    r = { kind: "redirect", url: g.url, linkId: g.linkId };
    fallback = true;
  }
  if (r.kind !== "redirect") {
    lastGood.delete(code);
    return { kind: "not_found" };
  }
  if (!fallback) rememberGood(code, r, now);
  const person = visit.method === "GET" && !isLikelyBot(visit.userAgent);
  const counted = person && firstVisitInWindow(r.linkId, visitor, now) && bufferClick(r.linkId, now);
  return { kind: "redirect", url: r.url, linkId: r.linkId, counted };
}

// ── Writing the clicks ──────────────────────────────────────────────────────────────────────

let flushing: Promise<{ links: number; clicks: number; failed: boolean }> | null = null;

function mergeBack(snapshot: Map<string, Map<string, { n: number; t: number }>>) {
  for (const [linkId, days] of snapshot) {
    let cur = clickBuffer.get(linkId);
    if (!cur) {
      if (clickBuffer.size >= BUFFER_MAX_LINKS) continue;
      cur = new Map();
      clickBuffer.set(linkId, cur);
    }
    for (const [day, v] of days) {
      const c = cur.get(day);
      if (c) {
        c.n += v.n;
        c.t = Math.max(c.t, v.t);
      } else cur.set(day, { ...v });
    }
  }
}

/**
 * Write the buffered clicks: swap the buffer out, then ONE transaction of two set-based
 * statements (totals + per-day rows). A failure puts the counts back (bounded) for the next
 * flush. Rows of links deleted meanwhile are skipped (the JOIN), never fail the batch.
 */
export async function flushClicks(): Promise<{ links: number; clicks: number; failed: boolean }> {
  if (flushing) return flushing;
  sweepVisitMaps();
  flushing = (async () => {
    if (clickBuffer.size === 0) return { links: 0, clicks: 0, failed: false };
    const snapshot = new Map(clickBuffer);
    clickBuffer.clear();
    const ids: string[] = [];
    const totals: number[] = [];
    const lasts: string[] = [];
    const dayIds: string[] = [];
    const dayKeys: string[] = [];
    const dayNs: number[] = [];
    let clicks = 0;
    for (const [linkId, days] of snapshot) {
      let n = 0;
      let t = 0;
      for (const [day, v] of days) {
        n += v.n;
        t = Math.max(t, v.t);
        dayIds.push(linkId);
        dayKeys.push(day);
        dayNs.push(v.n);
      }
      ids.push(linkId);
      totals.push(n);
      lasts.push(new Date(t).toISOString());
      clicks += n;
    }
    try {
      await prisma.$transaction([
        prisma.$executeRaw`
          UPDATE campaign_links l
             SET clicks = l.clicks + u.n,
                 last_click_at = GREATEST(COALESCE(l.last_click_at, (u.t::timestamptz AT TIME ZONE 'UTC')), (u.t::timestamptz AT TIME ZONE 'UTC'))
            FROM unnest(${ids}::text[], ${totals}::int[], ${lasts}::text[]) AS u(id, n, t)
           WHERE l.id = u.id`,
        prisma.$executeRaw`
          INSERT INTO campaign_link_days (link_id, day, clicks)
          SELECT u.id, u.day::date, u.n
            FROM unnest(${dayIds}::text[], ${dayKeys}::text[], ${dayNs}::int[]) AS u(id, day, n)
            JOIN campaign_links l ON l.id = u.id
          ON CONFLICT (link_id, day) DO UPDATE SET clicks = campaign_link_days.clicks + EXCLUDED.clicks`,
      ]);
      return { links: ids.length, clicks, failed: false };
    } catch (err) {
      mergeBack(snapshot);
      warnOnce("click flush failed (kept for the next flush)", err);
      return { links: ids.length, clicks, failed: true };
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/**
 * On shutdown: wait for a flush already under way (it covers only the clicks it took), then write
 * the rest — clicks that came after it, and its own if it failed and put them back. Never throws.
 */
export async function flushForExit(): Promise<void> {
  if (flushing) await flushing.catch(() => undefined);
  await flushClicks().catch(() => undefined);
}

let flusherStarted = false;

/**
 * Cron entry (cron/marketplace.cron.ts, at boot): write clicks every 30 s, and once more on
 * SIGINT / SIGTERM (pm2 restart) with a 1 s limit before exiting. Never call it from tests.
 */
export function startClickFlusher(): void {
  if (flusherStarted) return;
  flusherStarted = true;
  setInterval(() => {
    void flushClicks().catch(() => undefined);
  }, 30_000).unref();
  const onSignal = () => {
    const exit = () => process.exit(0);
    const timer = setTimeout(exit, 1000);
    void flushForExit().finally(() => {
      clearTimeout(timer);
      exit();
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

/** The visitor pages: tiny, inline, no external assets. */
function page(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f6f7;color:#111;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif"><main style="max-width:420px;padding:32px 24px;text-align:center"><h1 style="margin:0 0 8px;font-size:20px">${title}</h1><p style="margin:0;color:#555;line-height:1.5">${message}</p></main></body></html>`;
}
export const LINK_NOT_FOUND_PAGE = page("This link isn't active", "This link isn't active any more.");
export const LINK_BUSY_PAGE = page("Try again in a minute", "Too many visits right now — try again in a minute.");

/** Tests only. */
export function __resetTrackingForTesting(): void {
  invalidateLinkCache();
  visitorHits.clear();
  recentClicks.clear();
  clickBuffer.clear();
  lastWarn.clear();
  lastDropWarn = 0;
}

/** Tests only: what the click buffer holds (linkId → day → clicks). */
export function __clickBufferForTesting(): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [id, days] of clickBuffer) out[id] = Object.fromEntries([...days].map(([d, v]) => [d, v.n]));
  return out;
}
