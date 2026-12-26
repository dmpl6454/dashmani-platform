"use client";
import { useState } from "react";
import { Button } from "@/components/portal-shared";
import { CAMPAIGN_LIMITS } from "@dashmani/shared/src/validators/campaign";
import { ApiError } from "@/lib/api";
import {
  compact,
  expectedViewsText,
  mutateJson,
  rupees,
  PLATFORM_LABEL,
  type Campaign,
  type CampaignPlan,
  type CampaignPlanRequest,
} from "@/lib/campaign";
import { ErrorBanner, inputCls } from "./_ui";

// "Plan with a budget" on the account picker (creator marketplace, F4). The brand types what they
// want to spend; the server suggests the accounts with the most expected views that fit, keeping
// what they already picked. Nothing is saved here: "Add N accounts" ticks them in the list, Undo
// puts the ticks back, and the picker's Continue saves as always.

/** ₹100 … ₹1.8 crore — the planner's own limits (campaignPlanSchema). */
const BUDGET_MIN_PAISE = 10_000;
const BUDGET_MAX_PAISE = 1_800_000_000;
const ESTIMATE_TEXT = "Expected views are typical figures from each page's recent posts — an estimate, not a guarantee.";

/** The list's filters, which the plan uses too. */
export interface PlanFilters {
  platform: string; // "all" | a platform
  source: "all" | "network" | "creator";
  category: { key: string; label: string } | null;
  language: { code: string; label: string } | null;
}

export const NO_PLAN_FILTERS: PlanFilters = { platform: "all", source: "all", category: null, language: null };

const filtersKey = (f: PlanFilters) => `${f.platform}|${f.source}|${f.category?.key ?? "*"}|${f.language?.code ?? "*"}`;
const hasFilters = (f: PlanFilters) => f.platform !== "all" || f.source !== "all" || f.category !== null || f.language !== null;
const filtersText = (f: PlanFilters) =>
  [
    f.platform !== "all" ? PLATFORM_LABEL[f.platform] ?? f.platform : null,
    f.source === "creator" ? "Creators" : f.source === "network" ? "Our pages" : null,
    f.category?.label ?? null,
    f.language?.label ?? null,
  ]
    .filter(Boolean)
    .join(" · ");

/** "50,000" / "₹50,000" / "50000.50" → paise. null when it isn't an amount. */
function parseBudget(raw: string): number | null {
  const v = raw.replace(/[₹,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return null;
  const paise = Math.round(Number(v) * 100);
  return Number.isSafeInteger(paise) ? paise : null;
}

/** The panel's switch in the card header. It never adds height on a phone (negative margin). */
export function PlanToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls="plan-panel"
      className={`shrink-0 -my-2.5 sm:my-0 h-11 sm:h-8 px-3 rounded-full text-[12.5px] font-semibold border-2 whitespace-nowrap ${open ? "bg-indigo text-white border-indigo" : "border-ink/15 text-ink-2 hover:border-ink/30"}`}
    >
      Plan with a budget {open ? "▴" : "▾"}
    </button>
  );
}

interface PlanResult {
  plan: CampaignPlan;
  /** The picks the plan kept (what was ticked and still offered when it was asked). */
  kept: string[];
  filters: PlanFilters;
  key: string;
}

