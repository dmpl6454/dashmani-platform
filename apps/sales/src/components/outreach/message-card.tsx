"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, apiFetch } from "@/lib/api";
import { errorSentence } from "@/lib/messages";
import { todayIST } from "@/lib/format";
import { when } from "@/lib/links";
import { MESSAGE_STATUS_LABEL, MESSAGE_STATUS_TONE, OUTREACH, copyText } from "@/lib/outreach";
import { CHANNEL_LABEL, REPLY_OUTCOMES, REPLY_OUTCOME_LABEL, type OutreachCapabilities, type OutreachContactView, type OutreachMessageView, type ReplyOutcome } from "@dashmani/shared/src/outreach/types";
import { igDmUrl, igProfileUrl } from "@dashmani/shared/src/outreach/handles";
import { warningKey } from "@dashmani/shared/src/outreach/personalise";
import { Check, Pill } from "./ui";

// One message and everything a person can do with it in its current state. The rule on screen is
// the server's: Approve stays disabled until there is no error and every warning is ticked.

export function MessageCard({ m, caps, contacts, onChanged, context, select }: {
  m: OutreachMessageView;
  caps: OutreachCapabilities;
  /** The recipient party's contacts, to change who an email draft goes to. */
  contacts?: OutreachContactView[];
  onChanged: () => void;
  context?: ReactNode;
  select?: { checked: boolean; onChange: (v: boolean) => void };
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Each warning is ticked on its own (its code AND its words). Only "Send again" starts from what
  // was ticked at approval (every warning names its situation, so an old tick covers only the same
  // one); a draft always starts with nothing ticked (review, 2026-12-02).
  const seedAck = (x: OutreachMessageView) => (x.status === "failed" ? x.ackedWarnings ?? [] : []);
  const [ack, setAck] = useState<string[]>(seedAck(m));
  const [editing, setEditing] = useState(false);
  const formOf = (x: OutreachMessageView) => ({ subject: x.subject ?? "", body: x.body, contactId: x.contactId ?? "" });
  const [draft, setDraft] = useState(() => formOf(m));
  // ⚠️ The message as it was when Edit was pressed: Save sends only what the person changed, so a
  // subject or a recipient a teammate changed meanwhile is never written back, and a contact that
  // was removed meanwhile can't make every Save fail (review, 2026-12-02).
  const [base, setBase] = useState(() => formOf(m));
  const [clash, setClash] = useState<string | null>(null);
  // What the last Save stored, until the page's refresh brings that version: Edit reopens it, and the
  // card shows it, instead of the text from before the save (review, 2026-12-02).
  const [saved, setSaved] = useState<{ form: ReturnType<typeof formOf>; version: string } | null>(null);
  const pending = saved && Date.parse(saved.version) > Date.parse(m.updatedAt) ? saved : null;
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState<{ note: string; outcome: ReplyOutcome; repliedOn: string; optOut: boolean }>({ note: "", outcome: "interested", repliedOn: todayIST(), optOut: false });

  // The card is keyed by the message id, so it outlives a refresh: a new version of the message
  // resets the ticks and (unless it is being edited) the draft text, while the error a person was
  // just shown, and the text they were editing, stay on screen.
  const version = useRef(m.updatedAt);
  useEffect(() => {
    if (version.current === m.updatedAt) return;
    version.current = m.updatedAt;
    setAck(seedAck(m));
    if (saved && Date.parse(m.updatedAt) >= Date.parse(saved.version)) setSaved(null);
    const next = formOf(m);
    if (!editing) {
      setDraft(next);
      setBase(next);
      return;
    }
    // Being edited: a field the person left alone follows the new version; one they changed stays
    // theirs, and they are told when the new version changed it too. A version that holds what they
    // typed (their own save, whose answer was lost) is no clash.
    const nextDraft = { ...draft };
    const nextBase = { ...base };
    const both: string[] = [];
    for (const k of ["subject", "body", "contactId"] as const) {
      if (draft[k] === base[k]) {
        nextDraft[k] = next[k];
        nextBase[k] = next[k];
      } else if (next[k] === draft[k]) nextBase[k] = next[k];
      else if (next[k] !== base[k]) both.push(k === "body" ? "text" : k === "contactId" ? "recipient" : "subject");
    }
    setDraft(nextDraft);
    setBase(nextBase);
    const notes: string[] = [];
    if (both.length) notes.push(`Someone else changed the ${both.join(" and ")} while you were editing. Saving replaces their change with yours.`);
    // ⚠️ A recipient changed by someone else while the person rewrites the text: say so, or the
    // saved email would greet one contact and go to another (review, 2026-12-02).
    if (draft.contactId === base.contactId && next.contactId !== base.contactId && (draft.body !== base.body || draft.subject !== base.subject)) {
      // A contact found by a website scan has no name: name its address.
      notes.push(`Someone else changed who it goes to: ${m.contactName ?? m.toAddress ?? "nobody yet"}. Check the greeting before saving.`);
    }
    if (notes.length) setClash(notes.join(" "));
  }, [m.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const isEmail = m.channel === "email";
  /** Handed to the mail server with no clear answer: it may have gone out. It stays a record. */
  const mayHaveGone = isEmail && m.status !== "sent" && Boolean(m.sentAt);
  const allRead = m.lint.warnings.every((w) => ack.includes(warningKey(w)));
  const to = isEmail ? m.toAddress ?? "no address yet" : m.toHandle ? `@${m.toHandle}` : "no handle";
  /** Only addresses that can be approved: not marked wrong, not on the do-not-contact list. */
  const options = contacts?.filter((c) => c.email && ((c.status !== "invalid" && !c.suppressed) || c.id === m.contactId)) ?? [];
  // A contact chosen earlier that is no longer an option reads as none chosen (and is saved as none).
  const chosen = options.some((c) => c.id === draft.contactId) ? draft.contactId : "";
  const changes = (): Record<string, string | null> => {
    const out: Record<string, string | null> = {};
    if (draft.body !== base.body) out.body = draft.body;
    if (isEmail && draft.subject !== base.subject) out.subject = draft.subject;
    // Only when the person picked another one; a pick that is no longer an option is saved as none.
    if (isEmail && contacts && draft.contactId !== base.contactId) out.contactId = chosen || null;
    return out;
  };
  const startEdit = () => {
    const now = pending?.form ?? formOf(m);
    setDraft(now);
    setBase(now);
    setClash(null);
    setErr(null);
    setNote(null);
    setEditing(true);
  };
  const stopEdit = () => {
    setEditing(false);
    setDraft(formOf(m));
    setBase(formOf(m));
    setClash(null);
    setErr(null);
  };

  async function act(key: string, path: string, body?: unknown, method = "POST", after?: string) {
    setBusy(key);
    setErr(null);
    setNote(null);
    try {
      const r = await apiFetch<OutreachMessageView>(`${OUTREACH}/messages/${m.id}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      if (key === "save" && r?.data?.updatedAt) setSaved({ form: formOf(r.data), version: r.data.updatedAt });
      if (after) setNote(after);
      setEditing(false);
      setReplying(false);
      onChanged();
    } catch (e) {
      setErr(errorSentence(e));
      // Refused because something changed (the draft, a new warning, its state): show it as it is now,
      // so there is something new to read or tick instead of a button that keeps failing.
      if (e instanceof ApiError && e.status === 409) onChanged();
    } finally {
      setBusy(null);
    }
  }
  const copy = async (text: string, what: string) => setNote((await copyText(text)) ? `${what} copied.` : "Couldn't copy — select the text and copy it by hand.");

  return (
    <article className="card p-4 min-w-0" aria-label={`${CHANNEL_LABEL[m.channel]} to ${m.partyName}`}>
      {context}
      <header className="flex flex-wrap items-center gap-2 mb-3">
        {select && m.status === "draft" && (
          <input type="checkbox" aria-label="Select for bulk approval" checked={select.checked} onChange={(e) => select.onChange(e.target.checked)} />
        )}
        <Pill tone={MESSAGE_STATUS_TONE[m.status]}>{MESSAGE_STATUS_LABEL[m.status]}</Pill>
        <span className="text-sm font-bold">{CHANNEL_LABEL[m.channel]}</span>
        <span className="text-sm text-ink-3 min-w-0 break-all">to {m.partyName}{m.contactName ? ` · ${m.contactName}` : ""} · {to}</span>
        <span className="ml-auto text-xs text-ink-4">{m.origin === "ai" ? "AI variation" : m.origin === "template" ? "From a template" : "Written by hand"}{m.createdBy ? ` · ${m.createdBy}` : ""}</span>
      </header>

      {editing ? (
        <div className="grid grid-cols-1 gap-3">
          {isEmail && (
            <>
              {contacts ? (
                <label className="block">
                  <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Goes to</span>
                  <select className="input w-full" value={chosen} onChange={(e) => setDraft((d) => ({ ...d, contactId: e.target.value }))}>
                    <option value="">Choose a contact…</option>
                    {options.map((c) => <option key={c.id} value={c.id}>{c.name ? `${c.name} · ` : ""}{c.email}{c.status !== "verified" ? ` (${c.status})` : ""}</option>)}
                  </select>
                </label>
              ) : (
                <p className="text-sm"><span className="text-ink-3">Goes to:</span> <span className="break-all">{m.contactName ? `${m.contactName} · ` : ""}{m.toAddress ?? "no address yet"}</span> <span className="text-ink-4">— change the contact on the lead's page</span></p>
              )}
              <label className="block">
                <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Subject</span>
                <input className="input w-full" value={draft.subject} maxLength={150} onChange={(e) => setDraft((d) => ({ ...d, subject: e.target.value }))} />
              </label>
            </>
          )}
          <label className="block">
            <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Message</span>
            <textarea className="input w-full font-mono text-[13px] leading-relaxed" rows={10} value={draft.body} onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))} />
          </label>
          {clash && <p className="text-sm text-attention" role="status">{clash}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-sm" disabled={busy !== null || !draft.body.trim()} onClick={() => (Object.keys(changes()).length ? act("save", "", changes(), "PATCH", "Saved.") : stopEdit())}>{busy === "save" ? "Saving…" : "Save"}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={stopEdit}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          {isEmail && <p className="text-sm mb-2"><span className="text-ink-3">Subject:</span> <b className="break-words">{(pending ? pending.form.subject : m.subject) || "—"}</b></p>}
          <pre className="card-inset p-3 text-[13px] leading-relaxed whitespace-pre-wrap break-words font-sans">{pending ? pending.form.body : m.body}</pre>
        </>
      )}

      {m.lint.errors.length > 0 && (
        <ul className="mt-3 grid grid-cols-1 gap-1 text-sm text-danger" role="alert">
          {m.lint.errors.map((e) => <li key={`${e.code}${e.message}`}>✕ {e.message}</li>)}
        </ul>
      )}
      {m.lint.warnings.length > 0 && (m.status === "draft" || m.status === "failed") && (
        <div className="mt-3 grid grid-cols-1 gap-1.5">
          {m.lint.warnings.map((w) => (
            caps.canApprove ? (
              <Check key={`${w.code}${w.message}`} checked={ack.includes(warningKey(w))} onChange={(v) => setAck((a) => (v ? [...new Set([...a, warningKey(w)])] : a.filter((x) => x !== warningKey(w))))}>
                <span className="text-attention">{w.message}</span> <span className="text-ink-4">— I've read this</span>
              </Check>
            ) : <p key={`${w.code}${w.message}`} className="text-sm text-attention">! {w.message}</p>
          ))}
        </div>
      )}

      {m.lastError && m.status !== "sent" && <p className="mt-3 text-sm text-attention">{m.lastError}</p>}
      {m.status === "sent" && <p className="mt-3 text-xs text-ink-3">Sent {when(m.sentAt)}{m.sentByHand ? ` by ${m.sentBy ?? "a team member"} (by hand)` : " from the outreach mailbox"}{m.approvedBy ? ` · approved by ${m.approvedBy}` : ""}</p>}
      {m.repliedAt && (
        <div className="mt-3 card-inset p-3 text-sm">
          <p className="text-success font-bold">Reply logged {when(m.repliedAt)}{m.replyOutcome ? ` · ${REPLY_OUTCOME_LABEL[m.replyOutcome]}` : ""}</p>
          {m.replyNote && <p className="mt-1 whitespace-pre-wrap break-words text-ink-2">{m.replyNote}</p>}
        </div>
      )}

      {replying && (
        <form className="mt-3 grid grid-cols-1 gap-3 card-inset p-3" onSubmit={(e) => { e.preventDefault(); act("reply", "/reply", reply, "POST", "Reply logged."); }}>
          <label className="block">
            <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">What they said</span>
            <textarea className="input w-full" rows={3} value={reply.note} onChange={(e) => setReply((r) => ({ ...r, note: e.target.value }))} autoFocus />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Outcome</span>
              <select className="input w-full" value={reply.outcome} onChange={(e) => setReply((r) => ({ ...r, outcome: e.target.value as ReplyOutcome }))}>
                {REPLY_OUTCOMES.map((o) => <option key={o} value={o}>{REPLY_OUTCOME_LABEL[o]}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="block text-[11px] uppercase tracking-[0.1em] text-ink-3 mb-1">Replied on</span>
              <input type="date" className="input w-full" max={todayIST()} value={reply.repliedOn} onChange={(e) => setReply((r) => ({ ...r, repliedOn: e.target.value }))} />
            </label>
          </div>
          <Check checked={reply.optOut} onChange={(v) => setReply((r) => ({ ...r, optOut: v }))}>They asked not to be contacted again <span className="text-ink-4">— puts the address and the handle on the do-not-contact list and cancels anything still waiting for them</span></Check>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn btn-sm" disabled={busy !== null || !reply.note.trim()}>{busy === "reply" ? "Saving…" : "Log reply"}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReplying(false)}>Cancel</button>
          </div>
        </form>
      )}

      {!editing && !replying && (
        <footer className="mt-4 flex flex-wrap items-center gap-2">
          {m.status === "draft" && (
            <>
              {caps.canApprove
                ? <button type="button" className="btn btn-sm" disabled={busy !== null || m.lint.errors.length > 0 || !allRead} onClick={() => act("approve", "/approve", { ack, seen: m.updatedAt }, "POST", isEmail && caps.emailConfigured ? "Approved. It goes out in the sending hours." : "Approved.")} aria-live="polite">{busy === "approve" ? "Approving…" : "Approve"}</button>
                : <span className="text-xs text-ink-3">Waiting for an approver.</span>}
              {caps.canManage && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={startEdit}>Edit</button>}
              {caps.canManage && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("delete", "", undefined, "DELETE")}>Delete</button>}
            </>
          )}
          {/* ⚠️ Approved, but something changed since (the recipient went on the do-not-contact list, a link
              was un-verified, the contact's address changed). The email sender re-checks before it sends;
              a DM has no sender, so this card is the only guard: no copy, no chat link, no mail-app link. */}
          {m.status === "approved" && caps.canManage && m.lint.errors.length > 0 && (
            <>
              {/* The reason is already listed in red above. */}
              <span className="text-sm text-danger basis-full">This can't go out any more. Take the approval back to change it.</span>
              <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => act("unapprove", "/unapprove", {}, "POST")}>Take back approval</button>
            </>
          )}
          {m.status === "approved" && caps.canManage && m.lint.errors.length === 0 && (
            <>
              {isEmail ? (
                <>
                  <span className="text-xs text-ink-3">{caps.emailConfigured ? "Queued: the outreach mailbox sends it in the sending hours." : "Email sending isn't set up here. Send it from your own mailbox, then mark it as sent."}</span>
                  {!caps.emailConfigured && m.toAddress && <a className="btn btn-sm" href={`mailto:${m.toAddress}?subject=${encodeURIComponent(m.subject ?? "")}&body=${encodeURIComponent(m.emailText ?? m.body)}`}>Open in my mail app</a>}
                  {/* With the line on how to stop and the postal address, exactly as the mailbox would send it. */}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => copy(m.emailText ?? m.body, "Message")}>Copy message</button>
                </>
              ) : (
                <>
                  <button type="button" className="btn btn-sm" onClick={() => copy(m.body, "Message")}>Copy message</button>
                  {m.toHandle && <a className="btn btn-ghost btn-sm" href={igDmUrl(m.toHandle)} target="_blank" rel="noopener noreferrer">Open Instagram chat ↗</a>}
                  {m.toHandle && <a className="btn btn-ghost btn-sm" href={igProfileUrl(m.toHandle)} target="_blank" rel="noopener noreferrer">Profile ↗</a>}
                </>
              )}
              {(!isEmail || !caps.emailConfigured) && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("sent", "/mark-sent", {}, "POST", "Marked as sent.")}>{busy === "sent" ? "Saving…" : "Mark as sent"}</button>}
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("unapprove", "/unapprove", {}, "POST")}>Take back approval</button>
            </>
          )}
          {m.status === "sending" && <span className="inline-flex items-center gap-2 text-xs text-ink-3"><span className="spinner" aria-hidden /> Being sent…</span>}
          {m.status === "sent" && caps.canManage && !m.repliedAt && <button type="button" className="btn btn-sm" onClick={() => setReplying(true)}>Log a reply</button>}
          {m.status === "sent" && caps.canManage && m.repliedAt && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                // Start from the reply as logged — its outcome and its day — not from the defaults.
                setReply({ note: m.replyNote ?? "", outcome: m.replyOutcome ?? "other", repliedOn: new Date(Date.parse(m.repliedAt!) + 330 * 60_000).toISOString().slice(0, 10), optOut: false });
                setReplying(true);
              }}
            >
              Change the reply
            </button>
          )}
          {/* ⚠️ May have gone out: never back to a draft (its address could be changed) and never
              deleted. A person checks the mailbox's Sent folder and records what happened. */}
          {m.status === "failed" && caps.canManage && mayHaveGone && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => act("went", "/went-out", {}, "POST", "Recorded as sent.")}>{busy === "went" ? "Saving…" : "It went out"}</button>
              {caps.canApprove && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null || m.lint.errors.length > 0 || !allRead} onClick={() => act("retry", "/retry", { ack }, "POST", "Queued again.")}>{busy === "retry" ? "Queuing…" : "It didn't — send again"}</button>}
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("cancel", "/cancel", {}, "POST")}>Cancel it</button>
            </>
          )}
          {m.status === "failed" && caps.canManage && !mayHaveGone && (
            <>
              {caps.canApprove && <button type="button" className="btn btn-sm" disabled={busy !== null || m.lint.errors.length > 0 || !allRead} onClick={() => act("retry", "/retry", { ack }, "POST", "Queued again.")}>{busy === "retry" ? "Queuing…" : "Send again"}</button>}
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("unapprove", "/unapprove", {}, "POST")}>Back to draft</button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("cancel", "/cancel", {}, "POST")}>Cancel it</button>
            </>
          )}
          {m.status === "cancelled" && mayHaveGone && <span className="text-xs text-ink-3">It may have gone out {when(m.sentAt)}, so it is kept as a record.</span>}
          {m.status === "cancelled" && caps.canManage && !mayHaveGone && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => act("delete", "", undefined, "DELETE")}>Delete</button>}
          {note && <span className="text-xs text-success" role="status">{note}</span>}
          {err && <span className="text-sm text-danger basis-full" role="alert">{err}</span>}
        </footer>
      )}
      {(editing || replying) && err && <p className="mt-2 text-sm text-danger" role="alert">{err}</p>}
    </article>
  );
}
