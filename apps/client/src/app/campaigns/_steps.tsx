"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/portal-shared";
import { Icon } from "@/components/portal-icons";
import {
  CAMPAIGN_LIMITS,
  CAMPAIGN_TYPE_LABELS,
  CAMPAIGN_TYPE_SHORT,
  basePriceForType,
  CAMPAIGN_TYPES,
  FORMAT_LABELS,
  daysBetween,
  fmtIstMoment,
  formatLabelFor,
  POST_SCHEDULE_MIN_LEAD_MIN,
  type PostTiming,
  platformVideoMaxSec,
  type CampaignFormat,
  type CampaignType,
} from "@dashmani/shared/src/validators/campaign";
import { addDaysIST, dateToIST, todayIST } from "@dashmani/shared/src/utils/date";
import { categoryKey, categoryTabs, inCategory } from "@dashmani/shared/src/campaign/categories";
import { costPerThousandViewsPaise, typicalViewsBasisText } from "@dashmani/shared/src/campaign/stats";
import { languageLabel, languagesText } from "@dashmani/shared/src/campaign/languages";
import { couponProblem, normalizeLandingUrl } from "@dashmani/shared/src/campaign/links";
import { ApiError } from "@/lib/api";
import {
  compact,
  cpmText,
  expectedViewsSummary,
  expectedViewsText,
  mutateJson,
  offerPrice,
  renderPending,
  rupees,
  typicalViewsOf,
  useCatalogue,
  PLATFORM_LABEL,
  type Campaign,
  type CampaignTracking,
} from "@/lib/campaign";
import { Card, ErrorBanner, Field, PlatformDot, inputCls, textareaCls } from "./_ui";
import { COUPON_ONLY_TEXT, TrackingInputs, trackingErrorField, trackingProblems } from "./_tracking";
import { PlanPanel, PlanToggle, type PlanFilters } from "./_plan";
import { useHydrated } from "@/lib/hooks/use-hydrated";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Please try again.");

/** Search matches a category the same way the category tabs group it (case and spacing ignored). */
const matchesCategory = (category: string | null, term: string) => {
  const want = categoryKey(term);
  return want !== "" && categoryKey(category).includes(want);
};

// ── Step 1: details ─────────────────────────────────────────────────────────────

type InfoField = "c-name" | "c-brand" | "c-from" | "c-to" | "c-day" | "c-time" | "c-link" | "c-coupon";
/** API field names (validation `details[].field`) → the input that shows the error. */
const INFO_FIELD: Record<string, InfoField> = { name: "c-name", brand: "c-brand", launchFrom: "c-from", launchTo: "c-to", postAt: "c-day", landingUrl: "c-link", couponCode: "c-coupon" };
const isYmd = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHm = (s: string) => /^\d{2}:\d{2}$/.test(s);
/** An IST day + "HH:MM" → the instant (the form always means India time). */
const istInstant = (day: string, hm: string) => new Date(`${day}T${hm}:00+05:30`);
/** "HH:MM" of an instant in IST. */
const istHm = (at: string | Date) => new Date(new Date(at).getTime() + 5.5 * 3600_000).toISOString().slice(11, 16);

const TIMINGS: Array<{ id: PostTiming; label: string; sub: string }> = [
  { id: "now", label: "Post now", sub: "As soon as our team approves it." },
  { id: "schedule", label: "Schedule", sub: "At a date and time you pick." },
  { id: "window", label: "Flexible dates", sub: "Any time between two dates." },
];

/** What step 1 saves (POST /client/campaigns or PUT …/info). The link and code are saved separately. */
export interface InfoValues {
  name: string; brand: string; objective: string | null; campaignType: CampaignType;
  postTiming: PostTiming; postAt: string | null; launchFrom: string | null; launchTo: string | null;
}

