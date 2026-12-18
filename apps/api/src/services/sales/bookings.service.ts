import { prisma } from "@dashmani/db";
import { BOOKING_STATUS_LABELS, LIVE_ITEM_STATUSES, type BookingStatus } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { dateToDay } from "./common";
import { landingHost } from "@dashmani/shared/src/campaign/links";
import { getTracking } from "../campaign/tracking.service";

// Client campaign bookings (client.digitalsukoon.com → Campaigns, reviewed in the staff portal)
// as the sales team sees them: what was booked, where it stands, and whether it has been billed.
// Read-only here (the creative and caption are shown, never edited) — review, posting and
// refunds stay in the staff portal. Bookings belong to no billing company; the invoice made from
// one belongs to the company chosen when it is created.

/** Never billable: nothing was bought, or the money went back. */
export const UNBILLABLE_BOOKING_STATUSES: readonly BookingStatus[] = ["draft", "awaiting_payment", "rejected", "refunded", "cancelled", "expired"];
/** Item statuses that are not billed: the post was never made (failed) or was refunded. */
export const UNBILLED_ITEM_STATUSES = ["failed", "refunded", "creator_declined"] as const;

export const BOOKING_STAGES = {
  review: ["paid_pending_review", "changes_requested"],
  active: ["approved", "publishing"],
  live: ["completed", "partially_published"],
  awaiting_payment: ["awaiting_payment"],
  closed: ["rejected", "refunded", "cancelled", "expired"],
} as const satisfies Record<string, readonly BookingStatus[]>;
export type BookingStage = keyof typeof BOOKING_STAGES | "to_invoice" | "all";

const billable = (status: string) => !(UNBILLABLE_BOOKING_STATUSES as readonly string[]).includes(status);
const isLive = (s: string) => (LIVE_ITEM_STATUSES as readonly string[]).includes(s);
const isBilledItem = (s: string) => !(UNBILLED_ITEM_STATUSES as readonly string[]).includes(s);
/** What can be invoiced NOW: a creator post still waiting for the creator's answer isn't yet a sale. */
const isBillableNow = (s: string) => isBilledItem(s) && s !== "awaiting_creator";

const clientBrief = { select: { id: true, companyName: true, billingProfile: { select: { legalName: true } } } } as const;
const invoiceBrief = { id: true, number: true, kind: true, status: true, companyKey: true, totalPaise: true, campaignBookingId: true } as const;

async function invoicesFor(ids: string[]) {
  if (!ids.length) return new Map<string, Array<{ id: string; number: string | null; kind: string; status: string; companyKey: string; totalPaise: number }>>();
  const rows = await prisma.salesInvoice.findMany({ where: { campaignBookingId: { in: ids } }, orderBy: { createdAt: "asc" }, select: invoiceBrief });
  const map = new Map<string, typeof rows>();
  for (const r of rows) map.set(r.campaignBookingId!, [...(map.get(r.campaignBookingId!) ?? []), r]);
  return map;
}

