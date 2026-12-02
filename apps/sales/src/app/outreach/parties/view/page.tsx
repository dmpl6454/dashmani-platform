"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { fmtDate } from "@/lib/format";
import { CLASSIFICATION_TONE, LEAD_STATUS_TONE, MESSAGE_STATUS_LABEL, MESSAGE_STATUS_TONE, OUTREACH, partyName, readsPending, useOutreachSettings, useParty } from "@/lib/outreach";
import { CHANNEL_LABEL, CLASSIFICATION_LABEL, LEAD_STATUS_LABEL, LINK_ROLE_LABEL, partyKindLabel } from "@dashmani/shared/src/outreach/types";
import { Confirm, Empty, LoadError, Loading, PageHead } from "@/components/sales-ui";
import { Check, OutreachTabs, Pill, RefreshFailed } from "@/components/outreach/ui";
import { ContactRoleOptions, PartyPanel } from "@/components/outreach/party-panel";

// One party: who it is, its contacts, every campaign it took part in, and who it works with
// (the relationship map). Static export → ?id=.

function PartyView() {
  const id = useSearchParams().get("id");
  const router = useRouter();
  const [poll, setPoll] = useState(false);
  const { data, error, isLoading, mutate } = useParty(id, poll);
  const { data: cfg, error: cfgError, mutate: retryCfg } = useOutreachSettings();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const waiting = Boolean(data && readsPending(cfg?.capabilities, [data.party.lookup], [data.party.siteScan]));
  if (waiting !== poll) setPoll(waiting);

  if (!id) return <Empty title="No party chosen." action={<Link href="/outreach/parties" className="btn">All parties</Link>} />;
  if ((error && !data) || (cfgError && !cfg)) return <LoadError error={error ?? cfgError} retry={() => { mutate(); retryCfg(); }} />;
  if ((isLoading && !data) || !data || !cfg) return <Loading />;
  const { party } = data;
  const caps = cfg.capabilities;

  async function patch(body: unknown) {
    setBusy(true);
    setErr(null);
    try {
      await apiFetch(`${OUTREACH}/parties/${party.id}`, { method: "PATCH", body: JSON.stringify(body) });
      await mutate();
    } catch (e) {
      setErr(errorSentence(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead kicker={partyKindLabel(party)} title={partyName(party)}>
        {caps.canManage && !data.campaigns.length && <button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(true)}>Delete</button>}
      </PageHead>
      <OutreachTabs />
      {(error || cfgError) && <RefreshFailed retry={() => { mutate(); retryCfg(); }} />}
      {err && <p className="card p-3 mb-4 text-sm text-danger border-danger" role="alert">{err}</p>}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 grid grid-cols-1 gap-4 min-w-0">
          <section className="card p-4 min-w-0"><ContactRoleOptions /><PartyPanel party={party} caps={caps} onChanged={() => mutate()} linkToPage={false} /></section>
          <section className="card p-4 min-w-0" aria-labelledby="party-campaigns">
            <h2 id="party-campaigns" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Campaigns ({data.campaigns.length})</h2>
            {data.campaigns.length ? (
              <ul className="grid grid-cols-1 gap-3">
                {data.campaigns.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm min-w-0">
                    <Link href={`/outreach/view?id=${c.id}`} className="font-bold hover:text-indigo-light break-words">{c.brand ? partyName(c.brand) : "Campaign"}{c.creator ? ` × ${partyName(c.creator)}` : ""}</Link>
                    <span className="text-xs text-ink-3">{c.postedOn ? fmtDate(c.postedOn) : "date not known"} · as {LINK_ROLE_LABEL[c.role].toLowerCase()}{c.verified ? "" : " (not verified)"}</span>
                    <span className="ml-auto flex flex-wrap gap-1.5"><Pill tone={CLASSIFICATION_TONE[c.classification]}>{CLASSIFICATION_LABEL[c.classification]}</Pill><Pill tone={LEAD_STATUS_TONE[c.status]}>{LEAD_STATUS_LABEL[c.status]}</Pill></span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-ink-3">Not part of any lead yet.</p>}
          </section>
          {data.messages.length > 0 && (
            <section className="card p-4 min-w-0" aria-labelledby="party-messages">
              <h2 id="party-messages" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Messages to them</h2>
              <ul className="grid grid-cols-1 gap-2 text-sm">
                {data.messages.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-2 min-w-0">
                    <Pill tone={MESSAGE_STATUS_TONE[m.status]}>{MESSAGE_STATUS_LABEL[m.status]}</Pill>
                    <Link href={`/outreach/view?id=${m.campaignId}`} className="underline hover:text-white break-words">{CHANNEL_LABEL[m.channel]}{m.subject ? ` — ${m.subject}` : ""}</Link>
                    <span className="text-xs text-ink-4">{fmtDate(m.sentAt ?? m.createdAt)}{m.repliedAt ? " · replied" : ""}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 min-w-0">
          <section className="card p-4 min-w-0" aria-labelledby="party-related">
            <h2 id="party-related" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Works with</h2>
            {data.related.length ? (
              <ul className="grid grid-cols-1 gap-2 text-sm">
                {data.related.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-baseline gap-x-2 min-w-0">
                    <Link href={`/outreach/parties/view?id=${r.id}`} className="font-bold hover:text-indigo-light break-words">{partyName(r)}</Link>
                    <span className="text-xs text-ink-3">{partyKindLabel(r)} · {r.campaigns} campaign{r.campaigns === 1 ? "" : "s"} together</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-ink-3">Nobody else has appeared in a campaign with them yet.</p>}
          </section>
          {caps.canManage && (
            <section className="card p-4 min-w-0" aria-labelledby="party-dnc">
              <h2 id="party-dnc" className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold mb-3">Do not contact</h2>
              <Check checked={party.doNotContactFlag} disabled={busy || (party.doNotContactFlag && !caps.canAdmin)} onChange={(v) => patch({ doNotContact: v, doNotContactReason: v ? reason || null : null })}>
                Never write to this party <span className="text-ink-4">— nothing can be approved for them, and anything already approved is cancelled before it goes</span>
              </Check>
              {!party.doNotContactFlag && <input className="input w-full mt-3" placeholder="Why (optional)" aria-label="Reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />}
              {party.doNotContactFlag && party.doNotContactReason && <p className="text-sm text-ink-3 mt-2 break-words">{party.doNotContactReason}</p>}
              {party.doNotContactFlag && !caps.canAdmin && <p className="text-xs text-ink-4 mt-2">Only an admin can take a party off do-not-contact.</p>}
              {party.handleSuppressed && (
                <p className="text-sm text-ink-3 mt-2 break-words">
                  @{party.igHandle} is on the <Link href="/outreach/settings#set-dnc" className="underline hover:text-white">do-not-contact list</Link>, so nobody at this party can be written to until an admin removes it there.
                </p>
              )}
            </section>
          )}
        </div>
      </div>
      {confirmDelete && (
        <Confirm title={`Delete ${partyName(party)}?`} body="The party and its contacts are removed from the directory." confirmLabel="Delete" danger onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            try {
              await apiFetch(`${OUTREACH}/parties/${party.id}`, { method: "DELETE" });
              router.push("/outreach/parties");
            } catch (e) {
              setErr(errorSentence(e));
              setConfirmDelete(false);
            }
          }} />
      )}
    </>
  );
}

/**
 * Keyed by the id: "Works with" moves to another party on the same page, and without a remount an
 * Edit form or the do-not-contact reason typed for one party would be saved onto the next.
 */
function KeyedPartyView() {
  const id = useSearchParams().get("id") ?? "";
  return <PartyView key={id} />;
}

export default function OutreachPartyPage() {
  return <Suspense fallback={<Loading />}><KeyedPartyView /></Suspense>;
}
