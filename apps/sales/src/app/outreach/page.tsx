"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtDate } from "@/lib/format";
import { ago } from "@/lib/links";
import { CLASSIFICATION_TONE, LEAD_STATUS_TONE, OUTREACH, partyName, useLeads, useOutreachSettings, useOutreachSummary } from "@/lib/outreach";
import { CLASSIFICATIONS, CLASSIFICATION_LABEL, LEAD_SOURCE_LABEL, LEAD_STATUSES, LEAD_STATUS_LABEL, OUTREACH_LIMITS } from "@dashmani/shared/src/outreach/types";
import { adLibrarySearchUrl, isAdLibraryUrl, normalizeIgHandle, parseCampaignUrl } from "@dashmani/shared/src/outreach/handles";
import { classifyCampaign } from "@dashmani/shared/src/outreach/classify";
import { Empty, Field, LoadError, Loading, PageHead, Stat } from "@/components/sales-ui";
import { Check, OutreachNotices, OutreachTabs, Pill } from "@/components/outreach/ui";

// Outreach — leads. A lead is one campaign a brand paid for (or seems to have): this page lists
// them and adds new ones by link. One lead's page is /outreach/view?id=.

const EMPTY = { url: "", brandName: "", brandNameVerified: false, brandHandle: "", creatorHandle: "", postedOn: "", campaignName: "", productName: "", caption: "", notes: "", paidLabelSeen: false, adLibraryUrl: "" };

