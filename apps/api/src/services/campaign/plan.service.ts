import { prisma } from "@dashmani/db";
import {
  BOOKABLE_FORMATS,
  CAMPAIGN_LIMITS,
  DEFAULT_COMPANY,
  DEFAULT_GST_RATE_BP,
  computeTotals,
  platformVideoMaxSec,
  type CampaignFormat,
  type TaxMode,
} from "@dashmani/shared";
import { planBudget, type PlanCandidate } from "@dashmani/shared/src/campaign/planner";
import { categoryKey } from "@dashmani/shared/src/campaign/categories";
import { CONTENT_LANGUAGE_CODES } from "@dashmani/shared/src/campaign/languages";
import { typicalViewsFor, type TypicalViews } from "@dashmani/shared/src/campaign/stats";
import type { CampaignPlanInput } from "@dashmani/shared/src/validators/marketplace";
import { AppError } from "../../middleware/error-handler";
import { scrubSecrets } from "../../utils/token-crypto";
import { resolveDocumentTax } from "../sales/documents.service";
import { campaignPricing, type CampaignPricing } from "./gst";
import { getCatalogue, priceFor, type CatalogueEntry } from "./rate-card.service";
import { freshStats, getTargetProfiles, profileKey } from "./target-stats.service";

/**
 * Creator marketplace — budget planner (F4, 2026-12-14).
 *
 * In the booking wizard the brand types a budget and we suggest the accounts with the most
 * expected views that fit it. An account's expected views = its typical views for the campaign's
 * format (the median of its recent posts of that kind, from the catalogue) — an estimate from past
 * posts, never a promise.
 *
 * ⚠️ The planner never changes the booking. It returns rate-card ids; the client applies them with
 *    the existing PUT /client/campaigns/:id/items, which reads every price from the rate card again.
 * ⚠️ ONE pricing rule: priceFor (campaign type → Brand / Entertainment / Event price, plus the song
 *    add-on on a reel), exactly as PUT …/items and checkout price an account.
 * ⚠️ ONE GST rule: a GST-inclusive budget is turned into a before-GST limit with the client's own
 *    tax resolution (the resolveDocumentTax campaignPricing uses), and the plan is then checked with
 *    campaignPricing itself. A plan never costs more than the budget the brand typed.
 * ⚠️ Accounts without a typical-views figure (never measured, or measured more than
 *    STATS_FRESH_DAYS ago: the catalogue shows those as "—") are left out and COUNTED (noViews) —
 *    never planned as if they had 0 views.
 * ⚠️ Client prices only. A creator's payout is not in the catalogue, so it can't reach this response.
 */

/** A booking's accounts can still change in these statuses (the same as PUT …/items). */
const PLANNABLE_STATUSES: readonly string[] = ["draft", "awaiting_payment"];

/** How GST is added to a campaign: one computation over the whole subtotal (campaign/gst.ts). */
interface GstRule {
  taxMode: TaxMode;
  gstRateBp: number;
  roundToRupee: boolean;
}

/**
 * Only when the client's own GST can't be read (a database hiccup): plan as if the standard 18%
 * is added, so the plan stays inside the budget. The response then has no GST figures (null — the
 * screen says GST is added at checkout), never a guessed 0.
 */
const FALLBACK_GST: GstRule = { taxMode: "inter", gstRateBp: DEFAULT_GST_RATE_BP, roundToRupee: true };

let lastWarnAt = 0;
function warnOnce(what: string, e: unknown) {
  const now = Date.now();
  if (now - lastWarnAt < 10 * 60_000) return;
  lastWarnAt = now;
  console.warn(`[campaign-plan] ${what}: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`);
}

// ── GST ──────────────────────────────────────────────────────────────────────────────────────

/** What a before-GST subtotal comes to with GST added — campaignPricing's own computation. */
function totalWithGst(subtotalPaise: number, rule: GstRule): number {
  return computeTotals({
    lines: [{ quantity: 1, unitPricePaise: subtotalPaise, discountPaise: 0 }],
    taxMode: rule.taxMode,
    gstRateBp: rule.gstRateBp,
    roundToRupee: rule.roundToRupee,
  }).totalPaise;
}