export function InfoForm({ initial, initialTracking, linksAvailable, submitLabel, onSubmit, onSaved, disabled }: {
  initial?: Partial<Pick<Campaign, "name" | "brand" | "objective" | "launchFrom" | "launchTo" | "campaignType" | "postTiming" | "postAt">>;
  /** The campaign's saved link + coupon code (none on a new campaign). */
  initialTracking?: CampaignTracking | null;
  /**
   * false while tracked links are switched off on our side: said by the campaign, or for a new
   * campaign by GET /client/campaign-options. Undefined until known (the link field shows).
   */
  linksAvailable?: boolean;
  submitLabel: string;
  /** Save the details (create or update); resolves to the saved campaign. */
  onSubmit: (v: InfoValues) => Promise<Campaign>;
  /**
   * The details and — when they differ from what's stored — the link + code are saved
   * (PUT …/tracking, right after the details): move on.
   */
  onSaved: (c: Campaign) => void;
  disabled?: boolean;
}) {
  const today = todayIST();
  // Default window: tomorrow + a week, so it is still open after our review. Today stays allowed.
  const defFrom = addDaysIST(today, 1);
  const maxDays = CAMPAIGN_LIMITS.launchWindowMaxDays;
  const [name, setName] = useState(initial?.name ?? "");
  const [brand, setBrand] = useState(initial?.brand ?? "");
  const [objective, setObjective] = useState(initial?.objective ?? "");
  const [campaignType, setCampaignType] = useState<CampaignType>(initial?.campaignType ?? "brand");
  const [from, setFrom] = useState(initial?.launchFrom ?? defFrom);
  const [to, setTo] = useState(initial?.launchTo ?? addDaysIST(defFrom, 7));
  // A new campaign starts on "Post now"; one saved before this choice existed has a window.
  const [timing, setTiming] = useState<PostTiming>(initial?.postTiming ?? (initial?.launchFrom ? "window" : "now"));
  const [day, setDay] = useState(initial?.postAt ? dateToIST(new Date(initial.postAt)) : defFrom);
  const [hm, setHm] = useState(initial?.postAt ? istHm(initial.postAt) : "18:00");
  const [link, setLink] = useState(initialTracking?.landingUrl ?? "");
  const [coupon, setCoupon] = useState(initialTracking?.couponCode ?? "");
  // While links are off the server keeps only the saved link (or none), so the field holds exactly
  // that. A new campaign learns whether links are on only after the page loads: a link typed before
  // the answer "off" could never be saved and would sit locked in the field, so it gives way to the
  // note saying links aren't available. The same when links are switched off mid-edit: an unsaved
  // change goes back to the saved link, which is what stays.
  useEffect(() => {
    if (linksAvailable === false) setLink(initialTracking?.landingUrl ?? "");
  }, [linksAvailable, initialTracking?.landingUrl]);
  // The details as this form last saved them. When only the link or code then failed to save,
  // pressing the button again saves just those — never a second campaign, never the details twice.
  const lastSaved = useRef<{ key: string; campaign: Campaign } | null>(null);
  // Submitting before hydration would GET-reload the page and drop the fields (see useHydrated).
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<{ field: InfoField; msg: string } | null>(null);

  const scheduledAt = timing === "schedule" && isYmd(day) && isHm(hm) ? istInstant(day, hm) : null;
  const dateErr: { field: InfoField; msg: string } | null =
    timing === "now" ? null :
    timing === "schedule" ? (
      !isYmd(day) ? { field: "c-day", msg: "Pick the day to post" } :
      !isHm(hm) ? { field: "c-time", msg: "Pick the time to post" } :
      scheduledAt!.getTime() < Date.now() + POST_SCHEDULE_MIN_LEAD_MIN * 60_000 ? { field: "c-time", msg: `Pick a time at least ${POST_SCHEDULE_MIN_LEAD_MIN} minutes from now` } :
      daysBetween(today, day) > maxDays ? { field: "c-day", msg: `Pick a day within the next ${maxDays} days` } : null
    ) :
    !isYmd(from) ? { field: "c-from", msg: "Pick the earliest posting date" } :
    !isYmd(to) ? { field: "c-to", msg: "Pick the latest posting date" } :
    from < today ? { field: "c-from", msg: "The earliest posting date can't be in the past" } :
    to < from ? { field: "c-to", msg: "The latest posting date must be on or after the earliest" } :
    daysBetween(from, to) > maxDays ? { field: "c-to", msg: `The launch window can be at most ${maxDays} days` } : null;
  const trackErr = trackingProblems(link, coupon);
  const local: { field: InfoField; msg: string } | null =
    name.trim().length < 2 ? { field: "c-name", msg: "Give the campaign a name" } :
    brand.trim().length < 2 ? { field: "c-brand", msg: "Enter the brand or title" } :
    trackErr ? { field: trackErr.field === "link" ? "c-link" : "c-coupon", msg: trackErr.msg } :
    dateErr;
  const couponText = coupon.trim() && !couponProblem(coupon) ? coupon.trim() : "…";

  const fail = (f: { field: InfoField; msg: string } | null, msg: string) => {
    // A message that belongs to a field is shown (and announced) on that field only; the banner
    // is for errors with no field, so nothing is read twice or left behind once the field is fixed.
    // A field no longer on the page can't show it (the link field gives way to a note once links
    // turn out to be off, even while a save is on its way): then the banner does.
    const el = f ? document.getElementById(f.field) : null;
    setFieldErr(el ? f : null);
    setError(el ? null : msg);
    el?.focus();
  };
  /** The error under one field, cleared as soon as that field is edited. */
  const errFor = (f: InfoField) => (fieldErr?.field === f ? fieldErr.msg : null);
  const edited = (f: InfoField) => {
    if (fieldErr?.field === f) setFieldErr(null);
  };

  return (
    <form
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        if (local) return fail(local, local.msg);
        setBusy(true);
        setError(null);
        setFieldErr(null);
        const values: InfoValues = {
          name: name.trim(), brand: brand.trim(), objective: objective.trim() || null, campaignType,
          postTiming: timing,
          postAt: timing === "schedule" && scheduledAt ? scheduledAt.toISOString() : null,
          launchFrom: timing === "window" ? from : null,
          launchTo: timing === "window" ? to : null,
        };
        const key = JSON.stringify(values);
        let saved: Campaign;
        try {
          saved = lastSaved.current?.key === key ? lastSaved.current.campaign : await onSubmit(values);
          lastSaved.current = { key, campaign: saved };
        } catch (err) {
          const k = err instanceof ApiError ? err.details?.[0]?.field?.split(".").pop() : undefined;
          const field = k ? INFO_FIELD[k] : undefined;
          fail(field ? { field, msg: errMsg(err) } : null, errMsg(err));
          setBusy(false);
          return;
        }
        // The link and code: saved right after the details, and only when they differ from what's
        // stored (the server normalises the link, so compare it normalised). Never resets checkout.
        const wantLink = link.trim() ? normalizeLandingUrl(link) : null;
        const wantCoupon = coupon.trim() || null;
        if (wantLink !== (saved.tracking?.landingUrl ?? null) || wantCoupon !== (saved.tracking?.couponCode ?? null)) {
          try {
            saved = await mutateJson<Campaign>(`/client/campaigns/${saved.id}/tracking`, "PUT", { landingUrl: link.trim() || null, couponCode: wantCoupon });
            lastSaved.current = { key, campaign: saved };
          } catch (err) {
            const f = trackingErrorField(err);
            fail(
              f ? { field: f === "link" ? "c-link" : "c-coupon", msg: errMsg(err) } : null,
              `Your details are saved, but the link and coupon code aren't: ${errMsg(err)}`,
            );
            setBusy(false);
            return;
          }
        }
        setBusy(false);
        onSaved(saved);
      }}
    >
      <Card title="Campaign details" sub="Tell us what you're promoting and when it should go live.">
        <div className="grid grid-cols-1 gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Campaign name" htmlFor="c-name" error={errFor("c-name")}>
              <input id="c-name" className={inputCls} value={name} onChange={(e) => { setName(e.target.value); edited("c-name"); }} maxLength={200} placeholder="Diwali launch" disabled={disabled} />
            </Field>
            <Field label="Brand or title" htmlFor="c-brand" error={errFor("c-brand")}>
              <input id="c-brand" className={inputCls} value={brand} onChange={(e) => { setBrand(e.target.value); edited("c-brand"); }} maxLength={200} placeholder="Brand, product, film or show" disabled={disabled} />
            </Field>
          </div>
          <fieldset>
            <legend className="block text-[11px] uppercase tracking-wider font-bold text-ink-3 mb-1.5">Campaign type</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {CAMPAIGN_TYPES.map((t) => (
                <label key={t} className={`flex items-start gap-2.5 rounded-xl border-2 px-3 py-2.5 cursor-pointer ${campaignType === t ? "border-ink" : "border-ink/15"}`}>
                  <input type="radio" name="ctype" value={t} checked={campaignType === t} onChange={() => setCampaignType(t)} disabled={disabled} className="mt-0.5 accent-[#403cfa]" />
                  <span>
                    <span className="block text-[13.5px] font-semibold text-ink">{CAMPAIGN_TYPE_LABELS[t]}</span>
                    <span className="block text-[12px] text-ink-3">{t === "brand" ? "A product, app or brand." : t === "event" ? "A launch, screening or appearance." : "A film, OTT show or song."}</span>
                  </span>
                </label>
              ))}
            </div>
            <p className="text-[12px] text-ink-3 mt-1.5">Prices on our accounts differ by campaign type.</p>
          </fieldset>
          <Field label="Objective (optional)" htmlFor="c-obj" hint="What should the posts achieve? Any do's and don'ts. Our team reads this, and so do creators whose pages you book.">
            <textarea id="c-obj" className={textareaCls} rows={3} value={objective} onChange={(e) => setObjective(e.target.value)} maxLength={2000} disabled={disabled} />
          </Field>
          <fieldset className="grid grid-cols-1 gap-2">
            <legend className="block text-[11px] uppercase tracking-wider font-bold text-ink-3 mb-1.5">See what your posts bring</legend>
            <TrackingInputs
              idPrefix="c"
              link={link}
              coupon={coupon}
              onLink={(v) => { setLink(v); edited("c-link"); }}
              onCoupon={(v) => { setCoupon(v); edited("c-coupon"); }}
              linkError={errFor("c-link")}
              couponError={errFor("c-coupon")}
              couponHint={`Each post says “Use code ${couponText}”. You can give an account its own code on the last step.`}
              disabled={disabled}
              linksOff={linksAvailable === false}
            />
            <p className="text-[12px] text-ink-3">
              {!link.trim() && coupon.trim() ? `${COUPON_ONLY_TEXT} ` : ""}
              {linksAvailable === false ? "You can change the code" : "You can change both"} until the campaign goes to our team for review.
            </p>
          </fieldset>
          <fieldset>
            <legend className="block text-[11px] uppercase tracking-wider font-bold text-ink-3 mb-1.5">When should it go live?</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {TIMINGS.map((t) => (
                <label key={t.id} className={`flex items-start gap-2.5 rounded-xl border-2 px-3 py-2.5 cursor-pointer ${timing === t.id ? "border-ink" : "border-ink/15"}`}>
                  <input
                    type="radio" name="ctiming" value={t.id} checked={timing === t.id} disabled={disabled}
                    onChange={() => { setTiming(t.id); setFieldErr(null); }}
                    className="mt-0.5 accent-[#403cfa]"
                  />
                  <span>
                    <span className="block text-[13.5px] font-semibold text-ink">{t.label}</span>
                    <span className="block text-[12px] text-ink-3">{t.sub}</span>
                  </span>
                </label>
              ))}
            </div>
            {timing === "now" && (
              <p className="text-[12px] text-ink-3 mt-1.5">Our team reviews it first, usually within a working day, then posts it on every account you pick.</p>
            )}
          </fieldset>
          {timing === "schedule" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Day" htmlFor="c-day" error={errFor("c-day")}>
                <input id="c-day" type="date" className={inputCls} value={day} min={today} max={addDaysIST(today, maxDays)} onChange={(e) => { setDay(e.target.value); edited("c-day"); }} disabled={disabled} />
              </Field>
              <Field
                label="Time (India time)"
                htmlFor="c-time"
                error={errFor("c-time")}
                hint={scheduledAt && !dateErr ? `Goes live ${fmtIstMoment(scheduledAt)} IST. If our review finishes after that, we post right after approving it.` : "Our team reviews it first, usually within a working day."}
              >
                <input id="c-time" type="time" step={300} className={inputCls} value={hm} onChange={(e) => { setHm(e.target.value); edited("c-time"); }} disabled={disabled} />
              </Field>
            </div>
          )}
          {/* Stacked on phones: two date fields side by side wrap their labels unevenly below ~370px. */}
          {timing === "window" && <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Earliest posting date" htmlFor="c-from" error={errFor("c-from")}>
              <input id="c-from" type="date" className={inputCls} value={from} min={today} onChange={(e) => { setFrom(e.target.value); edited("c-from"); }} disabled={disabled} />
            </Field>
            <Field
              label="Latest posting date"
              htmlFor="c-to"
              error={errFor("c-to")}
              hint={`We post on each account some time between these dates · up to ${maxDays} days apart · our team reviews within a working day first`}
            >
              <input id="c-to" type="date" className={inputCls} value={to} min={from} max={isYmd(from) ? addDaysIST(from, maxDays) : undefined} onChange={(e) => { setTo(e.target.value); edited("c-to"); }} disabled={disabled} />
            </Field>
          </div>}
          {error && <ErrorBanner>{error}</ErrorBanner>}
          {!disabled && (
            <div className="flex justify-end">
              <Button type="submit" variant="ink" disabled={busy || !hydrated} aria-live="polite" iconRight={<Icon.ArrowRight size={15} />}>
                {busy ? "Saving…" : submitLabel}
              </Button>
            </div>
          )}
        </div>
      </Card>
    </form>
  );
}


