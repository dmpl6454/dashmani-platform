"use client";
import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { typicalViewsBasisText } from "@dashmani/shared/src/campaign/stats";
import { apiFetch, fetcher } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { errorSentence } from "@/lib/messages";
import { fmtCompact, fmtDate, rupees } from "@/lib/format";
import type { CreatorPagePrice, CreatorPagePrices, PageStatsState, TypicalViews } from "@/lib/types";
import { Banner, Loading, PageHead } from "@/components/ui";
import { PageTags } from "@/components/page-tags";

// Prices: the creator sets their own price for one post per page and format. That price is
// what they are paid. Values are kept as typed text until Save (nothing is reformatted under the
// cursor) and converted to paise only then.
// Per page (2026-12-14): the page's typical views per kind of post (the median of its recent posts —
// brands see them too), a suggested price from those views × our standard rate per 1,000 views
// ("Use" only fills the field; nothing is saved until Save), and the page's languages and category
// suggestion (PageTags). Never our margin or the price brands pay.

const FORMAT_LABEL: Record<string, string> = { reel: "Reel", post: "Post", carousel: "Carousel" };
const PLATFORM: Record<string, string> = { instagram: "Instagram", facebook: "Facebook Page", youtube: "YouTube channel", x: "X account" };
/** YouTube: a "reel" is a Short and a "post" is a video. */
const formatLabel = (platform: string, format: string) =>
  platform === "youtube" ? ({ reel: "Short", post: "Video" } as Record<string, string>)[format] ?? FORMAT_LABEL[format] : FORMAT_LABEL[format];
