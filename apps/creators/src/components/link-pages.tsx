"use client";
import { useState } from "react";
import useSWR from "swr";
import { Check, Copy, ExternalLink, Trash2 } from "lucide-react";
import { apiFetch, fetcher } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtCompact } from "@/lib/format";
import type { CreatorAssetView } from "@/lib/types";
import { Banner, Modal } from "@/components/ui";

/* Pages added by LINK (2026-11-30): Instagram, YouTube and X without Facebook login.
   GET/POST /v1/creator/pages/links, POST …/:id/check, DELETE …/:id. The creator pastes their
   profile link, puts the code we give them in their bio, and presses Check. We read the bio for
   Instagram and YouTube; X is checked by our team. */

type Platform = "instagram" | "youtube" | "x";

const PLATFORMS: Array<{ id: Platform; label: string; placeholder: string; bioWhere: string }> = [
  { id: "instagram", label: "Instagram", placeholder: "instagram.com/yourname or @yourname", bioWhere: "your Instagram bio (Edit profile → Bio)" },
  { id: "youtube", label: "YouTube", placeholder: "youtube.com/@yourchannel or @yourchannel", bioWhere: "your channel description (YouTube Studio → Customisation → Basic info)" },
  { id: "x", label: "X (Twitter)", placeholder: "x.com/yourname or @yourname", bioWhere: "your X bio (Edit profile → Bio)" },
];

const KIND_LABEL: Record<string, string> = { instagram_account: "Instagram", youtube_channel: "YouTube channel", x_account: "X account" };
const PLATFORM_OF_KIND: Record<string, Platform> = { instagram_account: "instagram", youtube_channel: "youtube", x_account: "x" };

export function LinkPages({ readOnly }: { readOnly?: boolean }) {
  const { data, error, mutate } = useSWR<CreatorAssetView[]>("/creator/pages/links", fetcher, { revalidateOnFocus: true });
  const [platform, setPlatform] = useState<Platform>("instagram");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const p = PLATFORMS.find((x) => x.id === platform)!;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !link.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await apiFetch("/creator/pages/links", { method: "POST", body: JSON.stringify({ platform, link: link.trim() }) });
      setLink("");
      await mutate();
    } catch (e2) {
      setErr(errorSentence(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="link-pages-title" className="card p-6 sm:p-8 flex flex-col gap-5">
      <div>
        <h2 id="link-pages-title" className="text-2xl font-extrabold tracking-[-0.03em]">Add Instagram, YouTube or X.</h2>
        <p className="mt-1 text-ink-3 text-sm leading-relaxed max-w-2xl">
          No Facebook needed. Paste your profile link, then put the short code we give you in your bio so we know the page is yours.
          You can remove the code once the page shows <span className="text-success font-semibold">Verified</span>. You post bookings on these pages yourself.
        </p>
      </div>

      {!readOnly && (
        <form onSubmit={add} className="flex flex-col gap-3" noValidate>
          <div role="radiogroup" aria-label="Platform" className="flex flex-wrap gap-2">
            {PLATFORMS.map((x) => (
              <button
                key={x.id}
                type="button"
                role="radio"
                aria-checked={platform === x.id}
                onClick={() => { setPlatform(x.id); setErr(""); }}
                className={`btn btn-sm ${platform === x.id ? "" : "btn-ghost"}`}
              >
                {x.label}
              </button>
            ))}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <label htmlFor="link-input" className="sr-only">{p.label} profile link</label>
            <input
              id="link-input"
              className="input flex-1 min-w-0"
              placeholder={p.placeholder}
              value={link}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => { setLink(e.target.value); if (err) setErr(""); }}
              aria-invalid={!!err}
              aria-describedby={err ? "link-err" : undefined}
            />
            <button type="submit" className="btn" disabled={busy || !link.trim()}>
              {busy ? <><span className="spinner" aria-hidden /> Looking it up…</> : `Add ${p.label}`}
            </button>
          </div>
          {platform === "instagram" && <p className="text-xs text-ink-4">Instagram must be a professional (Creator or Business) account — switching is free in Instagram&apos;s settings.</p>}
          {platform === "x" && <p className="text-xs text-ink-4">Our team checks X profiles by hand, usually within a working day. Brands can&apos;t book X posts just yet — add it now and it&apos;s ready when they can.</p>}
          {err && <p id="link-err" role="alert" className="text-sm text-danger">{err}</p>}
        </form>
      )}

      {error && !data ? (
        <Banner tone="danger" role="alert" title="We couldn't load these pages." action={<button className="btn btn-sm" onClick={() => mutate()}>Try again</button>}>
          {errorSentence(error)}
        </Banner>
      ) : data && data.length > 0 ? (
        <ul className="grid gap-3 lg:grid-cols-2">
          {data.map((a) => <LinkPageCard key={a.id} a={a} readOnly={readOnly} onChanged={() => mutate()} />)}
        </ul>
      ) : null}
    </section>
  );
}