/**
 * The most a campaign may cost before GST so that, with GST added the way checkout adds it, the
 * total still fits a GST-inclusive budget. GST is worked out once over the whole subtotal and the
 * total is rounded to the rupee, so the total depends on the subtotal alone and never falls as it
 * grows: a binary search finds the exact limit (a simple division can be a paisa too generous and
 * the rupee rounding then pushes the total over). Never more than the budget itself.
 */
export function maxBeforeGstPaise(budgetPaise: number, rule: GstRule): number {
  if (!Number.isSafeInteger(budgetPaise) || budgetPaise <= 0) return 0;
  let lo = 0;
  let hi = budgetPaise;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (totalWithGst(mid, rule) <= budgetPaise) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The client's GST, resolved exactly as campaignPricing resolves it. null when it can't be read. */
async function clientGstRule(clientId: string): Promise<GstRule | null> {
  try {
    const t = await resolveDocumentTax(clientId, {}, DEFAULT_COMPANY);
    return { taxMode: t.taxMode, gstRateBp: t.gstRateBp, roundToRupee: t.seller.roundToRupee };
  } catch (e) {
    warnOnce("could not work out the client's GST — planning as if 18% is added", e);
    return null;
  }
}

/** checkout's own GST figures for these prices. null when they can't be worked out — never 0, never a 500. */
async function gstEstimate(clientId: string, prices: number[]): Promise<CampaignPricing | null> {
  if (prices.length === 0) return null;
  try {
    return await campaignPricing(clientId, prices);
  } catch (e) {
    warnOnce("could not work out the GST of a plan", e);
    return null;
  }
}

// ── Video length ─────────────────────────────────────────────────────────────────────────────

/** The longest video attached to the booking in ms (0 = none), read as assertPlatformVideoLengths reads it. */
async function longestVideoMs(bookingId: string): Promise<number> {
  const videos = await prisma.campaignMedia.findMany({
    where: { bookingId, purgedAt: null, kind: "video", role: { not: "thumbnail" }, durationMs: { not: null } },
    select: { durationMs: true },
  });
  return Math.max(0, ...videos.map((v) => v.durationMs ?? 0));
}

/** booking.service assertPlatformVideoLengths as a yes / no per account (Snapchat Spotlight takes ≤ 60 s). */
function videoFits(platform: string, format: string, longestMs: number): boolean {
  const max = platformVideoMaxSec(platform, format);
  return max == null || longestMs <= max * 1000;
}

// ── The plan ─────────────────────────────────────────────────────────────────────────────────

type Offer = CatalogueEntry["offers"][number];

/** One account that can carry this booking, with what it costs for it. */
interface Row {
  entry: CatalogueEntry;
  offer: Offer;
  /** priceFor(...).total: the campaign type's price plus the song add-on, before GST. */
  pricePaise: number;
}

export interface PlanAccount {
  rateCardId: string;
  targetType: CatalogueEntry["targetType"];
  targetId: string;
  /** network = one of our own pages; creator = a creator's page (the creator accepts first). */
  source: CatalogueEntry["source"];
  name: string;
  username: string | null;
  platform: CatalogueEntry["platform"];
  /** What this account costs for this campaign, before GST (campaign type and song included). */
  pricePaise: number;
  /** Typical views for the campaign's format. Always set for accounts the plan adds; null only for a kept pick we have no figure for. */
  typicalViews: number | null;
  typicalViewsBasis: TypicalViews["basis"] | null;
  typicalViewsPosts: number | null;
}

export interface CampaignPlan {
  /** Ready for PUT /client/campaigns/:id/items: the kept picks still offered, then the accounts the plan adds. */
  rateCardIds: string[];
  /** The accounts the plan adds, most expected views first. */
  accounts: PlanAccount[];
  /** The brand's own picks (keepRateCardIds) that are still offered for this campaign. */
  kept: PlanAccount[];
  /** keepRateCardIds no longer offered for this campaign (withdrawn, another format, no price for this type or song, video too long). Left out. */
  keptMissing: string[];
  /** The kept picks alone already cost more than the budget: nothing was added. */
  keptOverBudget: boolean;
  /** The whole plan (kept + added) before GST. */
  pricePaise: number;
  /** Expected views of the whole plan, from the accounts that have a figure; null when none has. */
  views: number | null;
  /** How many accounts of the plan `views` is made of (less than rateCardIds.length when a kept pick has no figure). */
  viewsFrom: number;
  /** Money left of the budget, on the budget's own basis (incl. GST when the budget includes it). null when the budget includes GST and GST can't be worked out. */
  leftoverPaise: number | null;
  /** Accounts the plan could choose from (a figure, the filters, affordable on their own within what's left). */
  considered: number;
  /** Accounts left out because they have no typical-views figure yet (or only an old one). */
  noViews: number;
  /** Pages with a figure left out because they have no language set while a language filter was used. */
  noLanguage: number;
  /** More accounts would have fit than a campaign holds (CAMPAIGN_LIMITS.itemsMax, kept picks included). */
  capped: boolean;
  /** The cheapest account the plan could have chosen (before GST), for "nothing fits". null when there is none. */
  cheapestPaise: number | null;
  /** Creators' pages among the accounts the plan adds (each creator accepts first). */
  creatorPages: number;
  /** checkout's GST and total for the whole plan; null when the plan is empty or GST can't be worked out. */
  gstPaise: number | null;
  totalPaise: number | null;
  taxMode: TaxMode | null;
  budgetPaise: number;
  budgetIncludesGst: boolean;
  /** What the plan was made on before GST (= budgetPaise when the budget is before GST). */
  budgetBeforeGstPaise: number;
}

const targetKeyOf = (e: CatalogueEntry) => `${e.targetType}:${e.targetId}`;
const hasViews = (r: Row) => r.offer.typicalViews != null && r.offer.typicalViews > 0;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

function toAccount(r: Row): PlanAccount {
  return {
    rateCardId: r.offer.rateCardId,
    targetType: r.entry.targetType,
    targetId: r.entry.targetId,
    source: r.entry.source,
    name: r.entry.name,
    username: r.entry.username,
    platform: r.entry.platform,
    pricePaise: r.pricePaise,
    typicalViews: r.offer.typicalViews,
    typicalViewsBasis: r.offer.typicalViewsBasis,
    typicalViewsPosts: r.offer.typicalViewsPosts,
  };
}

/** The plan minus its pick with the fewest views (on a tie the dearer one, which frees more money). */
function withoutFewestViews(rows: Row[]): Row[] {
  let worst = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i];
    const b = rows[worst];
    const va = a.offer.typicalViews ?? 0;
    const vb = b.offer.typicalViews ?? 0;
    if (va < vb || (va === vb && (a.pricePaise > b.pricePaise || (a.pricePaise === b.pricePaise && a.offer.rateCardId > b.offer.rateCardId)))) worst = i;
  }
  return rows.filter((_, i) => i !== worst);
}

