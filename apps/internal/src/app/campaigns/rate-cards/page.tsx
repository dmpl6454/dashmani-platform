"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { ChevronLeft, Search } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { formatLabelFor } from "@dashmani/shared/src/validators/campaign";
import { languagesText } from "@dashmani/shared/src/campaign/languages";
import { errorText, fmtInstantDay, saveTargetLanguages, type RateGridMarketplace } from "@/lib/marketplace";
import { LanguageChips } from "@/components/marketplace-ui";
import { BTN_GHOST, BTN_GOLD, CARD, INPUT, ErrorBar, PageHead, PlatformDot, compact } from "../_ds";

// Rate card: our price per account per format. Each format has a Brand price (required to
// offer the format at all), an Entertainment price (film / OTT / music campaigns; empty = not
// offered for those), an Event price (launches, screenings, appearances; empty = not offered)
// and, on reels, a song-audio add-on (empty = not offered). Only accounts
// with at least one active price appear in the client catalogue.
// Each row also shows the account's typical views (the median of its recent posts — staff see an
// old figure with its date; brands see "—" once it is over 7 days old) and its content languages,
// which staff set for many accounts at once ("Set languages" on the ticked rows).

type Target = {
  targetType: "meta_asset" | "social_account";
  targetId: string;
  platform: "instagram" | "facebook" | "youtube" | "snapchat";
  name: string;
  username: string | null;
  followers: number | null;
  engagementRatePct: number | null;
  category: string | null;
  formats: string[];
  cards: Array<{ id: string; format: string; pricePaise: number; entertainmentPricePaise: number | null; eventPricePaise: number | null; audioAddonPaise: number | null; active: boolean }>;
} & RateGridMarketplace;

const ALL_FORMATS = ["reel", "post", "carousel"] as const;
type Field = "pricePaise" | "entertainmentPricePaise" | "eventPricePaise" | "audioAddonPaise";
const FIELDS: Array<{ key: Field; short: string; label: string }> = [
  { key: "pricePaise", short: "Brand", label: "brand price" },
  { key: "entertainmentPricePaise", short: "Ent.", label: "entertainment price" },
  { key: "eventPricePaise", short: "Event", label: "event price" },
  { key: "audioAddonPaise", short: "Audio", label: "song audio add-on" },
];
const fieldsFor = (f: string) => FIELDS.filter((x) => x.key !== "audioAddonPaise" || f === "reel");
const pk = (f: string, field: Field) => `${f}:${field}`;
const keyOf = (t: { targetType: string; targetId: string }) => `${t.targetType}:${t.targetId}`;