export { CreativeStep } from "./_creative";

// ── Step 3: accounts ────────────────────────────────────────────────────────────

type Sort = "followers" | "views" | "cpm" | "engagement" | "price";

/** The "Language not set" chip: pages whose language nobody has set yet. */
const LANG_NONE = "__none__";
/** The language row appears once this share of the tab's accounts have a language (fewer says too little). */
const LANG_ROW_MIN_SHARE = 0.6;
/** Typical views are an estimate: one sentence says so where the figures are (instead of a tooltip). */
const ESTIMATE_SENTENCE = "Typical views: the median of each page's recent posts of this kind — an estimate, not a promise. Cost per 1,000 views is before GST.";

/** Compare with unknown numbers (null) last whatever the direction (dir 1 = lowest first, -1 = highest first). */
const nullsLast = (a: number | null, b: number | null, dir: 1 | -1) => (a == null ? (b == null ? 0 : 1) : b == null ? -1 : (a - b) * dir);

function SortSelect({ value, onChange, className }: { value: Sort; onChange: (s: Sort) => void; className: string }) {
  return (
    <select className={`${inputCls} ${className}`} value={value} onChange={(e) => onChange(e.target.value as Sort)} aria-label="Sort">
      <option value="followers">Most followers</option>
      <option value="views">Most typical views</option>
      <option value="cpm">Lowest cost per 1K views</option>
      <option value="engagement">Highest engagement</option>
      <option value="price">Lowest price</option>
    </select>
  );
}

