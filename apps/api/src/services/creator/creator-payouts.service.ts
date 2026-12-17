/**
 * Creator earnings and payouts (creator marketplace F2, 2026-12-14).
 *
 * A creator's post earns its payout (`campaign_booking_items.creator_payout_paise`, frozen at
 * checkout) once it is live. An admin pays creators by hand (bank transfer / UPI) and RECORDS the
 * payment on the payout desk against the posts it covers; the creator sees what is waiting, what
 * was paid and when on their Earnings page.
 *
 * ⚠️ THE RULES THIS FILE EXISTS TO KEEP
 *  • A post is paid at most once. `creator_payout_items.active_item_id` is UNIQUE: while a payment
 *    stands it holds the post's id, so two admins recording at once cannot both pay it — the loser
 *    gets 409 ALREADY_PAID. A void sets it back to NULL in the same transaction as the status change.
 *  • The server decides the money: gross = the posts' amounts (each at most the post's frozen
 *    payout); staff send only GST (GST-registered creators only), TDS and the per-post reductions.
 *    net = gross + GST − TDS. Integers (paise) only.
 *  • "Payable" is strict (live, has a link, a payout amount, not declined, the booking still
 *    approved / publishing / completed / partially published). Every other live, unpaid post of the
 *    creator goes to "needs a decision" and is paid only when the admin confirms it by id.
 *  • A recorded payment freezes who and where: the tax route, hint and details, the TDS section,
 *    the creator's invoice, the account paid (hint + encrypted copy) and the link paid for. History,
 *    the CSV, the creator's Earnings page and the emails read only these frozen columns.
 *  • Privacy: the creator never sees the client's price, the client, the margin, the booking's
 *    internal name or staff's void reason (they get a fixed sentence). Full account numbers appear
 *    only on the admin desk and in the admin CSV, and each desk reveal / export is audit-logged.
 *    Full tax numbers also appear on the admin creator page (owner decision, 2026-11-12: admins
 *    pay the creator), which is not audit-logged.
 *  • Emails never block a record or a void; `emailed_at` is stamped only after a send went out.
 */
import { randomBytes } from "crypto";
import { prisma, Prisma } from "@dashmani/db";
import { dateToIST, formatLabelFor, LIVE_ITEM_STATUSES, todayIST } from "@dashmani/shared";
import { addDaysYmd, expectedPayDay, indianFyStart, PAYOUT_MODE_LABELS, type PayoutMode } from "@dashmani/shared/src/campaign/marketplace";
import { linkCodeFrom } from "@dashmani/shared/src/campaign/links";
import { PAYOUT_FLOOR_DAY, PAYOUT_MAX_PAISE, type RecordPayoutInput } from "@dashmani/shared/src/validators/marketplace";
import { TDS_RATES } from "@dashmani/shared/src/sales/tds";
import { AppError } from "../../middleware/error-handler";
import { actorIsAdmin } from "../../middleware/role-guard";
import { decryptToken, encryptToken, scrubSecrets } from "../../utils/token-crypto";
import { createAuditLog } from "../audit.service";
import { logBookingEvent, type Actor } from "../campaign/booking.service";
import { getSellerOrDefaults } from "../sales/settings.service";
import { csvDocument, csvMoney } from "../sales/csv";
import { sameLinkIds, type SameLinkRow } from "../campaign/post-link";
import { hintFor, readCreatorTaxRecord, taxSummary } from "./creator-tax.service";
import { changedRecently, getPayoutAccountView, readPayoutAccountForAdmin, readPayoutAccountRow } from "./creator-payout-account.service";
import { CREATOR_SUPPORT_EMAIL, PAYOUT_VOIDED_SENTENCE, sendPayoutCancelledEmail, sendPayoutRecordedEmail } from "./creator-email";

type Tx = Prisma.TransactionClient;

const DAY_MS = 24 * 3600_000;
const LIVE: string[] = [...LIVE_ITEM_STATUSES];
/** Accepted by the creator, not live yet (we post it on the day, or the creator posts it). */
const UPCOMING_STATUSES = ["queued", "manual_pending"];
/** A booking whose live creator posts we pay for. Anything else (rejected, refunded…) needs a person. */
export const PAYABLE_BOOKING_STATUSES = ["approved", "publishing", "completed", "partially_published"] as const;
const bookingPayable = (status: string) => (PAYABLE_BOOKING_STATUSES as readonly string[]).includes(status);

/** What the creator reads for a post our team still has to decide about. */
export const CHECKING_NOTE = "Our team is checking this post.";
const EARNINGS_POSTS_MAX = 300;
const EARNINGS_PAYMENTS_MAX = 100;
const DUE_CREATORS_MAX = 500;
const DESK_ITEMS_MAX = 500;
const HISTORY_MAX = 500;
const CSV_MAX = 10_000;
/** GST a registered creator charges us: 18%, worked out per post (as per-post invoices add up). */
const GST_PCT = 18;
const TX_OPTS = { maxWait: 10_000, timeout: 30_000 } as const;

const ymd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
/** A YYYY-MM-DD day for a @db.Date column: UTC midnight of that calendar day (read back as the same day). */
const dateOf = (day: string) => new Date(`${day}T00:00:00.000Z`);
const num = (v: bigint | number | null | undefined) => (v == null ? 0 : Number(v));
const staffActor = (id: string): Actor => ({ type: "staff", id });
const modeLabel = (mode: string) => PAYOUT_MODE_LABELS[mode as PayoutMode] ?? mode;
const modeText = (mode: string) => (mode === "bank_transfer" ? "bank transfer" : mode === "upi" ? "UPI" : null);
const gstOn = (paise: number) => Math.round((paise * GST_PCT) / 100);
const daysBetween = (fromDay: string, toDay: string) => Math.round((dateOf(toDay).getTime() - dateOf(fromDay).getTime()) / DAY_MS);

// ── Settings ─────────────────────────────────────────────────────────────────────────────────

const SETTINGS_KEY = "marketplace.settings";

/**
 * How many days after a post goes live we aim to pay (staff set it in the marketplace settings);
 * null = no date is promised. Read straight from system_settings on each request (one primary-key
 * read), so a change shows at once.
 */
export async function payoutDaysSetting(): Promise<number | null> {
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: SETTINGS_KEY } });
    if (!row) return null;
    const v = (JSON.parse(row.value) as { payoutDays?: unknown } | null)?.payoutDays;
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 90 ? v : null;
  } catch {
    return null;
  }
}

// ── Which posts are what ─────────────────────────────────────────────────────────────────────

export type EarningStatus = "upcoming" | "waiting" | "checking" | "paid" | "not_paid";
export type DecisionReason = "booking_closed" | "declined_before_live" | "no_link" | "no_amount" | "same_link";

export interface ClassifyInput {
  status: string;
  permalink: string | null;
  creatorPayoutPaise: number | null;
  creatorDeclineReason: string | null;
  creatorDecidedAt: Date | null;
  bookingStatus: string;
  /** The amount of the standing payout item, or null when no payment stands for the post. */
  standingAmountPaise: number | null;
  /** The same post as another booking's on the page (sameLinkPosts): it needs a decision. */
  sameLink?: boolean;
}

/** Why a live, unpaid post can't simply be paid — null when it can. The SQL below mirrors this. */
export function decisionReason(i: Omit<ClassifyInput, "standingAmountPaise" | "creatorDecidedAt" | "sameLink">): DecisionReason | null {
  if (!bookingPayable(i.bookingStatus)) return "booking_closed";
  if (i.creatorDeclineReason) return "declined_before_live";
  if (!(i.permalink ?? "").trim()) return "no_link";
  if (!(i.creatorPayoutPaise != null && i.creatorPayoutPaise > 0)) return "no_amount";
  return null;
}