function AddLead({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [mode, setMode] = useState<"one" | "many">("one");
  const [f, setF] = useState(EMPTY);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<{ created: number; existing: number; invalid: Array<{ line: string; reason: string }> } | null>(null);
  const set = <K extends keyof typeof EMPTY>(k: K, v: (typeof EMPTY)[K]) => setF((x) => ({ ...x, [k]: v }));

  // The same rules the server applies, shown while typing.
  const parsed = useMemo(() => (f.url.trim() ? parseCampaignUrl(f.url) : null), [f.url]);
  const preview = useMemo(
    // Exactly the inputs the server keeps: a handle as it is stored (no "@", lowercased) and only a
    // real Ad Library link (anything else is refused, so it can't make a lead "Confirmed").
    () =>
      classifyCampaign({
        caption: f.caption,
        ownerHandle: normalizeIgHandle(f.creatorHandle) ?? (parsed?.ok ? parsed.ownerHandle : null),
        campaignUrl: parsed?.ok ? parsed.url : null,
        paidLabelSeen: f.paidLabelSeen,
        adLibraryUrl: isAdLibraryUrl(f.adLibraryUrl) ? f.adLibraryUrl.trim() : null,
      }),
    [f.caption, f.creatorHandle, f.paidLabelSeen, f.adLibraryUrl, parsed],
  );
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).length;
  // The link is optional: a lead needs the link, the brand's name or the brand's handle (the server's rule).
  const nothingYet = !f.url.trim() && !f.brandName.trim() && !f.brandHandle.trim();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      if (mode === "many") {
        const r = await apiFetch<{ created: number; existing: number; invalid: Array<{ line: string; reason: string }>; ids: string[] }>(`${OUTREACH}/leads/bulk`, { method: "POST", body: JSON.stringify({ text }) });
        if (r.data.ids.length === 1 && !r.data.invalid.length) return router.push(`/outreach/view?id=${r.data.ids[0]}`);
        setResult(r.data);
        setText("");
      } else {
        const r = await apiFetch<{ id: string; created: boolean }>(`${OUTREACH}/leads`, {
          method: "POST",
          body: JSON.stringify({ ...f, url: f.url || null, brandName: f.brandName || null, brandHandle: f.brandHandle || null, creatorHandle: f.creatorHandle || null, postedOn: f.postedOn || null, campaignName: f.campaignName || null, productName: f.productName || null, caption: f.caption || null, notes: f.notes || null, adLibraryUrl: f.adLibraryUrl || null }),
        });
        return router.push(`/outreach/view?id=${r.data.id}${r.data.created ? "" : "&existing=1"}`);
      }
    } catch (e2) {
      setErr(errorSentence(e2));
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="card p-4 mb-6 grid grid-cols-1 gap-4">
      <div className="flex gap-1" role="tablist" aria-label="How to add">
        {([["one", "One campaign"], ["many", "Several links"]] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${mode === k ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>{label}</button>
        ))}
      </div>
      {mode === "many" ? (
        <>
          <Field label={`Campaign links — one per line (at most ${OUTREACH_LIMITS.bulkLeads})`} hint="Put the handle of the account that posted it after the link, e.g. “https://www.instagram.com/reel/… @creator”, so the post can be read.">
            <textarea className="input w-full font-mono text-[13px]" rows={7} value={text} onChange={(e) => setText(e.target.value)} placeholder="https://www.instagram.com/reel/…  @creator" autoFocus />
          </Field>
          {result && (
            <div className="text-sm">
              <p>{result.created} added, {result.existing} already leads{result.invalid.length ? `, ${result.invalid.length} not added:` : "."}</p>
              {result.invalid.map((x) => <p key={x.line} className="text-attention break-all">{x.line} — {x.reason}</p>)}
            </div>
          )}
        </>
      ) : (
        <>
          <Field label="Campaign link (optional)" hint={parsed && !parsed.ok ? <span className="text-danger">{parsed.reason}</span> : "The Instagram post or reel, a YouTube video, or a press page about the campaign. No link? Leave this empty and give the brand's name or handle below."}>
            <input className="input w-full" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="https://www.instagram.com/reel/…" autoFocus />
          </Field>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="Brand's name" hint="As you would say it: “Drools”, not “Drools India 🐾”."><input className="input w-full" value={f.brandName} maxLength={160} onChange={(e) => set("brandName", e.target.value)} placeholder="Drools" /></Field>
            <Field label="Brand's Instagram handle"><input className="input w-full" value={f.brandHandle} onChange={(e) => set("brandHandle", e.target.value)} placeholder="@droolsindia" /></Field>
            <Field label="Posted by (creator's handle)" hint={parsed?.ownerHandle && !f.creatorHandle ? `From the link: @${parsed.ownerHandle}` : "Needed to read the post's caption and date from Meta."}><input className="input w-full" value={f.creatorHandle} onChange={(e) => set("creatorHandle", e.target.value)} placeholder="@creator" /></Field>
            <Field label="Campaign date" hint="Leave empty to read it from the post."><input type="date" className="input w-full" value={f.postedOn} onChange={(e) => set("postedOn", e.target.value)} /></Field>
            <Field label="Campaign name (optional)"><input className="input w-full" value={f.campaignName} maxLength={160} onChange={(e) => set("campaignName", e.target.value)} /></Field>
            <Field label="Product (optional)"><input className="input w-full" value={f.productName} maxLength={160} onChange={(e) => set("productName", e.target.value)} /></Field>
          </div>
          {f.brandName.trim() && <Check checked={f.brandNameVerified} onChange={(v) => set("brandNameVerified", v)}>I've checked “{f.brandName.trim()}” is the brand's real name <span className="text-ink-4">— messages use a name only once it is verified</span></Check>}
          <Field label="Caption (optional)" hint="Paste it if you have it; otherwise it is read from the post.">
            <textarea className="input w-full" rows={3} value={f.caption} maxLength={OUTREACH_LIMITS.captionMax} onChange={(e) => set("caption", e.target.value)} />
          </Field>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            <Check checked={f.paidLabelSeen} onChange={(v) => set("paidLabelSeen", v)}>I saw Instagram's “Paid partnership” label on this post</Check>
            <Field label="Ad Library link (optional)" hint={<a className="underline hover:text-white" href={adLibrarySearchUrl(f.brandName || f.brandHandle || "")} target="_blank" rel="noopener noreferrer">Search Meta's Ad Library for this brand ↗</a>}>
              <input className="input w-full" value={f.adLibraryUrl} onChange={(e) => set("adLibraryUrl", e.target.value)} placeholder="https://www.facebook.com/ads/library/?id=…" />
            </Field>
          </div>
          <p className="text-sm">
            <span className="text-ink-3">It will be filed as </span><Pill tone={CLASSIFICATION_TONE[preview.classification]}>{CLASSIFICATION_LABEL[preview.classification]}</Pill>
            <span className="text-ink-3"> {preview.evidence.length ? `— ${preview.evidence.map((x) => x.detail ?? x.label).slice(0, 4).join(", ")}` : "until the post is read or you add evidence."}</span>
          </p>
        </>
      )}
      {err && <p className="text-sm text-danger" role="alert">{err}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="btn" disabled={busy || (mode === "many" ? !lines || lines > OUTREACH_LIMITS.bulkLeads : nothingYet || Boolean(parsed && !parsed.ok))} aria-live="polite">
          {busy ? "Adding…" : mode === "many" ? `Add ${lines || ""} link${lines === 1 ? "" : "s"}` : "Add lead"}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Close</button>
        {mode === "one" && nothingYet && <span className="text-sm text-ink-3">Add the campaign's link, or the brand's name or handle.</span>}
      </div>
    </form>
  );
}

const STATUS_TABS: Array<[string, string]> = [["open", "Open"], ...LEAD_STATUSES.map((s) => [s, LEAD_STATUS_LABEL[s]] as [string, string]), ["", "All"]];

export default function OutreachPage() {
  const [adding, setAdding] = useState(false);
  const [status, setStatus] = useState("open");
  const [classification, setClassification] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => { setQ(typed.trim()); setPage(1); }, typed ? 300 : 0);
    return () => clearTimeout(t);
  }, [typed]);
  const { data, error, isLoading, mutate } = useLeads({ status, classification, q, page });
  const { data: summary } = useOutreachSummary();
  const { data: cfg } = useOutreachSettings();
  const canManage = cfg?.capabilities.canManage ?? false;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <>
      <PageHead kicker="Brands running paid campaigns" title="Outreach">
        {canManage && !adding && <button type="button" className="btn" onClick={() => setAdding(true)}>Add a lead</button>}
      </PageHead>
      <OutreachTabs />
      <OutreachNotices caps={cfg?.capabilities} reader={summary?.reader} emailHold={summary && summary.queuedEmails > 0 ? summary.emailHold : null} />
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 mb-6">
          <Stat label="New leads" value={summary.leads.new} sub="to look at" />
          <Stat label="To approve" value={summary.drafts} sub="drafts waiting" tone={summary.drafts ? "attention" : undefined} />
          <Stat label="Queued" value={summary.queuedEmails + summary.queuedDms} sub={`${summary.queuedEmails} email · ${summary.queuedDms} DM`} />
          <Stat label="Sent this week" value={summary.sentThisWeek} sub={`${summary.sentToday} today · limit ${summary.dailyCap}/day`} />
          <Stat label="Replies this week" value={summary.repliesThisWeek} tone={summary.repliesThisWeek ? "success" : undefined} />
          <Stat label="Opportunities" value={summary.leads.opportunity} sub={`${summary.leads.won} won`} tone={summary.leads.opportunity ? "success" : undefined} />
        </div>
      )}
      {adding && <AddLead onClose={() => { setAdding(false); mutate(); }} />}

      <div className="flex flex-wrap items-end gap-3 mb-3">
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Lead status">
          {STATUS_TABS.map(([k, label]) => (
            <button key={k || "all"} type="button" role="tab" aria-selected={status === k} onClick={() => { setStatus(k); setPage(1); }} className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${status === k ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>
              {label}{summary && k && k !== "open" ? <span className="ml-1 tabular-nums text-[11px] opacity-80">{summary.leads[k as keyof typeof summary.leads]}</span> : null}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2 ml-auto w-full sm:w-auto">
          <select className="input flex-1 sm:flex-none" aria-label="Evidence" value={classification} onChange={(e) => { setClassification(e.target.value); setPage(1); }}>
            <option value="">Any evidence</option>
            {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{CLASSIFICATION_LABEL[c]}</option>)}
          </select>
          <input className="input flex-1 sm:w-56" type="search" placeholder="Search brand, creator, campaign" aria-label="Search leads" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </div>
      </div>

      {error ? <LoadError error={error} retry={() => mutate()} /> : isLoading ? <Loading /> : !data?.rows.length ? (
        <Empty
          title={q || classification || (status && status !== "open") ? "No lead matches." : "No leads yet."}
          body={q || classification || (status && status !== "open") ? "Change the filter or the search." : "Add a campaign by its link, or put creators on the watchlist and paid-looking posts arrive here by themselves."}
          action={canManage && !adding && !q ? <button type="button" className="btn" onClick={() => setAdding(true)}>Add a lead</button> : undefined}
        />
      ) : (
        <>
          <div className="card overflow-x-auto">
            <table className="w-full text-sm min-w-[820px]">
              <thead className="text-[11px] uppercase tracking-[0.08em] text-ink-3 text-left">
                <tr className="border-b-2 border-border">
                  <th className="p-3">Brand</th><th className="p-3">Posted by</th><th className="p-3">Campaign</th><th className="p-3">Evidence</th><th className="p-3">Status</th><th className="p-3">Messages</th><th className="p-3">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id} className="border-b border-rule hover:bg-muted/60 align-top">
                    <td className="p-3 max-w-[220px]">
                      <Link href={`/outreach/view?id=${r.id}`} className="font-bold hover:text-indigo-light break-words">{r.brand ? partyName(r.brand) : "Brand not known yet"}</Link>
                      {r.brand?.name && r.brand.handle && <div className="text-xs text-ink-4 break-all">@{r.brand.handle}</div>}
                    </td>
                    <td className="p-3 max-w-[180px] break-words">{r.creator ? partyName(r.creator) : "—"}</td>
                    <td className="p-3 text-xs">
                      <div>{r.postedOn ? fmtDate(r.postedOn) : "Date not known"}</div>
                      {r.campaignName && <div className="text-ink-3 break-words max-w-[180px]">{r.campaignName}</div>}
                      <div className="text-ink-4">{LEAD_SOURCE_LABEL[r.source]}</div>
                    </td>
                    <td className="p-3"><Pill tone={CLASSIFICATION_TONE[r.classification]}>{CLASSIFICATION_LABEL[r.classification]}</Pill>{r.confidence > 0 && <div className="text-xs text-ink-4 mt-1 tabular-nums">{r.confidence}% sure</div>}</td>
                    <td className="p-3"><Pill tone={LEAD_STATUS_TONE[r.status]}>{LEAD_STATUS_LABEL[r.status]}</Pill>{r.owner && <div className="text-xs text-ink-4 mt-1">{r.owner}</div>}</td>
                    <td className="p-3 text-xs tabular-nums">
                      {r.messageCount ? <>{r.sent} sent{r.drafts ? <span className="text-attention"> · {r.drafts} draft{r.drafts === 1 ? "" : "s"}</span> : null}{r.replied ? <span className="text-success"> · {r.replied} repl{r.replied === 1 ? "y" : "ies"}</span> : null}</> : <span className="text-ink-4">None yet</span>}
                    </td>
                    <td className="p-3 text-xs">{ago(r.lastActivityAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 mt-3 text-xs text-ink-3">
            <span>{data.total} lead{data.total === 1 ? "" : "s"}</span>
            {pages > 1 && (
              <span className="flex items-center gap-2">
                <button type="button" className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
                Page {page} of {pages}
                <button type="button" className="btn btn-ghost btn-sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
              </span>
            )}
          </div>
        </>
      )}
    </>
  );
}
