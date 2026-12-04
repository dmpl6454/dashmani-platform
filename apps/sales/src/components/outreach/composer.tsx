"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { OUTREACH, partyName } from "@/lib/outreach";
import { CHANNELS, CHANNEL_LABEL, LINK_ROLE_LABEL, OUTREACH_LIMITS, type Channel, type OutreachLead, type OutreachSettings, type VariantView, type VariantsResponse } from "@dashmani/shared/src/outreach/types";
import { lintMessage } from "@dashmani/shared/src/outreach/personalise";
import { WideModal } from "./ui";

// Write one message for one recipient of a lead. The variations come from the server (every
// template whose variables all resolve from VERIFIED facts, plus AI ones on request); the checks
// under the editor are the shared rules, run here on every keystroke exactly as the server runs
// them at approval. Saving makes a DRAFT — nothing is sent from here.

export function Composer({ lead, settings, aiConfigured, initialPartyId, onClose, onSaved }: {
  lead: OutreachLead;
  settings: OutreachSettings;
  aiConfigured: boolean;
  initialPartyId?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const firstParty = initialPartyId ?? lead.links.find((l) => l.role === "brand")?.party.id ?? lead.links[0]?.party.id ?? "";
  const [partyId, setPartyId] = useState(firstParty);
  const [channel, setChannel] = useState<Channel>("email");
  const link = lead.links.find((l) => l.party.id === partyId);
  const emailContacts = useMemo(() => (link?.party.contacts ?? []).filter((c) => c.email && c.status !== "invalid" && !c.suppressed), [link]);
  const [contactId, setContactId] = useState("");
  const [resp, setResp] = useState<VariantsResponse | null>(null);
  /** The selection `resp` was loaded for: variations, facts and recipient checks are shown only for it. */
  const [respFor, setRespFor] = useState<string | null>(null);
  /** Why the last request for variations failed, and whether it was the AI one (Try again repeats the same request). */
  const [loadErr, setLoadErr] = useState<{ text: string; ai: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<VariantView | null>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const typed = useRef(false);
  const request = useRef(0);
  // The latest values, for a request that comes back after the person did something meanwhile
  // (picked a variation while the AI was writing): read after the await, not from the click's render.
  const latest = useRef({ picked: null as VariantView | null, writtenFor: "", resp: null as VariantsResponse | null, respFor: null as string | null });
  /** Who the editor's text was written for: a recipient, a channel and (for an email) a contact. */
  const sel = `${partyId}|${channel}|${channel === "email" ? contactId : ""}`;
  const [writtenFor, setWrittenFor] = useState(sel);
  // ⚠️ Text typed for one recipient or channel and then carried to another (an email's "Hi Rahul,"
  // saved as a DM to the brand) passes every text check. Save waits until it is replaced by a
  // variation for the new choice, or a person says it is meant for it.
  const stale = Boolean(body.trim()) && writtenFor !== sel;
  // ⚠️ Only what was loaded for THIS selection: after a failed request the previous recipient's
  // variations stayed on screen, and picking one saved them for the new one (review, 2026-12-02).
  const cur = resp && respFor === sel ? resp : null;
  latest.current = { picked, writtenFor, resp, respFor };

  // A sensible default recipient: a decision-maker with an address, else the first address. Chosen
  // again only when the party or the channel changes, or the chosen contact is gone: the lead page
  // refreshes while lookups run, and a refresh must not swap the contact a person picked.
  const lastChoice = useRef("");
  const hadContacts = useRef(false);
  useEffect(() => {
    const choice = `${partyId}|${channel}`;
    // The first addresses arriving (a website scan finishing while the composer is open) also pick one.
    const appeared = !hadContacts.current && emailContacts.length > 0;
    hadContacts.current = emailContacts.length > 0;
    if (choice === lastChoice.current && !appeared && (contactId === "" || emailContacts.some((c) => c.id === contactId))) return;
    lastChoice.current = choice;
    const best = emailContacts.find((c) => c.isDecisionMaker && c.status === "verified") ?? emailContacts.find((c) => c.status === "verified") ?? emailContacts[0];
    setContactId(channel === "email" ? best?.id ?? "" : "");
  }, [partyId, channel, emailContacts]); // eslint-disable-line react-hooks/exhaustive-deps

  function use(v: VariantView, forSel = sel) {
    setPicked(v);
    setSubject(v.subject ?? "");
    setBody(v.body);
    setWrittenFor(forSel);
    typed.current = false;
  }

  async function load(ai: boolean) {
    if (!partyId) return;
    const mine = ++request.current;
    const forSel = `${partyId}|${channel}|${channel === "email" ? contactId : ""}`;
    setLoadErr(null);
    if (ai) setAiBusy(true);
    else setLoading(true);
    try {
      const r = await apiFetch<VariantsResponse>(`${OUTREACH}/leads/${lead.id}/variants`, { method: "POST", body: JSON.stringify({ partyId, contactId: channel === "email" ? contactId || null : null, channel, ai }) });
      if (mine !== request.current) return;
      const now = latest.current;
      let data = r.data;
      // Asking the AI again for the same choice adds to its earlier variations; an answer with none
      // (the AI busy, or nothing passed the checks) keeps them.
      if (ai && now.respFor === forSel && now.resp) {
        const earlier = now.resp.variants.filter((v) => v.origin === "ai");
        if (earlier.length) {
          // ⚠️ The earlier ones keep their names and their places, so the one a person picked stays
          // picked; the new ones are numbered on from them and listed after (review, 2026-12-02).
          let n = Math.max(0, ...earlier.map((v) => Number(/(\d+)$/.exec(v.name)?.[1] ?? 0)));
          const fresh = data.variants.filter((v) => v.origin === "ai" && !earlier.some((e) => e.body === v.body)).map((v) => ({ ...v, name: `AI variation ${++n}` }));
          const variants = [...data.variants.filter((v) => v.origin !== "ai"), ...earlier, ...fresh];
          // ⚠️ The server only returns variations that passed every check. So when it returned some
          // and none is new, they are repeats, not failures: saying "none passed the checks" sent
          // people looking for a problem in their facts (review, 2026-12-03).
          const returned = data.variants.some((v) => v.origin === "ai");
          const note = returned
            ? "The new AI variations repeat ones already listed. Ask again for different ones."
            : data.ai.status === "ok"
              ? "None of the new AI variations passed the checks; the earlier ones are still listed."
              : `${data.ai.note ?? "The AI writer didn't answer."} The earlier AI variations are still listed.`;
          const ai = !fresh.length && data.ai.status !== "off" ? { ...data.ai, note } : data.ai;
          data = { ...data, variants, ai };
        }
      }
      setResp(data);
      setRespFor(forSel);
      // Never overwrite what a person has typed (if it was written for another choice, Save waits — see
      // `stale`), nor a variation they picked for this same choice: a Try again, or a second "Add AI
      // variations", reloads the same list (review, 2026-12-02).
      const pickedHere = now.picked !== null && now.writtenFor === forSel;
      if (!typed.current && !pickedHere && data.variants[0] && !ai) use(data.variants[0], forSel);
      if (!data.variants.length && !typed.current && !pickedHere) {
        setPicked(null);
        setSubject("");
        setBody("");
      }
    } catch (e) {
      if (mine === request.current) setLoadErr({ text: errorSentence(e), ai });
    } finally {
      if (mine === request.current) {
        setLoading(false);
        setAiBusy(false);
      }
    }
  }
  useEffect(() => {
    // A Save error was about the previous recipient or channel.
    setErr(null);
    load(false);
    // `load` reads the latest state itself; only a change of recipient or channel asks again.
  }, [partyId, channel, contactId]); // eslint-disable-line

  const textLint = useMemo(
    () => lintMessage({ channel, subject, body }, {
      campaignUrl: lead.url,
      approvedClaims: settings.approvedClaims,
      senderName: settings.senderName,
      parties: lead.links.map((l) => ({ name: l.party.displayName, nameVerified: l.party.nameVerified, handle: l.party.igHandle, linkVerified: l.verified, isRecipient: l.party.id === partyId })),
      contactNames: (link?.party.contacts ?? []).map((c) => c.name).filter((n): n is string => Boolean(n)),
      // An email must greet the contact it goes to, not another one.
      recipientContactName: channel === "email" ? (link?.party.contacts ?? []).find((c) => c.id === contactId)?.name ?? null : null,
    }),
    [channel, subject, body, settings, lead.links, lead.url, partyId, link, contactId],
  );
  // The text checks run here on every keystroke; what only the server knows about the recipient (the
  // do-not-contact list, the address, a recent email, a closed lead) comes with the variations.
  const lint = useMemo(() => {
    const extra = cur && !loading ? cur.recipient : { errors: [], warnings: [] };
    const has = (list: Array<{ code: string; message: string }>, x: { code: string; message: string }) => list.some((y) => y.code === x.code && y.message === x.message);
    return {
      errors: [...textLint.errors, ...extra.errors.filter((x) => !has(textLint.errors, x))],
      warnings: [...textLint.warnings, ...extra.warnings.filter((x) => !has(textLint.warnings, x))],
    };
  }, [textLint, cur, loading]);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      const unchanged = picked && picked.body === body && (picked.subject ?? "") === subject;
      await apiFetch(`${OUTREACH}/leads/${lead.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ partyId, contactId: channel === "email" ? contactId || null : null, channel, subject: channel === "email" ? subject : null, body, origin: unchanged ? picked!.origin : "manual", templateKey: unchanged ? picked!.templateKey : null }),
      });
      onSaved();
    } catch (e) {
      setErr(errorSentence(e));
      setSaving(false);
    }
  }

  const known = cur ? Object.entries(cur.variables).filter(([, v]) => v.value != null) : [];
  const unknown = cur ? Object.entries(cur.variables).filter(([, v]) => v.value == null) : [];
  const limit = channel === "email" ? OUTREACH_LIMITS.emailBodyMax : OUTREACH_LIMITS.dmMax;

  return (
    <WideModal title="Write a message" onClose={onClose}>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="block min-w-0">
          <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">To</span>
          <select className="input w-full" value={partyId} onChange={(e) => setPartyId(e.target.value)}>
            {lead.links.map((l) => <option key={l.id} value={l.party.id}>{partyName(l.party)} · {LINK_ROLE_LABEL[l.role]}{l.verified ? "" : " (not verified)"}</option>)}
          </select>
        </label>
        <label className="block min-w-0">
          <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Channel</span>
          <select className="input w-full" value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
            {CHANNELS.map((c) => <option key={c} value={c}>{CHANNEL_LABEL[c]}{c === "instagram_dm" ? " (you send it)" : ""}</option>)}
          </select>
        </label>
        {channel === "email" ? (
          <label className="block min-w-0">
            <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Contact</span>
            <select className="input w-full" value={contactId} onChange={(e) => setContactId(e.target.value)}>
              <option value="">{emailContacts.length ? "Choose a contact…" : "No email contact yet"}</option>
              {emailContacts.map((c) => <option key={c.id} value={c.id}>{c.name ? `${c.name} · ` : ""}{c.email}{c.status === "candidate" ? " (not verified)" : ""}</option>)}
            </select>
          </label>
        ) : (
          <div className="min-w-0">
            <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Instagram</span>
            <p className="text-sm break-all pt-2">{link?.party.igHandle ? `@${link.party.igHandle}` : <span className="text-attention">No handle on file</span>}</p>
          </div>
        )}
      </div>
      {channel === "email" && !emailContacts.length && <p className="text-sm text-attention">This party has no usable email address yet. Add a contact on the lead, or write an Instagram message instead. You can still save a draft.</p>}

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 min-w-0">
        <section className="lg:col-span-2 min-w-0" aria-label="Variations">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h3 className="text-[11px] uppercase tracking-[0.12em] text-ink-3 font-bold">Variations</h3>
            <button type="button" className="btn btn-ghost btn-sm" disabled={aiBusy || loading || !aiConfigured} title={aiConfigured ? undefined : "AI variations aren't set up on this server"} onClick={() => load(true)}>
              {aiBusy ? "Writing…" : "Add AI variations"}
            </button>
          </div>
          {loading && !cur ? <p className="text-sm text-ink-3 flex items-center gap-2"><span className="spinner" aria-hidden /> Looking at what is verified…</p> : null}
          {loadErr && !loading && (
            <p className="text-sm text-danger" role="alert">
              {loadErr.text}
              <button type="button" className="btn btn-ghost btn-sm ml-2" onClick={() => load(loadErr.ai)}>Try again</button>
            </p>
          )}
          {/* On a phone the list scrolls inside its own box, so the editor below is never a dozen cards away. */}
          <ul className="grid grid-cols-1 gap-2 max-h-[44vh] overflow-y-auto lg:max-h-none lg:overflow-visible">
            {cur?.variants.map((v, i) => {
              const on = picked?.body === v.body && (picked?.subject ?? null) === (v.subject ?? null);
              return (
                <li key={`${v.name}${i}`}>
                  <button type="button" onClick={() => use(v)} aria-pressed={on}
                    className={`w-full text-left p-3 border-2 min-w-0 ${on ? "border-indigo bg-indigo-soft/40" : "border-border hover:border-white/50"}`}>
                    <span className="block text-xs font-bold mb-1">{v.name}{v.origin === "ai" ? " · AI" : ""}</span>
                    <span className="block text-xs text-ink-3 whitespace-pre-wrap break-words max-h-24 overflow-hidden">{v.body}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {cur && !cur.variants.length && <p className="text-sm text-ink-3">No template fits what is verified so far. Write the message by hand, or verify more below.</p>}
          {cur?.ai.note && <p className="text-xs text-ink-3 mt-2">{cur.ai.note}</p>}
          {cur && cur.unusable.length > 0 && (
            <details className="mt-3">
              <summary className="text-xs text-ink-3 cursor-pointer">{cur.unusable.length} more template{cur.unusable.length === 1 ? "" : "s"} need{cur.unusable.length === 1 ? "s" : ""} something first</summary>
              <ul className="mt-2 grid grid-cols-1 gap-2 text-xs">
                {cur.unusable.map((u) => <li key={u.templateKey} className="card-inset p-2"><b>{u.name}</b><span className="block text-ink-3">{u.why.join(" ")}</span></li>)}
              </ul>
            </details>
          )}
        </section>

        <section className="lg:col-span-3 min-w-0 grid grid-cols-1 gap-3 content-start" aria-label="Editor">
          {channel === "email" && (
            <label className="block">
              <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Subject</span>
              <input className="input w-full" value={subject} maxLength={OUTREACH_LIMITS.subjectMax} onChange={(e) => { typed.current = true; setSubject(e.target.value); }} />
            </label>
          )}
          {/* The counter sits beside the label, not inside it: a screen reader should hear "Message", not "Message 193 / 4000". */}
          <div className="block">
            <div className="flex justify-between text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">
              <label htmlFor="outreach-body">Message</label>
              <span id="outreach-body-count" className={`tabular-nums ${body.length > limit ? "text-danger" : ""}`}>{body.length} / {limit}</span>
            </div>
            <textarea id="outreach-body" aria-describedby="outreach-body-count" className="input w-full font-mono text-[13px] leading-relaxed" rows={12} value={body} onChange={(e) => { typed.current = true; if (!body.trim()) setWrittenFor(sel); setBody(e.target.value); }} />
          </div>
          {stale && !loading && (
            <div className="card-inset p-3 text-sm text-attention" role="status">
              This text was written for another recipient or channel. Pick a variation on the left, or keep it if it is meant for this one.
              <button type="button" className="btn btn-ghost btn-sm ml-2" onClick={() => setWrittenFor(sel)}>Keep my text</button>
            </div>
          )}
          {lint.errors.length > 0 && <ul className="grid grid-cols-1 gap-1 text-sm text-danger" role="alert">{lint.errors.map((e) => <li key={`${e.code}${e.message}`}>✕ {e.message}</li>)}</ul>}
          {lint.warnings.length > 0 && <ul className="grid grid-cols-1 gap-1 text-sm text-attention">{lint.warnings.map((w) => <li key={`${w.code}${w.message}`}>! {w.message}</li>)}</ul>}
          {body.trim() && !lint.errors.length && !lint.warnings.length && <p className="text-sm text-success">Passes every check.</p>}
          <p className="text-xs text-ink-3">{lint.errors.length ? "It can be saved as a draft, but it can't be approved until the points in red are fixed." : lint.warnings.length ? "The approver has to read and tick each warning." : channel === "email" ? "Saving makes a draft. An approved email is sent from the outreach mailbox." : "Saving makes a draft. Once approved you copy it and send it on Instagram yourself."}</p>
        </section>
      </div>

      {cur && (
        <details>
          <summary className="text-xs text-ink-3 cursor-pointer">What a message may say about this campaign ({known.length} known, {unknown.length} not yet)</summary>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 mt-2 text-xs">
            {known.map(([k, v]) => <p key={k} className="min-w-0 break-words"><code className="text-indigo-light">{`{${k}}`}</code> {v.value}</p>)}
            {unknown.map(([k, v]) => <p key={k} className="min-w-0 break-words text-ink-3"><code>{`{${k}}`}</code> — {v.why}</p>)}
          </div>
        </details>
      )}

      {err && <p className="text-sm text-danger" role="alert">{err}</p>}
      <div className="flex flex-wrap gap-2">
        {/* Not while the variations for a new recipient or channel are on their way: the text still on screen was written for the previous one. */}
        <button type="button" className="btn" disabled={saving || loading || stale || !body.trim() || !partyId} onClick={save} aria-live="polite">{saving ? "Saving…" : "Save draft"}</button>
        <button type="button" className="btn btn-ghost" disabled={saving} onClick={onClose}>Cancel</button>
      </div>
    </WideModal>
  );
}