export function decisionReasonText(code: DecisionReason, bookingStatus: string): string {
  switch (code) {
    case "booking_closed":
      return bookingStatus === "rejected" || bookingStatus === "refunded" ? "booking rejected or refunded" : `campaign ${bookingStatus.replace(/_/g, " ")}`;
    case "declined_before_live":
      return "declined or expired before it went live";
    case "no_link":
      return "no post link yet";
    case "no_amount":
      return "no payout amount";
    case "same_link":
      return "the same post link as another booking on this page";
  }
}

/**
 * These creators' live posts that are the same post as another live post on the same page (one
 * post can't be paid as two bookings): each needs a decision. "The same post" is the same link
 * (post-link.ts postLinkKey), the same platform id found by the results job (a /share/ link and
 * the post's own link), or the link a standing payment was made for — a paid post whose link was
 * corrected afterwards still owns the post it was paid for. A read failure reads as none outside
 * a transaction (the record-time check in post-link.ts is the main guard).
 */
async function sameLinkPostsFor(db: Tx | typeof prisma, creatorIds: string[]): Promise<Set<string>> {
  if (!creatorIds.length) return new Set();
  try {
    const rows = await db.campaignBookingItem.findMany({
      where: { creatorId: { in: creatorIds }, targetType: "creator_asset", status: { in: LIVE }, permalink: { not: null } },
      select: { id: true, targetType: true, targetId: true, permalink: true },
    });
    if (rows.length < 2) return new Set();
    const ids = rows.map((r) => r.id);
    const refs = await db.campaignItemStat.findMany({ where: { itemId: { in: ids }, remoteRef: { not: null } }, select: { itemId: true, remoteRef: true } });
    const paid = await db.creatorPayoutItem.findMany({ where: { activeItemId: { in: ids }, permalink: { not: null } }, select: { activeItemId: true, permalink: true } });
    const refOf = new Map(refs.map((r) => [r.itemId, r.remoteRef]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const all: SameLinkRow[] = rows.map((r) => ({ ...r, ref: refOf.get(r.id) ?? null }));
    for (const p of paid) {
      const r = byId.get(p.activeItemId as string);
      if (r) all.push({ id: r.id, targetType: r.targetType, targetId: r.targetId, permalink: p.permalink });
    }
    return sameLinkIds(all);
  } catch (err) {
    if (db !== prisma) throw err;
    return new Set();
  }
}

const sameLinkPosts = (db: Tx | typeof prisma, creatorId: string) => sameLinkPostsFor(db, [creatorId]);

/** PAYABLE_SQL / CHECKING_SQL with these posts moved from payable to checking (they need a decision). */
function payableSql(same: Set<string>) {
  return same.size ? Prisma.sql`(${PAYABLE_SQL} AND i.id NOT IN (${Prisma.join([...same])}))` : PAYABLE_SQL;
}
function checkingSql(same: Set<string>) {
  return same.size ? Prisma.sql`(${CHECKING_SQL} OR (${LIVE_SQL} AND pi.id IS NULL AND i.id IN (${Prisma.join([...same])})))` : CHECKING_SQL;
}

/** One of the creator's booked posts on the Earnings page, or null when it isn't there at all. */
export function classifyCreatorPost(i: ClassifyInput): { status: EarningStatus; reason: DecisionReason | null } | null {
  if (i.standingAmountPaise != null) return { status: i.standingAmountPaise > 0 ? "paid" : "not_paid", reason: null };
  if (LIVE.includes(i.status)) {
    const reason = decisionReason(i) ?? (i.sameLink ? "same_link" : null);
    return reason ? { status: "checking", reason } : { status: "waiting", reason: null };
  }
  if (UPCOMING_STATUSES.includes(i.status) && i.creatorDecidedAt && !i.creatorDeclineReason && bookingPayable(i.bookingStatus)) {
    return { status: "upcoming", reason: null };
  }
  return null;
}

// The same definitions in SQL, for totals over EVERY row (the lists are capped). Alias i = the
// booking item, b = its booking, pi = the payout item that stands for it (LEFT JOIN on active_item_id).
const LIVE_SQL = Prisma.sql`i.status IN (${Prisma.join(LIVE)})`;
const BOOKING_OK_SQL = Prisma.sql`b.status IN (${Prisma.join([...PAYABLE_BOOKING_STATUSES])})`;
const PAYABLE_SQL = Prisma.sql`(${LIVE_SQL} AND pi.id IS NULL AND ${BOOKING_OK_SQL} AND i.creator_decline_reason IS NULL
  AND COALESCE(btrim(i.permalink), '') <> '' AND COALESCE(i.creator_payout_paise, 0) > 0)`;
const CHECKING_SQL = Prisma.sql`(${LIVE_SQL} AND pi.id IS NULL AND NOT ${PAYABLE_SQL})`;
const UPCOMING_SQL = Prisma.sql`(i.status IN (${Prisma.join(UPCOMING_STATUSES)}) AND i.creator_decided_at IS NOT NULL
  AND i.creator_decline_reason IS NULL AND ${BOOKING_OK_SQL})`;
const ITEM_FROM_SQL = Prisma.sql`FROM campaign_booking_items i
  JOIN campaign_bookings b ON b.id = i.booking_id
  LEFT JOIN creator_payout_items pi ON pi.active_item_id = i.id`;

/** RECORDED payouts of one Indian financial year (paid_on in [fyStart, next 1 April)), summed in SQL. */
async function fyTotals(creatorId: string, fyStart: string) {
  const next = `${Number(fyStart.slice(0, 4)) + 1}-04-01`;
  const rows = await prisma.$queryRaw<Array<{ gross: bigint; gst: bigint; tds: bigint; net: bigint; payments: bigint }>>`
    SELECT COALESCE(SUM(gross_paise), 0)::bigint AS gross,
           COALESCE(SUM(gst_paise), 0)::bigint AS gst,
           COALESCE(SUM(tds_paise), 0)::bigint AS tds,
           COALESCE(SUM(net_paise), 0)::bigint AS net,
           COUNT(*) FILTER (WHERE gross_paise > 0) AS payments
      FROM creator_payouts
     WHERE creator_id = ${creatorId}
       AND status = 'recorded'
       AND paid_on >= ${fyStart}::date AND paid_on < ${next}::date`;
  const r = rows[0];
  return { fyStart, grossPaise: num(r?.gross), gstPaise: num(r?.gst), tdsPaise: num(r?.tds), netPaise: num(r?.net), payments: num(r?.payments) };
}

// ── The creator's Earnings page ──────────────────────────────────────────────────────────────

async function invoiceToUs() {
  // Our principal GST registration (Digital Sukoon), where a GST-registered creator sends invoices.
  const s = await getSellerOrDefaults();
  const place = [s.state, s.pincode].filter((x) => x && String(x).trim()).join(" ");
  const address = [s.addressLine1, s.addressLine2, s.city, place].filter((x) => x && String(x).trim()).join(", ");
  return { legalName: s.legalName, gstin: s.gstin ?? null, address: address || null, email: CREATOR_SUPPORT_EMAIL };
}

/**
 * GET /creator/earnings. Only this creator's own posts. Totals are SQL aggregates over every row;
 * the lists are capped (300 posts newest first, 100 payments). No client price, no client, no
 * margin, no booking name, no void reason.
 */
export async function getEarnings(creatorId: string, now = new Date()) {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: { payoutMethod: true, payoutDetailsHint: true, payoutDetailsEnc: true },
  });
  if (!creator) throw new AppError(404, "NOT_FOUND", "Account not found");
  const today = dateToIST(now);
  const payoutDays = await payoutDaysSetting();
  const payoutAccount = await getPayoutAccountView(creatorId);

  // Posts that are the same post as another booking's wait for our team's decision: "checking",
  // never "waiting" (nor "running late") on the creator's page.
  const same = await sameLinkPosts(prisma, creatorId);
  const totalRows = await prisma.$queryRaw<Array<{ waiting_posts: bigint; waiting_paise: bigint; upcoming_posts: bigint; upcoming_paise: bigint; checking_posts: bigint }>>`
    SELECT COUNT(*) FILTER (WHERE ${payableSql(same)}) AS waiting_posts,
           COALESCE(SUM(i.creator_payout_paise) FILTER (WHERE ${payableSql(same)}), 0)::bigint AS waiting_paise,
           COUNT(*) FILTER (WHERE ${UPCOMING_SQL}) AS upcoming_posts,
           COALESCE(SUM(i.creator_payout_paise) FILTER (WHERE ${UPCOMING_SQL}), 0)::bigint AS upcoming_paise,
           COUNT(*) FILTER (WHERE ${checkingSql(same)}) AS checking_posts
    ${ITEM_FROM_SQL}
     WHERE i.creator_id = ${creatorId} AND i.target_type = 'creator_asset'`;
  const t = totalRows[0];
  const fy = await fyTotals(creatorId, indianFyStart(today));
  const { payments: _payments, ...fyMoney } = fy;

  const rows = await prisma.campaignBookingItem.findMany({
    where: {
      creatorId,
      targetType: "creator_asset",
      OR: [
        { status: { in: LIVE } },
        { status: { in: UPCOMING_STATUSES }, creatorDecidedAt: { not: null }, creatorDeclineReason: null },
      ],
    },
    orderBy: [{ postedAt: { sort: "desc", nulls: "first" } }, { creatorOfferedAt: "desc" }, { id: "asc" }],
    take: EARNINGS_POSTS_MAX,
    select: {
      id: true, status: true, platform: true, format: true, accountName: true, accountHandle: true, permalink: true,
      postedAt: true, creatorPayoutPaise: true, creatorDecidedAt: true, creatorDeclineReason: true,
      booking: { select: { status: true, brand: true } },
    },
  });
  const standing = rows.length
    ? await prisma.creatorPayoutItem.findMany({
        where: { activeItemId: { in: rows.map((r) => r.id) } },
        select: { activeItemId: true, amountPaise: true, fullPaise: true, adjustReason: true, payout: { select: { id: true, code: true, paidOn: true } } },
      })
    : [];
  const standingOf = new Map(standing.map((s) => [s.activeItemId as string, s]));
  const posts = [];
  for (const r of rows) {
    const s = standingOf.get(r.id) ?? null;
    const cls = classifyCreatorPost({ ...r, bookingStatus: r.booking.status, standingAmountPaise: s ? s.amountPaise : null, sameLink: same.has(r.id) });
    if (!cls) continue;
    const expectedBy = cls.status === "waiting" ? expectedPayDay(r.postedAt, payoutDays) : null;
    posts.push({
      itemId: r.id,
      status: cls.status,
      page: { name: r.accountName, handle: r.accountHandle },
      platform: r.platform,
      format: r.format,
      formatLabel: formatLabelFor(r.platform, r.format),
      // The brand only — never the booking's own name (often the agency's internal wording).
      campaign: { brand: r.booking.brand },
      postedAt: r.postedAt,
      permalink: r.permalink,
      payoutPaise: r.creatorPayoutPaise,
      /** What the standing payment paid for the post (0 = not paid); null until then. */
      amountPaise: s ? s.amountPaise : null,
      note: cls.status === "checking" ? CHECKING_NOTE : s && (s.amountPaise < s.fullPaise || s.amountPaise === 0) ? s.adjustReason : null,
      expectedBy,
      late: expectedBy != null && expectedBy < today,
      payment: s ? { id: s.payout.id, code: s.payout.code, paidOn: ymd(s.payout.paidOn) } : null,
    });
  }

  const paymentRows = await prisma.creatorPayout.findMany({
    // A record that only withholds posts (gross 0) is not a payment: those posts show as "Not paid".
    where: { creatorId, grossPaise: { gt: 0 } },
    orderBy: [{ paidOn: "desc" }, { createdAt: "desc" }],
    take: EARNINGS_PAYMENTS_MAX,
    select: {
      id: true, code: true, paidOn: true, mode: true, reference: true, grossPaise: true, gstPaise: true, tdsPaise: true,
      netPaise: true, status: true, paidToHint: true, taxHint: true, tdsSection: true, invoiceRef: true, invoiceDate: true,
      _count: { select: { items: true } },
    },
  });
  const payments = paymentRows.map((p) => ({
    id: p.id,
    code: p.code,
    paidOn: ymd(p.paidOn),
    mode: p.mode,
    modeLabel: modeLabel(p.mode),
    reference: p.reference,
    grossPaise: p.grossPaise,
    gstPaise: p.gstPaise,
    tdsPaise: p.tdsPaise,
    netPaise: p.netPaise,
    status: p.status,
    // Staff's void reason stays with staff; the creator reads a fixed sentence.
    note: p.status === "voided" ? PAYOUT_VOIDED_SENTENCE : null,
    paidToHint: p.paidToHint,
    taxHint: p.taxHint,
    tdsSection: p.tdsSection,
    invoiceRef: p.invoiceRef,
    invoiceDate: ymd(p.invoiceDate),
    posts: p._count.items,
  }));

  const tax = taxSummary(creator);
  return {
    payoutAccount,
    tax,
    /** Where a GST-registered creator sends their invoice; null for everyone else. */
    invoiceTo: tax?.route === "gst" ? await invoiceToUs() : null,
    payoutDays,
    totals: {
      waitingPaise: num(t?.waiting_paise),
      waitingPosts: num(t?.waiting_posts),
      upcomingPaise: num(t?.upcoming_paise),
      upcomingPosts: num(t?.upcoming_posts),
      checkingPosts: num(t?.checking_posts),
      fy: fyMoney,
    },
    posts,
    payments,
  };
}

