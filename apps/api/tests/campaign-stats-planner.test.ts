import { describe, it, expect } from "vitest";
import {
  audienceHints,
  costPerThousandViewsPaise,
  median,
  ratioPct,
  samplePosts,
  suggestedPricePaise,
  summarisePosts,
  typicalViewsFor,
  typicalViewsBasisText,
  STATS_MAX_POSTS,
  type PostSample,
} from "@dashmani/shared/src/campaign/stats";
import { planBudget, type PlanCandidate } from "@dashmani/shared/src/campaign/planner";
import {
  couponProblem,
  isLikelyBot,
  landingUrlProblem,
  landingHost,
  linkTappable,
  fitPostText,
  postCaption,
  postText,
  trackingLine,
  withTrackingLine,
  youtubeDescriptionText,
  postTextFor,
  utf8Length,
  YOUTUBE_DESCRIPTION_MAX_BYTES,
  captionHasCode,
  TRACKED_LINK_PLACEHOLDER,
  linkCodeFrom,
  normalizeLandingUrl,
  utmSlug,
  withUtm,
  LINK_CODE_RE,
} from "@dashmani/shared/src/campaign/links";
import { languagesText, normalizeLanguages } from "@dashmani/shared/src/campaign/languages";

// Pure logic behind the views-based numbers, the budget planner and tracked links. No DB, no
// routes: the services that use them are covered in their own suites.

const NOW = new Date("2026-12-14T06:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const post = (views: number | null, d: number, format: PostSample["format"] = "reel", engagements: number | null = 10): PostSample => ({
  format, views, engagements, postedAt: daysAgo(d),
});

describe("median", () => {
  it("takes the middle value, or the mean of the middle two", () => {
    expect(median([5, 1, 9])).toBe(5);
    expect(median([1, 2, 3, 10])).toBe(3); // (2 + 3) / 2 = 2.5 → 3
    expect(median([4, 8])).toBe(6);
  });

  it("ignores values that are not counts and returns null for nothing", () => {
    expect(median([null, undefined, -1, Number.NaN, 7])).toBe(7);
    expect(median([])).toBeNull();
    expect(median([null])).toBeNull();
  });

  it("is not pulled up by one viral post the way an average is", () => {
    expect(median([1000, 1200, 900, 1100, 2_000_000])).toBe(1100);
  });
});

describe("samplePosts / summarisePosts", () => {
  it("leaves out posts younger than 48 hours, older than 90 days, or without a date", () => {
    const sample = samplePosts([post(1, 0.5), post(2, 3), post(3, 89), post(4, 91), { format: "reel", views: 5, engagements: 1, postedAt: null }], NOW);
    expect(sample.map((p) => p.views)).toEqual([2, 3]);
  });

  it("keeps only the newest posts, newest first", () => {
    const many = Array.from({ length: 30 }, (_, i) => post(i, 3 + i));
    const sample = samplePosts(many, NOW);
    expect(sample).toHaveLength(STATS_MAX_POSTS);
    expect(sample[0].views).toBe(0);
    expect(sample[STATS_MAX_POSTS - 1].views).toBe(STATS_MAX_POSTS - 1);
  });

  it("gives the overall median and one per format", () => {
    const s = summarisePosts(
      [post(100, 3), post(300, 4), post(200, 5), post(10, 6, "post"), post(30, 7, "post"), post(20, 8, "post"), post(999, 9, "carousel")],
      NOW,
    );
    expect(s.views).toBe(100); // median of 10 20 30 100 200 300 999
    expect(s.posts).toBe(7);
    expect(s.viewPosts).toBe(7);
    expect(s.byFormat.reel).toMatchObject({ views: 200, posts: 3, viewPosts: 3 });
    expect(s.byFormat.post).toMatchObject({ views: 20, posts: 3 });
    // One carousel is not enough for a typical figure.
    expect(s.byFormat.carousel).toMatchObject({ views: null, posts: 1, viewPosts: 1 });
    // Feed posts and carousels together: 10 20 30 999 → 25.
    expect(s.byFormat.feed).toMatchObject({ views: 25, posts: 4, viewPosts: 4 });
    expect(s.newestPostAt).toBe(daysAgo(3).toISOString());
    expect(s.oldestPostAt).toBe(daysAgo(9).toISOString());
  });

  it("returns null, never 0, when fewer than three posts carry a view count", () => {
    const s = summarisePosts([post(null, 3), post(null, 4), post(500, 5), post(700, 6)], NOW);
    expect(s.views).toBeNull();
    expect(s.viewPosts).toBe(2);
    expect(s.posts).toBe(4);
    // Engagement is known for all four.
    expect(s.engagements).toBe(10);
  });

  it("has nothing to say about a page with no usable posts", () => {
    const s = summarisePosts([], NOW);
    expect(s).toMatchObject({ views: null, engagements: null, posts: 0, viewPosts: 0, newestPostAt: null, oldestPostAt: null });
    expect(s.byFormat).toEqual({});
  });
});