/**
 * Suggest accounts for a booking within a budget. Read-only.
 *  - 404 NOT_FOUND: not this client's booking. 409 NOT_EDITABLE: already submitted.
 *  - 400 NO_FORMAT / FORMAT_NOT_BOOKABLE: the post format isn't chosen (or is one clients can't book).
 *  - 400 UNKNOWN_LANGUAGE: a language code that isn't on the list.
 */
export async function planCampaignBudget(clientId: string, bookingId: string, input: CampaignPlanInput): Promise<CampaignPlan> {
  const booking = await prisma.campaignBooking.findFirst({
    where: { id: bookingId, clientId },
    select: { id: true, status: true, format: true, campaignType: true, audioIntegration: true },
  });
  if (!booking) throw new AppError(404, "NOT_FOUND", "Campaign not found");
  if (!PLANNABLE_STATUSES.includes(booking.status)) throw new AppError(409, "NOT_EDITABLE", "This campaign can no longer be edited.");
  const format = booking.format;
  if (!format) throw new AppError(400, "NO_FORMAT", "Choose the post format first.");
  if (!BOOKABLE_FORMATS.includes(format as CampaignFormat)) {
    throw new AppError(400, "FORMAT_NOT_BOOKABLE", "Choose a reel, post or carousel first — stories can't be booked here.");
  }
  const language = input.language?.trim().toLowerCase() || null;
  if (language && !CONTENT_LANGUAGE_CODES.includes(language)) {
    throw new AppError(400, "UNKNOWN_LANGUAGE", "Pick a language from the list.", [{ field: "language", message: "Pick a language from the list" }]);
  }
  // An empty platform list means every platform (no filter), like no list at all.
  const platforms = input.platforms?.length ? new Set<string>(input.platforms) : null;
  const source = input.source ?? "all";
  // null = every category; "" (or "Uncategorised") = the accounts with no category, as categoryKey reads it.
  const category = input.category == null ? null : categoryKey(input.category);
  const budget = input.budgetPaise;
  const includesGst = input.budgetIncludesGst !== false;

  const [catalogue, longest, rule] = await Promise.all([getCatalogue(), longestVideoMs(booking.id), clientGstRule(clientId)]);

  // Every account that can carry this booking: an offer for its format, a price for its campaign
  // type (and song), and a platform that takes its video. Filters never touch the kept picks.
  const offered = new Map<string, Row>();
  for (const entry of catalogue) {
    const offer = entry.offers.find((o) => o.format === format);
    if (!offer) continue;
    const price = priceFor(offer, booking);
    if (!price) continue;
    if (!videoFits(entry.platform, format, longest)) continue;
    offered.set(offer.rateCardId, { entry, offer, pricePaise: price.total });
  }

  const kept: Row[] = [];
  const keptMissing: string[] = [];
  for (const id of new Set(input.keepRateCardIds ?? [])) {
    const row = offered.get(id);
    if (row) kept.push(row);
    else keptMissing.push(id);
  }
  const keptTargets = new Set(kept.map((r) => targetKeyOf(r.entry)));

  let noViews = 0;
  let noLanguage = 0;
  const pool: Row[] = [];
  for (const row of offered.values()) {
    const e = row.entry;
    if (keptTargets.has(targetKeyOf(e))) continue;
    // A price of 0 is a data slip, not "views for free": never planned (PUT …/items still accepts it as a kept pick).
    if (row.pricePaise <= 0) continue;
    if (platforms && !platforms.has(e.platform)) continue;
    if (source !== "all" && e.source !== source) continue;
    if (category !== null && categoryKey(e.category) !== category) continue;
    // A page tagged with other languages is simply not what the brand asked for.
    if (language && e.languages.length > 0 && !e.languages.includes(language)) continue;
    if (!hasViews(row)) {
      noViews++;
      continue;
    }
    // A page with a figure but no language set: tagging it would bring it in, so it is counted.
    if (language && e.languages.length === 0) {
      noLanguage++;
      continue;
    }
    pool.push(row);
  }

  // The kept picks' prices come off the budget first; a campaign holds at most itemsMax accounts.
  const beforeGst = includesGst ? maxBeforeGstPaise(budget, rule ?? FALLBACK_GST) : budget;
  const keptPrice = sum(kept.map((r) => r.pricePaise));
  const room = beforeGst - keptPrice;
  const slots = CAMPAIGN_LIMITS.itemsMax - kept.length;
  const candidates: PlanCandidate[] = pool.map((r) => ({ id: r.offer.rateCardId, pricePaise: r.pricePaise, views: r.offer.typicalViews as number }));

  let picked: Row[] = [];
  let considered = 0;
  let capped = false;
  if (room > 0 && slots > 0) {
    const plan = planBudget(candidates, room, { maxAccounts: slots });
    const byId = new Map(pool.map((r) => [r.offer.rateCardId, r]));
    picked = plan.picked.map((id) => byId.get(id)!);
    considered = plan.considered;
    capped = plan.capped;
  } else if (room > 0) {
    // The brand's own picks already fill the campaign: more would have fit if it held more.
    considered = candidates.filter((c) => c.pricePaise <= room).length;
    capped = considered > 0;
  }

  const prices = () => [...kept, ...picked].map((r) => r.pricePaise);
  let pricing = await gstEstimate(clientId, prices());
  if (includesGst && pricing) {
    // The plan already fits by construction (its subtotal is within the before-GST limit). This is
    // the check against checkout's own computation, in case it ever differs from ours: drop the
    // pick with the fewest views until the total fits.
    while (pricing && pricing.totalPaise > budget && picked.length > 0) {
      picked = withoutFewestViews(picked);
      pricing = await gstEstimate(clientId, prices());
    }
  }

  const all = [...kept, ...picked];
  const pricePaise = sum(all.map((r) => r.pricePaise));
  const withViews = all.filter(hasViews);
  // After the check above a total still over the budget has no picks left in it: the kept picks
  // alone cost more. Checkout's own figure decides when there is one, so the flag and totalPaise
  // can never disagree.
  const keptOverBudget = !includesGst ? keptPrice > budget : pricing ? kept.length > 0 && pricing.totalPaise > budget : keptPrice > beforeGst;
  let leftoverPaise: number | null;
  if (all.length === 0) leftoverPaise = budget;
  else if (!includesGst) leftoverPaise = Math.max(0, budget - pricePaise);
  else leftoverPaise = pricing ? Math.max(0, budget - pricing.totalPaise) : null;

  return {
    rateCardIds: all.map((r) => r.offer.rateCardId),
    accounts: picked.map(toAccount),
    kept: kept.map(toAccount),
    keptMissing,
    keptOverBudget,
    pricePaise,
    views: withViews.length ? sum(withViews.map((r) => r.offer.typicalViews as number)) : null,
    viewsFrom: withViews.length,
    leftoverPaise,
    considered,
    noViews,
    noLanguage,
    capped,
    cheapestPaise: pool.length ? Math.min(...pool.map((r) => r.pricePaise)) : null,
    creatorPages: picked.filter((r) => r.entry.source === "creator").length,
    gstPaise: pricing ? pricing.gstPaise : null,
    totalPaise: pricing ? pricing.totalPaise : null,
    taxMode: pricing ? pricing.taxMode : null,
    budgetPaise: budget,
    budgetIncludesGst: includesGst,
    budgetBeforeGstPaise: beforeGst,
  };
}

