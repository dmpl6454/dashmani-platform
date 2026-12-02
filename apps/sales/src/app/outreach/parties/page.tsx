"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtCompact } from "@/lib/format";
import { OUTREACH, partyName, useOutreachSettings, useParties } from "@/lib/outreach";
import { PARTY_KINDS, PARTY_KIND_LABEL, UNCLASSIFIED_LABEL, partyKindLabel, type OutreachPartyPage, type PartyKind } from "@dashmani/shared/src/outreach/types";
import { Empty, Field, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { OutreachTabs, Pill } from "@/components/outreach/ui";

// The directory: every brand, celebrity, agency, production house, talent manager and PR agency
// seen in a campaign. One row per organisation or person, whatever campaigns it took part in.

export default function OutreachPartiesPage() {
  const router = useRouter();
  const [kind, setKind] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState<{ kind: PartyKind; displayName: string; igHandle: string; website: string }>({ kind: "brand", displayName: "", igHandle: "", website: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => { setQ(typed.trim()); setPage(1); }, typed ? 300 : 0);
    return () => clearTimeout(t);
  }, [typed]);
  const { data, error, isLoading, mutate } = useParties({ kind, q, page });
  const { data: cfg } = useOutreachSettings();
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await apiFetch<OutreachPartyPage>(`${OUTREACH}/parties`, { method: "POST", body: JSON.stringify({ kind: f.kind, displayName: f.displayName || null, igHandle: f.igHandle || null, website: f.website || null }) });
      router.push(`/outreach/parties/view?id=${r.data.party.id}`);
    } catch (e2) {
      setErr(errorSentence(e2));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead kicker="Brands, celebrities, agencies, production houses" title="Parties">
        {cfg?.capabilities.canManage && !adding && <button type="button" className="btn" onClick={() => setAdding(true)}>Add a party</button>}
      </PageHead>
      <OutreachTabs />
      {adding && (
        <form onSubmit={add} className="card p-4 mb-6 grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="What it is"><select className="input w-full" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as PartyKind })}>{PARTY_KINDS.map((k) => <option key={k} value={k}>{PARTY_KIND_LABEL[k]}</option>)}</select></Field>
          <Field label="Name"><input className="input w-full" value={f.displayName} maxLength={160} onChange={(e) => setF({ ...f, displayName: e.target.value })} autoFocus /></Field>
          <Field label="Instagram handle" hint="An account that is already in the directory is opened, not added twice."><input className="input w-full" value={f.igHandle} onChange={(e) => setF({ ...f, igHandle: e.target.value })} placeholder="@handle" /></Field>
          <Field label="Website"><input className="input w-full" value={f.website} onChange={(e) => setF({ ...f, website: e.target.value })} placeholder="example.com" /></Field>
          {err && <p className="text-sm text-danger md:col-span-2" role="alert">{err}</p>}
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <button type="submit" className="btn" disabled={busy || (!f.displayName.trim() && !f.igHandle.trim())}>{busy ? "Adding…" : "Add party"}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setAdding(false)} disabled={busy}>Cancel</button>
          </div>
        </form>
      )}
      <div className="flex flex-wrap items-end gap-3 mb-3">
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Kind">
          {[["", "All"], ...PARTY_KINDS.map((k) => [k, PARTY_KIND_LABEL[k]]), ["unclassified", UNCLASSIFIED_LABEL]].map(([k, label]) => (
            <button key={k || "all"} type="button" role="tab" aria-selected={kind === k} onClick={() => { setKind(k); setPage(1); }} className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${kind === k ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>{label}</button>
          ))}
        </div>
        <input className="input ml-auto w-full sm:w-64" type="search" placeholder="Search name, handle, website" aria-label="Search parties" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </div>
      {error ? <LoadError error={error} retry={() => mutate()} /> : isLoading && !data ? <Loading /> : !data?.rows.length ? (
        <Empty title={q || kind ? "No party matches." : "No parties yet."} body={q || kind ? "Change the filter or the search." : "Parties appear here as leads are added: the brand, who posted, and the accounts tagged in the caption."} />
      ) : (
        <>
          <div className="card overflow-x-auto">
            <table className="w-full text-sm min-w-[720px]">
              <thead className="text-[11px] uppercase tracking-[0.08em] text-ink-3 text-left">
                <tr className="border-b-2 border-border"><th className="p-3">Party</th><th className="p-3">Kind</th><th className="p-3 text-right">Followers</th><th className="p-3 text-right">Contacts</th><th className="p-3 text-right">Campaigns</th><th className="p-3">Website</th></tr>
              </thead>
              <tbody>
                {data.rows.map((p) => (
                  <tr key={p.id} className="border-b border-rule hover:bg-muted/60 align-top">
                    <td className="p-3 max-w-[260px]">
                      <Link href={`/outreach/parties/view?id=${p.id}`} className="font-bold hover:text-indigo-light break-words">{partyName(p)}</Link>
                      {p.displayName && p.igHandle && <div className="text-xs text-ink-4 break-all">@{p.igHandle}</div>}
                      <div className="flex flex-wrap gap-1 mt-1">
                        {p.displayName && !p.nameVerified && <span className="text-xs text-attention">name not verified</span>}
                        {p.doNotContact && <Pill tone="border-danger text-danger">Do not contact</Pill>}
                      </div>
                    </td>
                    <td className="p-3 text-xs"><span className={p.kindConfirmed ? undefined : "text-attention"}>{partyKindLabel(p)}</span>{p.category ? <div className="text-ink-4">{p.category}</div> : null}</td>
                    <td className="p-3 text-right tabular-nums">{fmtCompact(p.followers)}</td>
                    <td className="p-3 text-right tabular-nums">{p.contacts}</td>
                    <td className="p-3 text-right tabular-nums">{p.campaigns}</td>
                    <td className="p-3 text-xs break-all max-w-[200px]">{p.website ? p.website.replace(/^https?:\/\//, "") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 mt-3 text-xs text-ink-3">
            <span>{data.total} part{data.total === 1 ? "y" : "ies"}</span>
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