describe("typicalViewsFor", () => {
  const stored = {
    medianViews: 5000, medianEngagements: 300, postsSampled: 12, viewPosts: 11,
    byFormat: {
      reel: { views: 9000, engagements: 500, posts: 6, viewPosts: 6 },
      post: { views: 800, engagements: 90, posts: 2, viewPosts: 2 },
      carousel: { views: 1500, engagements: 80, posts: 3, viewPosts: 3 },
      feed: { views: 1100, engagements: 85, posts: 5, viewPosts: 5 },
    },
  };

  it("uses the format's own median when the page has enough posts of that format", () => {
    expect(typicalViewsFor(stored, "reel")).toEqual({ views: 9000, basis: "format", posts: 6 });
  });

  it("falls back from a post or carousel to the feed's median, never to reels", () => {
    expect(typicalViewsFor(stored, "post")).toEqual({ views: 1100, basis: "feed", posts: 5 });
    expect(typicalViewsFor(stored, "carousel")).toEqual({ views: 1500, basis: "format", posts: 3 });
    // No format asked for: every recent post.
    expect(typicalViewsFor(stored, null)).toEqual({ views: 5000, basis: "all", posts: 11 });
  });

  it("never lets reels stand in for feed posts or the other way round", () => {
    // 12 reels at 100K and 2 photos: a post has no typical views — never 100K.
    const reelHeavy = { medianViews: 100_000, medianEngagements: 3_000, postsSampled: 14, viewPosts: 14,
      byFormat: { reel: { views: 100_000, engagements: 3_000, posts: 12, viewPosts: 12 }, post: { views: 4_000, engagements: 100, posts: 2, viewPosts: 2 }, feed: { views: 4_000, engagements: 100, posts: 2, viewPosts: 2 } } };
    expect(typicalViewsFor(reelHeavy, "post")).toBeNull();
    expect(typicalViewsFor(reelHeavy, "carousel")).toBeNull();
    // 2 reels among many photos: a reel has none either.
    const feedHeavy = { medianViews: 3_000, medianEngagements: 90, postsSampled: 12, viewPosts: 12,
      byFormat: { reel: { views: 50_000, engagements: 900, posts: 2, viewPosts: 2 }, post: { views: 3_000, engagements: 90, posts: 10, viewPosts: 10 }, feed: { views: 3_000, engagements: 90, posts: 10, viewPosts: 10 } } };
    expect(typicalViewsFor(feedHeavy, "reel")).toBeNull();
    expect(typicalViewsFor(feedHeavy, "story")).toBeNull();
  });

  it("says how a figure was worked out", () => {
    expect(typicalViewsBasisText({ views: 9000, basis: "format", posts: 6 }, "reel")).toBe("median of 6 recent reels");
    expect(typicalViewsBasisText({ views: 1100, basis: "feed", posts: 5 }, "post")).toBe("median of 5 recent feed posts");
    expect(typicalViewsBasisText({ views: 1500, basis: "format", posts: 3 }, "carousel")).toBe("median of 3 recent carousels");
    expect(typicalViewsBasisText({ views: 5000, basis: "all", posts: 11 }, null)).toBe("median of 11 recent posts");
  });

  it("is null when nothing is known — no stats row, no views, or too few posts", () => {
    expect(typicalViewsFor(null, "reel")).toBeNull();
    expect(typicalViewsFor({ medianViews: null, medianEngagements: null, postsSampled: 9, viewPosts: 0, byFormat: null }, "reel")).toBeNull();
    expect(typicalViewsFor({ medianViews: 400, medianEngagements: 1, postsSampled: 2, viewPosts: 2, byFormat: {} }, "reel")).toBeNull();
    expect(typicalViewsFor({ medianViews: 0, medianEngagements: 1, postsSampled: 9, viewPosts: 9, byFormat: {} }, "reel")).toBeNull();
  });

  it("survives a malformed stored JSON", () => {
    expect(typicalViewsFor({ ...stored, byFormat: "nonsense" }, "reel")).toBeNull();
    expect(typicalViewsFor({ ...stored, byFormat: { reel: { views: "9000" } } }, "reel")).toBeNull();
    expect(typicalViewsFor({ ...stored, byFormat: "nonsense" }, null)).toEqual({ views: 5000, basis: "all", posts: 11 });
  });
});

