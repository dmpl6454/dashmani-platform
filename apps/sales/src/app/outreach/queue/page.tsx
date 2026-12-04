"use client";
import { useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtDate } from "@/lib/format";
import { OUTREACH, partyName, useOutreachSettings, useOutreachSummary, useQueue } from "@/lib/outreach";
import { CLASSIFICATION_LABEL } from "@dashmani/shared/src/outreach/types";
import { Empty, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { OutreachNotices, OutreachTabs, RefreshFailed } from "@/components/outreach/ui";
import { MessageCard } from "@/components/outreach/message-card";

// The queue: every message that needs a person — drafts waiting for approval, approved messages
// waiting to go out (or to be sent by hand), and the ones that failed.

const TABS: Array<[string, string, string]> = [
  ["draft", "To approve", "Nothing is waiting for approval."],
  ["approved", "Approved", "Nothing is waiting to go out."],
  ["failed", "Failed", "Nothing has failed."],
  ["sent", "Sent", "Nothing has been sent yet."],
];

export default function OutreachQueuePage() {
  const [tab, setTab] = useState("draft");
  const { data, error, isLoading, mutate } = useQueue(tab);
  const { data: cfg, error: cfgError, mutate: retryCfg } = useOutreachSettings();
  const { data: summary, mutate: mutateSummary } = useOutreachSummary();
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const caps = cfg?.capabilities;
  const refresh = () => { mutate(); mutateSummary(); };
  // Only a draft with no error and no warning can go through in bulk: a warning needs a person to read it.
  const clean = (data ?? []).filter((m) => m.status === "draft" && !m.lint.errors.length && !m.lint.warnings.length).map((m) => m.id);
  const counts: Record<string, number | undefined> = { draft: summary?.drafts, approved: summary ? summary.queuedEmails + summary.queuedDms : undefined, failed: summary?.failed };

  async function approvePicked() {
    setBusy(true);
    setNote(null);
    try {
      const r = await apiFetch<{ approved: string[]; skipped: Array<{ id: string; reason: string }> }>(`${OUTREACH}/messages/approve`, { method: "POST", body: JSON.stringify({ items: (data ?? []).filter((m) => picked.includes(m.id)).map((m) => ({ id: m.id, seen: m.updatedAt })) }) });
      setNote({ text: `${r.data.approved.length} approved${r.data.skipped.length ? `, ${r.data.skipped.length} left for a closer look` : ""}.`, bad: false });
      setPicked([]);
      refresh();
    } catch (e) {
      setNote({ text: errorSentence(e), bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead kicker="Nothing is sent without approval" title="Outreach queue" />
      <OutreachTabs />
      <OutreachNotices caps={caps} emailHold={summary?.emailHold} />
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Queue">
          {TABS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => { setTab(k); setPicked([]); setNote(null); }} className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${tab === k ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>
              {label}{counts[k] ? <span className="ml-1 tabular-nums">· {counts[k]}</span> : null}
            </button>
          ))}
        </div>
        {tab === "draft" && caps?.canApprove && clean.length > 0 && (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(picked.length === clean.length ? [] : clean)}>{picked.length === clean.length ? "Clear" : `Select the ${clean.length} with no warnings`}</button>
            <button type="button" className="btn btn-sm" disabled={busy || !picked.length} onClick={approvePicked}>{busy ? "Approving…" : `Approve ${picked.length || ""} selected`}</button>
          </span>
        )}
      </div>
      {note && <p className={`card p-3 mb-4 text-sm ${note.bad ? "text-danger border-danger" : "text-success"}`} role="status">{note.text}</p>}
      {tab === "draft" && caps && !caps.canApprove && <p className="card p-3 mb-4 text-sm text-ink-3">You can write and edit drafts. An admin approves them for sending.</p>}

      {(error || cfgError) && data && caps ? <RefreshFailed retry={() => { mutate(); retryCfg(); }} /> : null}
      {(error && !data) || (cfgError && !caps) ? <LoadError error={error ?? cfgError} retry={() => { mutate(); retryCfg(); }} /> : isLoading || !caps ? <Loading /> : !data?.length ? (
        <Empty title={TABS.find((t) => t[0] === tab)![2]} body={tab === "draft" ? "Open a lead and write a message to see it here." : undefined} action={tab === "draft" ? <Link href="/outreach" className="btn">Leads</Link> : undefined} />
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {data.map((m) => (
            <MessageCard key={m.id} m={m} caps={caps} onChanged={refresh}
              select={caps.canApprove && clean.includes(m.id) ? { checked: picked.includes(m.id), onChange: (v) => setPicked((p) => (v ? [...p, m.id] : p.filter((x) => x !== m.id))) } : undefined}
              context={
                <p className="text-xs text-ink-3 mb-2 break-words">
                  <Link href={`/outreach/view?id=${m.lead.id}`} className="underline hover:text-white">{m.lead.brand ? partyName(m.lead.brand) : "Lead"}{m.lead.creator ? ` × ${partyName(m.lead.creator)}` : ""}</Link>
                  {m.lead.postedOn ? ` · ${fmtDate(m.lead.postedOn)}` : ""} · {CLASSIFICATION_LABEL[m.lead.classification]}
                </p>
              } />
          ))}
        </div>
      )}
    </>
  );
}
