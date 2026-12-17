"use client";
import { Fragment, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { mutate as mutateKey } from "swr";
import { AtSign, ChevronLeft, ExternalLink, Facebook, HandCoins, Instagram, Youtube } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useCreatorDetail, useCreatorPricing, type AdminAssetView, type AdminCreatorDetail } from "@/lib/hooks/use-creators";
import { formatLabelFor } from "@dashmani/shared/src/validators/campaign";
import { ratioPct, typicalViewsBasisText, type TypicalViews } from "@dashmani/shared/src/campaign/stats";
import { languagesText } from "@dashmani/shared/src/campaign/languages";
import {
  BUSINESS_DISCOVERY_NOTE, errorText, fmtInstantDay, saveTargetTags, type AdminAssetMarketplace, type TargetTagsResult,
} from "@/lib/marketplace";
import { LanguageChips } from "@/components/marketplace-ui";
import { BTN_GHOST, BTN_GOLD, BTN_RED, CARD, INPUT, ErrorBar, PageHead, Pill, compact, fmtWhen } from "../../campaigns/_ds";
import { ConnectionPill, CreatorStatusPill } from "../_status";
import { CreatorPricing } from "../_pricing";

/** A creator page as the staff API sends it, with the marketplace figures (all optional). */
type AssetView = AdminAssetView & AdminAssetMarketplace;

type Action = "approve" | "reject" | "suspend" | "reinstate";

const ACTIONS: Record<Action, { label: string; title: string; text: string; noteRequired: boolean; noteLabel: string; danger: boolean }> = {
  approve: {
    label: "Approve",
    title: "Approve this creator?",
    text: "They are emailed that they are approved. Their pages stay switched off until you turn each one on below.",
    noteRequired: false,
    noteLabel: "Note to the creator (optional)",
    danger: false,
  },
  reject: {
    label: "Reject",
    title: "Reject this application?",
    text: "They are emailed your note and can fix it and submit again.",
    noteRequired: true,
    noteLabel: "Why (sent to the creator)",
    danger: true,
  },
  suspend: {
    label: "Suspend",
    title: "Suspend this creator?",
    text: "Every one of their pages is switched off at once. They can still sign in but change nothing. They are emailed your note.",
    noteRequired: true,
    noteLabel: "Why (sent to the creator)",
    danger: true,
  },
  reinstate: {
    label: "Reinstate",
    title: "Reinstate this creator?",
    text: "Their account becomes approved again. Their pages stay off until you turn each one back on.",
    noteRequired: false,
    noteLabel: "Note to the creator (optional)",
    danger: false,
  },
};

const DONE: Record<Action, string> = { approve: "Approved", reject: "Rejected", suspend: "Suspended", reinstate: "Reinstated" };

const ACTIONS_FOR: Record<string, Action[]> = {
  in_review: ["approve", "reject"],
  // Setting up (never submitted): staff may approve a creator they already know.
  draft: ["approve"],
  approved: ["suspend"],
  suspended: ["reinstate"],
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 py-2 border-b border-[#132430] last:border-0 text-[13px]">
      <div className="w-[150px] shrink-0 text-ds-t3">{label}</div>
      <div className="min-w-0 flex-1 text-ds-text break-words">{children}</div>
    </div>
  );
}

/** Days until an ISO date, as a short honest phrase. */
function expiry(iso: string | null) {
  if (!iso) return "—";
  const days = Math.round((new Date(iso).getTime() - Date.now()) / 86_400_000);
  const when = fmtWhen(iso);
  if (days < 0) return <span className="text-[#FB7185]">Expired {when}</span>;
  if (days <= 7) return <span className="text-ds-gold">{when} (in {days} day{days === 1 ? "" : "s"})</span>;
  return <>{when} (in {days} days)</>;
}