export async function listBookings(filter: { stage?: string; q?: string; clientId?: string }) {
  const stage = (filter.stage ?? "all") as BookingStage;
  const term = filter.q?.trim();
  const statusIn: readonly string[] | undefined =
    stage in BOOKING_STAGES ? BOOKING_STAGES[stage as keyof typeof BOOKING_STAGES]
    : stage === "to_invoice" ? [...BOOKING_STAGES.review, ...BOOKING_STAGES.active, ...BOOKING_STAGES.live]
    : undefined;
  const rows = await prisma.campaignBooking.findMany({
    where: {
      // Drafts are a client's unfinished cart, not a sale.
      status: statusIn ? { in: [...statusIn] } : { not: "draft" },
      ...(filter.clientId ? { clientId: filter.clientId } : {}),
      ...(term ? { OR: [{ name: { contains: term, mode: "insensitive" } }, { brand: { contains: term, mode: "insensitive" } }, { client: { companyName: { contains: term, mode: "insensitive" } } }] } : {}),
    },
    orderBy: [{ submittedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: 300,
    select: {
      id: true, name: true, brand: true, status: true, format: true, campaignType: true, totalPaise: true,
      launchFrom: true, launchTo: true, postTiming: true, postAt: true, submittedAt: true, paidAt: true, approvedAt: true, createdAt: true,
      client: clientBrief,
      items: { select: { status: true, pricePaise: true } },
    },
  });
  const invoices = await invoicesFor(rows.map((r) => r.id));
  const shaped = rows.map((r) => {
    const inv = invoices.get(r.id) ?? [];
    return {
      id: r.id, name: r.name, brand: r.brand, status: r.status, statusLabel: BOOKING_STATUS_LABELS[r.status as BookingStatus] ?? r.status,
      format: r.format, campaignType: r.campaignType, totalPaise: r.totalPaise,
      launchFrom: dateToDay(r.launchFrom), launchTo: dateToDay(r.launchTo), postTiming: r.postTiming ?? "window", postAt: r.postAt,
      submittedAt: r.submittedAt, paidOnline: !!r.paidAt, approvedAt: r.approvedAt, createdAt: r.createdAt,
      client: r.client,
      itemCount: r.items.length,
      liveCount: r.items.filter((i) => isLive(i.status)).length,
      /** What an invoice made now would bill: every account except failed or refunded posts. */
      billablePaise: r.items.filter((i) => isBillableNow(i.status)).reduce((s, i) => s + i.pricePaise, 0),
      billable: billable(r.status),
      invoices: inv.map(({ id, number, kind, status, companyKey, totalPaise }) => ({ id, number, kind, status, companyKey, totalPaise })),
      /** On a live invoice (a draft or proforma counts: making another would bill it twice). */
      invoiced: inv.some((i) => i.status !== "cancelled"),
    };
  });
  if (stage === "to_invoice") return shaped.filter((b) => b.billable && !b.invoiced && b.billablePaise > 0);
  // In review: what waits on US first, longest wait first (we promise one working day); then the
  // ones waiting on the client (changes requested), most recently touched first as before.
  if (stage === "review") return [...shaped].sort(reviewOrder);
  return shaped;
}

const waitTime = (b: { submittedAt: Date | null; createdAt: Date }) => (b.submittedAt ?? b.createdAt).getTime();
export function reviewOrder(a: { status: string; submittedAt: Date | null; createdAt: Date }, b: { status: string; submittedAt: Date | null; createdAt: Date }) {
  const ours = (x: { status: string }) => (x.status === "paid_pending_review" ? 0 : 1);
  return ours(a) - ours(b) || (ours(a) === 0 ? waitTime(a) - waitTime(b) : 0);
}

export type BookingRow = Awaited<ReturnType<typeof listBookings>>[number];

export async function getBooking(id: string) {
  const b = await prisma.campaignBooking.findUnique({
    where: { id },
    select: {
      id: true, name: true, brand: true, objective: true, status: true, format: true, campaignType: true, audioIntegration: true, audioTrack: true,
      totalPaise: true, launchFrom: true, launchTo: true, postTiming: true, postAt: true, submittedAt: true, paidAt: true, approvedAt: true, deliveredAt: true, createdAt: true, reviewNote: true,
      caption: true, hashtags: true, userTags: true, collaborators: true, superText: true, superTextStyle: true,
      media: {
        where: { purgedAt: null, uploadStatus: "complete" },
        orderBy: [{ role: "asc" }, { position: "asc" }],
        select: { id: true, kind: true, role: true, originalName: true, durationMs: true, width: true, height: true, renderStatus: true },
      },
      client: { select: { id: true, companyName: true, contactName: true, email: true, billingProfile: { select: { legalName: true, gstin: true, stateCode: true } } } },
      items: {
        orderBy: [{ createdAt: "asc" }, { accountName: "asc" }, { id: "asc" }],
        select: {
          id: true, platform: true, format: true, accountName: true, accountHandle: true, pricePaise: true, audioAddonPaise: true, status: true, permalink: true, postedAt: true,
          captionOverride: true, hashtagsOverride: true, superTextOverride: true, targetType: true,
        },
      },
    },
  });
  if (!b) throw new AppError(404, "NOT_FOUND", "Booking not found");
  const inv = (await invoicesFor([b.id])).get(b.id) ?? [];
  // The brand's landing link + campaign code (null when neither is set; never throws).
  const t = await getTracking(b.id);
  return {
    ...b,
    statusLabel: BOOKING_STATUS_LABELS[b.status as BookingStatus] ?? b.status,
    launchFrom: dateToDay(b.launchFrom), launchTo: dateToDay(b.launchTo), postTiming: b.postTiming ?? "window", postAt: b.postAt,
    paidOnline: !!b.paidAt,
    billable: billable(b.status),
    billablePaise: b.items.filter((i) => isBillableNow(i.status)).reduce((s, i) => s + i.pricePaise, 0),
    items: b.items.map((i) => ({ ...i, live: isLive(i.status), billed: isBilledItem(i.status) })),
    invoices: inv.map(({ id, number, kind, status, companyKey, totalPaise }) => ({ id, number, kind, status, companyKey, totalPaise })),
    tracking: t ? { landingUrl: t.landingUrl, destinationHost: landingHost(t.landingUrl), couponCode: t.couponCode } : null,
  };
}

/** The dashboard's bookings block — company-independent (bookings belong to no billing company). */
export async function bookingsSummary() {
  const rows = await listBookings({ stage: "all" });
  const sum = (xs: BookingRow[], f: (b: BookingRow) => number) => xs.reduce((s, b) => s + f(b), 0);
  const inStage = (stage: keyof typeof BOOKING_STAGES) => rows.filter((b) => (BOOKING_STAGES[stage] as readonly string[]).includes(b.status));
  const toInvoice = rows.filter((b) => b.billable && !b.invoiced && b.billablePaise > 0);
  const review = inStage("review"), active = inStage("active"), live = inStage("live");
  return {
    review: {
      count: review.length, totalPaise: sum(review, (b) => b.totalPaise ?? 0),
      /** The longest-waiting campaign on OUR side (changes requested waits on the client). */
      oldestWaitingSince: review.filter((b) => b.status === "paid_pending_review").map((b) => b.submittedAt ?? b.createdAt).sort((x, y) => x.getTime() - y.getTime())[0] ?? null,
    },
    active: { count: active.length, totalPaise: sum(active, (b) => b.totalPaise ?? 0) },
    live: { count: live.length, totalPaise: sum(live, (b) => b.totalPaise ?? 0) },
    toInvoice: { count: toInvoice.length, totalPaise: sum(toInvoice, (b) => b.billablePaise) },
    recentToInvoice: toInvoice.slice(0, 6).map((b) => ({ id: b.id, name: b.name, brand: b.brand, status: b.status, statusLabel: b.statusLabel, client: b.client.companyName, billablePaise: b.billablePaise })),
  };
}