export function PlanPanel({ campaign, filters, picked, listed, onPick, onPlanAll }: {
  campaign: Campaign;
  filters: PlanFilters;
  picked: Set<string>;
  /** Rate cards of every account the list offers for this campaign. */
  listed: Set<string>;
  onPick: (ids: Set<string>) => void;
  /** Clear the list's filters (the plan then runs across every account). */
  onPlanAll: () => void;
}) {
  const [budget, setBudget] = useState("");
  const [includesGst, setIncludesGst] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [budgetErr, setBudgetErr] = useState<string | null>(null);
  const [result, setResult] = useState<PlanResult | null>(null);
  // The ticks before "Add …", for Undo. null = nothing to undo.
  const [undo, setUndo] = useState<{ before: Set<string>; added: number } | null>(null);
  const offline = campaign.paymentMode === "offline";

  const kept = [...picked].filter((id) => listed.has(id)).sort();
  const keyOf = (paise: number | null, gst: boolean, keep: string[], f: PlanFilters) => `${paise}|${gst}|${keep.join(",")}|${filtersKey(f)}`;
  const currentKey = keyOf(parseBudget(budget), includesGst, kept, filters);

  const suggest = async (f: PlanFilters) => {
    setError(null);
    setBudgetErr(null);
    const paise = parseBudget(budget);
    const failBudget = (msg: string) => {
      setBudgetErr(msg);
      document.getElementById("plan-budget")?.focus();
    };
    if (paise == null) return failBudget("Enter your budget in rupees, like 50000.");
    if (paise < BUDGET_MIN_PAISE) return failBudget("Enter a budget of at least ₹100.");
    if (paise > BUDGET_MAX_PAISE) return failBudget("For a budget above ₹1.8 crore, talk to us.");
    if (kept.length >= CAMPAIGN_LIMITS.itemsMax) return setError(`A campaign holds up to ${CAMPAIGN_LIMITS.itemsMax} accounts, and you've picked that many.`);
    const body: CampaignPlanRequest = {
      budgetPaise: paise,
      budgetIncludesGst: includesGst,
      keepRateCardIds: kept,
      ...(f.platform !== "all" ? { platforms: [f.platform] } : {}),
      source: f.source,
      language: f.language?.code ?? null,
      // The label, not the key: the server matches categories the same way the tabs group them,
      // and "Uncategorised" stands for pages with none.
      category: f.category ? f.category.label : null,
    };
    setBusy(true);
    try {
      const plan = await mutateJson<CampaignPlan>(`/client/campaigns/${campaign.id}/plan`, "POST", body);
      setResult({ plan, kept, filters: f, key: keyOf(paise, includesGst, kept, f) });
      setUndo(null);
    } catch (e) {
      const field = e instanceof ApiError ? e.details?.[0]?.field?.split(".").pop() : undefined;
      const msg = e instanceof Error && e.message ? e.message : "We couldn't make a plan just now — try again.";
      if (field === "budgetPaise") failBudget(msg);
      else setError(e instanceof ApiError && e.status === 404 && !e.code ? "We couldn't make a plan just now — try again later." : msg);
    } finally {
      setBusy(false);
    }
  };

  const planAll = () => {
    onPlanAll();
    void suggest(NO_PLAN_FILTERS);
  };

  // What the plan adds: its accounts that the list holds and that aren't ticked already. The
  // figures shown (price, GST, expected views, money left) are the server's, worked out the way
  // checkout works them out.
  const view = (() => {
    if (!result) return null;
    const { plan } = result;
    const ticked = new Set(result.kept);
    const added = plan.accounts.filter((a) => listed.has(a.rateCardId) && !ticked.has(a.rateCardId));
    // Suggested accounts the list doesn't hold (it was loaded before something changed): left out.
    const notListed = plan.accounts.filter((a) => !listed.has(a.rateCardId)).length;
    const views = { views: plan.views, known: plan.viewsFrom, total: plan.rateCardIds.length };
    return { added, notListed, views };
  })();
  const stale = !!result && result.key !== currentKey && !undo;

  // Adds to the ticks, never removes one: everything already picked stays picked.
  const apply = () => {
    if (!view) return;
    setUndo({ before: new Set(picked), added: view.added.length });
    onPick(new Set([...picked, ...view.added.map((a) => a.rateCardId)]));
  };

  return (
    <section id="plan-panel" aria-label="Plan with a budget" className="mb-4 border-2 border-ink/15 p-3 sm:p-4">
      <p className="text-[12.5px] text-ink-2 mb-3">
        Type what you want to spend and we suggest the accounts with the most expected views that fit, keeping the ones you&apos;ve picked. {ESTIMATE_TEXT}
      </p>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void suggest(filters);
        }}
        className="grid grid-cols-1 gap-3"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,260px)_1fr] sm:items-start">
          {/* Not <Field>: it labels its single child, and here the input sits inside the ₹ wrapper. */}
          <div>
            <label htmlFor="plan-budget" className="block text-[11px] uppercase tracking-wider font-bold text-ink-3 mb-1.5">
              {includesGst ? "Total budget, including GST" : "Budget before GST"}
            </label>
            <div className="relative">
              <span aria-hidden className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3 text-[14px]">₹</span>
              <input
                id="plan-budget"
                inputMode="decimal"
                autoComplete="off"
                className={`${inputCls} pl-7 tabular-nums`}
                value={budget}
                onChange={(e) => { setBudget(e.target.value); setBudgetErr(null); }}
                placeholder="50,000"
                maxLength={20}
                aria-invalid={budgetErr ? true : undefined}
                aria-describedby={budgetErr ? "plan-budget-err" : "plan-budget-hint"}
              />
            </div>
            {budgetErr ? (
              <div id="plan-budget-err" role="alert" className="mt-1 text-[12px] text-danger font-medium">{budgetErr}</div>
            ) : (
              <div id="plan-budget-hint" className="mt-1 text-[12px] text-ink-3">
                {includesGst ? "What you want to pay in all, GST included." : "GST is added on top when you submit."}
              </div>
            )}
          </div>
          <div className="sm:pt-6 flex flex-wrap items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={!includesGst}
              onClick={() => setIncludesGst((v) => !v)}
              className="inline-flex items-center gap-2 h-11 sm:h-9 text-[13px] font-semibold text-ink-2"
            >
              <span aria-hidden className={`relative inline-block h-5 w-9 rounded-full border-2 transition-colors ${includesGst ? "border-ink/30 bg-transparent" : "border-indigo bg-indigo"}`}>
                <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${includesGst ? "left-0.5" : "left-[18px]"}`} />
              </span>
              Before GST
            </button>
            <Button type="submit" variant="ink" size="sm" disabled={busy} aria-live="polite">
              {busy ? "Planning…" : "Suggest accounts"}
            </Button>
          </div>
        </div>
        <p className="text-[12px] text-ink-3">
          {hasFilters(filters) ? <>Plans across {filtersText(filters)} — the filters set below. </> : "Plans across every account on offer for this campaign. "}
          {hasFilters(filters) && (
            <button type="button" className="underline font-semibold text-ink-2 hover:text-ink" disabled={busy} onClick={planAll}>
              Plan across all accounts
            </button>
          )}
        </p>
      </form>
      {error && <div className="mt-3"><ErrorBanner>{error}</ErrorBanner></div>}

      <div aria-live="polite">
        {result && view && (
          <div className="mt-4 pt-3 grid gap-2 text-[13px]" style={{ borderTop: "2px solid rgba(255,255,255,0.18)" }}>
            {undo ? (
              <>
                <p className="text-ink">
                  Added {undo.added} account{undo.added === 1 ? "" : "s"} to your picks. Nothing is saved until you press Continue.
                </p>
                <div>
                  <Button type="button" size="sm" variant="ghost" onClick={() => { onPick(undo.before); setUndo(null); }}>Undo</Button>
                </div>
              </>
            ) : view.added.length === 0 ? (
              <p className="text-ink">{nothingFits(result.plan, includesGst)}</p>
            ) : (
              <>
                <p className="text-ink font-semibold">
                  {result.plan.rateCardIds.length} account{result.plan.rateCardIds.length === 1 ? "" : "s"} · {rupees(result.plan.pricePaise)} before GST
                  {result.plan.gstPaise != null && result.plan.totalPaise != null && (
                    <span className="font-normal text-ink-2"> · {rupees(result.plan.gstPaise)} GST · {rupees(result.plan.totalPaise)} in all</span>
                  )}
                </p>
                {view.views.views != null && <p className="text-ink-2 tabular-nums">{expectedViewsText(view.views)}</p>}
                {result.plan.gstPaise == null && <p className="text-ink-3 text-[12px]">GST is worked out on the last step.</p>}
                <ul className="grid gap-1 text-[12.5px] text-ink-2" aria-label="Suggested accounts">
                  {view.added.slice(0, 6).map((a) => (
                    <li key={a.rateCardId} className="flex items-baseline gap-2 min-w-0">
                      {/* Wraps instead of truncating: on a phone the platform was cut to "YouTu…". */}
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{a.name} <span className="text-ink-3 whitespace-nowrap">· {PLATFORM_LABEL[a.platform] ?? a.platform}</span></span>
                      <span className="shrink-0 tabular-nums text-ink-3">{a.typicalViews != null ? `~${compact(a.typicalViews)} views · ` : ""}{rupees(a.pricePaise)}</span>
                    </li>
                  ))}
                  {view.added.length > 6 && <li className="text-ink-3">and {view.added.length - 6} more</li>}
                </ul>
                <ResultNotes result={result} notListed={view.notListed} offline={offline} />
                {stale ? (
                  <p className="text-[12.5px] text-attention">Your budget, filters or picks changed — press Suggest accounts again.</p>
                ) : (
                  <div>
                    <Button type="button" variant="ink" size="sm" onClick={apply}>
                      Add {view.added.length} account{view.added.length === 1 ? "" : "s"}
                      {result.plan.kept.length > 0 ? ` (keeps your ${result.plan.kept.length} pick${result.plan.kept.length === 1 ? "" : "s"})` : ""}
                    </Button>
                  </div>
                )}
              </>
            )}
            {!undo && view.added.length === 0 && <ResultNotes result={result} notListed={view.notListed} offline={offline} />}
          </div>
        )}
      </div>
    </section>
  );
}

/** The sentence when the plan adds nothing. */
function nothingFits(plan: CampaignPlan, includesGst: boolean): string {
  const keptPaise = plan.kept.reduce((s, a) => s + a.pricePaise, 0);
  const n = plan.kept.length;
  const picks = `your ${n} pick${n === 1 ? "" : "s"}`;
  if (plan.keptOverBudget) return `Nothing was added: ${picks} already cost ${rupees(keptPaise)} before GST — more than this budget.`;
  if (plan.considered === 0 && plan.cheapestPaise == null && plan.noViews > 0) {
    return "None of these accounts have view numbers yet, so there's nothing to plan with. Pick accounts yourself, or try other filters.";
  }
  if (plan.capped && n >= CAMPAIGN_LIMITS.itemsMax) return `A campaign holds up to ${CAMPAIGN_LIMITS.itemsMax} accounts, and you've picked that many.`;
  const cheapest = plan.cheapestPaise != null ? ` The cheapest account here is ${rupees(plan.cheapestPaise)} before GST.` : "";
  if (n > 0) return `Nothing more fits with ${picks} (${rupees(keptPaise)} before GST).${cheapest}`;
  if (plan.cheapestPaise != null) return `Nothing fits this budget.${cheapest}${includesGst ? " GST is added on top of that." : ""}`;
  return "No account here fits this budget.";
}