describe("cost per 1,000 views and the suggested price", () => {
  it("works out the price per 1,000 views in paise", () => {
    expect(costPerThousandViewsPaise(600_000, 50_000)).toBe(12_000); // ₹6,000 for 50K views = ₹120 per 1,000
    expect(costPerThousandViewsPaise(600_000, null)).toBeNull();
    expect(costPerThousandViewsPaise(600_000, 0)).toBeNull();
    expect(costPerThousandViewsPaise(null, 5000)).toBeNull();
  });

  it("suggests a rounded price from typical views and a standard rate", () => {
    expect(suggestedPricePaise(50_000, 12_000)).toBe(600_000); // ₹6,000
    expect(suggestedPricePaise(12_345, 8_000)).toBe(99_000); // ₹987.60 → nearest ₹10
    expect(suggestedPricePaise(123_456, 15_000)).toBe(1_850_000); // ₹18,518.40 → nearest ₹100
    expect(suggestedPricePaise(40_000, 10_000)).toBe(400_000); // ₹4,000 → ₹50 steps
  });

  it("suggests nothing when a side is unknown or the result is too small to be a price", () => {
    expect(suggestedPricePaise(null, 12_000)).toBeNull();
    expect(suggestedPricePaise(50_000, null)).toBeNull();
    expect(suggestedPricePaise(50_000, 0)).toBeNull();
    expect(suggestedPricePaise(300, 10_000)).toBeNull(); // ₹30
  });

  it("gives a ratio as a percentage with two decimals", () => {
    expect(ratioPct(250, 10_000)).toBe(2.5);
    expect(ratioPct(1, 3)).toBe(33.33);
    expect(ratioPct(5, 0)).toBeNull();
    expect(ratioPct(null, 100)).toBeNull();
  });
});

describe("audienceHints (staff vetting)", () => {
  it("says there is no typical figure below three measured posts", () => {
    expect(audienceHints({ followers: 500_000, medianViews: null, medianEngagements: null, postsSampled: 2 })).toEqual(["few_posts"]);
  });

  it("flags typical views under 1% of followers and very low engagement", () => {
    expect(audienceHints({ followers: 800_000, medianViews: 3_000, medianEngagements: 100, postsSampled: 12 })).toEqual(["low_views", "low_engagement"]);
  });

  it("says nothing about a healthy page, a small page, or numbers it does not have", () => {
    expect(audienceHints({ followers: 800_000, medianViews: 60_000, medianEngagements: 4_000, postsSampled: 12 })).toEqual([]);
    expect(audienceHints({ followers: 4_000, medianViews: 10, medianEngagements: 0, postsSampled: 12 })).toEqual([]);
    expect(audienceHints({ followers: null, medianViews: 10, medianEngagements: 0, postsSampled: 12 })).toEqual([]);
    expect(audienceHints({ followers: 800_000, medianViews: null, medianEngagements: null, postsSampled: 12 })).toEqual([]);
  });
});

// ── Planner ────────────────────────────────────────────────────────────────────────────────

/** Every subset, for small inputs: the plan must match the true optimum. */
function bruteForce(c: PlanCandidate[], budget: number, max = Infinity) {
  let best = { views: 0, price: 0 };
  for (let mask = 0; mask < 1 << c.length; mask++) {
    let views = 0;
    let price = 0;
    let n = 0;
    for (let i = 0; i < c.length; i++) {
      if (mask & (1 << i)) {
        views += c[i].views;
        price += c[i].pricePaise;
        n++;
      }
    }
    if (price <= budget && n <= max && (views > best.views || (views === best.views && price < best.price))) best = { views, price };
  }
  return best;
}

