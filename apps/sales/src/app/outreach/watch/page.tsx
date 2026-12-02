"use client";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { ago, when } from "@/lib/links";
import { OUTREACH, useOutreachSettings, useWatch } from "@/lib/outreach";
import { OUTREACH_LIMITS, type OutreachWatchRow, type WatchKind } from "@dashmani/shared/src/outreach/types";
import { igProfileUrl } from "@dashmani/shared/src/outreach/handles";
import { Empty, Field, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { OutreachNotices, OutreachTabs, Pill } from "@/components/outreach/ui";

// The watchlist: Instagram accounts whose new posts are read through Meta's official API. A post
// that looks paid (a disclosure tag, partnership wording, a tagged brand) becomes a lead by
// itself; everything else is not kept.

const SCAN_TONE: Record<string, string> = { ok: "border-success text-success", not_found: "border-attention text-attention", failed: "border-danger text-danger" };
const SCAN_LABEL: Record<string, string> = { ok: "Read", not_found: "Can't be read", failed: "Failed" };

export default function OutreachWatchPage() {
  const { data, error, isLoading, mutate } = useWatch();
  const { data: cfg } = useOutreachSettings();
  const [f, setF] = useState<{ igHandle: string; label: string; kind: WatchKind }>({ igHandle: "", label: "", kind: "creator" });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const caps = cfg?.capabilities;

  async function call(key: string, path: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(key);
    setErr(null);
    try {
      await apiFetch(`${OUTREACH}/watch${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      await mutate();
      return true;
    } catch (e) {
      setErr(errorSentence(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHead kicker="New paid-looking posts become leads" title="Watchlist" />
      <OutreachTabs />
      <OutreachNotices caps={caps} reader={data?.reader} />
      {caps?.canManage && (
        <form className="card p-4 mb-6 grid grid-cols-1 md:grid-cols-4 gap-4 items-end" onSubmit={async (e) => { e.preventDefault(); if (await call("add", "", "POST", { igHandle: f.igHandle, label: f.label || null, kind: f.kind })) setF({ igHandle: "", label: "", kind: f.kind }); }}>
          <Field label="Instagram handle or profile link"><input className="input w-full" value={f.igHandle} onChange={(e) => setF({ ...f, igHandle: e.target.value })} placeholder="@creator" /></Field>
          <Field label="Label (optional)"><input className="input w-full" value={f.label} maxLength={120} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Actor, food creator…" /></Field>
          <Field label="This account is a">
            <select className="input w-full" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as WatchKind })}>
              <option value="creator">Celebrity / creator</option>
              <option value="brand">Brand</option>
            </select>
          </Field>
          <button type="submit" className="btn" disabled={busy !== null || !f.igHandle.trim()}>{busy === "add" ? "Adding…" : "Watch"}</button>
        </form>
      )}
      {err && <p className="card p-3 mb-4 text-sm text-danger border-danger" role="alert">{err}</p>}
      <p className="text-xs text-ink-3 mb-3">
        Only business and creator accounts can be read (Meta does not describe personal accounts). Each account is read a few times a day; up to {OUTREACH_LIMITS.watchMax} accounts.
        {data?.reader ? ` ${data.reader.callsLastHour} of ${data.reader.maxCallsPerHour} lookups used this hour.` : ""}
      </p>
      {error ? <LoadError error={error} retry={() => mutate()} /> : isLoading && !data ? <Loading /> : !data?.rows.length ? (
        <Empty title="Nobody is on the watchlist yet." body="Add the creators and celebrities whose brand deals you want to hear about, and the brands that run them." />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm min-w-[760px]">
            <thead className="text-[11px] uppercase tracking-[0.08em] text-ink-3 text-left">
              <tr className="border-b-2 border-border"><th className="p-3">Account</th><th className="p-3">Kind</th><th className="p-3">Last read</th><th className="p-3">Next</th><th className="p-3 text-right">Leads found</th><th className="p-3"></th></tr>
            </thead>
            <tbody>
              {data.rows.map((w: OutreachWatchRow) => (
                <tr key={w.id} className={`border-b border-rule align-top ${w.active ? "" : "opacity-60"}`}>
                  <td className="p-3 max-w-[240px]">
                    <a href={igProfileUrl(w.igHandle)} target="_blank" rel="noopener noreferrer" className="font-bold hover:text-indigo-light break-all">@{w.igHandle} ↗</a>
                    {w.label && <div className="text-xs text-ink-3 break-words">{w.label}</div>}
                  </td>
                  <td className="p-3 text-xs">{w.kind === "brand" ? "Brand" : "Celebrity / creator"}</td>
                  <td className="p-3 text-xs max-w-[260px]">
                    {w.lastScanStatus ? <Pill tone={SCAN_TONE[w.lastScanStatus] ?? "border-border text-ink-3"}>{SCAN_LABEL[w.lastScanStatus] ?? w.lastScanStatus}</Pill> : <span className="text-ink-3">Not yet</span>}
                    {w.lastScanAt && <span className="text-ink-4"> {ago(w.lastScanAt)}</span>}
                    {w.lastError && <div className="text-attention mt-1 break-words">{w.lastError}</div>}
                  </td>
                  <td className="p-3 text-xs">{!w.active ? "Switched off" : w.nextScanAt ? (new Date(w.nextScanAt).getTime() <= Date.now() ? "On the next pass" : when(w.nextScanAt)) : "—"}</td>
                  <td className="p-3 text-right tabular-nums">{w.leadsFound}</td>
                  <td className="p-3">
                    {caps?.canManage && (
                      <span className="flex flex-wrap gap-1.5 justify-end">
                        {w.active && caps.discoveryEnabled && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => call(`scan${w.id}`, `/${w.id}/scan`, "POST")}>Read now</button>}
                        <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => call(`toggle${w.id}`, `/${w.id}`, "PATCH", { active: !w.active })}>{w.active ? "Switch off" : "Switch on"}</button>
                        <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => call(`del${w.id}`, `/${w.id}`, "DELETE")}>Remove</button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
