"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronLeft, HandCoins, Plus, Trash2 } from "lucide-react";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useAuth } from "@/lib/auth";
import { isAdminUser } from "@/lib/roles";
import { categoryKey } from "@dashmani/shared/src/campaign/categories";
import { suggestedPricePaise } from "@dashmani/shared/src/campaign/stats";
import { RATE_FORMATS, type RateFormat } from "@dashmani/shared/src/campaign/marketplace";
import {
  MarketplaceApiError, errorText, parseRupees, rupeesText, saveMarketplaceSettings, useMarketplaceSettings, type MarketplaceSettings,
} from "@/lib/marketplace";
import { AdminOnlyNotice, Note } from "@/components/marketplace-ui";
import { BTN_GHOST, BTN_GOLD, CARD, INPUT, ErrorBar, PageHead, rupees } from "../../campaigns/_ds";

// Marketplace settings (admins): the standard creator price per 1,000 typical views (per kind of
// post, with rates per category on top) and how many days after a post goes live we aim to pay
// the creator. GET/PUT /admin/marketplace/settings. The form appears only once the saved settings
// have LOADED: showing the defaults for a failed read and saving them would wipe the real rates.

const LABEL: Record<RateFormat, string> = { reel: "Reel", post: "Post", carousel: "Carousel" };
/** ₹1 … ₹1,00,000 per 1,000 views (the API's range), in paise. */
const RATE_MIN = 100;
const RATE_MAX = 10_000_000;
const MAX_CATEGORIES = 50;
/** For the example line: a page whose posts usually get this many views. */
const EXAMPLE_VIEWS = 48_000;

type Rates = Record<RateFormat, string>;
type CatRow = Rates & { key: number; category: string };

const ratesText = (r: { reel: number | null; post: number | null; carousel: number | null }): Rates => ({
  reel: rupeesText(r.reel),
  post: rupeesText(r.post),
  carousel: rupeesText(r.carousel),
});

let rowSeq = 0;
const nextKey = () => ++rowSeq;