// ── The payout desk (admin) ──────────────────────────────────────────────────────────────────

/**
 * The payout desk shows bank and tax numbers and moves money records, so beyond the JWT's roles
 * (stale for up to 4 h) the staff user must be ACTIVE, not deleted, and hold Admin / Super Admin
 * in the database right now.
 */
export async function isActivePayoutAdmin(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { status: true, deletedAt: true } });
  if (!u || u.status !== "ACTIVE" || u.deletedAt) return false;
  return actorIsAdmin(userId);
}

/** GET /admin/creator-payouts/due — every creator we owe (or must decide about), most overdue first. */
export async function listDueCreators(now = new Date()) {
  const today = dateToIST(now);
  const payoutDays = await payoutDaysSetting();
  type DueRow = { creator_id: string; posts: bigint; gross: bigint; checking: bigint; oldest_payable: Date | null; oldest_checking: Date | null };
  const due = (same: Set<string>, only: string[] | null) => prisma.$queryRaw<DueRow[]>`
    SELECT i.creator_id AS creator_id,
           COUNT(*) FILTER (WHERE ${payableSql(same)}) AS posts,
           COALESCE(SUM(i.creator_payout_paise) FILTER (WHERE ${payableSql(same)}), 0)::bigint AS gross,
           COUNT(*) FILTER (WHERE ${checkingSql(same)}) AS checking,
           MIN(i.posted_at) FILTER (WHERE ${payableSql(same)}) AS oldest_payable,
           MIN(i.posted_at) FILTER (WHERE ${checkingSql(same)}) AS oldest_checking
    ${ITEM_FROM_SQL}
     WHERE i.target_type = 'creator_asset' AND i.creator_id IS NOT NULL AND ${LIVE_SQL} AND pi.id IS NULL
       ${only ? Prisma.sql`AND i.creator_id IN (${Prisma.join(only)})` : Prisma.empty}
     GROUP BY i.creator_id
     ORDER BY oldest_payable ASC NULLS LAST, oldest_checking ASC NULLS LAST, creator_id
     LIMIT ${Prisma.raw(String(DUE_CREATORS_MAX))}`;
  let rows = await due(new Set(), null);
  if (rows.length === 0) return [];
  // A post that is the same post as another booking's needs a decision: counted as checking, never
  // as payable (nor in how late the creator's payment is). The same creators, counted again.
  const same = await sameLinkPostsFor(prisma, rows.map((r) => r.creator_id));
  if (same.size) rows = await due(same, rows.map((r) => r.creator_id));
  const ids = rows.map((r) => r.creator_id);
  const [creators, accounts] = await Promise.all([
    prisma.creator.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, email: true, status: true, payoutMethod: true, payoutDetailsHint: true, payoutDetailsEnc: true },
    }),
    prisma.creatorPayoutAccount.findMany({ where: { creatorId: { in: ids } }, select: { creatorId: true, kind: true, hint: true, updatedAt: true } }),
  ]);
  const creatorOf = new Map(creators.map((c) => [c.id, c]));
  const accountOf = new Map(accounts.map((a) => [a.creatorId, a]));
  return rows.map((r) => {
    const c = creatorOf.get(r.creator_id);
    const a = accountOf.get(r.creator_id);
    const expectedBy = r.oldest_payable ? expectedPayDay(r.oldest_payable, payoutDays) : null;
    return {
      creator: { id: r.creator_id, name: c?.name ?? null, email: c?.email ?? null, status: c?.status ?? null },
      posts: num(r.posts),
      grossPaise: num(r.gross),
      checkingPosts: num(r.checking),
      oldestPostedAt: r.oldest_payable ?? r.oldest_checking,
      /** When we aimed to pay the oldest waiting post (null when no pay date is set). */
      expectedBy,
      daysLate: expectedBy != null ? Math.max(0, daysBetween(expectedBy, today)) : null,
      tax: c ? taxSummary(c) : null,
      payoutAccount: a ? { kind: a.kind, hint: a.hint, updatedAt: a.updatedAt, changedRecently: changedRecently(a.updatedAt, now) } : null,
    };
  });
}