export default function RateCardsPage() {
  usePageTitle("Campaign rate card");
  const { data, error, mutate } = useSWR<Target[]>("/admin/campaign-rate-cards", (u: string) => apiFetch<{ data: Target[] }>(u).then((r) => r.data), { revalidateOnFocus: false });
  // Edits: key → { category?, prices: format → rupees string }
  const [edits, setEdits] = useState<Record<string, { category?: string; prices: Record<string, string> }>>({});
  const [q, setQ] = useState("");
  const [platform, setPlatform] = useState<"all" | "instagram" | "facebook" | "youtube" | "snapchat">("all");
  const [onlyPriced, setOnlyPriced] = useState(false);
  const [notTagged, setNotTagged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  // Ticked rows (for "Set languages") and the languages to set on them.
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [bulkLangs, setBulkLangs] = useState<string[]>([]);
  const [langBusy, setLangBusy] = useState(false);

  const rows = useMemo(() => {
    const term = q.trim().toLowerCase().replace(/^@/, "");
    return (data ?? []).filter((t) =>
      (platform === "all" || t.platform === platform) &&
      (!onlyPriced || t.cards.length > 0) &&
      (!notTagged || (t.languages ?? []).length === 0) &&
      (!term || t.name.toLowerCase().includes(term) || (t.username ?? "").toLowerCase().includes(term) || (t.category ?? "").toLowerCase().includes(term)),
    );
  }, [data, q, platform, onlyPriced, notTagged]);
  const untagged = (data ?? []).filter((t) => (t.languages ?? []).length === 0).length;
  const allShownTicked = rows.length > 0 && rows.every((t) => ticked.has(keyOf(t)));
  const toggleTick = (t: Target) =>
    setTicked((s) => {
      const n = new Set(s);
      if (n.has(keyOf(t))) n.delete(keyOf(t));
      else n.add(keyOf(t));
      return n;
    });
  const toggleAllShown = () =>
    setTicked((s) => {
      const n = new Set(s);
      if (allShownTicked) rows.forEach((t) => n.delete(keyOf(t)));
      else rows.forEach((t) => n.add(keyOf(t)));
      return n;
    });

  const applyLanguages = async () => {
    const byKey = new Map((data ?? []).map((t) => [keyOf(t), t]));
    const targets = [...ticked].map((k) => byKey.get(k)).filter((t): t is Target => !!t).map((t) => ({ targetType: t.targetType, targetId: t.targetId }));
    if (targets.length === 0) return;
    if (targets.length > 500) return setErr("Set languages on at most 500 accounts at a time.");
    setErr("");
    setOk("");
    setLangBusy(true);
    try {
      await saveTargetLanguages(targets, bulkLangs);
      setOk(
        bulkLangs.length
          ? `Languages set to ${languagesText(bulkLangs)} on ${targets.length} account${targets.length === 1 ? "" : "s"}.`
          : `Languages cleared on ${targets.length} account${targets.length === 1 ? "" : "s"}.`,
      );
      setTicked(new Set());
      setBulkLangs([]);
      await mutate();
    } catch (e) {
      setErr(errorText(e, "Couldn't set the languages."));
    } finally {
      setLangBusy(false);
    }
  };

  const priceOf = (t: Target, f: string, field: Field) => {
    const e = edits[keyOf(t)]?.prices[pk(f, field)];
    if (e !== undefined) return e;
    const v = t.cards.find((x) => x.format === f)?.[field];
    return v != null ? String(v / 100) : "";
  };
  const categoryOf = (t: Target) => edits[keyOf(t)]?.category ?? t.category ?? "";
  const setPrice = (t: Target, f: string, field: Field, v: string) =>
    setEdits((e) => ({ ...e, [keyOf(t)]: { ...e[keyOf(t)], prices: { ...(e[keyOf(t)]?.prices ?? {}), [pk(f, field)]: v } } }));
  const setCategory = (t: Target, v: string) =>
    setEdits((e) => ({ ...e, [keyOf(t)]: { prices: e[keyOf(t)]?.prices ?? {}, category: v } }));

  const changed = Object.keys(edits).length;

  const save = async () => {
    setErr("");
    setOk("");
    const byKey = new Map((data ?? []).map((t) => [keyOf(t), t]));
    type Out = { targetType: string; targetId: string; format: string; pricePaise: number | null; entertainmentPricePaise?: number | null; eventPricePaise?: number | null; audioAddonPaise?: number | null; category?: string | null };
    const cards: Out[] = [];
    for (const [k, e] of Object.entries(edits)) {
      const t = byKey.get(k);
      if (!t) continue;
      const category = e.category !== undefined ? e.category.trim() || null : undefined;
      const formats = [...new Set(Object.keys(e.prices).map((x) => x.split(":")[0]))];
      for (const f of formats) {
        const vals: Partial<Record<Field, number | null>> = {};
        for (const { key, label } of fieldsFor(f)) {
          const raw = priceOf(t, f, key).trim();
          const rupees = raw === "" ? null : Number(raw.replace(/[,₹\s]/g, ""));
          if (rupees !== null && (!Number.isFinite(rupees) || rupees < 1)) return setErr(`Check the ${f} ${label} for ${t.name}.`);
          vals[key] = rupees === null ? null : Math.round(rupees * 100);
        }
        const existed = t.cards.some((c) => c.format === f);
        if (vals.pricePaise == null) {
          if (vals.entertainmentPricePaise != null || vals.eventPricePaise != null || vals.audioAddonPaise != null) return setErr(`Set the ${f} brand price for ${t.name} first — it's what offers the format.`);
          if (!existed) continue;
        }
        cards.push({
          targetType: t.targetType,
          targetId: t.targetId,
          format: f,
          pricePaise: vals.pricePaise ?? null,
          entertainmentPricePaise: vals.entertainmentPricePaise ?? null,
          eventPricePaise: vals.eventPricePaise ?? null,
          ...(f === "reel" ? { audioAddonPaise: vals.audioAddonPaise ?? null } : {}),
          ...(category !== undefined ? { category } : {}),
        });
      }
      if (category !== undefined && formats.length === 0) {
        // Category only: write it onto an existing card (category is per account).
        const any = t.cards[0];
        if (!any) return setErr(`Set at least one price for ${t.name} before giving it a category.`);
        cards.push({ targetType: t.targetType, targetId: t.targetId, format: any.format, pricePaise: any.pricePaise, category });
      }
    }
    if (!cards.length) {
      setEdits({});
      return;
    }
    setBusy(true);
    try {
      const r = await apiFetch<{ data: { upserted: number; deleted: number } }>("/admin/campaign-rate-cards", { method: "PUT", body: JSON.stringify({ cards }) });
      setOk(`Saved — ${r.data.upserted} price${r.data.upserted === 1 ? "" : "s"} set${r.data.deleted ? `, ${r.data.deleted} removed` : ""}.`);
      setEdits({});
      await mutate();
    } catch (e: any) {
      setErr(e.message || "Couldn't save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pb-24">
      <Link href="/campaigns" className="mt-6 inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />Campaign bookings</Link>
      <PageHead
        title="Rate card"
        sub="Rupees per account and format. Brand = brand campaigns (empty = format not offered). Ent. = film / OTT / music campaigns (empty = not offered for those). Event = launches, screenings, appearances (empty = not offered). Audio = song integration add-on on reels. On YouTube the Reel column is a Short and Post a video; on Snapchat Reel is a Spotlight (videos up to 60 s, posted by hand). Clients see accounts with at least one price."
      />

      <div className="flex flex-wrap gap-2 items-center mb-4">
        <div className="relative flex-1 min-w-[200px] max-w-[360px]">
          <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-ds-t3" />
          <input className={`${INPUT} pl-9`} placeholder="Search accounts" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search accounts" />
        </div>
        {(["all", "instagram", "facebook", "youtube", "snapchat"] as const).map((p) => (
          <button key={p} type="button" onClick={() => setPlatform(p)} aria-pressed={platform === p}
            className={`h-9 px-3.5 rounded-full text-[12.5px] font-semibold border ${platform === p ? "border-ds-gold text-ds-gold" : "border-ds-line2 text-ds-t2"}`}>
            {p === "all" ? "All" : p[0].toUpperCase() + p.slice(1)}
          </button>
        ))}
        <label className="inline-flex items-center gap-2 text-[12.5px] text-ds-t2 ml-1">
          <input type="checkbox" checked={onlyPriced} onChange={(e) => setOnlyPriced(e.target.checked)} /> Priced only
        </label>
        <label className="inline-flex items-center gap-2 text-[12.5px] text-ds-t2 ml-1">
          <input type="checkbox" checked={notTagged} onChange={(e) => setNotTagged(e.target.checked)} /> Not tagged{data ? <span className="tabular-nums text-ds-t4">({untagged})</span> : null}
        </label>
      </div>

      {ticked.size > 0 && (
        <section className={`${CARD} p-4 mb-4`} aria-label="Set languages on the ticked accounts">
          <div className="flex flex-wrap items-center gap-3 mb-2">
            <span className="text-[13px] font-semibold text-ds-text">{ticked.size} account{ticked.size === 1 ? "" : "s"} ticked — set their languages</span>
            <span className="flex-1" />
            <button type="button" className="text-[12.5px] text-ds-t3 hover:text-ds-text" onClick={() => { setTicked(new Set()); setBulkLangs([]); }}>Clear ticks</button>
          </div>
          <LanguageChips value={bulkLangs} onChange={setBulkLangs} disabled={langBusy} idPrefix="bulk-lang" />
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button type="button" className={bulkLangs.length ? BTN_GOLD : BTN_GHOST} disabled={langBusy} onClick={applyLanguages}>
              {langBusy ? "Saving…" : bulkLangs.length ? `Set ${languagesText(bulkLangs)}` : "Clear their languages"}
            </button>
            <span className="text-[12px] text-ds-t3">This replaces the languages on every ticked account. Brands can filter by language; the client app shows them only on accounts that have one.</span>
          </div>
        </section>
      )}

      {error && <ErrorBar message="Couldn't load accounts." />}
      {err && <div className="mb-3"><ErrorBar message={err} onClose={() => setErr("")} /></div>}
      {ok && <div className="mb-3 px-3.5 py-2.5 rounded-[8px] bg-[rgba(0,215,160,.08)] border border-[rgba(0,215,160,.3)] text-ds-teal text-[12.5px]">{ok}</div>}

      <section className={`${CARD} overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1760px] text-[13px]">
            <thead>
              <tr className="bg-ds-inset text-[10.5px] uppercase tracking-[.1em] text-ds-t3">
                <th className="pl-5 pr-1 w-[36px]">
                  <input type="checkbox" className="h-4 w-4 accent-[#E9BD62]" checked={allShownTicked} disabled={rows.length === 0} onChange={toggleAllShown} aria-label="Tick every account shown" />
                </th>
                <th className="text-left font-semibold px-3 h-[46px]">Account</th>
                <th className="text-right font-semibold px-3">Followers</th>
                <th className="text-left font-semibold px-3 w-[170px]" title="The median views of the account's recent posts — an estimate, not a promise">Typical views</th>
                <th className="text-left font-semibold px-3 w-[150px]">Languages</th>
                <th className="text-left font-semibold px-3 w-[170px]">Category</th>
                {ALL_FORMATS.map((f) => (
                  <th key={f} className="text-left font-semibold px-2">
                    {f} ₹
                    <div className="flex gap-1.5 mt-0.5 normal-case tracking-normal text-[10px] text-ds-t4">
                      {fieldsFor(f).map((x) => <span key={x.key} className="w-[76px]">{x.short}</span>)}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!data && !error && <tr><td colSpan={9} className="py-12 text-center text-ds-t3">Loading…</td></tr>}
              {data && rows.length === 0 && <tr><td colSpan={9} className="py-12 text-center text-ds-t3">No accounts match.</td></tr>}
              {rows.map((t) => (
                <tr key={keyOf(t)} className={`border-t border-[#132430] ${edits[keyOf(t)] ? "bg-[rgba(233,189,98,.04)]" : ""}`}>
                  <td className="pl-5 pr-1">
                    <input type="checkbox" className="h-4 w-4 accent-[#E9BD62]" checked={ticked.has(keyOf(t))} onChange={() => toggleTick(t)} aria-label={`Tick ${t.name}`} />
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <PlatformDot platform={t.platform} />
                      <span className="font-semibold text-ds-text truncate max-w-[260px]">{t.name}</span>
                    </div>
                    {t.username && <div className="text-[11.5px] text-ds-t3 pl-[18px]">@{t.username}</div>}
                  </td>
                  <td className="px-3 text-right tabular-nums text-ds-t2">{compact(t.followers)}</td>
                  <td className="px-3 py-2"><TypicalViewsCell t={t} /></td>
                  <td className="px-3 py-2 text-[12.5px]">
                    {(t.languages ?? []).length ? <span className="text-ds-t2">{languagesText(t.languages)}</span> : <span className="text-ds-t4">Not tagged</span>}
                  </td>
                  <td className="px-3">
                    <input className={`${INPUT} h-9`} value={categoryOf(t)} maxLength={60} placeholder="e.g. Bollywood news" onChange={(e) => setCategory(t, e.target.value)} aria-label={`Category for ${t.name}`} />
                  </td>
                  {ALL_FORMATS.map((f) => (
                    <td key={f} className="px-2">
                      {t.formats.includes(f) ? (
                        <div className="flex gap-1.5">
                          {fieldsFor(f).map((x) => (
                            <input
                              key={x.key}
                              className={`${INPUT} h-9 w-[76px] px-2 tabular-nums`}
                              inputMode="decimal"
                              value={priceOf(t, f, x.key)}
                              placeholder="—"
                              title={x.label}
                              onChange={(e) => setPrice(t, f, x.key, e.target.value)}
                              aria-label={`${f} ${x.label} for ${t.name}`}
                            />
                          ))}
                        </div>
                      ) : (
                        <span className="text-ds-t4 text-[12px] px-2">n/a</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Above the floating Help button (--ds-help-clear), which would otherwise sit on "Save prices". */}
      {changed > 0 && (
        <div className="fixed bottom-[var(--ds-help-clear,1.25rem)] right-5 z-30 rounded-[14px] border border-ds-line3 bg-ds-card px-4 py-3 flex items-center gap-3 shadow-[0_12px_32px_rgba(0,0,0,.5)]">
          <span className="text-[13px] text-ds-t2">{changed} account{changed === 1 ? "" : "s"} changed</span>
          <button type="button" className="text-[12.5px] text-ds-t3 hover:text-ds-text" onClick={() => setEdits({})}>Discard</button>
          <button type="button" className={BTN_GOLD} disabled={busy} onClick={save}>{busy ? "Saving…" : "Save prices"}</button>
        </div>
      )}
    </div>
  );
}

/** The account's typical views: overall, then per kind of post, with the date it was measured. */
function TypicalViewsCell({ t }: { t: Target }) {
  const s = t.stats ?? null;
  const overall = t.typicalViews ?? s?.medianViews ?? null;
  const formats = t.platform === "youtube" ? (["reel", "post"] as const) : (["reel", "post", "carousel"] as const);
  const per = s
    ? formats
        .map((f) => (s.typicalViews?.[f] ? `${formatLabelFor(t.platform, f)} ${compact(s.typicalViews[f]!.views)}` : null))
        .filter((x): x is string => !!x)
    : [];
  const asOf = s?.fetchedAt ?? t.statsFetchedAt ?? null;
  return (
    <div className="text-[12px] leading-snug">
      <div className="tabular-nums font-semibold text-ds-text">{overall != null ? `~${compact(overall)}` : "—"}</div>
      {per.length > 0 && <div className="text-ds-t3">{per.join(" · ")}</div>}
      {asOf && (
        <div className={s && !s.fresh ? "text-ds-gold" : "text-ds-t4"} title={s && !s.fresh ? "Over 7 days old: brands see “—” until it is measured again" : undefined}>
          as of {fmtInstantDay(asOf)}{s && !s.fresh ? " · brands see —" : ""}
        </div>
      )}
      {t.statsError && <div className="text-ds-t4 truncate max-w-[160px]" title={t.statsError}>Last try: {t.statsError}</div>}
    </div>
  );
}