export function AccountsStep({ campaign, onSaved, onEdit }: {
  campaign: Campaign;
  onSaved: (c: Campaign) => void;
  /**
   * Jump to the step whose choice hides accounts (campaign type → Details, song → Content).
   * `next` is the campaign after the ticks made here were saved, so the detour loses nothing.
   */
  onEdit?: (s: "info" | "creative", next?: Campaign) => void;
}) {
  const format = campaign.format as CampaignFormat;
  const fmt = FORMAT_LABELS[format].toLowerCase();
  const { data, error: loadError, isLoading, mutate: reload } = useCatalogue(true);
  const [q, setQ] = useState("");
  const [platform, setPlatform] = useState<"all" | "instagram" | "facebook" | "youtube" | "snapchat">("all");
  // null = every category; otherwise a categoryKey() from categoryTabs().
  const [cat, setCat] = useState<string | null>(null);
  // null = every language; a language code; or LANG_NONE (pages with no language set).
  const [lang, setLang] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>("followers");
  // Our network's pages vs independent creators' pages (shown only when both are on offer).
  const [source, setSource] = useState<"all" | "network" | "creator">("all");
  // Phones only (G64): sort, source, category and language fold behind "Sort & filters" so the
  // first screen shows accounts, not controls. From `sm` up they are always shown and this flag is ignored.
  const [filtersOpen, setFiltersOpen] = useState(false);
  // "Plan with a budget" starts folded (its switch sits in the card header, so it adds no height).
  const [planOpen, setPlanOpen] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(campaign.items.map((i) => i.rateCardId)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The floating Help button (client portal: 64 px up) covered the middle of Continue once the
  // bottom bar grew a line (expected views): while this step is shown it sits 12 px above the bar,
  // wherever the bar's top is (an error line makes the bar taller). The height goes on <html> as
  // --ds-wa-bottom, so --ds-help-clear, the room the shell keeps at the end of the page, follows it.
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const root = document.documentElement;
    const measure = () =>
      root.style.setProperty("--ds-wa-bottom", `${Math.max(0, Math.round(window.innerHeight - bar.getBoundingClientRect().top + 12))}px`);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(bar);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      root.style.removeProperty("--ds-wa-bottom");
    };
  }, []);

  // The longest video in the post: a platform with a shorter limit (Snapchat Spotlight, 60 s)
  // can't carry it, so its accounts are left out and the reason is said below.
  const longestSec = Math.max(0, ...campaign.media.filter((m) => m.kind === "video" && m.role !== "thumbnail").map((m) => (m.durationMs ?? 0) / 1000));
  const tooLong = (p: string) => {
    const max = platformVideoMaxSec(p, format);
    return max != null && longestSec > max;
  };

  const offers = useMemo(() => {
    const rows = (data ?? []).flatMap((a) => {
      if (tooLong(a.platform)) return [];
      const o = a.offers.find((x) => x.format === format);
      const price = o ? offerPrice(o, campaign) : null;
      if (!o || !price) return [];
      // Typical views of a post of this format there (an estimate; null = not known) and what
      // 1,000 of them cost at this account's price for this campaign (incl. the song, before GST).
      const views = o.typicalViews != null && o.typicalViews > 0 ? o.typicalViews : null;
      return [{ ...a, languages: a.languages ?? [], offer: o, price, views, cpm: costPerThousandViewsPaise(price.total, views) }];
    });
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, format, campaign, longestSec]);

  // Accounts that carry this format but are left out by a choice the client made: the campaign
  // type (no price for that type) or the song option (no add-on). Said out loud, never silent.
  const hidden = useMemo(() => {
    let byType = 0;
    let bySong = 0;
    let byLength = 0;
    for (const a of data ?? []) {
      const o = a.offers.find((x) => x.format === format);
      if (!o) continue;
      if (tooLong(a.platform)) {
        byLength++;
        continue;
      }
      if (offerPrice(o, campaign)) continue;
      if (basePriceForType(o, campaign.campaignType) == null) byType++;
      else bySong++;
    }
    return { byType, bySong, byLength };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, format, campaign, longestSec]);

  const offerIds = useMemo(() => new Set(offers.map((a) => a.offer.rateCardId)), [offers]);
  // Picked earlier but no longer offered (withdrawn, or the type/format/song changed since).
  const gone = data ? campaign.items.filter((i) => picked.has(i.rateCardId) && !offerIds.has(i.rateCardId)) : [];

  // The rows on the selected platform tab. Category counts are per platform and, like the platform
  // counts, ignore the search box.
  const onPlatform = useMemo(
    () => offers.filter((a) => (platform === "all" || a.platform === platform) && (source === "all" || a.source === source)),
    [offers, platform, source],
  );
  const sourceCounts = useMemo(() => {
    const onTab = offers.filter((a) => platform === "all" || a.platform === platform);
    return { all: onTab.length, network: onTab.filter((a) => a.source !== "creator").length, creator: onTab.filter((a) => a.source === "creator").length };
  }, [offers, platform]);
  // The chip row is shown only when the catalogue holds both kinds.
  const hasBothSources = offers.some((a) => a.source === "creator") && offers.some((a) => a.source !== "creator");
  const catTabs = useMemo(() => categoryTabs(onPlatform), [onPlatform]);
  // Labels come from every account for this format, so a category reads the same on each platform tab.
  const labelOf = useMemo(() => new Map(categoryTabs(offers).map((t) => [t.key, t.label])), [offers]);
  // A category picked on another platform or format may not exist here: then show everything.
  const activeCat = cat !== null && catTabs.some((t) => t.key === cat) ? cat : null;

  // Languages of the rows in view (platform, source and category applied; the search box ignored,
  // like every other count). The row appears only when there is a real choice: two or more
  // languages, and most accounts here have one set — else "Language not set" would be most of it.
  const langBase = useMemo(() => inCategory(onPlatform, activeCat), [onPlatform, activeCat]);
  const langTabs = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    for (const a of langBase) {
      if (a.languages.length === 0) untagged++;
      for (const code of a.languages) counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    const tabs = [...counts.entries()]
      .map(([code, count]) => ({ code, label: languageLabel(code), count }))
      .sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
    return { tabs, untagged, tagged: langBase.length - untagged };
  }, [langBase]);
  const showLangRow = langTabs.tabs.length >= 2 && langBase.length > 0 && langTabs.tagged / langBase.length >= LANG_ROW_MIN_SHARE;
  // A language picked on another tab may not exist here: then show everything.
  const activeLang =
    showLangRow && lang !== null && (lang === LANG_NONE ? langTabs.untagged > 0 : langTabs.tabs.some((t) => t.code === lang)) ? lang : null;
  // What the folded panel is hiding, counted on its button: a changed sort, a source, a category, a language.
  const activeFilters = (sort !== "followers" ? 1 : 0) + (hasBothSources && source !== "all" ? 1 : 0) + (activeCat !== null ? 1 : 0) + (activeLang !== null ? 1 : 0);

  // With a language picked, pages in that language come first and pages with no language set
  // follow below a "Language not set" divider — never hidden (their language may well fit).
  const { main: visible, untagged: visibleUntagged } = useMemo(() => {
    const term = q.trim().toLowerCase().replace(/^@/, "");
    const rows = langBase
      .filter(
        (a) =>
          !term ||
          a.name.toLowerCase().includes(term) ||
          (a.username ?? "").toLowerCase().includes(term) ||
          matchesCategory(a.category, term) ||
          a.languages.some((code) => languageLabel(code).toLowerCase().startsWith(term)) ||
          (a.source === "creator" && "creator".startsWith(term)),
      )
      .sort((a, b) =>
        sort === "price" ? a.price.total - b.price.total :
        sort === "views" ? nullsLast(a.views, b.views, -1) :
        sort === "cpm" ? nullsLast(a.cpm, b.cpm, 1) :
        sort === "engagement" ? (b.engagementRatePct ?? -1) - (a.engagementRatePct ?? -1) :
        (b.followers ?? 0) - (a.followers ?? 0),
      );
    if (activeLang === null) return { main: rows, untagged: [] as typeof rows };
    if (activeLang === LANG_NONE) return { main: rows.filter((a) => a.languages.length === 0), untagged: [] as typeof rows };
    return { main: rows.filter((a) => a.languages.includes(activeLang)), untagged: rows.filter((a) => a.languages.length === 0) };
  }, [langBase, activeLang, q, sort]);

  const selected = offers.filter((a) => picked.has(a.offer.rateCardId));
  const total = selected.reduce((s, a) => s + a.price.total, 0);
  const withAudio = campaign.audioIntegration && format === "reel";
  const reach = selected.reduce((s, a) => s + (a.followers ?? 0), 0);
  // "~X expected views" when every pick has typical views, "… from N of M accounts" when some don't.
  // An account without a figure adds nothing — never a 0 that would read as "no views".
  const expectedText = expectedViewsText(expectedViewsSummary(selected.map((a) => a.views)));
  const counts = { all: offers.length, instagram: 0, facebook: 0, youtube: 0, snapchat: 0 } as Record<string, number>;
  for (const a of offers) counts[a.platform]++;
  // Only platforms that actually have priced accounts get a tab.
  const tabs = (["all", "instagram", "facebook", "youtube", "snapchat"] as const).filter((p) => p === "all" || counts[p] > 0 || platform === p);
  // The planner needs view numbers: with none on offer there is nothing to plan with, so no switch.
  const canPlan = offers.some((a) => a.views != null);
  const planFilters: PlanFilters = {
    platform,
    source,
    category: activeCat !== null ? { key: activeCat, label: labelOf.get(activeCat) ?? catTabs.find((t) => t.key === activeCat)?.label ?? activeCat } : null,
    language: activeLang !== null && activeLang !== LANG_NONE ? { code: activeLang, label: languageLabel(activeLang) } : null,
  };

  const toggle = (id: string) => setPicked((p) => {
    const n = new Set(p);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const save = async () => {
    setError(null);
    const ids = [...picked].filter((id) => offerIds.has(id));
    if (ids.length === 0) return setError("Pick at least one account.");
    setBusy(true);
    try {
      onSaved(await mutateJson<Campaign>(`/client/campaigns/${campaign.id}/items`, "PUT", { rateCardIds: ids }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  // "3 more accounts don't …" when some are listed; "3 accounts don't …" when none are.
  const hiddenLead = (n: number) => `${n}${offers.length > 0 ? " more" : ""} ${n === 1 ? "account doesn't" : "accounts don't"}`;
  // Ticks are local until Continue — save them before leaving so the detour doesn't drop them.
  const leave = async (s: "info" | "creative") => {
    if (!onEdit) return;
    setError(null);
    const ids = [...picked].filter((id) => offerIds.has(id));
    const before = new Set(campaign.items.map((i) => i.rateCardId));
    const changed = ids.length !== before.size || ids.some((id) => !before.has(id));
    if (ids.length === 0 || !changed) return onEdit(s);
    setBusy(true);
    try {
      onEdit(s, await mutateJson<Campaign>(`/client/campaigns/${campaign.id}/items`, "PUT", { rateCardIds: ids }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const jump = (s: "info" | "creative", label: string) =>
    onEdit ? (
      <button type="button" disabled={busy} className="underline font-semibold text-ink-2 hover:text-ink disabled:opacity-60" onClick={() => leave(s)}>{label}</button>
    ) : (
      label
    );
  const term = q.trim();
  const langName = activeLang && activeLang !== LANG_NONE ? languageLabel(activeLang) : null;
  const emptyText =
    offers.length === 0
      ? hidden.byType + hidden.bySong + hidden.byLength > 0
        ? `No account takes a ${fmt} with the choices you made so far.`
        : `No accounts are open for ${fmt} posts yet. Try another format, or contact us.`
      : term
        ? `No accounts match “${term}”.`
        : activeLang === LANG_NONE
          ? "Every account here has a language set."
          : langName
            ? visibleUntagged.length > 0
              ? `No accounts here are set to ${langName} — pages with no language set are listed below.`
              : `No accounts here post in ${langName}.`
            : platform !== "all"
              ? `No ${PLATFORM_LABEL[platform]} accounts carry a ${fmt} for this campaign.`
              : "No accounts match your search.";

  const chip = (on: boolean) => `h-11 sm:h-8 px-3 rounded-full text-[12.5px] font-semibold border-2 ${on ? "bg-indigo text-white border-indigo" : "border-ink/15 text-ink-2"}`;

  const renderRow = (a: (typeof offers)[number]) => {
    const on = picked.has(a.offer.rateCardId);
    const typical = typicalViewsOf(a.offer);
    const cpm = cpmText(a.cpm);
    return (
      <li key={a.offer.rateCardId}>
        <label className={`flex items-center gap-3 rounded-xl border-2 px-3 py-2.5 cursor-pointer transition-colors ${on ? "border-ink bg-indigo/5" : "border-ink/10 hover:border-ink/30"}`}>
          <input type="checkbox" checked={on} onChange={() => toggle(a.offer.rateCardId)} className="h-4 w-4 accent-[#403cfa] shrink-0" />
          {a.pictureUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={a.pictureUrl} alt="" className="h-9 w-9 rounded-full object-cover shrink-0 bg-muted" loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            <span aria-hidden="true" className="h-9 w-9 rounded-full bg-muted grid place-items-center text-[13px] font-bold text-ink-2 shrink-0">{a.name[0]?.toUpperCase()}</span>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <PlatformDot platform={a.platform} />
              <span className="text-[13.5px] font-semibold text-ink line-clamp-2 sm:line-clamp-none sm:truncate break-words min-w-0">{a.name}</span>
              {a.source === "creator" && (
                <span className="hidden sm:inline-flex shrink-0 items-center h-5 px-1.5 text-[10px] font-bold uppercase tracking-[0.06em] border border-indigo/40 text-indigo">
                  Creator
                </span>
              )}
              {a.profileUrl && (
                <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="hidden sm:inline-flex p-2 -m-2 text-ink-3 hover:text-ink shrink-0" aria-label={`Open ${a.name}`}>
                  <Icon.External size={12} />
                </a>
              )}
            </div>
            <div className="text-[12px] text-ink-3 flex flex-wrap gap-x-3 gap-y-0.5">
              {a.source === "creator" && (
                <span className="sm:hidden inline-flex items-center h-5 px-1.5 text-[10px] font-bold uppercase tracking-[0.06em] border border-indigo/40 text-indigo">Creator</span>
              )}
              {a.username && <span className="truncate max-w-[160px]">@{a.username}</span>}
              <span>{PLATFORM_LABEL[a.platform]}{formatLabelFor(a.platform, format) !== FORMAT_LABELS[format] ? ` ${formatLabelFor(a.platform, format)}` : ""}</span>
              {a.category && <span>{a.category}</span>}
              {a.languages.length > 0 && <span>{languagesText(a.languages)}</span>}
              {/* Desktop only: engagement left its column for typical views, and the basis of the figure. */}
              {a.engagementRatePct != null && <span className="hidden sm:inline">{a.engagementRatePct}% engagement (28 days)</span>}
              {typical && typical.posts > 0 && <span className="hidden sm:inline">Typical views: {typicalViewsBasisText(typical, format)}</span>}
              {a.linkDeliveryMinutes && <span title="About how long after posting the link is ready.">Link in ~{a.linkDeliveryMinutes.min}–{a.linkDeliveryMinutes.max} min after posting</span>}
              {a.source === "creator" && (
                <span>
                  Posted by the creator once they accept{a.creatorResponseHours != null ? ` (up to ${a.creatorResponseHours} h after our approval)` : ""} — if they decline, {campaign.paymentMode === "offline" ? "that post isn't charged" : "you're refunded for that post"}
                </span>
              )}
            </div>
            <div className="sm:hidden text-[11px] text-ink-3 tabular-nums">
              {compact(a.followers)} followers · {a.views != null ? `~${compact(a.views)}` : "—"} typical views · {a.engagementRatePct != null ? `${a.engagementRatePct}%` : "—"} engagement (28 days)
              {a.price.addon > 0 && <> · incl. {rupees(a.price.addon)} for the song</>}
            </div>
          </div>
          <div className="hidden sm:grid grid-cols-2 gap-x-5 text-right shrink-0">
            <span className="text-[13px] font-semibold text-ink tabular-nums">{compact(a.followers)}</span>
            <span className="text-[13px] font-semibold text-ink tabular-nums">{a.views != null ? `~${compact(a.views)}` : "—"}</span>
            <span className="text-[10.5px] uppercase tracking-wider text-ink-3">Followers</span>
            <span className="text-[10.5px] uppercase tracking-wider text-ink-3">Typical views</span>
          </div>
          {/* The price comes first in this column: scripts/e2e/client-journey.mjs reads a row's first ₹ as its price. */}
          <div className="text-right shrink-0 w-[80px] sm:w-[112px]">
            <div className="text-[14px] font-bold text-ink tabular-nums">{rupees(a.price.total)}</div>
            {a.price.addon > 0 && <div className="hidden sm:block text-[10.5px] text-ink-3 tabular-nums" title="Base price + the song">incl. {rupees(a.price.addon)} for the song</div>}
            {cpm && <div className="text-[10.5px] leading-snug text-ink-3 tabular-nums">{cpm}</div>}
          </div>
        </label>
      </li>
    );
  };

  return (
    // grid-cols-1 = minmax(0, 1fr): a bare `grid` sizes its one column to the widest content, so a
    // long account name (truncate = nowrap) pushed the card — and the price — off a phone screen.
    // No bottom padding of its own: the shell keeps --ds-help-clear at the end of the page, and
    // while this step is shown that room follows the bottom bar (the Help button sits above it).
    <div className="grid grid-cols-1 gap-4">
      <Card
        title="Choose accounts"
        sub={<span className="hidden sm:inline">{`Accounts on our network that carry a ${fmt}. Prices are per account, for ${CAMPAIGN_TYPE_LABELS[campaign.campaignType].toLowerCase()}${withAudio ? ", including the song" : ""}.`}</span>}
        right={canPlan ? <PlanToggle open={planOpen} onToggle={() => setPlanOpen((o) => !o)} /> : undefined}
      >
        {renderPending(campaign) && <p role="status" className="text-[12.5px] text-ink-3 mb-3">Your preview is being prepared in the background — pick your accounts meanwhile.</p>}
        {canPlan && planOpen && (
          <PlanPanel
            campaign={campaign}
            filters={planFilters}
            picked={picked}
            listed={offerIds}
            onPick={(ids) => setPicked(ids)}
            onPlanAll={() => {
              // Plan across everything and show everything, so the suggested accounts are in view.
              setPlatform("all");
              setSource("all");
              setCat(null);
              setLang(null);
              setQ("");
            }}
          />
        )}
        <div className="flex flex-wrap gap-2 items-center mb-3">
          <div className="relative flex-1 min-w-0 sm:min-w-[180px]">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3"><Icon.Search size={15} /></span>
            <input className={`${inputCls} pl-9`} placeholder="Name, @handle, category" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search accounts" />
          </div>
          <SortSelect className="hidden sm:block !w-auto" value={sort} onChange={setSort} />
          <button
              type="button"
              onClick={() => setFiltersOpen((o) => !o)}
              aria-expanded={filtersOpen}
              aria-controls="account-filters"
              aria-label={`Sort and filters${activeFilters > 0 ? `, ${activeFilters} on` : ""}`}
              className={`sm:hidden h-11 px-3 rounded-full text-[12.5px] font-semibold border-2 shrink-0 ${activeFilters > 0 ? "bg-indigo text-white border-indigo" : "border-ink/15 text-ink-2"}`}
            >
              Sort & filters{activeFilters > 0 ? ` · ${activeFilters}` : ""} {filtersOpen ? "▴" : "▾"}
            </button>
        </div>
        {/* One scrolling row on a phone (G64) — wrapped, five tabs took two or three rows. */}
        <div className="flex flex-nowrap sm:flex-wrap gap-1.5 mb-4 overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0 [scrollbar-width:none]" role="tablist" aria-label="Platforms">
          {tabs.map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={platform === p}
              onClick={() => setPlatform(p)}
              className={`shrink-0 whitespace-nowrap h-11 sm:h-8 px-3 rounded-full text-[12.5px] font-semibold border-2 ${platform === p ? "bg-indigo text-white border-indigo" : "border-ink/15 text-ink-2"}`}
            >
              {p === "all" ? "All" : PLATFORM_LABEL[p]} <span className="opacity-70 tabular-nums">{counts[p] ?? 0}</span>
            </button>
          ))}
        </div>

        <div id="account-filters" className={filtersOpen ? "" : "hidden sm:block"}>
        <div className="sm:hidden mb-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-3 mb-1.5">Sort</p>
          <SortSelect className="w-full" value={sort} onChange={setSort} />
        </div>
        {hasBothSources && (
          <div className="mb-4">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Who posts">
              {(["all", "network", "creator"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={source === s}
                  onClick={() => setSource(s)}
                  className={chip(source === s)}
                >
                  {s === "all" ? "All pages" : s === "network" ? "Our pages" : "Creators"} <span className="opacity-70 tabular-nums">{sourceCounts[s]}</span>
                </button>
              ))}
            </div>
            {source === "creator" && (
              <p className="text-[12.5px] text-ink-3 mt-2">
                Independent creators&apos; own pages. After our team approves your campaign, each creator accepts your post and it goes live; if a creator declines, {campaign.paymentMode === "offline" ? "that post isn't charged" : "you're refunded for that post"}.
              </p>
            )}
          </div>
        )}

        {/* Category tabs appear once there are two or more to choose between: one category is just the list. */}
        {catTabs.length > 1 && (
          <div className="mb-4">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-3 mb-1.5">Category</p>
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Categories">
              <button
                type="button"
                role="tab"
                aria-selected={activeCat === null}
                onClick={() => setCat(null)}
                className={chip(activeCat === null)}
              >
                All <span className="opacity-70 tabular-nums">{onPlatform.length}</span>
              </button>
              {catTabs.map((t) => (
                <button
                  key={t.key === "" ? "(uncategorised)" : t.key}
                  type="button"
                  role="tab"
                  aria-selected={activeCat === t.key}
                  onClick={() => setCat(t.key)}
                  className={`max-w-full min-w-0 ${chip(activeCat === t.key)}`}
                >
                  <span className="block truncate">{labelOf.get(t.key) ?? t.label} <span className="opacity-70 tabular-nums">{t.count}</span></span>
                </button>
              ))}
            </div>
          </div>
        )}

        {showLangRow && (
          <div className="mb-4">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-3 mb-1.5">Language</p>
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Languages">
              <button type="button" role="tab" aria-selected={activeLang === null} onClick={() => setLang(null)} className={chip(activeLang === null)}>
                All <span className="opacity-70 tabular-nums">{langBase.length}</span>
              </button>
              {langTabs.tabs.map((t) => (
                <button key={t.code} type="button" role="tab" aria-selected={activeLang === t.code} onClick={() => setLang(t.code)} className={chip(activeLang === t.code)}>
                  {t.label} <span className="opacity-70 tabular-nums">{t.count}</span>
                </button>
              ))}
              {langTabs.untagged > 0 && (
                <button type="button" role="tab" aria-selected={activeLang === LANG_NONE} onClick={() => setLang(LANG_NONE)} className={chip(activeLang === LANG_NONE)}>
                  Language not set <span className="opacity-70 tabular-nums">{langTabs.untagged}</span>
                </button>
              )}
            </div>
            {langName && langTabs.untagged > 0 && (
              <p className="text-[12px] text-ink-3 mt-1.5">Pages with no language set are listed below the {langName} ones.</p>
            )}
          </div>
        )}
        </div>

        {data && (hidden.byType > 0 || hidden.bySong > 0 || hidden.byLength > 0) && (
          <div className="mb-4 grid gap-1 text-[12.5px] text-ink-3">
            {hidden.byType > 0 && (
              <p>
                {hiddenLead(hidden.byType)} take {(CAMPAIGN_TYPE_SHORT[campaign.campaignType] ?? "brand").toLowerCase()} campaigns — change the campaign type in {jump("info", "Details")} to see {hidden.byType === 1 ? "it" : "them"}.
              </p>
            )}
            {hidden.bySong > 0 && (
              <p>
                {hiddenLead(hidden.bySong)} offer songs — turn the song off in {jump("creative", "Content")} to see {hidden.bySong === 1 ? "it" : "them"}.
              </p>
            )}
            {hidden.byLength > 0 && (
              <p>
                {hiddenLead(hidden.byLength)} take a video this long (Snapchat Spotlight: up to {platformVideoMaxSec("snapchat", format) ?? 60} seconds) — use a shorter video in {jump("creative", "Content")} to see {hidden.byLength === 1 ? "it" : "them"}.
              </p>
            )}
          </div>
        )}
        {loadError && (
          <ErrorBanner>
            Couldn&apos;t load the accounts.{" "}
            <button type="button" className="underline font-semibold" onClick={() => reload()}>Try again</button>
          </ErrorBanner>
        )}
        {isLoading && <div className="text-[13px] text-ink-3 py-6 text-center">Loading accounts…</div>}
        {data && visible.length === 0 && <div className="text-[13px] text-ink-3 py-8 text-center">{emptyText}</div>}

        {gone.length > 0 && (
          <ul className="grid gap-2 mb-2" aria-label="No longer available">
            {gone.map((i) => (
              <li key={i.id} className="flex items-center gap-3 border-2 border-ink/10 px-3 py-2.5 opacity-60">
                <PlatformDot platform={i.platform} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13.5px] font-semibold text-ink truncate">{i.accountName}</span>
                  <span className="block text-[12px] text-ink-3">No longer available — it will be removed when you continue</span>
                </span>
              </li>
            ))}
          </ul>
        )}

        {/* The estimate sentence sits above the list from `sm` up; on a phone it follows the list, so the first screen still shows accounts (G64). */}
        {data && offers.length > 0 && <p className="hidden sm:block text-[12px] text-ink-3 mb-3">{ESTIMATE_SENTENCE}</p>}

        <ul className="grid grid-cols-1 gap-2">
          {visible.map(renderRow)}
        </ul>
        {visibleUntagged.length > 0 && (
          <>
            <p id="lang-none-head" className="mt-4 mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-3">Language not set</p>
            <ul className="grid grid-cols-1 gap-2" aria-labelledby="lang-none-head">
              {visibleUntagged.map(renderRow)}
            </ul>
          </>
        )}
        {data && offers.length > 0 && <p className="sm:hidden text-[12px] text-ink-3 mt-3">{ESTIMATE_SENTENCE}</p>}

      </Card>

      {/* From lg the bar floats at the right, 48 px up: the channel keys' hint (.edge-hint, fixed at the
          bottom right from 1024 px with a mouse, ~34 px tall) would otherwise cover its bottom edge. */}
      <div ref={barRef} className="fixed bottom-0 left-0 right-0 lg:left-auto lg:right-6 lg:bottom-12 z-20 bg-surface border-t-2 lg:border-2 border-ink lg:rounded-2xl shadow-hard-ink px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {error && <div role="alert" className="basis-full order-first text-[12px] text-danger font-medium">{error}</div>}
        <div className="min-w-0 flex-1">
          <div className="text-[12px] text-ink-3">{selected.length} account{selected.length === 1 ? "" : "s"} · {compact(reach)} followers</div>
          {expectedText && <div className="text-[11.5px] text-ink-3 tabular-nums">{expectedText}</div>}
          <div className="text-[17px] font-bold text-ink tabular-nums">{rupees(total)} <span className="text-[12px] font-medium text-ink-3">+ GST</span></div>
        </div>
        <Button variant="ink" onClick={save} disabled={busy || selected.length === 0} aria-live="polite" iconRight={<Icon.ArrowRight size={15} />}>
          {busy ? "Saving…" : "Continue"}
        </Button>
      </div>
    </div>
  );
}
