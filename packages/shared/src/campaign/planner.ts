/**
 * Budget planner: from the accounts a campaign could book, pick the set with the most expected
 * views that fits a budget. A 0/1 knapsack, solved exactly on a price grid.
 *
 * "Expected views" of an account = what a post of the campaign's format usually gets there
 * (typicalViewsFor in ./stats). It is an estimate from past posts, never a promise — every screen
 * that shows the plan says so.
 *
 * Pure and deterministic (same inputs → same plan): the API runs it, the tests check it against
 * brute force. Linear memory per candidate, bounded work — see the limits below.
 */

export interface PlanCandidate {
  id: string;
  /** What booking this account costs (before GST), in paise. */
  pricePaise: number;
  /** Expected views of one post there. */
  views: number;
}

export interface PlanResult {
  /** Candidate ids, highest expected views first. */
  picked: string[];
  pricePaise: number;
  views: number;
  leftoverPaise: number;
  /** Candidates that could have been picked (a usable price and views, and affordable alone). */
  considered: number;
  /** True when more accounts would have fit than `maxAccounts` allows, so only the biggest were planned over. */
  capped: boolean;
}

/** Budget cells of the price grid: more cells = finer prices, more work. */
const GRID_CELLS = 5000;
/**
 * Grid steps in paise (₹1, ₹5, ₹10, ₹50 …). Prices are quoted in round rupees, so a step from
 * this ladder keeps most of them exactly on the grid; a step like ₹3 would round every price up
 * and lose plans that fit the budget to the rupee.
 */
const STEPS = [100, 500, 1000, 5000, 10_000, 50_000, 100_000, 500_000, 1_000_000, 5_000_000, 10_000_000];
/** Hard ceiling on candidates (the catalogue is a few hundred accounts). */
export const PLAN_MAX_CANDIDATES = 2000;

const usable = (c: PlanCandidate) =>
  Number.isSafeInteger(c.pricePaise) && c.pricePaise > 0 && Number.isFinite(c.views) && c.views > 0;

/** Highest views first; ties: cheaper first, then by id so the order never depends on the input order. */
function byViews(a: PlanCandidate, b: PlanCandidate): number {
  return b.views - a.views || a.pricePaise - b.pricePaise || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Exact 0/1 knapsack over `items` on a grid of `step` paise. Prices round UP, so a plan never exceeds the budget. */
function solve(items: PlanCandidate[], budgetPaise: number, step: number): PlanCandidate[] {
  const cells = Math.floor(budgetPaise / step);
  const n = items.length;
  if (n === 0 || cells <= 0) return [];
  const best = new Float64Array(cells + 1); // most views within w cells
  const spent = new Float64Array(cells + 1); // real paise of that best set (tie-break: cheaper)
  const keep: Uint8Array[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const weight = Math.ceil(items[i].pricePaise / step);
    const row = new Uint8Array(cells + 1);
    keep[i] = row;
    if (weight > cells) continue;
    for (let w = cells; w >= weight; w--) {
      const views = best[w - weight] + items[i].views;
      const paise = spent[w - weight] + items[i].pricePaise;
      if (views > best[w] || (views === best[w] && paise < spent[w])) {
        best[w] = views;
        spent[w] = paise;
        row[w] = 1;
      }
    }
  }
  const picked: PlanCandidate[] = [];
  let w = cells;
  for (let i = n - 1; i >= 0; i--) {
    if (keep[i][w]) {
      picked.push(items[i]);
      w -= Math.ceil(items[i].pricePaise / step);
    }
  }
  return picked;
}

/**
 * The accounts with the most expected views for the budget.
 *
 * `maxAccounts` (a campaign holds a limited number of accounts): when more accounts than that
 * would fit, the plan is made over the highest-view accounts only, shrinking that pool until the
 * plan fits — fewer, bigger accounts rather than an arbitrary cut.
 */
export function planBudget(candidates: ReadonlyArray<PlanCandidate>, budgetPaise: number, opts: { maxAccounts?: number } = {}): PlanResult {
  const empty: PlanResult = { picked: [], pricePaise: 0, views: 0, leftoverPaise: Math.max(0, Math.floor(budgetPaise) || 0), considered: 0, capped: false };
  if (!Number.isSafeInteger(budgetPaise) || budgetPaise <= 0) return empty;
  const maxAccounts = Math.max(1, Math.floor(opts.maxAccounts ?? Number.MAX_SAFE_INTEGER));

  const seen = new Set<string>();
  const pool = candidates
    .filter((c) => usable(c) && c.pricePaise <= budgetPaise && !seen.has(c.id) && seen.add(c.id))
    .sort(byViews)
    .slice(0, PLAN_MAX_CANDIDATES);
  if (pool.length === 0) return empty;

  // ₹1 is the finest step; a larger budget uses a coarser one so the grid stays GRID_CELLS wide.
  const step = STEPS.find((s) => budgetPaise / s <= GRID_CELLS) ?? Math.ceil(budgetPaise / GRID_CELLS);

  let size = pool.length;
  let picked = solve(pool, budgetPaise, step);
  let capped = false;
  while (picked.length > maxAccounts) {
    capped = true;
    // Shrink the pool toward the cap: at size == maxAccounts the plan fits by construction.
    size = Math.max(maxAccounts, Math.min(size - 1, Math.floor((size + maxAccounts) / 2)));
    picked = solve(pool.slice(0, size), budgetPaise, step);
  }

  // The grid rounds prices up, so real money can be left over: spend it on the accounts with the
  // most views that still fit (in the same pool the plan was made over).
  let pricePaise = picked.reduce((s, c) => s + c.pricePaise, 0);
  const inPlan = new Set(picked.map((c) => c.id));
  for (const c of pool.slice(0, size)) {
    if (picked.length >= maxAccounts) break;
    if (inPlan.has(c.id) || pricePaise + c.pricePaise > budgetPaise) continue;
    picked.push(c);
    inPlan.add(c.id);
    pricePaise += c.pricePaise;
  }

  picked.sort(byViews);
  return {
    picked: picked.map((c) => c.id),
    pricePaise,
    views: picked.reduce((s, c) => s + c.views, 0),
    leftoverPaise: budgetPaise - pricePaise,
    considered: pool.length,
    capped,
  };
}
