"use client";
import { useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtCompact, fmtDate } from "@/lib/format";
import { OUTREACH, metaWaitReason, partyName, siteWaitReason } from "@/lib/outreach";
import { CONTACT_ROLES, PARTY_KINDS, PARTY_KIND_LABEL, partyKindLabel, type OutreachCapabilities, type OutreachContactView, type OutreachPartyView, type PartyKind } from "@dashmani/shared/src/outreach/types";
import { igProfileUrl } from "@dashmani/shared/src/outreach/handles";
import { Check, JobNote, Pill } from "./ui";

// One party (a brand, a celebrity, an agency …): who it is, what Meta says about it, and the
// people to write to. Used on a lead (one per party of the campaign) and on the party's own page.

const CONTACT_TONE: Record<string, string> = { verified: "border-success text-success", candidate: "border-attention text-attention", invalid: "border-danger text-danger" };
/** The role suggestions every contact form on a page shares. A page with party panels renders <ContactRoleOptions /> ONCE. */
const ROLES_LIST_ID = "outreach-contact-roles";
export const ContactRoleOptions = () => <datalist id={ROLES_LIST_ID}>{CONTACT_ROLES.map((r) => <option key={r} value={r} />)}</datalist>;

const SOURCE_LABEL: Record<string, string> = { website: "Found on their website", instagram_bio: "From their Instagram bio", manual: "Added by hand", press: "From a press page" };

