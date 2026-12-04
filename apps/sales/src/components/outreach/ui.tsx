"use client";
import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { X } from "lucide-react";
import type { JobView, OutreachCapabilities } from "@dashmani/shared/src/outreach/types";
import { useOutreachSummary, type ReaderStatus } from "@/lib/outreach";
import { when } from "@/lib/links";

// Small pieces every Outreach page shares: the section tabs, the honest "what is switched off"
// notices, a pill, a wide dialog and the state of a background read.

export function Pill({ tone, children, title }: { tone: string; children: ReactNode; title?: string }) {
  return <span title={title} className={`inline-block px-2 py-0.5 border text-[11px] uppercase tracking-[0.08em] whitespace-nowrap ${tone}`}>{children}</span>;
}

const TABS: Array<{ href: string; label: string }> = [
  { href: "/outreach", label: "Leads" },
  { href: "/outreach/queue", label: "Queue" },
  { href: "/outreach/parties", label: "Parties" },
  { href: "/outreach/watch", label: "Watchlist" },
  { href: "/outreach/settings", label: "Settings" },
];

export function OutreachTabs() {
  const pathname = usePathname()?.replace(/\/+$/, "") || "/";
  const { data } = useOutreachSummary();
  const waiting = data ? data.drafts + data.failed + data.queuedDms : 0;
  const active = (href: string) => (href === "/outreach" ? pathname === "/outreach" || pathname === "/outreach/view" : pathname === href || pathname.startsWith(`${href}/`));
  return (
    <nav aria-label="Outreach sections" className="flex flex-wrap gap-1 mb-5 border-b-2 border-border pb-2">
      {TABS.map((t) => (
        <Link key={t.href} href={t.href} aria-current={active(t.href) ? "page" : undefined}
          className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${active(t.href) ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>
          {t.label}
          {t.href === "/outreach/queue" && waiting > 0 && <span className="ml-1.5 tabular-nums">· {waiting}</span>}
        </Link>
      ))}
    </nav>
  );
}

/** What is switched off or missing on this server, said once, plainly. Nothing when all is well. */
export function OutreachNotices({ caps, reader, emailHold }: { caps?: OutreachCapabilities; reader?: ReaderStatus; emailHold?: string | null }) {
  if (!caps) return null;
  const notes: string[] = [];
  if (!caps.discoveryEnabled) notes.push("Automatic lookups are switched off on this server: profiles, posts and the watchlist are not read. Everything can still be filled in by hand.");
  else if (!caps.metaConnected) notes.push("No Meta account with an Instagram business account is connected, so profiles and posts can't be read. An admin connects one on Account Growth in the staff portal.");
  else if (reader?.pausedUntil) notes.push(`${reader.pauseReason ?? "Meta asked us to slow down"}. Reading resumes at ${when(reader.pausedUntil).split(", ")[1]}; nothing is lost.`);
  if (emailHold) notes.push(emailHold);
  if (!notes.length) return null;
  return (
    <div className="grid grid-cols-1 gap-2 mb-4">
      {notes.map((n) => <p key={n} className="card p-3 text-sm text-attention">{n}</p>)}
    </div>
  );
}

/** A dialog wide enough for a message editor. Escape and the backdrop close it. */
/**
 * A background refresh failed while the page already has data: say so, keep the page. ⚠️ Replacing
 * it with the load error unmounted the open composer, edit forms and message cards, and lost what a
 * person was typing (review, 2026-12-02).
 */
export function RefreshFailed({ retry }: { retry: () => void }) {
  return (
    <p className="card p-3 mb-4 text-sm text-attention" role="status">
      Couldn&apos;t refresh this page, so what you see may be out of date.
      <button type="button" className="btn btn-ghost btn-sm ml-2" onClick={retry}>Retry</button>
    </p>
  );
}

export function WideModal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); prev?.focus?.(); };
  }, []);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-3 sm:p-4 bg-black/75" onClick={onClose}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="outreach-dialog-title" onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-4xl bg-surface border-2 border-white/30 p-4 sm:p-6 flex flex-col gap-4 outline-none fade-up max-h-[92vh] overflow-y-auto">
        <button type="button" onClick={onClose} aria-label="Close" className="absolute top-3 right-3 p-1.5 text-ink-3 hover:text-white"><X size={16} /></button>
        <h2 id="outreach-dialog-title" className="text-xl sm:text-2xl font-extrabold tracking-[-0.03em] pr-8">{title}</h2>
        {children}
      </div>
    </div>
  );
}

/** The state of a background read: nothing when it has never been asked for. */
/** The state of a background read. `waiting` = why a queued one can't run right now (shown instead of a spinner that would never stop). */
export function JobNote({ job, queued, done, waiting }: { job: JobView | null; queued: string; done?: string; waiting?: string | null }) {
  if (!job) return null;
  if (job.state === "queued" && waiting) return <span className="text-xs text-attention">{waiting}</span>;
  if (job.state === "queued") return <span className="inline-flex items-center gap-1.5 text-xs text-ink-3"><span className="spinner" aria-hidden /> {queued}</span>;
  if (job.state === "failed") return <span className="text-xs text-attention">{job.error ?? "Couldn't be read."}</span>;
  return done ? <span className="text-xs text-ink-4">{done}</span> : null;
}

export const Check = ({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; disabled?: boolean }) => (
  <label className={`flex items-start gap-2 text-sm ${disabled ? "opacity-60" : "cursor-pointer"}`}>
    <input type="checkbox" className="mt-1 shrink-0" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span className="min-w-0">{children}</span>
  </label>
);