const toText = (p: number | null) => (p == null ? "" : String(p / 100));
/** Typed rupees → number (commas, ₹ and spaces allowed); null when empty, NaN when not a number. */
const parseRupees = (raw: string): number | null => (raw.trim() === "" ? null : Number(raw.replace(/[,₹\s]/g, "")));
const fmtRupees = (r: number) => `₹${r.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
/** A new price below this share of the old one is asked about before it is saved (₹60 for ₹6,000). */
const SHARP_DROP = 0.1;

/** One fixed sentence per state of a page's typical views (never the reason our team sees). */
const STATS_STATE_TEXT: Record<PageStatsState, string> = {
  ok: "What a post of each kind usually gets on this page — the median views of your recent posts. It's an estimate, not a promise.",
  measuring: "We don't have view numbers for this page yet — they appear after our next check of your recent posts.",
  too_few_posts:
    "Fewer than 3 of your recent posts could be counted, so there's no typical figure yet. We count posts from the last 90 days that are at least 2 days old.",
  no_views:
    "Your recent posts didn't come with view counts we can read (for example photos on an Instagram page added by link), so there's no typical figure yet.",
  failed: "We couldn't read this page's recent posts at our last check. We'll try again by ourselves — make sure the page is still connected on the Pages screen.",
};

/** "median of 14 recent reels" — in YouTube's words on a YouTube channel (Shorts and videos). */
function basisText(t: TypicalViews, format: string, platform: string): string {
  if (platform !== "youtube") return typicalViewsBasisText(t, format);
  const noun = t.basis === "all" ? "uploads" : format === "reel" && t.basis === "format" ? "Shorts" : "videos";
  return `median of ${t.posts} recent ${noun}`;
}

export default function PricesPage() {
  const { creator } = useAuth();
  const { data, error, isLoading, mutate } = useSWR<CreatorPagePrices[]>("/creator/prices", fetcher, { revalidateOnFocus: false });

  if (isLoading && !data) return <Loading label="Loading your prices…" />;
  if (error && !data) {
    return (
      <Banner tone="danger" role="alert" title="We couldn't load your prices." action={<button className="btn btn-sm" onClick={() => mutate()}>Try again</button>}>
        {errorSentence(error)}
      </Banner>
    );
  }
  if (!data) return null;
  const readOnly = creator?.status === "suspended";

  return (
    <div className="flex flex-col gap-6">
      <PageHead kicker="Prices" title="Your price per post">
        Set what you want to be paid for one post on each page, in Indian rupees (₹). A format is listed for brands once your
        price is in and our team has finished pricing it; each one shows whether it is listed. Brands see your page with our service included; you are paid your price after the post is live.
        If a brand adds a song to a reel, the song add-on is paid to you in full on top of your price.
        Changing a price applies to new bookings only — posts already booked keep the price they were booked at.
        <span className="block mt-2">
          <strong className="text-white">Brands see your typical views</strong> — what a post of each kind usually gets on your page, worked
          out from your recent posts. Where we can, we also suggest a price from them; it&apos;s only a suggestion until you save it.
        </span>
      </PageHead>
      {readOnly && <Banner tone="warn" title="Your account is suspended, so prices can't be changed." />}
      {data.length === 0 ? (
        <div className="card p-6 text-sm text-ink-3">
          No pages to price yet. <Link href="/connect" className="underline">Connect your pages</Link> first — pages that are already on the Digital Sukoon network aren&apos;t listed here, since they can&apos;t be booked as creator pages.
        </div>
      ) : (
        data.map((p) => (
          <PageForm
            key={p.assetId}
            page={p}
            readOnly={readOnly}
            onSaved={(next) => mutate(next, { revalidate: false })}
            onRowSaved={(row) => mutate((cur) => cur?.map((r) => (r.assetId === row.assetId ? row : r)), { revalidate: false })}
          />
        ))
      )}
    </div>
  );
}

function PageForm({ page, readOnly, onSaved, onRowSaved }: {
  page: CreatorPagePrices;
  readOnly: boolean;
  onSaved: (next: CreatorPagePrices[]) => void;
  /** One page's row came back (languages and category saved). */
  onRowSaved: (row: CreatorPagePrices) => void;
}) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(page.prices.map((x) => [x.format, toText(x.pricePaise)])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  // Formats whose new price is a sharp drop; saving waits for a second click.
  const [confirmDrop, setConfirmDrop] = useState<string[] | null>(null);

  /** Typing in a field (or using a suggestion) clears the last save's message and the drop warning. */
  const setPriceText = (format: string, text: string) => {
    setDone("");
    setConfirmDrop(null);
    setVals((v) => ({ ...v, [format]: text }));
  };

  const save = async (confirmed = false) => {
    setErr("");
    setDone("");
    const prices: Array<{ assetId: string; format: string; pricePaise: number | null }> = [];
    const drops: string[] = [];
    for (const x of page.prices) {
      const r = parseRupees(vals[x.format] ?? "");
      if (r !== null && (!Number.isFinite(r) || r < 1 || r > 1_000_000)) return setErr(`Check the ${formatLabel(page.platform, x.format)} price — a number of rupees, at least ₹1.`);
      const paise = r === null ? null : Math.round(r * 100);
      if (paise === x.pricePaise) continue;
      prices.push({ assetId: page.assetId, format: x.format, pricePaise: paise });
      if (paise != null && x.pricePaise != null && paise < x.pricePaise * SHARP_DROP) {
        drops.push(`${formatLabel(page.platform, x.format)} from ${fmtRupees(x.pricePaise / 100)} to ${fmtRupees(paise / 100)}`);
      }
    }
    if (prices.length === 0) return setErr("Nothing changed.");
    if (drops.length && !confirmed) return setConfirmDrop(drops);
    setConfirmDrop(null);
    setBusy(true);
    try {
      const r = await apiFetch<CreatorPagePrices[]>("/creator/prices", { method: "PUT", body: JSON.stringify({ prices }) });
      onSaved(r.data);
      const saved = r.data.find((p) => p.assetId === page.assetId);
      setDone(
        saved
          ? `Saved — ${saved.prices.map((p) => `${formatLabel(page.platform, p.format)} ${p.pricePaise == null ? "not offered" : fmtRupees(p.pricePaise / 100)}`).join(" · ")}.`
          : "Saved.",
      );
    } catch (e) {
      setErr(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-extrabold">{page.name}</h2>
        <span className="text-[13px] text-ink-3">{page.username ? `@${page.username} · ` : ""}{PLATFORM[page.platform]}</span>
        {!page.enabled && page.bookableKind !== false && <span className="text-[12px] text-ink-3">· not switched on by our team yet</span>}
      </div>
      {page.bookableKind === false && (
        <p className="text-[13px] text-ink-3">Brands can&apos;t book X posts just yet. Set your price now and it&apos;s ready the day they can.</p>
      )}
      {page.statsState != null && <TypicalViewsNote page={page} />}
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3">
        {page.prices.map((x) => {
          const label = formatLabel(page.platform, x.format);
          const inputId = `price-${page.assetId}-${x.format}`;
          return (
            <div key={x.format} className="field">
              <label htmlFor={inputId} className="field-label">{label} (₹)</label>
              <input
                id={inputId}
                className="input"
                inputMode="decimal"
                value={vals[x.format] ?? ""}
                placeholder="Not offered"
                disabled={readOnly || busy}
                onChange={(e) => setPriceText(x.format, e.target.value)}
              />
              <PriceReadback raw={vals[x.format] ?? ""} label={label} />
              {x.pricePaise != null && (
                x.listed
                  ? <span className="text-[12px] text-success">Listed — brands can book it</span>
                  : page.bookableKind === false ? null
                  : <span className="text-[12px] text-ink-3">{page.enabled ? "Not listed yet — our team is finishing its pricing" : "Not listed — the page isn't switched on yet"}</span>
              )}
              {page.statsState != null && page.stats && <FormatViews tv={page.stats.typicalViews[x.format] ?? null} format={x.format} label={label} platform={page.platform} />}
              <Suggestion price={x} disabled={readOnly || busy} onUse={(paise) => setPriceText(x.format, String(paise / 100))} />
            </div>
          );
        })}
      </div>
      <p className="text-[12px] text-ink-3">Leave a format empty to stop offering it.</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-sm" onClick={() => save()} disabled={readOnly || busy}>{busy ? "Saving…" : "Save prices"}</button>
        <span role="status" className="text-[13px] text-success">{done}</span>
      </div>
      {confirmDrop && (
        <Banner
          tone="warn"
          title="Is that price right?"
          action={
            <>
              <button type="button" className="btn btn-sm" onClick={() => save(true)} disabled={busy}>Yes, save it</button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirmDrop(null)}>Change it</button>
            </>
          }
        >
          {confirmDrop.join("; ")} — that is less than a tenth of your current price. New bookings use it straight away.
        </Banner>
      )}
      {err && <Banner tone="danger" role="alert">{err}</Banner>}
      <PageTags page={page} readOnly={readOnly} onSaved={onRowSaved} />
    </section>
  );
}

/** Where the page's typical views stand, with their date ("as of"). */
function TypicalViewsNote({ page }: { page: CreatorPagePrices }) {
  const s = page.stats;
  const state = page.statsState ?? "measuring";
  return (
    <div className="card-inset px-3 py-2.5 flex flex-col gap-1 text-[13px] leading-relaxed">
      <p>
        <span className="font-bold text-white">Typical views</span>
        {s?.fetchedAt && <span className="text-ink-3"> · as of {fmtDate(s.fetchedAt)}</span>}
      </p>
      <p className="text-ink-3">{STATS_STATE_TEXT[state]}</p>
      {s && !s.fresh && (
        <p className="text-attention">These figures are more than a week old, so brands see “—” until we measure your page again.</p>
      )}
    </div>
  );
}

/** "per reel" / "per post", but "per Short": YouTube Shorts keep their capital, as basisText writes them. */
const perLabel = (label: string) => (label === "Short" ? label : label.toLowerCase());

/** "~48K views per reel — median of 14 recent reels", or a dash when this kind of post has no figure. */
function FormatViews({ tv, format, label, platform }: { tv: TypicalViews | null; format: string; label: string; platform: string }) {
  if (!tv) return <span className="text-[12px] text-ink-3">Typical views per {perLabel(label)}: —</span>;
  return (
    <span className="text-[12px] text-ink-2">
      <b className="tabular-nums">~{fmtCompact(tv.views)}</b> views per {perLabel(label)} <span className="text-ink-3">— {basisText(tv, format, platform)}</span>
    </span>
  );
}

/**
 * "Suggested ₹6,000 · Use": from the page's typical views × our standard rate per 1,000 views. Use
 * fills the field like typing would; nothing is saved until Save. No chip when there is no
 * suggestion (no rate yet, no typical views for this kind of post, or too small to suggest).
 */
function Suggestion({ price, disabled, onUse }: { price: CreatorPagePrice; disabled: boolean; onUse: (paise: number) => void }) {
  const s = price.suggestion;
  if (!s) return null;
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
      <span className="text-white font-bold tabular-nums">Suggested {rupees(s.pricePaise)}</span>
      {s.capped && <span className="text-ink-3">— the most a price can be</span>}
      <button type="button" className="text-indigo-light underline underline-offset-2 hover:text-white disabled:opacity-50 disabled:no-underline" disabled={disabled} onClick={() => onUse(s.pricePaise)}>
        Use
      </button>
      <span className="basis-full text-ink-4">from your typical views × our standard rate</span>
    </span>
  );
}

/** What the typed text means, in rupees, under the field (₹60 vs ₹6,000 is easy to mistype). */
function PriceReadback({ raw, label }: { raw: string; label: string }) {
  const r = parseRupees(raw);
  if (r === null || !Number.isFinite(r) || r < 1) return null;
  return <span className="text-[12px] text-ink-3 tabular-nums">{fmtRupees(r)} per {perLabel(label)}</span>;
}