const DESK_ITEM_SELECT = {
  id: true, bookingId: true, status: true, targetId: true, platform: true, format: true, accountName: true, accountHandle: true,
  permalink: true, postedAt: true, creatorPayoutPaise: true, creatorDeclineReason: true, creatorDecidedAt: true,
  booking: { select: { status: true, name: true, brand: true } },
} satisfies Prisma.CampaignBookingItemSelect;

/** "1% under section 194C — …": the 194C rate a PAN's 4th letter points to (P / H = individual / HUF). */
function tdsHintFor(pan: string | null) {
  if (!pan || pan.length < 4) return null;
  const fourth = pan.charAt(3).toUpperCase();
  const individual = fourth === "P" || fourth === "H";
  const rate = TDS_RATES.find((r) => r.rateBp === (individual ? 100 : 200));
  return {
    section: rate?.section ?? "194C",
    rateBp: individual ? 100 : 200,
    label: individual
      ? "1% under section 194C — the PAN belongs to an individual or HUF"
      : "2% under section 194C — the PAN belongs to a company, firm or other entity",
  };
}

const sameName = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, "") === b.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * GET /admin/creator-payouts/due/:creatorId — everything an admin needs to pay one creator: the
 * decrypted payout details and tax details (audit-logged), the payable posts, the posts that need a
 * decision, this and last financial year's totals, and the warnings.
 */