function ContactRow({ c, caps, onChanged }: { c: OutreachContactView; caps: OutreachCapabilities; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  // The form starts from the contact as it is when Edit is clicked, and Save sends only what changed:
  // a cancelled edit, or a field a teammate changed meanwhile, is never written back (changing the
  // email also takes back approved emails to it; review, 2026-12-02).
  const formOf = () => ({ name: c.name ?? "", role: c.role ?? "", email: c.email ?? "", phone: c.phone ?? "" });
  const [f, setF] = useState(formOf);
  const [snap, setSnap] = useState(formOf);
  const startEdit = () => {
    const now = formOf();
    setF(now);
    setSnap(now);
    setErr(null);
    setEditing(true);
  };
  const changes = () => {
    const out: Record<string, string | null> = {};
    for (const k of ["name", "role", "email", "phone"] as const) if (f[k].trim() !== snap[k].trim()) out[k] = f[k].trim() || null;
    return out;
  };
  async function call(method: string, body?: unknown) {
    setBusy(true);
    setErr(null);
    try {
      await apiFetch(`${OUTREACH}/contacts/${c.id}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      setEditing(false);
      onChanged();
    } catch (e) {
      setErr(errorSentence(e));
    } finally {
      setBusy(false);
    }
  }
  if (editing) {
    return (
      <li className="card-inset p-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input className="input" placeholder="Name" aria-label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input className="input" placeholder="Role" aria-label="Role" list={ROLES_LIST_ID} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} />
        <input className="input" placeholder="Email" aria-label="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <input className="input" placeholder="Phone" aria-label="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          {/* Nothing changed, or Cancel: the form closes with no error left behind under the contact. */}
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => (Object.keys(changes()).length ? call("PATCH", changes()) : (setErr(null), setEditing(false)))}>{busy ? "Saving…" : "Save"}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setErr(null); setEditing(false); }}>Cancel</button>
          {err && <span className="text-sm text-danger" role="alert">{err}</span>}
        </div>
      </li>
    );
  }
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2 border-b border-rule last:border-0 min-w-0">
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-sm break-words">
          {c.isDecisionMaker && <span title="Likely decision-maker" className="text-attention mr-1" aria-label="Likely decision-maker">★</span>}
          <b>{c.name || c.role || "Contact"}</b>{c.name && c.role ? <span className="text-ink-3"> · {c.role}</span> : null}
        </p>
        <p className="text-sm text-ink-2 break-all">{[c.email, c.phone].filter(Boolean).join(" · ") || "—"}</p>
        <p className="text-xs text-ink-4 break-all">
          {c.sourceUrl ? <a href={c.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-white">{SOURCE_LABEL[c.source] ?? c.source} ↗</a> : SOURCE_LABEL[c.source] ?? c.source}
          {c.lastEmailedAt ? ` · last emailed ${fmtDate(c.lastEmailedAt)}` : ""}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {c.suppressed ? <Pill tone="border-danger text-danger">Do not contact</Pill> : <Pill tone={CONTACT_TONE[c.status]}>{c.status === "candidate" ? "Not verified" : c.status}</Pill>}
        {caps.canManage && (
          <>
            {c.status !== "verified" && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call("PATCH", { status: "verified" })}>Verify</button>}
            {c.status !== "invalid" && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call("PATCH", { status: "invalid" })}>Wrong</button>}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call("PATCH", { isDecisionMaker: !c.isDecisionMaker })} aria-pressed={c.isDecisionMaker}>{c.isDecisionMaker ? "★" : "☆"}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={startEdit}>Edit</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call("DELETE")} aria-label={`Remove ${c.email ?? c.name ?? "contact"}`}>✕</button>
          </>
        )}
      </div>
      {err && <p className="text-sm text-danger basis-full" role="alert">{err}</p>}
    </li>
  );
}

export function PartyPanel({ party, caps, onChanged, linkToPage = true }: { party: OutreachPartyView; caps: OutreachCapabilities; onChanged: () => void; linkToPage?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  // An unclassified account starts with NO kind chosen: saving another field must not quietly confirm the placeholder.
  const formOf = () => ({ displayName: party.displayName ?? "", nameVerified: party.nameVerified, igHandle: party.igHandle ?? "", website: party.website ?? "", category: party.category ?? "", kind: (party.kindConfirmed ? party.kind : "") as PartyKind | "" });
  const [f, setF] = useState(formOf);
  // What the form showed when Edit was pressed: Save sends only what changed, so a lookup that filled
  // the name or the website meanwhile is never erased by an untouched empty field.
  const [snap, setSnap] = useState(formOf);
  const partyChanges = () => {
    const body: Record<string, unknown> = {};
    if (f.displayName !== snap.displayName) body.displayName = f.displayName || null;
    // A renamed party starts unverified (the box is cleared when the name is typed); the tick is sent
    // whenever the name or the tick changed, so ticking it again verifies the NEW name.
    if (f.displayName !== snap.displayName || f.nameVerified !== snap.nameVerified) body.nameVerified = f.nameVerified && Boolean(f.displayName.trim());
    if (f.igHandle !== snap.igHandle) body.igHandle = f.igHandle || null;
    if (f.website !== snap.website) body.website = f.website || null;
    if (f.category !== snap.category) body.category = f.category || null;
    if (f.kind && f.kind !== snap.kind) body.kind = f.kind;
    return body;
  };
  const [c, setC] = useState({ name: "", role: "", email: "", phone: "", isDecisionMaker: false });
  // A queued lookup only runs while the reader is on and Meta is connected: say so instead of spinning.
  const metaWait = metaWaitReason(caps);
  const siteWait = siteWaitReason(caps);

  async function call(key: string, path: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(key);
    setErr(null);
    try {
      await apiFetch(`${OUTREACH}/parties/${party.id}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      onChanged();
      return true;
    } catch (e) {
      setErr(errorSentence(e));
      return false;
    } finally {
      setBusy(null);
    }
  }
  const name = partyName(party);

  return (
    <div className="min-w-0">
      {editing ? (
        <form className="grid grid-cols-1 sm:grid-cols-2 gap-3" onSubmit={async (e) => { e.preventDefault(); const body = partyChanges(); if (!Object.keys(body).length || (await call("save", "", "PATCH", body))) setEditing(false); }}>
          <label className="block min-w-0"><span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Name as you would say it</span><input className="input w-full" value={f.displayName} maxLength={160} onChange={(e) => setF({ ...f, displayName: e.target.value, nameVerified: e.target.value === snap.displayName ? snap.nameVerified : false })} placeholder="e.g. Drools" /></label>
          <label className="block min-w-0"><span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Instagram handle</span><input className="input w-full" value={f.igHandle} onChange={(e) => setF({ ...f, igHandle: e.target.value })} placeholder="@droolsindia" /></label>
          <label className="block min-w-0"><span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Website</span><input className="input w-full" value={f.website} onChange={(e) => setF({ ...f, website: e.target.value })} placeholder="drools.com" /></label>
          <label className="block min-w-0"><span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">What it is</span>
            <select className="input w-full" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as PartyKind | "" })}>
              {!party.kindConfirmed && <option value="">Not classified yet</option>}
              {PARTY_KINDS.map((k) => <option key={k} value={k}>{PARTY_KIND_LABEL[k]}</option>)}
            </select>
          </label>
          <label className="block min-w-0 sm:col-span-2"><span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Category (optional)</span><input className="input w-full" value={f.category} maxLength={80} onChange={(e) => setF({ ...f, category: e.target.value })} placeholder="Pet food" /></label>
          <div className="sm:col-span-2"><Check checked={f.nameVerified} onChange={(v) => setF({ ...f, nameVerified: v })}>This is the real name <span className="text-ink-4">— messages use it only once this is ticked; until then they use the handle</span></Check></div>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <button type="submit" className="btn btn-sm" disabled={busy !== null}>{busy === "save" ? "Saving…" : "Save"}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2 min-w-0">
          <div className="min-w-0 flex-1 basis-60">
            <p className="font-bold break-words">
              {linkToPage ? <Link href={`/outreach/parties/view?id=${party.id}`} className="hover:text-indigo-light">{name}</Link> : name}
              {party.displayName && (party.nameVerified ? <span className="ml-2 text-xs font-normal text-success">name verified</span> : <span className="ml-2 text-xs font-normal text-attention">name not verified</span>)}
            </p>
            <p className="text-sm text-ink-3 break-all">
              <span className={party.kindConfirmed ? undefined : "text-attention"}>{partyKindLabel(party)}</span>
              {party.igHandle && <> · <a href={igProfileUrl(party.igHandle)} target="_blank" rel="noopener noreferrer" className="underline hover:text-white">@{party.igHandle} ↗</a></>}
              {party.followers != null && <> · {fmtCompact(party.followers)} followers</>}
              {party.website && <> · <a href={party.website} target="_blank" rel="noopener noreferrer" className="underline hover:text-white">{party.website.replace(/^https?:\/\//, "")} ↗</a></>}
            </p>
            {party.profileName && party.profileName !== party.displayName && <p className="text-xs text-ink-4 break-words">On Instagram: “{party.profileName}”</p>}
            {party.bio && <p className="text-xs text-ink-4 break-words mt-1 line-clamp-3">{party.bio}</p>}
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1">
              <JobNote job={party.lookup} queued="Reading the Instagram profile…" waiting={metaWait} />
              <JobNote job={party.siteScan} queued="Looking for contacts on the website…" waiting={siteWait} done={party.siteScan?.state === "done" ? "Website scanned" : undefined} />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {party.doNotContact && <Pill tone="border-danger text-danger" title={party.doNotContactReason ?? undefined}>Do not contact</Pill>}
            {caps.canManage && (
              <>
                {!party.nameVerified && party.displayName && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => call("verify", "", "PATCH", { nameVerified: true })}>Verify name</button>}
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => { const s0 = formOf(); setSnap(s0); setF(s0); setEditing(true); }}>Edit</button>
                {party.igHandle && caps.discoveryEnabled && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null || party.lookup?.state === "queued"} onClick={() => call("lookup", "/lookup", "POST")}>Look up</button>}
                {party.website && caps.siteScanEnabled && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null || party.siteScan?.state === "queued"} onClick={() => call("scan", "/scan-site", "POST")}>Scan website</button>}
              </>
            )}
          </div>
        </div>
      )}

      <div className="mt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Contacts ({party.contacts.length})</h4>
          {caps.canManage && !adding && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(true)}>Add contact</button>}
        </div>
        {party.contacts.length > 0 && <ul className="mt-1">{party.contacts.map((x) => <ContactRow key={x.id} c={x} caps={caps} onChanged={onChanged} />)}</ul>}
        {!party.contacts.length && !adding && <p className="text-sm text-ink-3 mt-1">No contact yet.{party.website ? "" : " Add the website and scan it, or add a contact by hand."}</p>}
        {adding && (
          <form className="mt-2 card-inset p-3 grid grid-cols-1 sm:grid-cols-2 gap-2" onSubmit={async (e) => { e.preventDefault(); if (await call("contact", "/contacts", "POST", { name: c.name || null, role: c.role || null, email: c.email || null, phone: c.phone || null, isDecisionMaker: c.isDecisionMaker })) { setAdding(false); setC({ name: "", role: "", email: "", phone: "", isDecisionMaker: false }); } }}>
            <input className="input" placeholder="Name" aria-label="Name" value={c.name} maxLength={120} onChange={(e) => setC({ ...c, name: e.target.value })} autoFocus />
            <input className="input" placeholder="Role (e.g. Marketing head)" aria-label="Role" list={ROLES_LIST_ID} value={c.role} maxLength={40} onChange={(e) => setC({ ...c, role: e.target.value })} />
            <input className="input" placeholder="Email" aria-label="Email" type="email" value={c.email} onChange={(e) => setC({ ...c, email: e.target.value })} />
            <input className="input" placeholder="Phone" aria-label="Phone" value={c.phone} onChange={(e) => setC({ ...c, phone: e.target.value })} />
            <div className="sm:col-span-2"><Check checked={c.isDecisionMaker} onChange={(v) => setC({ ...c, isDecisionMaker: v })}>A decision-maker for campaigns</Check></div>
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <button type="submit" className="btn btn-sm" disabled={busy !== null || (!c.name.trim() && !c.email.trim() && !c.phone.trim())}>{busy === "contact" ? "Adding…" : "Add contact"}</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
      {err && <p className="text-sm text-danger mt-2" role="alert">{err}</p>}
    </div>
  );
}