// ── Expected vs actual (frozen at checkout) ───────────────────────────────────────────────────

export interface ExpectedViews {
  views: number;
  basis: TypicalViews["basis"];
  posts: number;
}

/**
 * The typical views each booked item was bought on, for the checkout pricing snapshot
 * (pricing_snapshot.expectedViews, DESIGN-CHANGES C4 "Expected vs actual"): the figure the brand
 * saw in the catalogue — the account's typical views for the item's format, only when measured
 * within STATS_FRESH_DAYS — so the results later compare a post with that figure, not with one
 * measured afterwards. null for an item whose account has no figure. Shown to the client only,
 * never to creators.
 *
 * ⚠️ Never throws: an estimate must never stop a checkout. If the figures can't be read, every item
 * is frozen as null ("no estimate").
 */
export async function expectedViewsForItems(
  items: ReadonlyArray<{ id: string; targetType: string; targetId: string; format: string }>,
  now: Date = new Date(),
): Promise<Record<string, ExpectedViews | null>> {
  const out: Record<string, ExpectedViews | null> = {};
  for (const i of items) out[i.id] = null;
  if (items.length === 0) return out;
  try {
    const profiles = await getTargetProfiles(items.map((i) => ({ targetType: i.targetType, targetId: i.targetId })));
    for (const i of items) {
      const t = typicalViewsFor(freshStats(profiles.get(profileKey(i.targetType, i.targetId)), now), i.format);
      out[i.id] = t ? { views: t.views, basis: t.basis, posts: t.posts } : null;
    }
  } catch (e) {
    for (const i of items) out[i.id] = null;
    warnOnce("could not read the typical views to freeze at checkout", e);
  }
  return out;
}