export default function MarketplaceSettingsPage() {
  usePageTitle("Marketplace settings");
  const { user } = useAuth();
  const admin = isAdminUser(user);
  const { data, error, isLoading, mutate } = useMarketplaceSettings(admin);

  const [base, setBase] = useState<Rates>({ reel: "", post: "", carousel: "" });
  const [cats, setCats] = useState<CatRow[]>([]);
  const [days, setDays] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const loadedFrom = useRef<MarketplaceSettings | null>(null);

  const fill = (s: MarketplaceSettings) => {
    loadedFrom.current = s;
    setBase(ratesText(s.ratePerThousand));
    setCats(s.categoryRates.map((c) => ({ key: nextKey(), category: c.category, ...ratesText(c) })));
    setDays(s.payoutDays == null ? "" : String(s.payoutDays));
    setDirty(false);
  };

  // Fill the form from the saved settings once they load (and again after a reload), but never
  // over what someone is typing.
  useEffect(() => {
    if (data && data !== loadedFrom.current && !dirty) fill(data);
  }, [data, dirty]);

  if (!admin) return <AdminOnlyNotice what="marketplace settings" />;

  const touch = () => {
    setDirty(true);
    setSaved(false);
  };

  /** Validate and build the body, or report what's wrong (per field) and return null. */
  const build = (): MarketplaceSettings | null => {
    const fe: Record<string, string> = {};
    const rate = (raw: string, field: string): number | null => {
      const p = parseRupees(raw);
      if (p === undefined) {
        fe[field] = "Enter an amount in rupees, like 125 or 99.50";
        return null;
      }
      if (p != null && (p < RATE_MIN || p > RATE_MAX)) {
        fe[field] = "Between ₹1 and ₹1,00,000";
        return null;
      }
      return p;
    };
    const ratePerThousand = {
      reel: rate(base.reel, "ratePerThousand.reel"),
      post: rate(base.post, "ratePerThousand.post"),
      carousel: rate(base.carousel, "ratePerThousand.carousel"),
    };
    const seen = new Set<string>();
    const categoryRates = cats.map((c, i) => {
      const name = c.category.trim().replace(/\s+/g, " ");
      const key = categoryKey(name);
      if (!key) fe[`categoryRates.${i}.category`] = "Name the category";
      else if (name.length > 60) fe[`categoryRates.${i}.category`] = "Keep it under 60 characters";
      else if (seen.has(key)) fe[`categoryRates.${i}.category`] = "This category is already listed";
      seen.add(key);
      return {
        category: name,
        reel: rate(c.reel, `categoryRates.${i}.reel`),
        post: rate(c.post, `categoryRates.${i}.post`),
        carousel: rate(c.carousel, `categoryRates.${i}.carousel`),
      };
    });
    let payoutDays: number | null = null;
    const d = days.trim();
    if (d !== "") {
      const n = Number(d);
      if (!Number.isInteger(n) || n < 1 || n > 90) fe.payoutDays = "A whole number of days from 1 to 90";
      else payoutDays = n;
    }
    setFieldErr(fe);
    if (Object.keys(fe).length) {
      setErr("Some fields need a look — see the notes in red.");
      return null;
    }
    return { ratePerThousand, categoryRates, payoutDays };
  };

  const save = async () => {
    setErr("");
    setSaved(false);
    const body = build();
    if (!body) return;
    setBusy(true);
    try {
      const next = await saveMarketplaceSettings(body);
      await mutate(next, { revalidate: false });
      fill(next);
      setSaved(true);
    } catch (e) {
      if (e instanceof MarketplaceApiError && e.details.length) {
        setFieldErr(Object.fromEntries(e.details.map((x) => [x.field, x.message])));
      }
      setErr(errorText(e, "That didn't save."));
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    if (loadedFrom.current) fill(loadedFrom.current);
    setErr("");
    setFieldErr({});
  };

  const exampleRate = parseRupees(base.reel);
  const example = typeof exampleRate === "number" ? suggestedPricePaise(EXAMPLE_VIEWS, exampleRate) : null;

  return (
    <div className="pb-12">
      <Link href="/creators" className="mt-6 inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />All creators</Link>
      <PageHead
        title="Marketplace settings"
        sub="The rate we suggest creators charge, and when we aim to pay them."
        right={<Link href="/creators/payouts" className={BTN_GHOST}><HandCoins className="h-4 w-4" />Creator payouts</Link>}
      />

      {error && !data && (
        <div className="grid gap-3">
          <ErrorBar message={errorText(error, "Couldn't load the settings.")} />
          <div><button type="button" className={BTN_GHOST} onClick={() => mutate()}>Try again</button></div>
        </div>
      )}
      {!data && !error && isLoading && <div className="pt-4 text-ds-t3 text-[13px]">Loading…</div>}

      {data && (
        <div className="grid grid-cols-1 gap-4 max-w-[880px]">
          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text">Standard rate per 1,000 views</h2>
            <p className="mt-1 text-[12.5px] text-ds-t3">
              A creator&apos;s suggested price for a post = the page&apos;s typical views for that kind of post × this rate ÷ 1,000, rounded to a
              sensible price. Typical views are the median of the page&apos;s recent posts — an estimate, not a promise. Creators see the
              suggestion on their Prices page and decide their own price; brands never see it. Leave a box empty for no suggestion.
            </p>
            <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
              {RATE_FORMATS.map((f) => (
                <label key={f} className="block">
                  <span className="block text-[12px] text-ds-t3 mb-1.5">{LABEL[f]} — ₹ per 1,000 views</span>
                  <input
                    inputMode="decimal"
                    className={INPUT}
                    value={base[f]}
                    placeholder="No suggestion"
                    aria-invalid={!!fieldErr[`ratePerThousand.${f}`]}
                    onChange={(e) => { touch(); setBase((b) => ({ ...b, [f]: e.target.value })); }}
                  />
                  {fieldErr[`ratePerThousand.${f}`] && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{fieldErr[`ratePerThousand.${f}`]}</span>}
                </label>
              ))}
            </div>
            <p className="mt-3 text-[12px] text-ds-t4">
              {example != null
                ? `Example: a reel page whose reels usually get ${EXAMPLE_VIEWS.toLocaleString("en-IN")} views is suggested ${rupees(example)} per reel.`
                : "Example: with a reel rate of ₹125, a page whose reels usually get 48,000 views is suggested ₹6,000 per reel."}
            </p>
          </section>

          <section className={`${CARD} p-5`}>
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-[15px] font-semibold text-ds-text flex-1">Rates for a category</h2>
              <button
                type="button"
                className={BTN_GHOST}
                disabled={cats.length >= MAX_CATEGORIES}
                onClick={() => { touch(); setCats((c) => [...c, { key: nextKey(), category: "", reel: "", post: "", carousel: "" }]); }}
              >
                <Plus className="h-4 w-4" />Add a category
              </button>
            </div>
            <p className="mt-1 text-[12.5px] text-ds-t3">
              A page in one of these categories uses its own rate instead of the standard one. Matched to the page&apos;s category (capitals and
              spaces don&apos;t matter). A box left empty uses the standard rate. Up to {MAX_CATEGORIES} categories.
            </p>
            {cats.length === 0 ? (
              <p className="mt-4 text-[13px] text-ds-t3">No category rates — every page uses the standard rate.</p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-[13px] min-w-[640px]">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-[.06em] text-ds-t3">
                      <th className="py-1.5 pr-3 font-semibold">Category</th>
                      {RATE_FORMATS.map((f) => <th key={f} className="py-1.5 pr-3 font-semibold">{LABEL[f]} ₹</th>)}
                      <th className="py-1.5 font-semibold"><span className="sr-only">Remove</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {cats.map((c, i) => (
                      <tr key={c.key} className="align-top">
                        <td className="py-1.5 pr-3 w-[240px]">
                          <input
                            className={`${INPUT} h-9`}
                            value={c.category}
                            maxLength={60}
                            placeholder="e.g. Food"
                            aria-label={`Category ${i + 1}`}
                            aria-invalid={!!fieldErr[`categoryRates.${i}.category`]}
                            onChange={(e) => { touch(); setCats((rows) => rows.map((r) => (r.key === c.key ? { ...r, category: e.target.value } : r))); }}
                          />
                          {fieldErr[`categoryRates.${i}.category`] && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{fieldErr[`categoryRates.${i}.category`]}</span>}
                        </td>
                        {RATE_FORMATS.map((f) => (
                          <td key={f} className="py-1.5 pr-3 w-[130px]">
                            <input
                              inputMode="decimal"
                              className={`${INPUT} h-9`}
                              value={c[f]}
                              placeholder="Standard"
                              aria-label={`${c.category || `Category ${i + 1}`} ${LABEL[f].toLowerCase()} rate`}
                              aria-invalid={!!fieldErr[`categoryRates.${i}.${f}`]}
                              onChange={(e) => { touch(); setCats((rows) => rows.map((r) => (r.key === c.key ? { ...r, [f]: e.target.value } : r))); }}
                            />
                            {fieldErr[`categoryRates.${i}.${f}`] && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{fieldErr[`categoryRates.${i}.${f}`]}</span>}
                          </td>
                        ))}
                        <td className="py-1.5">
                          <button
                            type="button"
                            className="h-9 w-9 grid place-items-center rounded-[10px] border border-ds-line2 text-ds-t3 hover:text-ds-redsoft"
                            aria-label={`Remove ${c.category || `category ${i + 1}`}`}
                            onClick={() => { touch(); setFieldErr({}); setCats((rows) => rows.filter((r) => r.key !== c.key)); }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={`${CARD} p-5`}>
            <h2 className="text-[15px] font-semibold text-ds-text">Payout days</h2>
            <p className="mt-1 text-[12.5px] text-ds-t3">
              How many days after a post goes live we aim to pay the creator. Creators see &ldquo;expected by&rdquo; a date on their Earnings page,
              and the payout desk shows how late each payment is.
            </p>
            {data.payoutDays == null && (
              <div className="mt-3">
                <Note tone="info">Creators see no pay date until you set this.</Note>
              </div>
            )}
            <label className="block mt-4 w-[200px]">
              <span className="block text-[12px] text-ds-t3 mb-1.5">Days after the post goes live</span>
              <input
                inputMode="numeric"
                className={INPUT}
                value={days}
                placeholder="Not set"
                aria-invalid={!!fieldErr.payoutDays}
                onChange={(e) => { touch(); setDays(e.target.value); }}
              />
              {fieldErr.payoutDays && <span role="alert" className="block mt-1 text-[11.5px] text-[#FB7185]">{fieldErr.payoutDays}</span>}
            </label>
          </section>

          {err && <ErrorBar message={err} onClose={() => setErr("")} />}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={BTN_GOLD} disabled={busy || !dirty} onClick={save}>{busy ? "Saving…" : "Save settings"}</button>
            {dirty && <button type="button" className={BTN_GHOST} disabled={busy} onClick={discard}>Discard changes</button>}
            {saved && !dirty && <span role="status" className="text-[12.5px] text-ds-teal">Saved.</span>}
          </div>
        </div>
      )}
    </div>
  );
}