/** Cap, money left, accounts left out, creators — one short line each. */
function ResultNotes({ result, notListed, offline }: { result: PlanResult; notListed: number; offline: boolean }) {
  const { plan } = result;
  const lines: string[] = [];
  const left = plan.leftoverPaise != null && plan.leftoverPaise > 0 ? rupees(plan.leftoverPaise) : null;
  if (plan.capped) lines.push(`A campaign holds up to ${CAMPAIGN_LIMITS.itemsMax} accounts${left ? ` — ${left} is left` : ""}.`);
  else if (left && plan.rateCardIds.length > 0) lines.push(`${left} of your budget is left.`);
  if (plan.noViews > 0) lines.push(`${plan.noViews} account${plan.noViews === 1 ? " has" : "s have"} no view numbers yet and ${plan.noViews === 1 ? "wasn't" : "weren't"} considered.`);
  if (plan.noLanguage > 0 && result.filters.language) {
    const n = plan.noLanguage;
    lines.push(`${n} page${n === 1 ? "" : "s"} with no language set ${n === 1 ? "was" : "were"} left out by the ${result.filters.language.label} filter.`);
  }
  if (plan.keptMissing.length > 0) {
    const n = plan.keptMissing.length;
    lines.push(`${n} of your picks ${n === 1 ? "is" : "are"} no longer offered and ${n === 1 ? "wasn't" : "weren't"} kept.`);
  }
  if (notListed > 0) lines.push(`${notListed} suggested account${notListed === 1 ? " isn't" : "s aren't"} in your list any more — reload the page to see ${notListed === 1 ? "it" : "them"}.`);
  if (plan.creatorPages > 0) {
    const n = plan.creatorPages;
    lines.push(`${n} ${n === 1 ? "is a creator's page" : "are creators' pages"}: each creator accepts first; a declined post ${offline ? "isn't charged" : "is refunded"}.`);
  }
  if (lines.length === 0) return null;
  return (
    <ul className="grid gap-0.5 text-[12px] text-ink-3" aria-label="About this plan">
      {lines.map((l) => <li key={l}>{l}</li>)}
    </ul>
  );
}