function ConfirmDialog({
  action, busy, error, onCancel, onConfirm,
}: { action: Action; busy: boolean; error: string; onCancel: () => void; onConfirm: (note: string) => void }) {
  const a = ACTIONS[action];
  const [note, setNote] = useState("");
  const tooShort = a.noteRequired && note.trim().length < 3;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="creator-confirm-title" className={`${CARD} w-full max-w-[480px] p-5`}>
        <h2 id="creator-confirm-title" className="text-[16px] font-semibold text-ds-text">{a.title}</h2>
        <p className="mt-1.5 text-[13px] text-ds-t2">{a.text}</p>
        <label className="block mt-4">
          <span className="block text-[12px] text-ds-t3 mb-1.5">{a.noteLabel}</span>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
            rows={4}
            autoFocus
            aria-invalid={a.noteRequired && note.length > 0 && tooShort}
            className={`${INPUT} h-auto py-2 resize-y`}
          />
          {a.noteRequired && <span className="block mt-1 text-[11.5px] text-ds-t4">Required — at least 3 characters.</span>}
        </label>
        {error && <div className="mt-3"><ErrorBar message={error} /></div>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={BTN_GHOST} onClick={onCancel} disabled={busy}>Cancel</button>
          <button
            type="button"
            className={a.danger ? BTN_RED : BTN_GOLD}
            disabled={busy || tooShort}
            onClick={() => onConfirm(note.trim())}
          >
            {busy ? "Working…" : a.label}
          </button>
        </div>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<string, string> = {
  facebook_page: "Facebook Page",
  instagram_account: "Instagram",
  youtube_channel: "YouTube",
  x_account: "X",
};

function AssetRow({
  a, creatorId, staffCategory, onChanged, onTagsSaved,
}: {
  a: AssetView;
  creatorId: string;
  /** The category on the page's rate cards (from the Prices data, so it follows a margin save). */
  staffCategory: string | null;
  onChanged: (next: AdminAssetView) => void;
  onTagsSaved: (assetId: string, result: TargetTagsResult, categoryChanged: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const toggle = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await apiFetch<{ data: AdminAssetView }>(`/admin/creators/${creatorId}/assets/${a.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: !a.enabled }),
      });
      onChanged(r.data);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };
  const isIg = a.kind === "instagram_account";
  const kindLabel = KIND_LABEL[a.kind] ?? a.kind;
  const isLink = a.source === "link";
  const setVerified = async (verified: boolean) => {
    setBusy(true);
    setErr("");
    try {
      const r = await apiFetch<{ data: { assets: AdminAssetView[] } }>(`/admin/creators/${creatorId}/assets/${a.id}/verified`, {
        method: "PUT",
        body: JSON.stringify({ verified }),
      });
      const next = r.data.assets.find((x) => x.id === a.id);
      if (next) onChanged(next);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Fragment>
    <tr className="align-top">
      <td className="px-5 py-3">
        <div className="flex items-center gap-3 min-w-0">
          {a.pictureUrl ? (
            <img src={a.pictureUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-9 w-9 rounded-full object-cover bg-ds-inset shrink-0" />
          ) : (
            <span className="h-9 w-9 rounded-full bg-ds-inset grid place-items-center text-ds-t3 shrink-0">
              {isIg ? <Instagram className="h-4 w-4" /> : a.kind === "youtube_channel" ? <Youtube className="h-4 w-4" /> : a.kind === "x_account" ? <AtSign className="h-4 w-4" /> : <Facebook className="h-4 w-4" />}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-semibold text-ds-text truncate max-w-[220px]" title={a.name}>{a.name}</span>
              {a.profileUrl && (
                <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="text-ds-t3 hover:text-ds-text shrink-0" aria-label={`Open ${a.name} (${kindLabel})`}>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
            <div className="text-[11.5px] text-ds-t3 truncate">{a.username ? `@${a.username} · ` : ""}{kindLabel}{isLink ? " · added by link" : ""}</div>
          </div>
        </div>
      </td>
      <td className="px-3 py-3 text-right tabular-nums text-ds-text">{compact(a.followerCount)}</td>
      <td className="px-3 py-3 text-right tabular-nums text-ds-t2">{compact(a.views28d)}</td>
      <td className="px-3 py-3">
        {isLink ? (
          <div className="flex flex-col gap-1 items-start">
            {a.linkStatus === "verified" ? (
              <Pill label="Verified · creator posts" color="#00D7A0" />
            ) : (
              <>
                <Pill label={a.linkStatus === "staff_check" ? "Check bio by hand" : "Waiting for bio code"} color="#E9BD62" />
                {a.verifyCode && <div className="text-[11.5px] text-ds-t3">Code: <span className="font-mono text-ds-text">{a.verifyCode}</span></div>}
              </>
            )}
            <button type="button" disabled={busy} onClick={() => setVerified(a.linkStatus !== "verified")} className="text-[11.5px] text-ds-gold hover:underline disabled:opacity-50">
              {a.linkStatus === "verified" ? "Undo verification" : "Mark verified"}
            </button>
          </div>
        ) : a.canPublish ? (
          <Pill label="Can publish" color="#00D7A0" />
        ) : (
          <div>
            <Pill label="Can't publish" color="#FB7185" />
            {a.publishProbeError && <div className="mt-1 text-[11.5px] text-ds-t3 max-w-[240px]">{a.publishProbeError}</div>}
          </div>
        )}
      </td>
      <td className="px-3 py-3">
        <div className="flex flex-col gap-1 items-start">
          {a.networkDuplicate && (
            <span title={a.networkDuplicateOfName ? `On our network as “${a.networkDuplicateOfName}”` : "Already on our network"}>
              <Pill label="On our network" color="#238BFF" />
            </span>
          )}
          {a.disconnected && <Pill label="Disconnected" color="#4E5F70" />}
          {!a.networkDuplicate && !a.disconnected && <span className="text-ds-t4">—</span>}
        </div>
      </td>
      <td className="px-5 py-3">
        <button
          type="button"
          role="switch"
          aria-checked={a.enabled}
          aria-label={`${a.enabled ? "Turn off" : "Turn on"} ${a.name}`}
          disabled={busy}
          onClick={toggle}
          className={`relative inline-flex h-6 w-11 rounded-full transition-colors disabled:opacity-50 ${a.enabled ? "bg-ds-teal" : "bg-ds-line2"}`}
        >
          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-transform ${a.enabled ? "translate-x-[22px]" : "translate-x-0.5"}`} />
        </button>
        {a.enabled && (
          <a href={`#price-${a.id}`} className="block mt-1.5 text-[11.5px] text-ds-gold hover:underline">Set margin ↑</a>
        )}
        {err && <div role="alert" className="mt-1.5 text-[11.5px] text-[#FB7185] max-w-[220px]">{err}</div>}
      </td>
    </tr>
    <tr className="border-b border-[#132430] last:border-0">
      <td colSpan={6} className="px-5 pb-4 pt-0">
        <PageNumbers a={a} staffCategory={staffCategory} onTagsSaved={onTagsSaved} />
      </td>
    </tr>
    </Fragment>
  );
}

/** "median of 14 recent reels" — in YouTube's words on a YouTube channel (Shorts and videos), as the creator's Prices page says it. */
function basisText(t: TypicalViews, format: string, platform: string): string {
  if (platform !== "youtube") return typicalViewsBasisText(t, format);
  const noun = t.basis === "all" ? "uploads" : format === "reel" && t.basis === "format" ? "Shorts" : "videos";
  return `median of ${t.posts} recent ${noun}`;
}

/** 16.53 → "17", 4.27 → "4.3": an estimate needs no hundredths. */
const pctText = (n: number) => String(n >= 10 ? Math.round(n) : n >= 1 ? Math.round(n * 10) / 10 : n);

/** Typical views per kind of post, engagement, vetting hints and the page's languages (the category is shown; Prices edits it). Staff only. */
function PageNumbers({
  a, staffCategory, onTagsSaved,
}: { a: AssetView; staffCategory: string | null; onTagsSaved: (assetId: string, result: TargetTagsResult, categoryChanged: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const [langs, setLangs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const platform = a.kind === "youtube_channel" ? "youtube" : a.kind === "facebook_page" ? "facebook" : a.kind === "instagram_account" ? "instagram" : "x";
  const formats = platform === "youtube" ? (["reel", "post"] as const) : (["reel", "post", "carousel"] as const);
  const stats = a.stats ?? null;
  const languages = a.languages ?? [];
  const note = a.statsNote ?? (stats?.source === "business_discovery" ? BUSINESS_DISCOVERY_NOTE : null);
  const reach = stats ? ratioPct(stats.medianViews, a.followerCount) : null;
  const hintText = a.hintText ?? [];

  const startEdit = () => {
    setLangs(languages);
    setErr("");
    setEditing(true);
  };

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      // Languages only: the category brands see has one editor, the Prices card (it is saved with
      // the page's rate cards); a second one here could write back an old value.
      const r = await saveTargetTags({ targetType: "creator_asset", targetId: a.id, languages: langs });
      onTagsSaved(a.id, r, false);
      setEditing(false);
    } catch (e) {
      setErr(errorText(e, "That didn't save."));
    } finally {
      setBusy(false);
    }
  };

  if (platform === "x") {
    return <div className="text-[12px] text-ds-t4">X pages aren&apos;t bookable, so we don&apos;t measure their posts.</div>;
  }

  return (
    // Sticky + capped at the screen: on a phone the pages table scrolls sideways, and this block
    // stays readable in view instead of running 820px wide.
    <div className="rounded-[10px] bg-ds-inset px-4 py-3 grid gap-2 text-[12.5px] sticky left-5 max-w-[min(100%,calc(100vw_-_80px))]">
      <div className="grid gap-1">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span className="text-ds-t3">Typical views</span>
          {formats.map((f) => {
            const t = stats?.typicalViews?.[f] ?? null;
            return (
              <span key={f} className="text-ds-text">
                {formatLabelFor(platform, f)}{" "}
                {t ? (
                  <>
                    <span className="font-semibold tabular-nums">~{compact(t.views)}</span>
                    <span className="text-ds-t3"> ({basisText(t, f, platform)})</span>
                  </>
                ) : (
                  <span className="text-ds-t4">—</span>
                )}
              </span>
            );
          })}
        </div>
        {stats ? (
          <div className="text-ds-t3">
            Engagement ~{compact(stats.medianEngagements)} likes and comments per post (median)
            {reach != null ? ` · a typical post reaches ${pctText(reach)}% of followers` : ""}
            {` · ${stats.postsSampled} recent post${stats.postsSampled === 1 ? "" : "s"} looked at`}
            {` · as of ${fmtInstantDay(stats.fetchedAt)}`}
            {!stats.fresh && <span className="text-ds-gold"> · older than 7 days, so brands see “—” until it is measured again</span>}
          </div>
        ) : (
          <div className="text-ds-t4">Not measured yet. Figures are estimates from the page&apos;s recent posts, refreshed about once a day.</div>
        )}
        {note && <div className="text-[11.5px] text-ds-t4">{note}</div>}
        {a.statsError && (
          <div className="text-[11.5px] text-ds-t4">
            Last try{a.statsAttemptedAt ? ` (${fmtWhen(a.statsAttemptedAt)})` : ""} didn&apos;t work: {a.statsError}
            {stats ? " — the figures above are from the last good read." : ""}
          </div>
        )}
      </div>

      {hintText.length > 0 && (
        <ul className="grid gap-1" aria-label="Check before listing">
          {hintText.map((h) => (
            <li key={h} className="px-2.5 py-1.5 rounded-[8px] bg-[rgba(233,189,98,.08)] border border-[rgba(233,189,98,.3)] text-ds-gold">{h}</li>
          ))}
        </ul>
      )}

      {!editing ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span><span className="text-ds-t3">Languages</span> <span className="text-ds-text">{languages.length ? languagesText(languages) : <span className="text-ds-t4">not set</span>}</span></span>
          <span><span className="text-ds-t3">Category brands see</span> <span className="text-ds-text">{staffCategory ?? <span className="text-ds-t4">not set</span>}</span></span>
          {a.profileCategory && <span><span className="text-ds-t3">Creator suggests</span> <span className="text-ds-text">{a.profileCategory}</span></span>}
          {!a.disconnected && (
            <button type="button" onClick={startEdit} className="text-[12px] text-ds-gold hover:underline">Edit languages</button>
          )}
        </div>
      ) : (
        <div className="grid gap-2.5 pt-1">
          <div>
            <div className="text-[12px] text-ds-t3 mb-1.5">Languages the page posts in (up to 4) — brands can filter by them</div>
            <LanguageChips value={langs} onChange={setLangs} disabled={busy} idPrefix={`lang-${a.id}`} />
          </div>
          <p className="text-[11.5px] text-ds-t4">The category brands see is set in Prices above{a.profileCategory ? ` (the creator suggests “${a.profileCategory}”)` : ""}.</p>
          {err && <ErrorBar message={err} onClose={() => setErr("")} />}
          <div className="flex gap-2">
            <button type="button" className={BTN_GOLD} disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function CreatorDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, mutate } = useCreatorDetail(id);
  // Same SWR key as the Prices card: the category brands see lives on the rate cards it saves.
  const { data: pricing } = useCreatorPricing(id);
  usePageTitle(data?.creator.name ?? "Creator");
  /** Bumped after a category save here, so the Prices card re-reads its (now changed) category. */
  const [pricingEpoch, setPricingEpoch] = useState(0);
  const [pending, setPending] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogErr, setDialogErr] = useState("");
  const [info, setInfo] = useState("");
  /** The action worked but its email didn't go out: show the note in the warning tone. */
  const [infoWarn, setInfoWarn] = useState(false);

  if (error && !data) return <div className="pt-8"><ErrorBar message={error.message || "Couldn't load this creator."} /></div>;
  if (!data) return <div className="pt-8 text-ds-t3 text-[13px]">Loading…</div>;

  const { creator: c, connection: conn, assets } = data;
  const actions = ACTIONS_FOR[c.status] ?? [];
  const live = assets.filter((a) => !a.disconnected);
  const publishable = live.filter((a) => (a.source === "link" ? a.linkStatus === "verified" : a.canPublish) && !a.networkDuplicate).length;

  const run = async (action: Action, note: string) => {
    setBusy(true);
    setDialogErr("");
    try {
      const r = await apiFetch<{ data: AdminCreatorDetail }>(`/admin/creators/${c.id}/${action}`, {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      });
      const { emailSent, ...detail } = r.data;
      await mutate(detail, { revalidate: false });
      setPending(null);
      // An older API sends no flag: keep the old sentence rather than claim a failure.
      setInfoWarn(emailSent === false);
      setInfo(
        emailSent === false
          ? `${DONE[action]} — but the email to the creator could not be sent, so tell them another way.`
          : `${DONE[action]} — the creator has been emailed.`,
      );
    } catch (e) {
      setDialogErr(e instanceof Error && e.message ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  const onAssetChanged = (next: AdminAssetView) => {
    mutate((prev) => (prev ? { ...prev, assets: prev.assets.map((a) => (a.id === next.id ? next : a)) } : prev), { revalidate: false });
    // "Listed to clients" in Prices depends on the switch.
    void mutateKey(`/admin/creators/${c.id}/pricing`);
  };

  const onTagsSaved = async (assetId: string, r: TargetTagsResult, categoryChanged: boolean) => {
    const patch: Partial<AdminAssetMarketplace> = { languages: r.languages, profileCategory: r.profileCategory, staffCategory: r.staffCategory };
    mutate((prev) => (prev ? { ...prev, assets: prev.assets.map((a) => (a.id === assetId ? { ...a, ...patch } : a)) } : prev), { revalidate: false });
    if (categoryChanged) {
      // The Prices card keeps what it last loaded in its own form (and would save it back over
      // this category with the next margin): reload its data, then start it afresh.
      await mutateKey(`/admin/creators/${c.id}/pricing`);
      setPricingEpoch((n) => n + 1);
    }
  };
  const staffCategoryOf = (a: AssetView) => {
    const p = pricing?.find((x) => x.assetId === a.id);
    return p ? p.category : a.staffCategory ?? null;
  };

  return (
    <div className="pb-10">
      <Link href="/creators" className="mt-6 inline-flex items-center gap-1 text-[12.5px] text-ds-t3 hover:text-ds-text"><ChevronLeft className="h-4 w-4" />All creators</Link>
      <PageHead
        title={c.name}
        sub={<>{c.email}{c.country ? ` · ${c.country}` : ""} · {live.length} page{live.length === 1 ? "" : "s"} · {publishable} publishable</>}
        right={
          <div className="flex items-center gap-2">
            <Link href={`/creators/payouts?creator=${c.id}`} className={BTN_GHOST}><HandCoins className="h-4 w-4" />Payouts</Link>
            <CreatorStatusPill status={c.status} />
          </div>
        }
      />

      {info && (
        <div
          role={infoWarn ? "alert" : "status"}
          className={`mb-4 px-3.5 py-2.5 rounded-[8px] text-[12.5px] flex justify-between gap-3 ${
            infoWarn
              ? "bg-[rgba(233,189,98,.08)] border border-[rgba(233,189,98,.35)] text-ds-gold"
              : "bg-[rgba(0,215,160,.08)] border border-[rgba(0,215,160,.3)] text-ds-teal"
          }`}
        >
          <span>{info}</span>
          <button type="button" className="hover:text-ds-text" onClick={() => setInfo("")} aria-label="Dismiss">×</button>
        </div>
      )}

      {actions.length > 0 && (
        <section className={`${CARD} p-5 mb-4 flex flex-wrap items-center gap-3`}>
          <div className="flex-1 min-w-[220px] text-[13px] text-ds-t2">
            {c.status === "in_review" && "This creator asked to be reviewed. Check their pages below, then approve or reject."}
            {c.status === "draft" && "Still setting up — they haven't sent their profile for review. You can approve them now; their email lists what they still have to do, and their pages stay off until you switch each one on."}
            {c.status === "approved" && "Approved. Suspend to switch off all their pages at once."}
            {c.status === "suspended" && "Suspended. Reinstating makes them approved again; their pages stay off."}
          </div>
          {actions.map((a) => (
            <button
              key={a}
              type="button"
              className={ACTIONS[a].danger ? BTN_RED : BTN_GOLD}
              onClick={() => { setDialogErr(""); setInfo(""); setPending(a); }}
            >
              {ACTIONS[a].label}
            </button>
          ))}
        </section>
      )}

      <div className="grid gap-4 lg:grid-cols-2 mb-4">
        <section className={`${CARD} p-5`}>
          <h2 className="text-[15px] font-semibold text-ds-text mb-2">Profile</h2>
          <Row label="Email">{c.email} {c.emailVerified ? <span className="text-ds-teal text-[12px]">· verified</span> : <span className="text-ds-gold text-[12px]">· not verified</span>}</Row>
          <Row label="Country">{c.country ?? "—"}</Row>
          <Row label="Phone">{c.phone ?? "—"}</Row>
          <Row label="Paid as">
            {c.taxDetails
              ? c.taxDetails.route === "gst"
                ? <>GST registered · GSTIN {c.taxDetails.gstin} · {c.taxDetails.legalName} <span className="text-ds-t3 text-[12px]">(pay price + GST against their invoice)</span></>
                : <>Not GST registered · PAN {c.taxDetails.pan} · {c.taxDetails.legalName} <span className="text-ds-t3 text-[12px]">(deduct TDS)</span></>
              : <span className="text-ds-gold">No GSTIN or PAN yet — needed before the first payout</span>}
          </Row>
          <Row label="Terms">{c.termsAccepted ? "Accepted" : "Not accepted"}</Row>
          <Row label="Signed up">{fmtWhen(c.createdAt)}</Row>
          <Row label="Submitted">{fmtWhen(c.submittedAt)}</Row>
          <Row label="Last review">{c.reviewedAt ? <>{fmtWhen(c.reviewedAt)}{c.reviewedByName ? ` by ${c.reviewedByName}` : ""}</> : "—"}</Row>
          {c.reviewNote && <Row label="Review note"><span className="whitespace-pre-wrap">{c.reviewNote}</span></Row>}
          {c.closedAt && <Row label="Closed">{fmtWhen(c.closedAt)}</Row>}
        </section>

        <section className={`${CARD} p-5`}>
          <h2 className="text-[15px] font-semibold text-ds-text mb-2">Facebook connection</h2>
          {!conn ? (
            <p className="text-[13px] text-ds-t3">This creator hasn&apos;t connected Facebook yet.</p>
          ) : (
            <>
              <Row label="Status"><ConnectionPill status={conn.status} /></Row>
              <Row label="Facebook account">{conn.metaUserName ?? "—"}</Row>
              <Row label="Connected">{fmtWhen(conn.connectedAt)}</Row>
              <Row label="Token expires">{expiry(conn.tokenExpiresAt)}</Row>
              <Row label="Data access expires">{expiry(conn.dataAccessExpiresAt)}</Row>
              <Row label="Missing permissions">
                {conn.missingScopes.length === 0 ? <span className="text-ds-teal">None</span> : <span className="text-ds-gold">{conn.missingScopes.join(", ")}</span>}
              </Row>
              <Row label="Page discovery">{conn.discoveryState}</Row>
              {conn.lastError && <Row label="Last error"><span className="text-[#FB7185]">{conn.lastError}</span></Row>}
            </>
          )}
        </section>
      </div>

      <div className="mb-4">
        <CreatorPricing key={pricingEpoch} creatorId={c.id} creatorApproved={c.status === "approved"} />
      </div>

      <section className={`${CARD} overflow-hidden`}>
        <div className="px-5 pt-5 pb-3">
          <h2 className="text-[15px] font-semibold text-ds-text">Pages</h2>
          <p className="mt-1 text-[12.5px] text-ds-t3">
            A page can be turned on only when the creator is approved, it is connected, we can publish to it, and it isn&apos;t already on our network. A page that is on gets a card in Prices (above); once it has a margin it is listed to clients.
          </p>
          <p className="mt-1 text-[12.5px] text-ds-t3">
            Typical views are the median of the page&apos;s recent posts of each kind — an estimate, not a promise. Brands see them next to the price; the hints in amber are for our team only.
          </p>
        </div>
        {assets.length === 0 ? (
          <div className="py-10 text-center text-ds-t3 text-[13px] border-t border-[#132430]">No pages connected.</div>
        ) : (
          <div className="overflow-x-auto border-t border-[#132430]">
            <table className="w-full text-[13px] min-w-[820px]">
              <thead>
                <tr className="text-left text-[11.5px] uppercase tracking-[.06em] text-ds-t3 border-b border-[#132430]">
                  <th className="px-5 py-3 font-semibold">Page</th>
                  <th className="px-3 py-3 font-semibold text-right">Followers</th>
                  <th className="px-3 py-3 font-semibold text-right">Views 28d</th>
                  <th className="px-3 py-3 font-semibold">Publishing</th>
                  <th className="px-3 py-3 font-semibold">Flags</th>
                  <th className="px-5 py-3 font-semibold">On</th>
                </tr>
              </thead>
              <tbody>
                {(assets as AssetView[]).map((a) => (
                  <AssetRow key={a.id} a={a} creatorId={c.id} staffCategory={staffCategoryOf(a)} onChanged={onAssetChanged} onTagsSaved={onTagsSaved} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {pending && (
        <ConfirmDialog
          action={pending}
          busy={busy}
          error={dialogErr}
          onCancel={() => setPending(null)}
          onConfirm={(note) => run(pending, note)}
        />
      )}
    </div>
  );
}
