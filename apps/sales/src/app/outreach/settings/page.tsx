"use client";
import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtDate, todayIST } from "@/lib/format";
import { OUTREACH, slugify, useOutreachSettings, useSuppressions, type SettingsResponse } from "@/lib/outreach";
import {
  CHANNEL_LABEL, OUTREACH_LIMITS, RECIPIENT_LABEL, RECIPIENT_TYPES, SUPPRESSION_KINDS, TONES, TONE_LABEL,
  type OutreachSettings, type OutreachSuppressionRow, type OutreachTemplate, type PartyKind, type RecipientType, type SuppressionKind, type Tone,
} from "@dashmani/shared/src/outreach/types";
import { ALL_VARIABLES, DEFAULT_TEMPLATES, VARIABLE_HELP, renderTemplate, resolveVariables, sampleFacts, templateProblems } from "@dashmani/shared/src/outreach/personalise";
import { Confirm, Field, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { Check, OutreachTabs, Pill } from "@/components/outreach/ui";

// Outreach settings: who the messages are from, what they may claim, who approves, how email is
// sent, the message templates (with a live preview on the PRD's own example) and the
// do-not-contact list. Everyone can read them; an admin saves.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SAMPLE_KIND: Record<RecipientType, PartyKind> = { brand: "brand", celebrity: "management", agency: "agency", production: "production_house" };
const SUPPRESSION_LABEL: Record<SuppressionKind, string> = { email: "Email address", domain: "Whole domain", handle: "Instagram handle" };

function TemplateEditor({ t, settings, canEdit, onChange, onDelete }: { t: OutreachTemplate; settings: OutreachSettings; canEdit: boolean; onChange: (t: OutreachTemplate) => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const problems = useMemo(() => templateProblems(t), [t]);
  const preview = useMemo(() => renderTemplate(t, resolveVariables(sampleFacts(SAMPLE_KIND[t.recipientType], settings, todayIST()))), [t, settings]);
  return (
    <li className="border-t border-rule first:border-0 py-3 min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="text-left font-bold hover:text-indigo-light min-w-0 break-words" onClick={() => setOpen((o) => !o)} aria-expanded={open}>{open ? "▾" : "▸"} {t.name || "Untitled template"}</button>
        {!t.active && <Pill tone="border-border text-ink-3">Off</Pill>}
        {problems.length > 0 && <Pill tone="border-danger text-danger">{problems.length} to fix</Pill>}
        <span className="ml-auto text-xs text-ink-4">{t.channel === "any" ? "Email and Instagram" : CHANNEL_LABEL[t.channel]}</span>
      </div>
      {open && (
        <div className="mt-3 grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
          <div className="grid grid-cols-1 gap-3 min-w-0 content-start">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Name"><input className="input w-full" disabled={!canEdit} value={t.name} maxLength={80} onChange={(e) => onChange({ ...t, name: e.target.value })} /></Field>
              <Field label="Used for">
                <select className="input w-full" disabled={!canEdit} value={t.channel} onChange={(e) => onChange({ ...t, channel: e.target.value as OutreachTemplate["channel"] })}>
                  <option value="any">Email and Instagram</option><option value="email">Email only</option><option value="instagram_dm">Instagram only</option>
                </select>
              </Field>
            </div>
            {t.channel !== "instagram_dm" && <Field label="Subject (email)"><input className="input w-full" disabled={!canEdit} value={t.subject} maxLength={OUTREACH_LIMITS.subjectMax} onChange={(e) => onChange({ ...t, subject: e.target.value })} /></Field>}
            <Field label="Message"><textarea className="input w-full font-mono text-[13px] leading-relaxed" rows={10} disabled={!canEdit} value={t.body} maxLength={OUTREACH_LIMITS.emailBodyMax} onChange={(e) => onChange({ ...t, body: e.target.value })} /></Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Tone">
                <select className="input w-full" disabled={!canEdit} value={t.tone ?? ""} onChange={(e) => onChange({ ...t, tone: (e.target.value || null) as Tone | null })}>
                  <option value="">Any</option>{TONES.map((x) => <option key={x} value={x}>{TONE_LABEL[x]}</option>)}
                </select>
              </Field>
              <Field label="Only offer it when this is known" hint="For wording that depends on a fact it doesn't print.">
                <select className="input w-full" disabled={!canEdit} value={t.requires[0] ?? ""} onChange={(e) => onChange({ ...t, requires: e.target.value ? [e.target.value] : [] })}>
                  <option value="">Nothing extra</option>{ALL_VARIABLES.map((v) => <option key={v} value={v}>{`{${v}}`}</option>)}
                </select>
              </Field>
            </div>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-3">
                <Check checked={t.active} onChange={(v) => onChange({ ...t, active: v })}>Offer this template</Check>
                <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={onDelete}>Delete template</button>
              </div>
            )}
            {problems.length > 0 && <ul className="text-sm text-danger grid grid-cols-1 gap-1" role="alert">{problems.map((p) => <li key={p}>✕ {p}</li>)}</ul>}
          </div>
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Preview — the Drools example</p>
            {t.channel !== "instagram_dm" && <p className="text-sm mb-2 break-words"><span className="text-ink-3">Subject:</span> <b>{preview.subject || "—"}</b></p>}
            <pre className="card-inset p-3 text-[13px] leading-relaxed whitespace-pre-wrap break-words font-sans">{preview.body || " "}</pre>
            {preview.missing.length > 0 && <p className="text-xs text-attention mt-2">In this example {preview.missing.map((m) => `{${m}}`).join(", ")} isn't known, so this template would not be offered for it.</p>}
            <details className="mt-3">
              <summary className="text-xs text-ink-3 cursor-pointer">Variables you can use</summary>
              <dl className="mt-2 grid grid-cols-1 gap-1 text-xs">
                {ALL_VARIABLES.map((v) => <div key={v} className="min-w-0"><dt className="inline text-indigo-light font-mono">{`{${v}}`}</dt> <dd className="inline text-ink-3 break-words">{VARIABLE_HELP[v]}</dd></div>)}
              </dl>
            </details>
          </div>
        </div>
      )}
    </li>
  );
}

function Suppressions({ canManage, canAdmin }: { canManage: boolean; canAdmin: boolean }) {
  const { data, error, mutate } = useSuppressions();
  const [f, setF] = useState<{ kind: SuppressionKind; value: string; reason: string }>({ kind: "email", value: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function call(path: string, method: string, body?: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const r = await apiFetch<OutreachSuppressionRow[]>(`${OUTREACH}/suppressions${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      await mutate(r.data, { revalidate: false });
      return true;
    } catch (e) {
      setErr(errorSentence(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card p-4 min-w-0" aria-labelledby="set-dnc">
      <h2 id="set-dnc" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-1">Do-not-contact list</h2>
      <p className="text-xs text-ink-3 mb-3">Nothing can be approved for an address, a domain or a handle on this list, and an email already approved is cancelled before it goes. Logging “asked not to be contacted” on a reply adds to it.</p>
      {canManage && (
        <form className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end mb-3" onSubmit={async (e) => { e.preventDefault(); if (await call("", "POST", { kind: f.kind, value: f.value, reason: f.reason || null })) setF({ ...f, value: "", reason: "" }); }}>
          <Field label="What"><select className="input w-full" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as SuppressionKind })}>{SUPPRESSION_KINDS.map((k) => <option key={k} value={k}>{SUPPRESSION_LABEL[k]}</option>)}</select></Field>
          <Field label={SUPPRESSION_LABEL[f.kind]}><input className="input w-full" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} placeholder={f.kind === "email" ? "name@brand.com" : f.kind === "domain" ? "brand.com" : "@handle"} /></Field>
          <Field label="Why (optional)"><input className="input w-full" value={f.reason} maxLength={200} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
          <button type="submit" className="btn btn-sm" disabled={busy || !f.value.trim()}>Add</button>
        </form>
      )}
      {err && <p className="text-sm text-danger mb-2" role="alert">{err}</p>}
      {error ? <LoadError error={error} retry={() => mutate()} /> : !data ? <Loading /> : !data.length ? <p className="text-sm text-ink-3">Nobody is on the list.</p> : (
        <ul className="grid grid-cols-1 gap-2 text-sm">
          {data.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 min-w-0">
              <Pill tone="border-border text-ink-3">{SUPPRESSION_LABEL[s.kind]}</Pill>
              <b className="break-all">{s.kind === "handle" ? `@${s.value}` : s.value}</b>
              <span className="text-xs text-ink-4 break-words">{s.reason ? `${s.reason} · ` : ""}{fmtDate(s.createdAt)}{s.createdBy ? ` · ${s.createdBy}` : ""}</span>
              {canAdmin && <button type="button" className="btn btn-ghost btn-sm ml-auto" disabled={busy} onClick={() => call(`/${s.id}`, "DELETE")}>Take off the list</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function OutreachSettingsPage() {
  const { data, error, isLoading, mutate } = useOutreachSettings();
  const [s, setS] = useState<OutreachSettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [claim, setClaim] = useState("");
  const [family, setFamily] = useState<RecipientType>("brand");
  const [reset, setReset] = useState(false);
  // The form starts from the saved settings, and follows them until someone edits.
  useEffect(() => { if (data && !dirty) setS(data.settings); }, [data, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  if (error) return <LoadError error={error} retry={() => mutate()} />;
  if ((isLoading && !data) || !data || !s) return <Loading />;
  const caps = data.capabilities;
  const canEdit = caps.canAdmin;
  const edit = (patch: Partial<OutreachSettings>) => { setS({ ...s, ...patch }); setDirty(true); setMsg(null); };
  const editEmail = (patch: Partial<OutreachSettings["email"]>) => edit({ email: { ...s.email, ...patch } });
  const broken = s.templates.filter((t) => templateProblems(t).length > 0).length;
  const family_templates = s.templates.map((t, i) => [t, i] as const).filter(([t]) => t.recipientType === family);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch<SettingsResponse>(`${OUTREACH}/settings`, { method: "PUT", body: JSON.stringify(s) });
      setDirty(false);
      await mutate(r.data, { revalidate: false });
      setS(r.data.settings);
      setMsg({ text: "Saved.", bad: false });
    } catch (e) {
      setMsg({ text: errorSentence(e), bad: true });
    } finally {
      setBusy(false);
    }
  }
  function addTemplate() {
    let key = slugify(`${family}-new`);
    for (let n = 2; s!.templates.some((t) => t.key === key); n++) key = slugify(`${family}-new-${n}`);
    edit({ templates: [...s!.templates, { key, name: "New template", recipientType: family, channel: "any", tone: null, subject: "", body: "{greeting}\n\n\n\n{sender_name}\n{sender_phone}", requires: [], active: true }] });
  }

  return (
    <>
      <PageHead kicker="Sender, claims, approval, email, templates" title="Outreach settings">
        {canEdit && <button type="button" className="btn" disabled={busy || !dirty || broken > 0} onClick={save} aria-live="polite">{busy ? "Saving…" : dirty ? "Save changes" : "Saved"}</button>}
      </PageHead>
      <OutreachTabs />
      {!canEdit && <p className="card p-3 mb-4 text-sm text-ink-3">Only an admin can change these settings.</p>}
      {msg && <p className={`card p-3 mb-4 text-sm ${msg.bad ? "text-danger border-danger" : "text-success"}`} role="status">{msg.text}</p>}
      {broken > 0 && <p className="card p-3 mb-4 text-sm text-danger border-danger" role="alert">{broken} template{broken === 1 ? " has" : "s have"} something to fix before this can be saved.</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start mb-4">
        <section className="card p-4 min-w-0 grid grid-cols-1 gap-4" aria-labelledby="set-sender">
          <h2 id="set-sender" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Who the messages are from</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Sender's name"><input className="input w-full" disabled={!canEdit} value={s.senderName} maxLength={80} onChange={(e) => edit({ senderName: e.target.value })} /></Field>
            <Field label="Sender's phone"><input className="input w-full" disabled={!canEdit} value={s.senderPhone} maxLength={32} onChange={(e) => edit({ senderPhone: e.target.value })} /></Field>
            <Field label="Tone" hint="Preferred templates, and the tone AI variations are written in.">
              <select className="input w-full" disabled={!canEdit} value={s.tone} onChange={(e) => edit({ tone: e.target.value as Tone })}>{TONES.map((t) => <option key={t} value={t}>{TONE_LABEL[t]}</option>)}</select>
            </Field>
            <Field label="Who approves messages" hint="Nothing is sent, by email or by hand, before approval.">
              <select className="input w-full" disabled={!canEdit} value={s.approver} onChange={(e) => edit({ approver: e.target.value as OutreachSettings["approver"] })}>
                <option value="admin">Admins only</option><option value="sales">Anyone on the sales team</option>
              </select>
            </Field>
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Claims a message may make</p>
            <p className="text-xs text-ink-3 mb-2">Any other audience or performance figure in a message is flagged for the approver.</p>
            <ul className="grid grid-cols-1 gap-1.5">
              {s.approvedClaims.map((c) => (
                <li key={c} className="flex flex-wrap items-center gap-2 text-sm">
                  <label className="flex items-center gap-2 min-w-0 flex-1"><input type="radio" name="reach" disabled={!canEdit} checked={s.networkReach === c} onChange={() => edit({ networkReach: c })} /><span className="break-words">{c}</span></label>
                  {s.networkReach === c && <span className="text-xs text-ink-4">printed by {"{network_reach}"}</span>}
                  {canEdit && s.networkReach !== c && <button type="button" className="btn btn-ghost btn-sm" onClick={() => edit({ approvedClaims: s.approvedClaims.filter((x) => x !== c) })}>Remove</button>}
                </li>
              ))}
            </ul>
            {canEdit && s.approvedClaims.length < OUTREACH_LIMITS.claimsMax && (
              <form className="flex flex-wrap gap-2 mt-2" onSubmit={(e) => { e.preventDefault(); const c = claim.trim(); if (c && !s.approvedClaims.includes(c)) edit({ approvedClaims: [...s.approvedClaims, c], networkReach: s.networkReach || c }); setClaim(""); }}>
                <input className="input flex-1 basis-48" placeholder="e.g. 300M+ views a day" aria-label="New approved claim" value={claim} maxLength={120} onChange={(e) => setClaim(e.target.value)} />
                <button type="submit" className="btn btn-ghost btn-sm" disabled={!claim.trim()}>Add claim</button>
              </form>
            )}
          </div>
        </section>

        <section className="card p-4 min-w-0 grid grid-cols-1 gap-4" aria-labelledby="set-email">
          <h2 id="set-email" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Email</h2>
          <p className={`text-sm ${caps.emailConfigured ? "text-success" : "text-attention"}`}>
            {caps.emailConfigured ? `Approved emails are sent from ${caps.emailFrom}.` : "No outreach mailbox is set up on the server, so nothing is emailed. Approved emails can be sent from your own mailbox and marked as sent."}
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Field label="Per day"><input type="number" min={1} max={200} className="input w-full" disabled={!canEdit} value={s.email.dailyCap} onChange={(e) => editEmail({ dailyCap: Number(e.target.value) || 1 })} /></Field>
            <Field label="Seconds apart"><input type="number" min={30} max={3600} className="input w-full" disabled={!canEdit} value={s.email.minGapSeconds} onChange={(e) => editEmail({ minGapSeconds: Number(e.target.value) || 30 })} /></Field>
            <Field label="From (India time)"><input type="time" className="input w-full" disabled={!canEdit} value={s.email.windowStart} onChange={(e) => editEmail({ windowStart: e.target.value })} /></Field>
            <Field label="Until"><input type="time" className="input w-full" disabled={!canEdit} value={s.email.windowEnd} onChange={(e) => editEmail({ windowEnd: e.target.value })} /></Field>
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Days</p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Sending days">
              {DAYS.map((d, i) => {
                const on = s.email.sendDays.includes(i);
                return <button key={d} type="button" disabled={!canEdit} aria-pressed={on} onClick={() => editEmail({ sendDays: on ? s.email.sendDays.filter((x) => x !== i) : [...s.email.sendDays, i].sort() })} className={`px-2.5 py-1 text-xs border-2 ${on ? "bg-indigo border-indigo text-white font-bold" : "border-border text-ink-3"}`}>{d}</button>;
              })}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Days before the same address again"><input type="number" min={1} max={365} className="input w-full" disabled={!canEdit} value={s.email.repeatDays} onChange={(e) => editEmail({ repeatDays: Number(e.target.value) || 1 })} /></Field>
            <Field label="Replies go to (optional)" hint="Empty = the outreach mailbox."><input type="email" className="input w-full" disabled={!canEdit} value={s.email.replyTo ?? ""} onChange={(e) => editEmail({ replyTo: e.target.value || null })} /></Field>
          </div>
          <Field label="Line under every email" hint="How someone tells us to stop."><input className="input w-full" disabled={!canEdit} value={s.email.footer} maxLength={300} onChange={(e) => editEmail({ footer: e.target.value })} /></Field>
          <Field label="Postal address under every email"><input className="input w-full" disabled={!canEdit} value={s.email.postalAddress} maxLength={300} onChange={(e) => editEmail({ postalAddress: e.target.value })} /></Field>
          <Field label="Read each watched account every">
            <select className="input w-full sm:w-48" disabled={!canEdit} value={s.watch.everyHours} onChange={(e) => edit({ watch: { everyHours: Number(e.target.value) as 6 | 12 | 24 } })}>
              <option value={6}>6 hours</option><option value={12}>12 hours</option><option value={24}>24 hours</option>
            </select>
          </Field>
        </section>
      </div>

      <section className="card p-4 min-w-0 mb-4" aria-labelledby="set-templates">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <h2 id="set-templates" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Message templates</h2>
          {canEdit && (
            <span className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-ghost btn-sm" onClick={addTemplate} disabled={s.templates.length >= OUTREACH_LIMITS.templatesMax}>Add a template</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReset(true)}>Restore the originals</button>
            </span>
          )}
        </div>
        <p className="text-xs text-ink-3 mb-3">A template is offered only when every variable in it is known and verified for that lead, so a message never goes out with a gap or a guess. Write {"{greeting}"} instead of “Hi …”: it picks the contact's name, the verified name or the handle by itself.</p>
        <div className="flex flex-wrap gap-1 mb-2" role="tablist" aria-label="Recipient">
          {RECIPIENT_TYPES.map((r) => (
            <button key={r} type="button" role="tab" aria-selected={family === r} onClick={() => setFamily(r)} className={`px-3 py-1.5 text-[12px] uppercase tracking-[0.08em] border-2 ${family === r ? "bg-indigo border-indigo text-white font-bold" : "border-transparent text-ink-3 hover:border-border hover:text-white"}`}>
              {RECIPIENT_LABEL[r]} <span className="tabular-nums opacity-80">{s.templates.filter((t) => t.recipientType === r).length}</span>
            </button>
          ))}
        </div>
        {family_templates.length ? (
          <ul>
            {family_templates.map(([t, i]) => (
              <TemplateEditor key={t.key} t={t} settings={s} canEdit={canEdit}
                onChange={(next) => edit({ templates: s.templates.map((x, j) => (j === i ? next : x)) })}
                onDelete={() => edit({ templates: s.templates.filter((_, j) => j !== i) })} />
            ))}
          </ul>
        ) : <p className="text-sm text-ink-3">No template for this kind of recipient: messages to them are written by hand.</p>}
      </section>

      <Suppressions canManage={caps.canManage} canAdmin={caps.canAdmin} />

      {reset && (
        <Confirm title="Restore the original templates?" body="Every template is replaced by the ones this feature started with. Nothing is saved until you press Save changes." confirmLabel="Restore" onClose={() => setReset(false)}
          onConfirm={() => { edit({ templates: DEFAULT_TEMPLATES.map((t) => ({ ...t, requires: [...t.requires] })) }); setReset(false); }} />
      )}
    </>
  );
}