/** A small deterministic generator, so a failing case can be reproduced. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("planBudget", () => {
  const cands: PlanCandidate[] = [
    { id: "a", pricePaise: 500_000, views: 60_000 },
    { id: "b", pricePaise: 300_000, views: 40_000 },
    { id: "c", pricePaise: 200_000, views: 30_000 },
    { id: "d", pricePaise: 900_000, views: 70_000 },
  ];

  it("picks the set with the most expected views that fits the budget", () => {
    const plan = planBudget(cands, 1_000_000);
    expect(plan.picked).toEqual(["a", "b", "c"]);
    expect(plan.views).toBe(130_000);
    expect(plan.pricePaise).toBe(1_000_000);
    expect(plan.leftoverPaise).toBe(0);
    expect(plan.considered).toBe(4);
    expect(plan.capped).toBe(false);
  });

  it("never spends more than the budget", () => {
    const plan = planBudget(cands, 799_999);
    expect(plan.pricePaise).toBeLessThanOrEqual(799_999);
    expect(plan.picked).toEqual(["a", "c"]); // 90K views for ₹7,000 beats a + b (₹8,000 is over)
    expect(plan.leftoverPaise).toBe(99_999);
  });

  it("returns an empty plan when nothing fits or the budget is not a positive amount", () => {
    expect(planBudget(cands, 100_000)).toMatchObject({ picked: [], views: 0, pricePaise: 0, considered: 0 });
    expect(planBudget(cands, 0).picked).toEqual([]);
    expect(planBudget(cands, -5).picked).toEqual([]);
    expect(planBudget(cands, Number.NaN).picked).toEqual([]);
    expect(planBudget([], 1_000_000).picked).toEqual([]);
  });

  it("ignores accounts without a usable price or views, and repeated ids", () => {
    const plan = planBudget(
      [
        { id: "x", pricePaise: 100_000, views: 0 },
        { id: "y", pricePaise: 0, views: 9_000 },
        { id: "z", pricePaise: 100_000, views: Number.NaN },
        { id: "ok", pricePaise: 100_000, views: 5_000 },
        { id: "ok", pricePaise: 100_000, views: 5_000 },
      ],
      1_000_000,
    );
    expect(plan.picked).toEqual(["ok"]);
    expect(plan.considered).toBe(1);
  });

  it("gives the same plan whatever order the accounts arrive in", () => {
    const a = planBudget(cands, 1_000_000);
    const b = planBudget([...cands].reverse(), 1_000_000);
    expect(b).toEqual(a);
  });

  it("prefers the cheaper of two plans with the same views", () => {
    const plan = planBudget(
      [
        { id: "dear", pricePaise: 900_000, views: 50_000 },
        { id: "fair", pricePaise: 400_000, views: 50_000 },
      ],
      900_000,
    );
    expect(plan.picked).toEqual(["fair"]);
  });

  it("keeps to the account limit by planning over the biggest accounts", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `p${String(i).padStart(2, "0")}`, pricePaise: 100_000, views: 1_000 + i }));
    const plan = planBudget(many, 3_000_000, { maxAccounts: 5 });
    expect(plan.picked).toHaveLength(5);
    expect(plan.capped).toBe(true);
    // The five with the most views.
    expect(plan.picked).toEqual(["p29", "p28", "p27", "p26", "p25"]);
    expect(planBudget(many, 3_000_000, { maxAccounts: 50 }).capped).toBe(false);
  });

  it("matches brute force on small random inputs (rupee prices)", () => {
    const rand = lcg(20261214);
    for (let round = 0; round < 200; round++) {
      const n = 1 + Math.floor(rand() * 10);
      const c = Array.from({ length: n }, (_, i) => ({
        id: `c${i}`,
        pricePaise: (1 + Math.floor(rand() * 400)) * 100, // ₹1 … ₹400: on the ₹1 grid, so the plan is exact
        views: 1 + Math.floor(rand() * 5000),
      }));
      const budget = (1 + Math.floor(rand() * 1500)) * 100;
      const plan = planBudget(c, budget);
      const truth = bruteForce(c, budget);
      expect(plan.pricePaise).toBeLessThanOrEqual(budget);
      expect(plan.views).toBe(truth.views);
      expect(plan.pricePaise).toBe(truth.price);
      // The totals are the picked accounts' own figures.
      const byId = new Map(c.map((x) => [x.id, x]));
      expect(plan.picked.reduce((s, id) => s + byId.get(id)!.views, 0)).toBe(plan.views);
      expect(plan.picked.reduce((s, id) => s + byId.get(id)!.pricePaise, 0)).toBe(plan.pricePaise);
    }
  });

  it("stays within a large budget on a coarse grid and finishes quickly with a big catalogue", () => {
    const rand = lcg(7);
    const c = Array.from({ length: 600 }, (_, i) => ({ id: `n${i}`, pricePaise: (500 + Math.floor(rand() * 200_000)) * 100, views: 500 + Math.floor(rand() * 900_000) }));
    const budget = 50_000_000 * 100; // ₹5 crore
    const started = Date.now();
    const plan = planBudget(c, budget, { maxAccounts: 50 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(plan.pricePaise).toBeLessThanOrEqual(budget);
    expect(plan.picked.length).toBeLessThanOrEqual(50);
    expect(new Set(plan.picked).size).toBe(plan.picked.length);
  });
});

// ── Tracked links ──────────────────────────────────────────────────────────────────────────

describe("landingUrlProblem", () => {
  it("accepts a normal web link", () => {
    expect(landingUrlProblem("https://brand.in/offer?ref=1")).toBeNull();
    expect(landingUrlProblem("  http://shop.brand.co.in/p/42#buy ")).toBeNull();
  });

  it("refuses anything that is not a public web address", () => {
    for (const bad of [
      "", "brand.in/offer", "javascript:alert(1)", "data:text/html,hi", "ftp://brand.in/x", "https://user:pw@brand.in/",
      "https://localhost/x", "https://intranet/x", "https://192.168.1.4/x", "https://[::1]/x", "https://printer.local/x",
      "https://brand .in/x", "https://db.internal/x",
    ]) {
      expect(landingUrlProblem(bad), bad).not.toBeNull();
    }
    expect(landingUrlProblem(`https://brand.in/${"a".repeat(700)}`)).toMatch(/under 600/);
    // Short as typed, long as stored: each Hindi letter becomes nine characters (%E0%A4%…).
    const hindi = `https://shop.example.in/${"दिवाली-ऑफर-".repeat(7)}`;
    expect(hindi.length).toBeLessThan(600);
    expect(landingUrlProblem(hindi)).toMatch(/under 600/);
    expect(landingUrlProblem("https://shop.example.in/दिवाली")).toBeNull();
    // Never our own domains: a tracked link could loop through /go or lend our name to a fake page.
    for (const own of ["https://digitalsukoon.com/x", "https://api.digitalsukoon.com/v1/go/abcdefgh", "https://go.digitalsukoon.com/abcdefgh", "https://DASHMANI.com"]) {
      expect(landingUrlProblem(own), own).toMatch(/not ours/);
    }
    expect(landingUrlProblem("https://notdigitalsukoon.com/x")).toBeNull();
    expect(landingHost("https://www.Brand.in/offer")).toBe("brand.in");
    expect(landingHost("javascript:alert(1)")).toBeNull();
    expect(landingHost(null)).toBeNull();
  });

  it("normalises what it stores", () => {
    expect(normalizeLandingUrl("  HTTPS://Brand.IN/Offer ")).toBe("https://brand.in/Offer");
  });
});

describe("withUtm", () => {
  const tags = { source: "instagram", medium: "creator", campaign: "diwali-launch", content: "riya.styles" };

  it("adds the four tags", () => {
    expect(withUtm("https://brand.in/offer", tags)).toBe("https://brand.in/offer?utm_source=instagram&utm_medium=creator&utm_campaign=diwali-launch&utm_content=riya.styles");
  });

  it("keeps the brand's own parameters, tags and #fragment", () => {
    const out = new URL(withUtm("https://brand.in/offer?ref=abc&UTM_Campaign=theirs#buy", tags));
    expect(out.searchParams.get("ref")).toBe("abc");
    expect(out.searchParams.get("UTM_Campaign")).toBe("theirs");
    expect(out.searchParams.get("utm_campaign")).toBeNull();
    expect(out.searchParams.get("utm_source")).toBe("instagram");
    expect(out.hash).toBe("#buy");
  });

  it("leaves out a tag that has no value", () => {
    expect(withUtm("https://brand.in/", { ...tags, content: null })).not.toContain("utm_content");
  });
});

describe("utmSlug, coupon codes, link codes, bots", () => {
  it("makes a readable UTM value from free text", () => {
    expect(utmSlug("Diwali Launch — 2026!")).toBe("diwali-launch-2026");
    expect(utmSlug("  ")).toBe("campaign");
    expect(utmSlug("दिवाली", "c-123")).toBe("c-123");
    expect(utmSlug("a".repeat(200))).toHaveLength(60);
    expect(utmSlug("Café Crème")).toBe("cafe-creme");
  });

  it("accepts ordinary coupon codes and refuses the rest", () => {
    expect(couponProblem("RIYA10")).toBeNull();
    expect(couponProblem("save-20_now")).toBeNull();
    expect(couponProblem("AB")).not.toBeNull();
    expect(couponProblem("HAS SPACE")).not.toBeNull();
    expect(couponProblem("-LEAD")).not.toBeNull();
    expect(couponProblem("x".repeat(41))).not.toBeNull();
    expect(couponProblem("<b>10</b>")).not.toBeNull();
  });

  it("builds link codes from random bytes that the redirect accepts", () => {
    const code = linkCodeFrom([0, 1, 2, 3, 250, 251, 252, 255]);
    expect(code).toHaveLength(8);
    expect(LINK_CODE_RE.test(code)).toBe(true);
    expect(LINK_CODE_RE.test("ab")).toBe(false);
    expect(LINK_CODE_RE.test("hello1world")).toBe(false); // 1, l and o are not in the alphabet
    expect(LINK_CODE_RE.test("../../etc")).toBe(false);
  });

  it("tells preview fetchers and scripts from people", () => {
    for (const bot of [
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", "WhatsApp/2.23.20.0 A", "Twitterbot/1.0",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "curl/8.4.0", "TelegramBot (like TwitterBot)", "", null,
    ]) {
      expect(isLikelyBot(bot), String(bot)).toBe(true);
    }
    for (const person of [
      // Instagram's and Facebook's in-app browsers are real people.
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 340.0.0.22.109 (iPhone15,2; iOS 17_5; en_IN; en; scale=3.00; 1179x2556; 620745987)",
      "Mozilla/5.0 (Linux; Android 14; SM-A546E Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.134 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/470.0.0.40.80;]",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    ]) {
      expect(isLikelyBot(person), person).toBe(false);
    }
  });
});

describe("content languages", () => {
  it("keeps known codes once each, in the list's order, at most four", () => {
    expect(normalizeLanguages(["mr", "HI", "hi", "xx", " en "])).toEqual(["hi", "en", "mr"]);
    expect(normalizeLanguages(["hi", "en", "bn", "mr", "te", "ta"])).toEqual(["hi", "en", "bn", "mr"]);
    expect(normalizeLanguages(null)).toEqual([]);
  });

  it("reads as a short list of names", () => {
    expect(languagesText(["mr", "hi"])).toBe("Hindi, Marathi");
    expect(languagesText([])).toBe("");
  });
});

describe("the tracking line under a post", () => {
  const link = "https://go.digitalsukoon.com/abcdefgh";
  it("adds the code everywhere and the link only where it can be tapped", () => {
    expect(linkTappable("facebook", "post")).toBe(true);
    expect(linkTappable("youtube", "post")).toBe(true);
    expect(linkTappable("instagram", "reel")).toBe(false);
    expect(linkTappable("youtube", "reel")).toBe(false); // Shorts descriptions
    expect(linkTappable("facebook", "reel")).toBe(false);
    expect(trackingLine("Crunchy!", "instagram", "reel", { link, coupon: "RIYA10" })).toBe("Use code RIYA10");
    expect(trackingLine("Crunchy!", "facebook", "post", { link, coupon: "RIYA10" })).toBe(`Use code RIYA10 · ${link}`);
    expect(trackingLine("Crunchy!", "youtube", "post", { link, coupon: null })).toBe(link);
    expect(trackingLine("Crunchy!", "instagram", "reel", { link, coupon: null })).toBeNull();
  });
  it("never repeats what the caption already says", () => {
    expect(trackingLine("Use code riya10 at checkout", "instagram", "reel", { coupon: "RIYA10" })).toBeNull();
    // Without the word "code" (or coupon, promo…) the line is added: repeating a code beats leaving it out.
    expect(trackingLine("Use riya10 at checkout", "instagram", "reel", { coupon: "RIYA10" })).toBe("Use code RIYA10");
    expect(trackingLine(`Shop ${link}`, "facebook", "post", { link })).toBeNull();
    expect(trackingLine("Get 10% off with code NYKAA20.", "instagram", "reel", { coupon: "NYKAA20" })).toBeNull();
    expect(trackingLine("Coupon: nykaa20 at checkout", "instagram", "reel", { coupon: "NYKAA20" })).toBeNull();
  });
  it("still adds the code when the caption only mentions the same word (a brand, a festival)", () => {
    expect(trackingLine("Shop the Nykaa Pink Friday sale", "instagram", "reel", { coupon: "NYKAA" })).toBe("Use code NYKAA");
    expect(trackingLine("This Diwali, light up the house", "instagram", "reel", { coupon: "DIWALI" })).toBe("Use code DIWALI");
    // A longer word that starts with the code is not the code.
    expect(trackingLine("Use RIYA100 today", "instagram", "reel", { coupon: "RIYA10" })).toBe("Use code RIYA10");
  });
  it("doesn't take a longer code after the keyword for this one, or a word glued to the keyword", () => {
    // Codes may hold "-" and "_": GLOW-25 and SAVE10-APP are other codes.
    expect(trackingLine("Extra 25% in the app with code GLOW-25.", "instagram", "reel", { coupon: "GLOW" })).toBe("Use code GLOW");
    expect(captionHasCode("with code SAVE10-APP in the app", "SAVE10")).toBe(false);
    expect(captionHasCode("code GLOW_25", "GLOW")).toBe(false);
    expect(captionHasCode("Crack the codeword to win!", "WORD")).toBe(false);
    expect(captionHasCode("#CodeSale is live", "SALE")).toBe(false);
    // The code itself, followed by a mark, still counts — a hyphenated code included.
    expect(captionHasCode("Use code GLOW-25.", "GLOW-25")).toBe(true);
    expect(captionHasCode("code GLOW- now", "GLOW")).toBe(true);
    expect(captionHasCode("promo code – NYKAA20", "NYKAA20")).toBe(true);
  });
  it("keeps the code line whole when a long caption is cut at 2,200 characters", () => {
    const long = "Crunchy festive snacks. ".repeat(92).trim(); // 2,207 characters
    const out = withTrackingLine(long, "instagram", "reel", { coupon: "DIWALI10" });
    expect(out.length).toBeLessThanOrEqual(2200);
    expect(out.endsWith("\n\nUse code DIWALI10")).toBe(true);
    expect(out).toContain("…");
    const fb = withTrackingLine(long, "facebook", "post", { coupon: "DIWALI10", link });
    expect(fb.length).toBeLessThanOrEqual(2200);
    expect(fb.endsWith(`Use code DIWALI10 · ${link}`)).toBe(true);
    // A caption that fits is never touched.
    expect(withTrackingLine("Short and sweet", "instagram", "reel", { coupon: "DIWALI10" })).toBe("Short and sweet\n\nUse code DIWALI10");
  });
  it("adds the code back when the cut takes away the caption's own mention of it", () => {
    // The caption ends by saying the code, but the link (Facebook post) needs room: the cut removes the
    // mention, so the line must carry the code as well.
    const caption = `${"Snacks for the festive season. ".repeat(70)}Use code DIWALI10`; // 2,187 characters
    expect(caption.length).toBeGreaterThan(2150);
    const fit = postCaption(caption, "facebook", "post", { coupon: "DIWALI10", link });
    expect(fit.shortened).toBe(true);
    expect(fit.text.length).toBeLessThanOrEqual(2200);
    expect(fit.line).toBe(`Use code DIWALI10 · ${link}`);
    expect(fit.text.endsWith(`…\n\nUse code DIWALI10 · ${link}`)).toBe(true);
  });
  it("never drops the code when the cut makes a longer code look like it", () => {
    // The cut lands right after "promocode=RIYA10" inside "RIYA100&ref=fb", with no space to fall
    // back to: the cut text then reads "…=RIYA10…", which looks like the code. The line keeps it.
    const line1 = `Use code RIYA10 · ${link}`;
    const cutEnd = 2200 - 2 - line1.length - 1;
    const url = "https://www.brand.com/diwali?promocode=RIYA100&ref=fb";
    const filler = "Crunchy festive snacks for the whole family. ".repeat(60).slice(0, cutEnd - (url.indexOf("RIYA100") + 6) - 1);
    const caption = `${filler} ${url} Order today and share with friends!`;
    expect(captionHasCode(caption, "RIYA10")).toBe(false);
    const fit = postCaption(caption, "facebook", "post", { link, coupon: "RIYA10" });
    expect(fit.shortened).toBe(true);
    expect(fit.line).toBe(line1);
    expect(fit.text.length).toBeLessThanOrEqual(2200);
    expect(fit.text.endsWith(`\n\n${line1}`)).toBe(true);
  });
  it("never cuts an emoji in half or a word in the middle", () => {
    const emoji = "😀".repeat(1200); // 2,400 UTF-16 units, no spaces
    // "Use code RIYA100" (16) leaves 2,182 for the caption: the plain cut would land between an emoji's halves.
    const out = withTrackingLine(emoji, "instagram", "reel", { coupon: "RIYA100" });
    expect(out.length).toBeLessThanOrEqual(2200);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false); // no lone first half
    expect(fitPostText("Crunchy festive snacks", 12)).toBe("Crunchy…");
    expect(fitPostText("Short", 12)).toBe("Short");
  });
  it("adds whole hashtags only, as many as fit", () => {
    const base = "x".repeat(2180);
    // "\n\n#tagone" fits (2,189), " #tagtwo" fits (2,197), " #tagthree" would not (2,207).
    expect(postText(base, ["tagone", "tagtwo", "tagthree"])).toBe(`${base}\n\n#tagone #tagtwo`);
    expect(postText("Glow up #Diwali", ["diwali", "sale", "sale"])).toBe("Glow up #Diwali\n\n#sale");
    expect(postText("", ["a", "b"])).toBe("#a #b");
    expect(postText("y".repeat(2300), ["a"]).length).toBe(2200);
  });
  it("builds a YouTube description as the publisher posts it", () => {
    expect(youtubeDescriptionText("We <3 this\n\nUse code GLOW10", "reel")).toBe("We 3 this\n\nUse code GLOW10\n\n#Shorts");
    expect(youtubeDescriptionText("Already #shorts", "reel")).toBe("Already #shorts");
    expect(youtubeDescriptionText("A <b>video</b>", "post")).toBe("A bvideo/b");
    expect(youtubeDescriptionText("", "reel")).toBe("#Shorts");
  });
  it("keeps a YouTube description within 5,000 bytes: the caption is shortened before the line, never the line", () => {
    const hindi = "नमस्ते ".repeat(314).trim();
    const out = youtubeDescriptionText(`${hindi}\n\nUse code RIYA10`, "reel", "Use code RIYA10");
    expect(utf8Length(out)).toBeLessThanOrEqual(YOUTUBE_DESCRIPTION_MAX_BYTES);
    expect(out.endsWith("…\n\nUse code RIYA10\n\n#Shorts")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false);
    // Short enough already: unchanged (an English caption can't reach the limit).
    expect(youtubeDescriptionText("Hi\n\nUse code RIYA10", "post", "Use code RIYA10")).toBe("Hi\n\nUse code RIYA10");
    expect(utf8Length("aé€😀")).toBe(1 + 2 + 3 + 4);
  });
  it("one builder for every surface: a placeholder link is fitted as long as the real one", () => {
    const real = "https://go.digitalsukoon.com/abcdefgh";
    const caption = "x".repeat(2169);
    const shown = postTextFor(caption, [], "facebook", "post", { link: TRACKED_LINK_PLACEHOLDER, coupon: null }, real.length);
    const posted = postTextFor(caption, [], "facebook", "post", { link: real, coupon: null });
    // Cut where the post will be, with the placeholder in the link's place.
    expect(shown.text).toBe(posted.text.replace(real, TRACKED_LINK_PLACEHOLDER));
    expect(shown.shortened).toBe(true);
    expect(shown.line).toBe(TRACKED_LINK_PLACEHOLDER);
    // Without the real length the placeholder alone fits — the old, wrong cut.
    expect(postTextFor(caption, [], "facebook", "post", { link: TRACKED_LINK_PLACEHOLDER, coupon: null }).shortened).toBe(false);
    // YouTube: "<" and ">" go, a Short gets #Shorts, the line stays whole — as the publisher posts it.
    expect(postTextFor("Love it <3", ["fest"], "youtube", "reel", { coupon: "RIYA10" }).text).toBe("Love it 3\n\nUse code RIYA10\n\n#fest\n\n#Shorts");
    const hindi = postTextFor("नमस्ते ".repeat(314).trim(), [], "youtube", "post", { link: TRACKED_LINK_PLACEHOLDER, coupon: "RIYA10" }, real.length);
    const hindiReal = postTextFor("नमस्ते ".repeat(314).trim(), [], "youtube", "post", { link: real, coupon: "RIYA10" });
    expect(hindi.text).toBe(hindiReal.text.replace(real, TRACKED_LINK_PLACEHOLDER));
    expect(utf8Length(hindiReal.text)).toBeLessThanOrEqual(YOUTUBE_DESCRIPTION_MAX_BYTES);
    expect(hindiReal.text.endsWith(`Use code RIYA10 · ${real}`)).toBe(true);
    expect(hindi.shortened).toBe(true);
  });
  it("puts the line in its own paragraph, or leaves the caption alone", () => {
    expect(withTrackingLine("Crunchy!  ", "instagram", "reel", { coupon: "RIYA10" })).toBe("Crunchy!\n\nUse code RIYA10");
    expect(withTrackingLine("", "instagram", "reel", { coupon: "RIYA10" })).toBe("Use code RIYA10");
    expect(withTrackingLine("Crunchy!", "instagram", "reel", {})).toBe("Crunchy!");
    expect(withTrackingLine("Crunchy!", "facebook", "post", { link: TRACKED_LINK_PLACEHOLDER })).toBe("Crunchy!\n\n[your tracked link]");
  });
});