export async function getPayoutDesk(creatorId: string, staff: { id: string; ip?: string | null }, now = new Date()) {
  const c = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      id: true, name: true, email: true, status: true, country: true, emailVerifiedAt: true,
      payoutMethod: true, payoutDetailsHint: true, payoutDetailsEnc: true,
    },
  });
  if (!c) throw new AppError(404, "NOT_FOUND", "Creator not found");
  const today = dateToIST(now);
  const payoutDays = await payoutDaysSetting();

  const taxRec = readCreatorTaxRecord(c);
  const route = c.payoutMethod === "gst" || c.payoutMethod === "pan" ? c.payoutMethod : null;
  const tax = taxRec.state === "ok" ? { ...taxRec.details, hint: hintFor(taxRec.details) } : null;
  const taxUnreadable = taxRec.state === "unreadable" || (route != null && taxRec.state !== "ok");
  const taxChangedAt = taxRec.state === "ok" ? taxRec.changedAt : null;
  const taxChangedRecently = changedRecently(taxChangedAt, now);
  const gstRoute = route === "gst";

  const account = await readPayoutAccountForAdmin(creatorId, now);

  const idRows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT i.id ${ITEM_FROM_SQL}
     WHERE i.creator_id = ${creatorId} AND i.target_type = 'creator_asset' AND ${LIVE_SQL} AND pi.id IS NULL
     ORDER BY i.posted_at ASC NULLS LAST, i.id
     LIMIT ${Prisma.raw(String(DESK_ITEMS_MAX + 1))}`;
  const ids = idRows.slice(0, DESK_ITEMS_MAX).map((r) => r.id);
  const rows = ids.length ? await prisma.campaignBookingItem.findMany({ where: { id: { in: ids } }, select: DESK_ITEM_SELECT }) : [];
  const position = new Map(ids.map((id, n) => [id, n]));
  rows.sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  // Post numbers from the results job, when it has measured them (the table may be empty).
  const statRows = ids.length
    ? await prisma.campaignItemStat
        .findMany({ where: { itemId: { in: ids } }, select: { itemId: true, views: true, likes: true, comments: true, fetchedAt: true, error: true } })
        .catch(() => [])
    : [];
  const statsOf = new Map(statRows.map((s) => [s.itemId, s]));

  const view = (i: (typeof rows)[number]) => {
    const s = statsOf.get(i.id);
    const payout = i.creatorPayoutPaise != null && i.creatorPayoutPaise > 0 ? i.creatorPayoutPaise : null;
    return {
      itemId: i.id,
      bookingId: i.bookingId,
      campaign: { name: i.booking.name, brand: i.booking.brand },
      page: { id: i.targetId, name: i.accountName, handle: i.accountHandle },
      platform: i.platform,
      format: i.format,
      formatLabel: formatLabelFor(i.platform, i.format),
      postedAt: i.postedAt,
      permalink: i.permalink,
      payoutPaise: i.creatorPayoutPaise,
      expectedBy: expectedPayDay(i.postedAt, payoutDays),
      daysLive: i.postedAt ? Math.max(0, Math.floor((now.getTime() - i.postedAt.getTime()) / DAY_MS)) : null,
      stats: s ? { views: s.views, likes: s.likes, comments: s.comments, measuredAt: s.fetchedAt, error: s.error } : null,
      /** 18% of this post's payout when the creator is GST registered — the invoice's figure is what counts. */
      suggestedGstPaise: gstRoute && payout ? gstOn(payout) : 0,
    };
  };
  const items: Array<ReturnType<typeof view>> = [];
  const needsDecision: Array<ReturnType<typeof view> & { reasonCode: DecisionReason; reason: string }> = [];
  const sameLink = await sameLinkPosts(prisma, creatorId);
  for (const i of rows) {
    const reason = decisionReason({ ...i, bookingStatus: i.booking.status }) ?? (sameLink.has(i.id) ? "same_link" : null);
    if (reason) needsDecision.push({ ...view(i), reasonCode: reason, reason: decisionReasonText(reason, i.booking.status) });
    else items.push(view(i));
  }

  const curStart = indianFyStart(today);
  const [current, previous] = [await fyTotals(creatorId, curStart), await fyTotals(creatorId, indianFyStart(addDaysYmd(curStart, -1)))];

  const warnings: string[] = [];
  if (taxUnreadable) warnings.push("The tax details on file can't be read — ask the creator to save them again before you pay");
  else if (!tax) warnings.push("No PAN or GSTIN on file — TDS may be due at a higher rate");
  if (c.country && c.country.toUpperCase() !== "IN") warnings.push("The creator is outside India");
  if (account?.details?.kind === "bank" && tax && !sameName(account.details.holderName, tax.legalName)) {
    warnings.push("Bank account name and tax legal name differ");
  }
  if (!c.emailVerifiedAt) warnings.push("Email not verified");
  if (account?.changedRecently) warnings.push("Payout details changed in the last 7 days");
  if (taxChangedRecently) warnings.push("Tax details changed in the last 7 days");

  // Decrypted details are on their way to a person: record who looked (never the details).
  if (account?.details || tax) {
    await createAuditLog({
      userId: staff.id,
      action: "reveal",
      resource: "creator_payout_account",
      resourceId: creatorId,
      after: { revealed: [...(account?.details ? ["payout_account"] : []), ...(tax ? ["tax"] : [])] },
      ipAddress: staff.ip ?? undefined,
    });
  }

  return {
    creator: { id: c.id, name: c.name, email: c.email, status: c.status, country: c.country, emailVerified: !!c.emailVerifiedAt },
    tax,
    taxError: taxUnreadable ? "The tax details on file can't be read. Ask the creator to save their GSTIN or PAN again." : null,
    taxChangedAt,
    payoutAccount: account,
    /** Send `payoutAccount.updatedAt` (or null) back as `payoutAccountSeenAt`, and confirm when this is true. */
    changedRecently: !!account?.changedRecently || taxChangedRecently,
    payoutDays,
    today,
    suggestedGstBp: gstRoute ? GST_PCT * 100 : 0,
    suggestedGstPaise: items.reduce((s, i) => s + i.suggestedGstPaise, 0),
    tdsHint: tdsHintFor(tax?.pan ?? null),
    items,
    needsDecision,
    itemsTruncated: idRows.length > DESK_ITEMS_MAX,
    fy: { current, previous },
    warnings,
  };
}

// ── Recording a payment ──────────────────────────────────────────────────────────────────────

const defaultCodeFactory = () => `CP-${linkCodeFrom(randomBytes(8)).toUpperCase()}`;
let codeFactory = defaultCodeFactory;
/** Test seam: the payment code generator (a clash must retry the whole transaction). */
export function __setPayoutCodeFactoryForTesting(f: (() => string) | null): void {
  codeFactory = f ?? defaultCodeFactory;
}
type BeforeItemsHook = (tx: Tx, ctx: { payoutId: string; itemIds: string[] }) => Promise<void>;
let beforeItemsInsert: BeforeItemsHook | null = null;
/** Test seam: runs inside the record transaction just before the payout items are inserted. */
export function __setBeforePayoutItemsInsertForTesting(f: BeforeItemsHook | null): void {
  beforeItemsInsert = f;
}

/**
 * Which unique index a P2002 hit (its fields or index name; "" when unknown); null when it isn't a
 * unique violation. Reads `meta.target`, else only the "fields: (`…`)" part of the message — the rest
 * of a Prisma message can quote our own source lines, which must never decide the mapping.
 */
export function uniqueViolation(e: unknown): string | null {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== "P2002") return null;
  const t = (e.meta as { target?: unknown } | undefined)?.target;
  const target = Array.isArray(t) ? t.map(String).join(",") : typeof t === "string" ? t : "";
  if (target) return target;
  const m = /fields: \(([^)]*)\)/.exec(e.message);
  return m ? m[1] : "";
}
/** The unique index on creator_payout_items.active_item_id (a post already in a standing payment). */
export const hitsActiveItem = (target: string) => /active_item_id|activeItemId/.test(target);
/** The unique index on creator_payouts.code (a code clash: retry with a fresh code). */
export const hitsPayoutCode = (target: string) => /(^|[^a-z])code([^a-z]|$)/i.test(target);

const itemLabel = (i: { accountName: string; platform: string; format: string }) => `${i.accountName} (${formatLabelFor(i.platform, i.format)})`;
const fieldOf = (idx: number, field = "itemId") => [{ field: `items.${idx}.${field}`, message: "Check this post" }];

interface Line {
  item: { id: string; bookingId: string; accountName: string; platform: string; format: string; permalink: string | null };
  amount: number;
  full: number;
  adjustReason: string | null;
}

/** "Creator paid for Asha Eats (post), Asha Reels (reel, reduced); not paid for X (post) — CP-…". */
function payoutEventNote(code: string, lines: Line[]): string {
  const name = (l: Line) => `${l.item.accountName} (${l.item.format}${l.amount > 0 && l.amount < l.full ? ", reduced" : ""})`;
  const paid = lines.filter((l) => l.amount > 0).map(name);
  const withheld = lines.filter((l) => l.amount === 0).map(name);
  const parts: string[] = [];
  if (paid.length) parts.push(`Creator paid for ${paid.join(", ")}`);
  if (withheld.length) parts.push(`${paid.length ? "not paid" : "Creator not paid"} for ${withheld.join(", ")}`);
  return `${parts.join("; ")} — ${code}`;
}

async function recordInTx(tx: Tx, input: RecordPayoutInput, staffId: string, code: string): Promise<string> {
  const now = new Date();
  const c = await tx.creator.findUnique({
    where: { id: input.creatorId },
    select: { id: true, payoutMethod: true, payoutDetailsEnc: true },
  });
  if (!c) throw new AppError(404, "NOT_FOUND", "Creator not found");

  // Lock the creator's payout-details row first: a change racing this record waits until it
  // commits, so the details checked here are the details frozen on the record.
  await tx.$queryRaw`SELECT creator_id FROM creator_payout_accounts WHERE creator_id = ${c.id} FOR UPDATE`;
  const acc = await tx.creatorPayoutAccount.findUnique({ where: { creatorId: c.id } });

  // ── The posts: re-read inside the transaction ──
  const ids = input.items.map((r) => r.itemId);
  const rows = await tx.campaignBookingItem.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, bookingId: true, creatorId: true, targetType: true, status: true, platform: true, format: true, accountName: true,
      permalink: true, creatorPayoutPaise: true, creatorDeclineReason: true, booking: { select: { status: true } },
    },
  });
  const standing = await tx.creatorPayoutItem.findMany({ where: { activeItemId: { in: ids } }, select: { activeItemId: true } });
  const paidIds = new Set(standing.map((s) => s.activeItemId));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const confirmed = new Set(input.confirmItemIds ?? []);
  const sameLink = await sameLinkPosts(tx, c.id);
  const lines: Line[] = [];
  for (const [idx, req] of input.items.entries()) {
    const it = byId.get(req.itemId);
    if (!it || it.creatorId !== c.id || it.targetType !== "creator_asset") {
      throw new AppError(409, "NOT_PAYABLE", "A post on this payment isn't one of this creator's posts. Reload the desk.", fieldOf(idx));
    }
    const label = itemLabel(it);
    if (!LIVE.includes(it.status)) throw new AppError(409, "NOT_PAYABLE", `${label} isn't live, so it can't be paid yet.`, fieldOf(idx));
    if (paidIds.has(it.id)) throw new AppError(409, "ALREADY_PAID", `${label} has already been paid. Reload the desk.`, fieldOf(idx));
    const reason = decisionReason({ ...it, bookingStatus: it.booking.status }) ?? (sameLink.has(it.id) ? "same_link" : null);
    if (reason && !confirmed.has(it.id)) {
      throw new AppError(409, "NEEDS_DECISION", `${label} needs a decision first (${decisionReasonText(reason, it.booking.status)}). Tick it to confirm.`, fieldOf(idx));
    }
    const full = it.creatorPayoutPaise != null && it.creatorPayoutPaise > 0 ? it.creatorPayoutPaise : 0;
    const amount = req.amountPaise ?? full;
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > full) {
      throw new AppError(
        400,
        "AMOUNT_OVER_PAYOUT",
        full === 0 ? `${label} has no payout amount, so it can only be marked not paid.` : `${label} can be paid at most its payout.`,
        fieldOf(idx, "amountPaise"),
      );
    }
    // A reduced or withheld post needs a reason: the creator reads it on Earnings and in the email.
    const needsReason = amount < full || amount === 0;
    const why = (req.adjustReason ?? "").trim();
    if (needsReason && (why.length < 10 || why.length > 300)) {
      throw new AppError(400, "ADJUST_REASON_REQUIRED", `Say why ${label} is ${amount === 0 ? "not paid" : "paid less"} (10 to 300 characters) — the creator sees it.`, fieldOf(idx, "adjustReason"));
    }
    lines.push({ item: it, amount, full, adjustReason: needsReason ? why : null });
  }

  // ── Tax details: frozen on the record, so they must be readable ──
  const route = c.payoutMethod === "gst" || c.payoutMethod === "pan" ? c.payoutMethod : null;
  const taxRec = readCreatorTaxRecord(c);
  if (taxRec.state === "unreadable" || (route != null && taxRec.state !== "ok")) {
    throw new AppError(409, "TAX_DETAILS_UNREADABLE", "The creator's tax details can't be read. Ask them to save their GSTIN or PAN again, then record the payment.");
  }
  const taxDetails = taxRec.state === "ok" ? taxRec.details : null;

  // ── Money (server-side) ──
  const gross = lines.reduce((s, l) => s + l.amount, 0);
  const gst = input.gstPaise ?? 0;
  const tds = input.tdsPaise ?? 0;
  if (gross === 0 && (input.mode !== "other" || gst !== 0 || tds !== 0)) {
    throw new AppError(400, "WITHHOLDING_RECORD", "Every post on this record is not paid, so no money moves: choose mode Other, with no GST and no TDS.");
  }
  if (gst > 0 && taxDetails?.route !== "gst") {
    throw new AppError(400, "GST_NOT_REGISTERED", "This creator isn't GST registered, so we don't pay GST to them.", [{ field: "gstPaise", message: "Set GST to 0" }]);
  }
  if (gst > gross) throw new AppError(400, "GST_TOO_HIGH", "GST can't be more than the amount paid for the posts.", [{ field: "gstPaise", message: "Check the GST" }]);
  const net = gross + gst - tds;
  if (net < 0) throw new AppError(400, "NET_NEGATIVE", "TDS is more than the payment — check the figures.", [{ field: "tdsPaise", message: "Check the TDS" }]);
  if (tds > gross) throw new AppError(400, "TDS_TOO_HIGH", "TDS can't be more than the amount paid for the posts.", [{ field: "tdsPaise", message: "Check the TDS" }]);
  if (gross + gst > PAYOUT_MAX_PAISE) {
    throw new AppError(422, "AMOUNT_TOO_LARGE", "That is more than one payment record can hold. Split it into two payments.");
  }

  // ── Where the money went (when money moved) ──
  let paidTo: { kind: string; hint: string; enc: string; updatedAt: Date } | null = null;
  let recentChange = false;
  if (gross > 0) {
    const seen = input.payoutAccountSeenAt ? new Date(input.payoutAccountSeenAt).getTime() : null;
    const current = acc ? acc.updatedAt.getTime() : null;
    if (seen !== current) {
      throw new AppError(409, "PAYOUT_ACCOUNT_CHANGED", "The creator changed their payout details — reload and check them.");
    }
    // The same for the tax details: they are frozen on the record, and GST / TDS were worked out
    // from the ones on screen (a GSTIN saved after the desk loaded must not be paid unseen).
    const taxSeen = input.taxSeenAt ? new Date(input.taxSeenAt).getTime() : null;
    const taxNow = taxRec.state === "ok" && taxRec.changedAt ? taxRec.changedAt.getTime() : null;
    if (taxSeen !== taxNow) {
      throw new AppError(409, "TAX_DETAILS_CHANGED", "The creator changed their tax details — reload and check them.");
    }
    if (input.mode === "bank_transfer" || input.mode === "upi") {
      const need = input.mode === "upi" ? "upi" : "bank";
      if (!acc || acc.kind !== need) {
        throw new AppError(
          409,
          "NO_PAYOUT_ACCOUNT",
          need === "upi"
            ? "This creator has no UPI id on file. Choose another mode, or ask them to add one."
            : "This creator has no bank account on file. Choose another mode, or ask them to add one.",
        );
      }
      if (!readPayoutAccountRow(acc).details) {
        throw new AppError(409, "PAYOUT_DETAILS_UNREADABLE", "The creator's payout details can't be read. Ask them to enter them again, or record this with mode Other.");
      }
      paidTo = { kind: acc.kind, hint: acc.hint, enc: acc.detailsEnc, updatedAt: acc.updatedAt };
    }
    recentChange = changedRecently(acc?.updatedAt, now) || (taxRec.state === "ok" && changedRecently(taxRec.changedAt, now));
    if (recentChange && !input.confirmedRecentChange) {
      throw new AppError(
        409,
        "CONFIRM_DETAILS",
        "The creator's payout or tax details changed in the last 7 days. Confirm the new details with them on a channel you already had, then tick the box.",
      );
    }
  }

  const payout = await tx.creatorPayout.create({
    data: {
      code,
      creatorId: c.id,
      paidOn: dateOf(input.paidOn),
      mode: input.mode,
      reference: input.reference?.trim() || null,
      grossPaise: gross,
      gstPaise: gst,
      tdsPaise: tds,
      netPaise: net,
      note: input.note?.trim() || null,
      taxRoute: taxDetails?.route ?? null,
      taxHint: taxDetails ? hintFor(taxDetails) : null,
      taxDetailsEnc: taxDetails
        ? encryptToken(JSON.stringify({ creatorId: c.id, route: taxDetails.route, gstin: taxDetails.gstin, pan: taxDetails.pan, legalName: taxDetails.legalName }))
        : null,
      tdsSection: tds > 0 ? input.tdsSection ?? null : null,
      tdsRateBp: gross > 0 ? Math.round((tds * 10_000) / gross) : null,
      invoiceRef: input.invoiceRef?.trim() || null,
      invoiceDate: input.invoiceDate ? dateOf(input.invoiceDate) : null,
      paidToKind: paidTo?.kind ?? null,
      paidToHint: paidTo?.hint ?? null,
      paidToEnc: paidTo?.enc ?? null,
      paidToUpdatedAt: paidTo?.updatedAt ?? null,
      accountChangeConfirmed: recentChange,
      createdById: staffId,
    },
    select: { id: true },
  });
  if (beforeItemsInsert) await beforeItemsInsert(tx, { payoutId: payout.id, itemIds: ids });
  // active_item_id is UNIQUE: if another payment took one of these posts since we read them, this
  // insert fails (P2002 → 409 ALREADY_PAID) and the whole record rolls back.
  await tx.creatorPayoutItem.createMany({
    data: lines.map((l) => ({
      payoutId: payout.id,
      itemId: l.item.id,
      activeItemId: l.item.id,
      amountPaise: l.amount,
      fullPaise: l.full,
      adjustReason: l.adjustReason,
      permalink: l.item.permalink,
    })),
  });
  const byBooking = new Map<string, Line[]>();
  for (const l of lines) byBooking.set(l.item.bookingId, [...(byBooking.get(l.item.bookingId) ?? []), l]);
  for (const [bookingId, ls] of byBooking) await logBookingEvent(bookingId, staffActor(staffId), payoutEventNote(code, ls), tx);
  return payout.id;
}

/**
 * POST /admin/creator-payouts. One transaction; the code is retried (a fresh one, the whole
 * transaction again) up to 3 times on a clash. After commit: an audit row and the creator's email.
 */
export async function recordPayout(input: RecordPayoutInput, staff: { id: string; ip?: string | null }) {
  const today = todayIST();
  if (input.paidOn > today) {
    throw new AppError(400, "PAID_ON_FUTURE", "The payment date can't be after today.", [{ field: "paidOn", message: "Pick today or an earlier day" }]);
  }
  if (input.paidOn < PAYOUT_FLOOR_DAY) {
    throw new AppError(400, "PAID_ON_TOO_EARLY", "That day is before creator payments began.", [{ field: "paidOn", message: "Pick a later day" }]);
  }
  let payoutId = "";
  for (let attempt = 1; ; attempt++) {
    try {
      payoutId = await prisma.$transaction((tx) => recordInTx(tx, input, staff.id, codeFactory()), TX_OPTS);
      break;
    } catch (e) {
      const which = uniqueViolation(e);
      if (which != null && hitsActiveItem(which)) {
        throw new AppError(409, "ALREADY_PAID", "A post on this payment was just paid in another record. Reload the desk and check.");
      }
      if (which != null && hitsPayoutCode(which) && attempt < 3) continue;
      throw e;
    }
  }
  void createAuditLog({ userId: staff.id, action: "record", resource: "creator_payouts", resourceId: payoutId, ipAddress: staff.ip ?? undefined })
    .catch((e) => console.warn(`[creator-payouts] audit row failed: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`));
  inBackground(emailRecordedPayout(payoutId));
  return getPayoutForAdmin(payoutId);
}

// ── Voiding a payment ────────────────────────────────────────────────────────────────────────

const quarterStart = (day: string) => {
  const m = Number(day.slice(5, 7));
  return `${day.slice(0, 4)}-${m >= 10 ? "10" : m >= 7 ? "07" : m >= 4 ? "04" : "01"}-01`;
};

/**
 * POST /admin/creator-payouts/:id/void. ONE transaction: recorded → voided (exactly one row, else
 * 409 ALREADY_VOIDED), its posts' active_item_id back to NULL (payable again), a booking event per
 * booking. The reason is staff-only. When the creator was emailed about the payment, they get the
 * fixed sentence.
 */
export async function voidPayout(id: string, reason: string, staff: { id: string; ip?: string | null }) {
  const now = new Date();
  const voided = await prisma.$transaction(async (tx) => {
    const row = await tx.creatorPayout.findUnique({ where: { id }, select: { id: true, code: true, paidOn: true } });
    if (!row) throw new AppError(404, "NOT_FOUND", "Payment record not found");
    const res = await tx.creatorPayout.updateMany({
      where: { id, status: "recorded" },
      data: { status: "voided", voidReason: reason.trim(), voidedAt: now, voidedById: staff.id },
    });
    if (res.count !== 1) throw new AppError(409, "ALREADY_VOIDED", "This payment record is already cancelled.");
    // Read emailedAt only now, under the row lock this update holds. A payment email stamped before
    // the update shows here (so this void sends the cancellation); one stamped later waits for this
    // commit and then sees "voided" itself (emailRecordedPayout stamps and reads the status in one
    // transaction). Exactly one of the two sends it. Read before the update, a stamp landing in
    // between was missed by both.
    const { emailedAt } = await tx.creatorPayout.findUniqueOrThrow({ where: { id }, select: { emailedAt: true } });
    await tx.creatorPayoutItem.updateMany({ where: { payoutId: id }, data: { activeItemId: null } });
    const lines = await tx.creatorPayoutItem.findMany({ where: { payoutId: id }, select: { itemId: true } });
    const items = lines.length
      ? await tx.campaignBookingItem.findMany({ where: { id: { in: lines.map((l) => l.itemId) } }, select: { bookingId: true, accountName: true, format: true } })
      : [];
    const byBooking = new Map<string, string[]>();
    for (const i of items) byBooking.set(i.bookingId, [...(byBooking.get(i.bookingId) ?? []), `${i.accountName} (${i.format})`]);
    for (const [bookingId, names] of byBooking) {
      await logBookingEvent(bookingId, staffActor(staff.id), `Creator payment ${row.code} cancelled — ${names.join(", ")} can be paid again`, tx);
    }
    return { ...row, emailedAt };
  }, TX_OPTS);
  void createAuditLog({ userId: staff.id, action: "void", resource: "creator_payouts", resourceId: id, ipAddress: staff.ip ?? undefined })
    .catch((e) => console.warn(`[creator-payouts] audit row failed: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`));
  if (voided.emailedAt) inBackground(emailCancelledPayout(id));
  const paidOn = ymd(voided.paidOn)!;
  return {
    ...(await getPayoutForAdmin(id)),
    warning: paidOn < quarterStart(todayIST())
      ? "This payment was in an earlier quarter — a TDS return may already include it. Tell the accountant."
      : null,
  };
}

// ── History and the CSV (admin) ──────────────────────────────────────────────────────────────

const ADMIN_SELECT = {
  id: true, code: true, creatorId: true, paidOn: true, mode: true, reference: true,
  grossPaise: true, gstPaise: true, tdsPaise: true, netPaise: true, note: true,
  taxRoute: true, taxHint: true, tdsSection: true, tdsRateBp: true, invoiceRef: true, invoiceDate: true,
  paidToKind: true, paidToHint: true, paidToUpdatedAt: true, accountChangeConfirmed: true,
  status: true, voidReason: true, voidedAt: true, voidedById: true, createdById: true, emailedAt: true, createdAt: true,
} satisfies Prisma.CreatorPayoutSelect;
type AdminRow = Prisma.CreatorPayoutGetPayload<{ select: typeof ADMIN_SELECT }>;

function toAdminPayout(r: AdminRow) {
  return { ...r, paidOn: ymd(r.paidOn), invoiceDate: ymd(r.invoiceDate), modeLabel: modeLabel(r.mode) };
}

async function creatorsById(ids: string[]) {
  const rows = ids.length
    ? await prisma.creator.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true, email: true } })
    : [];
  return new Map(rows.map((c) => [c.id, c]));
}

/** One payment record with its posts (admin). */
export async function getPayoutForAdmin(id: string) {
  const r = await prisma.creatorPayout.findUnique({
    where: { id },
    select: { ...ADMIN_SELECT, items: { select: { itemId: true, amountPaise: true, fullPaise: true, adjustReason: true, permalink: true, activeItemId: true } } },
  });
  if (!r) throw new AppError(404, "NOT_FOUND", "Payment record not found");
  const { items, ...rest } = r;
  const creator = (await creatorsById([r.creatorId])).get(r.creatorId) ?? null;
  return {
    ...toAdminPayout(rest),
    creator,
    posts: items.length,
    items: items.map(({ activeItemId, ...l }) => ({ ...l, standing: activeItemId != null })),
  };
}

export interface PayoutFilter {
  creatorId?: string;
  /** YYYY-MM-DD, inclusive, on paid_on. */
  from?: string;
  to?: string;
}

function payoutWhere(f: PayoutFilter): Prisma.CreatorPayoutWhereInput {
  const where: Prisma.CreatorPayoutWhereInput = {};
  if (f.creatorId) where.creatorId = f.creatorId;
  if (f.from || f.to) where.paidOn = { ...(f.from ? { gte: dateOf(f.from) } : {}), ...(f.to ? { lte: dateOf(f.to) } : {}) };
  return where;
}

/** GET /admin/creator-payouts — newest first, at most 500. */
export async function listPayoutHistory(f: PayoutFilter) {
  const rows = await prisma.creatorPayout.findMany({
    where: payoutWhere(f),
    orderBy: [{ paidOn: "desc" }, { createdAt: "desc" }],
    take: HISTORY_MAX,
    select: { ...ADMIN_SELECT, _count: { select: { items: true } } },
  });
  const creators = await creatorsById(rows.map((r) => r.creatorId));
  return rows.map(({ _count, ...r }) => ({ ...toAdminPayout(r), creator: creators.get(r.creatorId) ?? null, posts: _count.items }));
}

/** The frozen tax details of a record (decrypted for the admin CSV), or null. */
function frozenTax(enc: string | null, creatorId: string): { legalName: string; gstin: string | null; pan: string } | "unreadable" | null {
  if (!enc) return null;
  try {
    const p = JSON.parse(decryptToken(enc)) as { creatorId?: string; legalName?: string; gstin?: string | null; pan?: string };
    if (p.creatorId !== creatorId || !p.pan || !p.legalName) return "unreadable";
    return { legalName: p.legalName, gstin: p.gstin ?? null, pan: p.pan };
  } catch {
    return "unreadable";
  }
}

export const PAYOUTS_CSV_HEADER = [
  "Code", "Paid on", "Creator", "Email", "Legal name", "GSTIN", "PAN", "Tax route", "TDS section", "TDS rate %",
  "Invoice no.", "Invoice date", "Paid to (hint)", "Mode", "Reference", "Gross ₹", "GST ₹", "TDS ₹", "Net ₹", "Posts", "Status",
] as const;

/**
 * GET /admin/creator-payouts.csv — for the accountants: oldest first, every value from the frozen
 * columns. Voided rows keep who and when but leave the money blank, so each money column adds up to
 * what was actually paid. Audit-logged (never the contents).
 */
export async function payoutsCsv(f: PayoutFilter, staff: { id: string; ip?: string | null }) {
  const rows = await prisma.creatorPayout.findMany({
    where: payoutWhere(f),
    orderBy: [{ paidOn: "asc" }, { createdAt: "asc" }],
    take: CSV_MAX + 1,
    select: { ...ADMIN_SELECT, taxDetailsEnc: true, _count: { select: { items: true } } },
  });
  if (rows.length > CSV_MAX) {
    throw new AppError(422, "TOO_MANY_ROWS", "More than 10,000 payment records match. Pick a shorter date range.");
  }
  const creators = await creatorsById(rows.map((r) => r.creatorId));
  const lines = rows.map((r) => {
    const who = creators.get(r.creatorId);
    const tax = frozenTax(r.taxDetailsEnc, r.creatorId);
    const voided = r.status === "voided";
    const money = (p: number) => (voided ? "" : csvMoney(p));
    return [
      r.code,
      ymd(r.paidOn),
      who?.name ?? "",
      who?.email ?? "",
      tax === "unreadable" ? "(can't be read)" : tax?.legalName ?? "",
      tax && tax !== "unreadable" ? tax.gstin ?? "" : "",
      tax && tax !== "unreadable" ? tax.pan : "",
      r.taxRoute ? r.taxRoute.toUpperCase() : "",
      r.tdsSection ?? "",
      // No TDS taken → blank, not "0.00" (no rate was applied).
      r.tdsRateBp != null && r.tdsPaise > 0 ? (r.tdsRateBp / 100).toFixed(2) : "",
      // A creator's invoice number can be all digits ("000123"): a spreadsheet would read it as a
      // number and drop the zeros, so "Inv " keeps it text (like "Ref " below). Others stay as typed.
      r.invoiceRef ? (/^-?\d+(\.\d+)?$/.test(r.invoiceRef) ? `Inv ${r.invoiceRef}` : r.invoiceRef) : "",
      ymd(r.invoiceDate) ?? "",
      r.paidToHint ?? "",
      modeLabel(r.mode),
      // A UTR is all digits; "Ref " keeps it text in a spreadsheet.
      r.reference ? `Ref ${r.reference}` : "",
      money(r.grossPaise),
      money(r.gstPaise),
      money(r.tdsPaise),
      money(r.netPaise),
      r._count.items,
      voided ? "Voided" : "Recorded",
    ];
  });
  await createAuditLog({
    userId: staff.id,
    action: "export",
    resource: "creator_payouts",
    after: { creatorId: f.creatorId ?? null, from: f.from ?? null, to: f.to ?? null, rows: rows.length },
    ipAddress: staff.ip ?? undefined,
  });
  const filename = `creator-payouts-${f.from ?? "start"}-to-${f.to ?? todayIST()}.csv`;
  return { body: csvDocument([[...PAYOUTS_CSV_HEADER], ...lines]), filename };
}

// ── Emails (never block; emailed_at only after a send went out) ──────────────────────────────

const background = new Set<Promise<void>>();
function inBackground(work: Promise<void>) {
  const tracked: Promise<void> = work
    .catch((e) => console.warn(`[creator-payouts] email failed: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`))
    .finally(() => background.delete(tracked));
  background.add(tracked);
}

/** Wait for the payment emails in flight (tests). */
export async function flushPayoutBackground(): Promise<void> {
  while (background.size) await Promise.allSettled([...background]);
}

async function emailRecordedPayout(payoutId: string): Promise<void> {
  const p = await prisma.creatorPayout.findUnique({
    where: { id: payoutId },
    select: {
      id: true, code: true, creatorId: true, paidOn: true, mode: true, reference: true, grossPaise: true, gstPaise: true,
      tdsPaise: true, netPaise: true, paidToHint: true, status: true, emailedAt: true,
      items: { select: { itemId: true, amountPaise: true, fullPaise: true, adjustReason: true } },
    },
  });
  if (!p || p.status !== "recorded" || p.emailedAt) return;
  const c = await prisma.creator.findUnique({ where: { id: p.creatorId }, select: { email: true, name: true, status: true } });
  if (!c) return;
  const items = await prisma.campaignBookingItem.findMany({
    where: { id: { in: p.items.map((i) => i.itemId) } },
    select: { id: true, accountName: true, platform: true, format: true, booking: { select: { brand: true } } },
  });
  const itemOf = new Map(items.map((i) => [i.id, i]));
  const sent = await sendPayoutRecordedEmail({
    to: c.email,
    name: c.name,
    closed: c.status === "closed",
    code: p.code,
    paidOn: ymd(p.paidOn)!,
    modeText: modeText(p.mode),
    reference: p.reference,
    paidToHint: p.paidToHint,
    grossPaise: p.grossPaise,
    gstPaise: p.gstPaise,
    tdsPaise: p.tdsPaise,
    netPaise: p.netPaise,
    lines: p.items.map((l) => {
      const it = itemOf.get(l.itemId);
      return {
        page: it?.accountName ?? "A post",
        formatLabel: it ? formatLabelFor(it.platform, it.format) : "",
        brand: it?.booking.brand ?? "",
        amountPaise: l.amountPaise,
        fullPaise: l.fullPaise,
        reason: l.adjustReason,
      };
    }),
  });
  if (!sent) return;
  // Stamp and read the status in ONE transaction, so a void can't land between the two. A void that
  // committed first is seen here: it found no emailedAt and told the creator nothing, but they have
  // now read "we've sent you…", so the cancellation goes from here. A void that comes later waits
  // for this commit and sends it itself (voidPayout reads emailedAt after its own update).
  const voidedMeanwhile = await prisma.$transaction(async (tx) => {
    const stamped = await tx.creatorPayout.updateMany({ where: { id: p.id, emailedAt: null }, data: { emailedAt: new Date() } });
    if (stamped.count !== 1) return false;
    if (afterEmailStamp) await afterEmailStamp(p.id);
    const now = await tx.creatorPayout.findUnique({ where: { id: p.id }, select: { status: true } });
    return now?.status === "voided";
  }, TX_OPTS);
  if (voidedMeanwhile) await emailCancelledPayout(p.id);
}

let afterEmailStamp: ((payoutId: string) => Promise<void>) | null = null;
/** Test seam: runs inside the stamp transaction, after emailed_at is set and before the status is read. */
export function __setAfterPayoutEmailStampForTesting(f: ((payoutId: string) => Promise<void>) | null): void {
  afterEmailStamp = f;
}

async function emailCancelledPayout(payoutId: string): Promise<void> {
  const p = await prisma.creatorPayout.findUnique({ where: { id: payoutId }, select: { code: true, creatorId: true, paidOn: true, emailedAt: true } });
  if (!p || !p.emailedAt) return;
  const c = await prisma.creator.findUnique({ where: { id: p.creatorId }, select: { email: true, name: true, status: true } });
  if (!c) return;
  await sendPayoutCancelledEmail({ to: c.email, name: c.name, closed: c.status === "closed", code: p.code, paidOn: ymd(p.paidOn)! });
}
