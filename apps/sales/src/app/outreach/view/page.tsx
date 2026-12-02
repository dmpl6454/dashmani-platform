"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtDate } from "@/lib/format";
import { when } from "@/lib/links";
import { useClients } from "@/lib/hooks";
import { CLASSIFICATION_TONE, LEAD_STATUS_TONE, OUTREACH, metaWaitReason, partyName, readsPending, useLead, useOutreachSettings } from "@/lib/outreach";
import {
  CLASSIFICATIONS, CLASSIFICATION_LABEL, LEAD_SOURCE_LABEL, LEAD_STATUSES, LEAD_STATUS_LABEL, LINK_ROLES, LINK_ROLE_LABEL, OUTREACH_LIMITS, PARTY_KINDS, PARTY_KIND_LABEL,
  type Classification, type LeadStatus, type LinkRole, type OutreachCapabilities, type OutreachLead, type OutreachLinkView, type PartyKind,
} from "@dashmani/shared/src/outreach/types";
import { adLibrarySearchUrl } from "@dashmani/shared/src/outreach/handles";
import { Confirm, Empty, Field, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { NewClientDialog } from "@/components/client-select";
import { Check, JobNote, OutreachNotices, OutreachTabs, Pill, RefreshFailed } from "@/components/outreach/ui";
import { ContactRoleOptions, PartyPanel } from "@/components/outreach/party-panel";
import { MessageCard } from "@/components/outreach/message-card";
import { Composer } from "@/components/outreach/composer";

// One lead: the campaign and the evidence it was paid, who took part (and what is verified), the
// messages, the client it became, and its trail. Static export → ?id=.

type Save = (path: string, method: string, body?: unknown) => Promise<boolean>;

const EVENT_LABEL: Record<string, string> = {
  lead_created: "Lead added", lead_updated: "Updated", status_changed: "Status", client_linked: "Client linked", client_unlinked: "Client unlinked", party_linked: "Party added",
  party_link_changed: "Party changed", party_unlinked: "Party removed", message_drafted: "Message drafted", message_approved: "Approved", message_unapproved: "Approval taken back",
  message_cancelled: "Message cancelled", message_deleted: "Draft deleted", message_sent: "Sent", message_failed: "Sending failed", message_returned: "Returned to draft",
  reply_logged: "Reply", post_read: "Post read", note: "Note",
};

const campaignForm = (l: OutreachLead) => ({ postedOn: l.postedOn ?? "", campaignName: l.campaignName ?? "", productName: l.productName ?? "", caption: l.caption ?? "", notes: l.notes ?? "", ownerHandle: l.ownerHandle ?? "" });

function CampaignCard({ lead, canManage, discovery, save, busy, readWait }: { lead: OutreachLead; canManage: boolean; discovery: boolean; save: Save; busy: boolean; readWait: string | null }) {
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(() => campaignForm(lead));
  // What the form showed when Edit was pressed: Save sends only what the person CHANGED. Re-sending
  // every field erased what the background reader filled in meanwhile (caption, date) and
  // re-classified the lead on an empty caption (review, 2026-12-02).
  const [snap, setSnap] = useState(() => campaignForm(lead));
  const start = () => { const s = campaignForm(lead); setSnap(s); setF(s); setEditing(true); };
  const changes = () => Object.fromEntries((Object.keys(f) as Array<keyof typeof f>).filter((k) => f[k] !== snap[k]).map((k) => [k, f[k] || null]));
  const readable = lead.platform === "instagram" && Boolean(lead.url);
  return (
    <section className="card p-4 min-w-0" aria-labelledby="lead-campaign">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 id="lead-campaign" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Campaign</h2>
        <div className="flex flex-wrap gap-2">
          {lead.url && <a className="btn btn-ghost btn-sm" href={lead.url} target="_blank" rel="noopener noreferrer">Open the post ↗</a>}
          {canManage && readable && discovery && lead.ownerHandle && <button type="button" className="btn btn-ghost btn-sm" disabled={busy || lead.postRead?.state === "queued"} onClick={() => save("/refresh", "POST")}>Read from Meta</button>}
          {canManage && !editing && <button type="button" className="btn btn-ghost btn-sm" onClick={start}>Edit</button>}
        </div>
      </div>
      {editing ? (
        <form className="grid grid-cols-1 md:grid-cols-2 gap-3" onSubmit={async (e) => { e.preventDefault(); const body = changes(); if (!Object.keys(body).length || (await save("", "PATCH", body))) setEditing(false); }}>
          <Field label="Campaign date"><input type="date" className="input w-full" value={f.postedOn} onChange={(e) => setF({ ...f, postedOn: e.target.value })} /></Field>
          <Field label="Posted by (handle)"><input className="input w-full" value={f.ownerHandle} onChange={(e) => setF({ ...f, ownerHandle: e.target.value })} placeholder="@creator" /></Field>
          <Field label="Campaign name"><input className="input w-full" value={f.campaignName} maxLength={160} onChange={(e) => setF({ ...f, campaignName: e.target.value })} /></Field>
          <Field label="Product"><input className="input w-full" value={f.productName} maxLength={160} onChange={(e) => setF({ ...f, productName: e.target.value })} /></Field>
          <Field label="Caption" className="md:col-span-2"><textarea className="input w-full" rows={4} value={f.caption} maxLength={OUTREACH_LIMITS.captionMax} onChange={(e) => setF({ ...f, caption: e.target.value })} /></Field>
          <Field label="Notes (only the team sees these)" className="md:col-span-2"><textarea className="input w-full" rows={2} value={f.notes} maxLength={OUTREACH_LIMITS.notesMax} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <button type="submit" className="btn btn-sm" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3 text-sm">
            <div className="min-w-0"><dt className="text-[11px] uppercase tracking-[0.1em] text-ink-3">Date</dt><dd>{lead.postedOn ? fmtDate(lead.postedOn) : <span className="text-attention">Not known</span>}</dd></div>
            <div className="min-w-0"><dt className="text-[11px] uppercase tracking-[0.1em] text-ink-3">Posted by</dt><dd className="break-all">{lead.ownerHandle ? `@${lead.ownerHandle}` : "—"}</dd></div>
            <div className="min-w-0"><dt className="text-[11px] uppercase tracking-[0.1em] text-ink-3">Campaign</dt><dd className="break-words">{lead.campaignName || "—"}</dd></div>
            <div className="min-w-0"><dt className="text-[11px] uppercase tracking-[0.1em] text-ink-3">Product</dt><dd className="break-words">{lead.productName || "—"}</dd></div>
          </dl>
          <div className="mt-2"><JobNote job={lead.postRead} queued="Reading the post from Meta…" waiting={readWait} /></div>
          {lead.caption ? (
            <div className="mt-3">
              <p className={`text-sm text-ink-2 whitespace-pre-wrap break-words ${open ? "" : "line-clamp-3"}`}>{lead.caption}</p>
              {lead.caption.length > 180 && <button type="button" className="text-xs underline text-ink-3 hover:text-white mt-1" onClick={() => setOpen((o) => !o)}>{open ? "Show less" : "Show the whole caption"}</button>}
            </div>
          ) : <p className="mt-3 text-sm text-ink-3">No caption on file{readable && !lead.ownerHandle ? " — add who posted it, and it can be read from Meta." : "."}</p>}
          {lead.notes && <p className="mt-3 text-sm card-inset p-3 whitespace-pre-wrap break-words">{lead.notes}</p>}
        </>
      )}
    </section>
  );
}

function EvidenceCard({ lead, canManage, save, busy }: { lead: OutreachLead; canManage: boolean; save: Save; busy: boolean }) {
  const [ad, setAd] = useState(lead.adLibraryUrl ?? "");
  const brandQuery = lead.brand?.name ?? lead.brand?.handle ?? "";
  return (
    <section className="card p-4 min-w-0" aria-labelledby="lead-evidence">
      <h2 id="lead-evidence" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Was it paid?</h2>
      <p className="flex flex-wrap items-center gap-2">
        <Pill tone={CLASSIFICATION_TONE[lead.classification]}>{CLASSIFICATION_LABEL[lead.classification]}</Pill>
        <span className="text-xs text-ink-3">{lead.classificationBy === "staff" ? "Set by a team member" : lead.confidence ? `${lead.confidence}% sure, from the evidence below` : "Nothing to go on yet"}</span>
      </p>
      {lead.evidence.length > 0 ? (
        <ul className="mt-3 grid grid-cols-1 gap-2 text-sm">
          {lead.evidence.map((e, i) => (
            <li key={i} className="min-w-0">
              <span className="break-words">{e.label}</span>
              {e.detail && <span className="text-ink-3 break-all"> — {e.detail}</span>}
              {e.url && e.kind === "ad_library" && <> <a className="underline text-xs hover:text-white" href={e.url} target="_blank" rel="noopener noreferrer">open ↗</a></>}
            </li>
          ))}
        </ul>
      ) : <p className="mt-3 text-sm text-ink-3">No evidence yet. A caption with #ad or a tagged brand, the “Paid partnership” label, or the ad's Ad Library link all count.</p>}
      {canManage && (
        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-rule pt-3">
          <Check checked={lead.paidLabelSeen} disabled={busy} onChange={(v) => save("", "PATCH", { paidLabelSeen: v })}>I saw Instagram's “Paid partnership” label on the post</Check>
          <form className="flex flex-wrap gap-2 items-end" onSubmit={(e) => { e.preventDefault(); save("", "PATCH", { adLibraryUrl: ad || null }); }}>
            <Field label="The ad's Ad Library link" className="flex-1 basis-56" hint={<a className="underline hover:text-white" href={adLibrarySearchUrl(brandQuery)} target="_blank" rel="noopener noreferrer">Search Meta's Ad Library{brandQuery ? ` for ${brandQuery}` : ""} ↗</a>}>
              <input className="input w-full" value={ad} onChange={(e) => setAd(e.target.value)} placeholder="https://www.facebook.com/ads/library/?id=…" />
            </Field>
            <button type="submit" className="btn btn-ghost btn-sm mb-6" disabled={busy || ad === (lead.adLibraryUrl ?? "")}>Save</button>
          </form>
          <Field label="Your own call" hint="Overrides the rules until you hand it back.">
            <select className="input w-full" disabled={busy} value={lead.classificationBy === "staff" ? lead.classification : ""} onChange={(e) => save("", "PATCH", { classification: (e.target.value || null) as Classification | null })}>
              <option value="">Let the evidence decide</option>
              {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{CLASSIFICATION_LABEL[c]}</option>)}
            </select>
          </Field>
        </div>
      )}
    </section>
  );
}

function PartiesCard({ lead, caps, save, busy, onChanged, onWrite }: { lead: OutreachLead; caps: OutreachCapabilities; save: Save; busy: boolean; onChanged: () => void; onWrite: (partyId: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState<{ kind: PartyKind; displayName: string; igHandle: string; website: string }>({ kind: "brand", displayName: "", igHandle: "", website: "" });
  const [removing, setRemoving] = useState<OutreachLinkView | null>(null);
  return (
    <section className="card p-4 min-w-0" aria-labelledby="lead-parties">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <h2 id="lead-parties" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Who took part</h2>
        {caps.canManage && !adding && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(true)}>Add a party</button>}
      </div>
      <p className="text-xs text-ink-3 mb-3">A message names a brand, a celebrity or an agency only once its part in this campaign is ticked as verified.</p>
      {adding && (
        <form className="card-inset p-3 mb-3 grid grid-cols-1 sm:grid-cols-2 gap-3" onSubmit={async (e) => { e.preventDefault(); if (await save("/parties", "POST", { party: { kind: f.kind, displayName: f.displayName || null, igHandle: f.igHandle || null, website: f.website || null }, role: f.kind, verified: true })) { setAdding(false); setF({ kind: "brand", displayName: "", igHandle: "", website: "" }); } }}>
          <Field label="What it is"><select className="input w-full" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as PartyKind })}>{PARTY_KINDS.map((k) => <option key={k} value={k}>{PARTY_KIND_LABEL[k]}</option>)}</select></Field>
          <Field label="Name"><input className="input w-full" value={f.displayName} maxLength={160} onChange={(e) => setF({ ...f, displayName: e.target.value })} autoFocus /></Field>
          <Field label="Instagram handle"><input className="input w-full" value={f.igHandle} onChange={(e) => setF({ ...f, igHandle: e.target.value })} placeholder="@handle" /></Field>
          <Field label="Website"><input className="input w-full" value={f.website} onChange={(e) => setF({ ...f, website: e.target.value })} placeholder="example.com" /></Field>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <button type="submit" className="btn btn-sm" disabled={busy || (!f.displayName.trim() && !f.igHandle.trim())}>{busy ? "Adding…" : "Add to this lead"}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
      {!lead.links.length && !adding && <p className="text-sm text-ink-3">Nobody is linked to this campaign yet. Add the brand to write to it.</p>}
      <ContactRoleOptions />
      <ul className="grid grid-cols-1 gap-4">
        {lead.links.map((l) => (
          <li key={l.id} className="border-t border-rule pt-4 first:border-0 first:pt-0 min-w-0">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              {caps.canManage ? (
                <select className="input py-1 text-xs w-auto" aria-label={`Role of ${partyName(l.party)}`} disabled={busy} value={l.role} onChange={(e) => save(`/parties/${l.id}`, "PATCH", { role: e.target.value as LinkRole })}>
                  {LINK_ROLES.map((r) => <option key={r} value={r}>{LINK_ROLE_LABEL[r]}</option>)}
                </select>
              ) : <Pill tone="border-border text-ink-3">{LINK_ROLE_LABEL[l.role]}</Pill>}
              {l.role === "mentioned" ? <span className="text-xs text-attention">Tagged in the caption — say what it is to use it</span> : (
                <Check checked={l.verified} disabled={!caps.canManage || busy} onChange={(v) => save(`/parties/${l.id}`, "PATCH", { verified: v })}><span className={l.verified ? "text-success" : "text-attention"}>{l.verified ? "Verified part of this campaign" : "Not verified yet"}</span></Check>
              )}
              <span className="ml-auto flex flex-wrap gap-1.5">
                {caps.canManage && <button type="button" className="btn btn-sm" onClick={() => onWrite(l.party.id)}>Write a message</button>}
                {caps.canManage && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setRemoving(l)}>Remove</button>}
              </span>
            </div>
            <PartyPanel party={l.party} caps={caps} onChanged={onChanged} />
          </li>
        ))}
      </ul>
      {removing && (
        <Confirm title={`Remove ${partyName(removing.party)} from this lead?`} body="Its drafts for this lead are deleted. The party itself stays in the directory." confirmLabel="Remove" danger onClose={() => setRemoving(null)}
          onConfirm={async () => { await save(`/parties/${removing.id}`, "DELETE"); setRemoving(null); }} />
      )}
    </section>
  );
}

function ClientCard({ lead, canManage, save, busy }: { lead: OutreachLead; canManage: boolean; save: Save; busy: boolean }) {
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const { data: clients } = useClients();
  return (
    <section className="card p-4 min-w-0" aria-labelledby="lead-client">
      <h2 id="lead-client" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Client</h2>
      {lead.client ? (
        <div className="flex flex-wrap items-center gap-2">
          <Link href={`/clients/view?id=${lead.client.id}`} className="font-bold hover:text-indigo-light break-words">{lead.client.companyName}</Link>
          <Link href={`/quotes/edit?clientId=${lead.client.id}`} className="btn btn-ghost btn-sm">New quote</Link>
          {canManage && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => save("/client", "PUT", { clientId: null })}>Unlink</button>}
        </div>
      ) : (
        <>
          <p className="text-sm text-ink-3">Not a client yet. Link one when the conversation turns into business, to quote and bill from the Clients list.</p>
          {canManage && !picking && <button type="button" className="btn btn-ghost btn-sm mt-3" onClick={() => setPicking(true)}>Link a client</button>}
          {picking && (
            <div className="mt-3 grid grid-cols-1 gap-2">
              <select className="input w-full" aria-label="Client" defaultValue="" disabled={busy} onChange={async (e) => { if (e.target.value && (await save("/client", "PUT", { clientId: e.target.value }))) setPicking(false); }}>
                <option value="">Choose a client…</option>
                {(clients ?? []).map((c) => <option key={c.id} value={c.id}>{c.companyName}</option>)}
              </select>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCreating(true)}>Add a new client</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicking(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      )}
      {creating && <NewClientDialog quickFirst onClose={() => setCreating(false)} onCreated={async (c) => { setCreating(false); if (await save("/client", "PUT", { clientId: c.id })) setPicking(false); }} />}
    </section>
  );
}

function LeadView() {
  const params = useSearchParams();
  const router = useRouter();
  const id = params.get("id");
  const [poll, setPoll] = useState(false);
  const { data: lead, error, isLoading, mutate } = useLead(id, poll);
  const { data: cfg, error: cfgError, mutate: retryCfg } = useOutreachSettings();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [composeFor, setComposeFor] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Poll while a background read that CAN run is still queued (the post, a profile, a website), or an email is going out.
  const waiting = Boolean(lead && (readsPending(cfg?.capabilities, [lead.postRead, ...lead.links.map((l) => l.party.lookup)], lead.links.map((l) => l.party.siteScan)) || lead.messages.some((m) => m.status === "sending")));
  if (waiting !== poll) setPoll(waiting);

  if (!id) return <Empty title="No lead chosen." action={<Link href="/outreach" className="btn">All leads</Link>} />;
  // Only when there is nothing to show: a failed refresh of a page with data keeps the page (see RefreshFailed).
  if ((error && !lead) || (cfgError && !cfg)) return <LoadError error={error ?? cfgError} retry={() => { mutate(); retryCfg(); }} />;
  if (isLoading && !lead) return <Loading />;
  if (!lead || !cfg) return <Loading />;
  const caps = cfg.capabilities;

  const save: Save = async (path, method, body) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await apiFetch<OutreachLead>(`${OUTREACH}/leads/${lead.id}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      await mutate(r.data, { revalidate: false });
      return true;
    } catch (e) {
      setErr(errorSentence(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const title = lead.brand ? partyName(lead.brand) : lead.creator ? partyName(lead.creator) : "Lead";

  return (
    <>
      <PageHead kicker={`${LEAD_SOURCE_LABEL[lead.source]} · added ${fmtDate(lead.createdAt)}`} title={title}>
        {caps.canManage && (
          <select className="input w-auto" aria-label="Lead status" disabled={busy} value={lead.status} onChange={(e) => save("/status", "PUT", { status: e.target.value as LeadStatus })}>
            {LEAD_STATUSES.map((s) => <option key={s} value={s}>{LEAD_STATUS_LABEL[s]}</option>)}
          </select>
        )}
        {caps.canManage && <button type="button" className="btn" onClick={() => setComposeFor(lead.links.find((l) => l.role === "brand")?.party.id ?? lead.links[0]?.party.id ?? "")} disabled={!lead.links.length}>Write a message</button>}
        {caps.canManage && <button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(true)}>Delete</button>}
      </PageHead>
      <OutreachTabs />
      <p className="flex flex-wrap items-center gap-2 mb-4 -mt-1">
        <Pill tone={LEAD_STATUS_TONE[lead.status]}>{LEAD_STATUS_LABEL[lead.status]}</Pill>
        <Pill tone={CLASSIFICATION_TONE[lead.classification]}>{CLASSIFICATION_LABEL[lead.classification]}</Pill>
        {lead.creator && lead.brand && <span className="text-sm text-ink-3 break-words">with {partyName(lead.creator)}</span>}
        {lead.owner && <span className="text-sm text-ink-4">· {lead.owner}</span>}
      </p>
      {params.get("existing") && <p className="card p-3 mb-4 text-sm text-attention">This campaign was already a lead, so nothing new was added. Here it is.</p>}
      <OutreachNotices caps={caps} />
      {(error || cfgError) && <RefreshFailed retry={() => { mutate(); retryCfg(); }} />}
      {err && <p className="card p-3 mb-4 text-sm text-danger border-danger" role="alert">{err}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 grid grid-cols-1 gap-4 min-w-0">
          <CampaignCard lead={lead} canManage={caps.canManage} discovery={caps.discoveryEnabled} save={save} busy={busy} readWait={metaWaitReason(caps)} />
          <PartiesCard lead={lead} caps={caps} save={save} busy={busy} onChanged={() => mutate()} onWrite={setComposeFor} />
          <section className="min-w-0" aria-labelledby="lead-messages">
            <h2 id="lead-messages" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-2">Messages ({lead.messages.length})</h2>
            {lead.messages.length ? (
              <div className="grid grid-cols-1 gap-3">
                {lead.messages.map((m) => <MessageCard key={m.id} m={m} caps={caps} contacts={lead.links.find((l) => l.party.id === m.partyId)?.party.contacts} onChanged={() => mutate()} />)}
              </div>
            ) : <Empty title="No message yet." body="Write one to the brand, the creator's manager, the agency or the production house. Nothing is sent until it is approved." />}
          </section>
        </div>
        <div className="grid grid-cols-1 gap-4 min-w-0">
          <EvidenceCard lead={lead} canManage={caps.canManage} save={save} busy={busy} />
          <ClientCard lead={lead} canManage={caps.canManage} save={save} busy={busy} />
          <section className="card p-4 min-w-0" aria-labelledby="lead-activity">
            <h2 id="lead-activity" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Activity</h2>
            <ol className="grid grid-cols-1 gap-3 text-sm">
              {lead.events.map((e) => (
                <li key={e.id} className="min-w-0">
                  <p><b>{EVENT_LABEL[e.action] ?? e.action.replace(/_/g, " ")}</b> <span className="text-xs text-ink-4">{when(e.createdAt)}{e.actor ? ` · ${e.actor}` : ""}</span></p>
                  {e.note && <p className="text-ink-3 break-words">{e.note}</p>}
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>

      {composeFor !== null && (
        <Composer lead={lead} settings={cfg.settings} aiConfigured={caps.aiConfigured} initialPartyId={composeFor || undefined} onClose={() => setComposeFor(null)} onSaved={() => { setComposeFor(null); mutate(); }} />
      )}
      {confirmDelete && (
        <Confirm title="Delete this lead?" body="The lead, its drafts and its trail are removed. A lead with approved or sent messages can't be deleted: mark it Skipped or Lost instead." confirmLabel="Delete" danger onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            try {
              await apiFetch(`${OUTREACH}/leads/${lead.id}`, { method: "DELETE" });
              router.push("/outreach");
            } catch (e) {
              setErr(errorSentence(e));
              setConfirmDelete(false);
            }
          }} />
      )}
    </>
  );
}

/** Keyed by the id: moving to another lead starts with fresh state (no form carried over). */
function KeyedLeadView() {
  const id = useSearchParams().get("id") ?? "";
  return <LeadView key={id} />;
}

export default function OutreachLeadPage() {
  return <Suspense fallback={<Loading />}><KeyedLeadView /></Suspense>;
}