function LinkPageCard({ a, readOnly, onChanged }: { a: CreatorAssetView; readOnly?: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState<"check" | "remove" | null>(null);
  const [msg, setMsg] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const where = PLATFORMS.find((x) => x.id === PLATFORM_OF_KIND[a.kind])?.bioWhere ?? "your bio";

  async function check() {
    setBusy("check");
    setMsg("");
    try {
      const r = await apiFetch<CreatorAssetView>(`/creator/pages/links/${a.id}/check`, { method: "POST" });
      if (r.data.linkStatus !== "verified" && r.data.verifyError) setMsg(r.data.verifyError);
      onChanged();
    } catch (e) {
      setMsg(errorSentence(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("remove");
    try {
      await apiFetch(`/creator/pages/links/${a.id}`, { method: "DELETE" });
      setConfirmRemove(false);
      onChanged();
    } catch (e) {
      setMsg(errorSentence(e));
      setBusy(null);
    }
  }

  const status =
    a.networkDuplicate ? { text: "Already on the Digital Sukoon network", tone: "text-indigo-light" }
    : a.linkStatus === "verified" ? { text: "Verified", tone: "text-success" }
    : a.linkStatus === "staff_check" ? { text: "Waiting for our team to check", tone: "text-attention" }
    : { text: "Waiting for the code in your bio", tone: "text-attention" };

  return (
    <li className="border-2 border-border p-4 sm:p-5 flex flex-col gap-2 min-w-0">
      <p className="text-[11px] uppercase tracking-[0.1em] text-ink-4">{KIND_LABEL[a.kind] ?? a.kind}</p>
      <h3 className="font-extrabold text-[17px] leading-tight break-words">{a.name}</h3>
      {a.username && a.kind !== "x_account" && <p className="text-sm text-ink-3 break-all">@{a.username}</p>}
      {a.followerCount != null && <p className="text-sm text-ink-2"><span className="font-bold text-white">{fmtCompact(a.followerCount)}</span> {a.kind === "youtube_channel" ? "subscribers" : "followers"}</p>}
      <p className={`text-sm font-bold ${status.tone}`}>{status.text}</p>

      {a.networkDuplicate && <p className="text-xs text-ink-3">This page is already part of our own network, so it can&apos;t also be booked as a creator page.</p>}

      {!a.networkDuplicate && a.linkStatus !== "verified" && a.verifyCode && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-ink-3">Put this code anywhere in {where}, save, then press {a.kind === "x_account" ? "“I've added it”" : "Check"}:</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="px-3 py-1.5 bg-muted border-2 border-border font-extrabold text-white tracking-[0.08em]">{a.verifyCode}</code>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => { void navigator.clipboard?.writeText(a.verifyCode!).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }); }}
            >
              {copied ? <><Check size={14} aria-hidden /> Copied</> : <><Copy size={14} aria-hidden /> Copy</>}
            </button>
            {!readOnly && (
              <button type="button" className="btn btn-sm" onClick={check} disabled={busy !== null}>
                {busy === "check" ? <><span className="spinner" aria-hidden /> Checking…</> : a.kind === "x_account" ? "I've added it" : "Check"}
              </button>
            )}
          </div>
        </div>
      )}
      {(msg || (a.linkStatus !== "verified" && a.verifyError)) && (
        <p role="status" className="text-xs text-ink-3 leading-relaxed">{msg || a.verifyError}</p>
      )}
      {a.linkStatus === "verified" && !a.networkDuplicate && (
        <p className="text-xs text-ink-3">You can take the code out of your bio now. Set this page&apos;s price on the Prices page.</p>
      )}

      <div className="flex flex-wrap items-center gap-4 mt-1">
        {a.profileUrl && (
          <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-indigo-light hover:text-white">
            Open profile <ExternalLink size={13} aria-hidden />
          </a>
        )}
        {!readOnly && (
          <button type="button" className="inline-flex items-center gap-1 text-sm text-ink-3 hover:text-white" onClick={() => setConfirmRemove(true)}>
            <Trash2 size={13} aria-hidden /> Remove
          </button>
        )}
      </div>

      {confirmRemove && (
        <Modal title={`Remove ${a.name}?`} onClose={() => setConfirmRemove(false)}>
          <p className="text-sm text-ink-3">Brands can no longer book it. Posts you already accepted on it stay yours to post. You can add it again later (with a new code).</p>
          <div className="mt-4 flex gap-2">
            <button type="button" className="btn" onClick={remove} disabled={busy === "remove"}>{busy === "remove" ? "Removing…" : "Remove page"}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirmRemove(false)}>Cancel</button>
          </div>
        </Modal>
      )}
    </li>
  );
}
