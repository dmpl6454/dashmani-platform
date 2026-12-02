// Outreach — the email sender. Sends APPROVED emails through the dedicated outreach mailbox, one
// at a time, slowly, inside office hours, and never twice.
//
// EACH TICK (every 60 s; the first one 5 minutes after boot)
//   1. nothing happens unless the outreach mailbox is configured (config.emailConfigured);
//   2. an email left in 'sending' past its lock (the process died mid-send) becomes FAILED with a
//      note to check the Sent folder — ⚠️ it is never re-sent automatically: nobody knows whether
//      it went out, and a cold email delivered twice is worse than one not sent;
//   3. the sending window (IST hours and weekdays), the daily cap and the gap between two emails
//      are checked — each from the DATABASE, so a restart cannot reset a counter;
//   4. ONE approved email is claimed (FOR UPDATE SKIP LOCKED → 'sending', a 5-minute lock);
//   5. everything approval checked is checked AGAIN (the do-not-contact list, the party, the lead,
//      the text against today's facts). What no longer passes is cancelled or returned to draft
//      with the reason — never sent;
//   6. the email is sent OUTSIDE any transaction; the outcome decides (mailer.classifySendFailure):
//        sent       → 'sent', the lead moves new → contacted
//        transport  → back to 'approved' without using a try, BEHIND the other approved emails (so
//                     one email can never hold the head of the queue); the worker pauses 5–60 minutes
//        recipient  → 'failed', and the contact's address is marked invalid
//        message    → retried after 5, 20, 60 minutes, then 'failed'. Policy refusals (5.7.x / 4.7.x) of
//                     three different emails in a row are what an account-wide block looks like: while
//                     it lasts (up to a day) a refused email goes back to waiting and sending pauses
//                     for an hour, instead of failing the whole queue
//        ambiguous  → 'failed' ("may have been sent — check before sending again")
//
// The overlap flag is claimed synchronously, before the first await.
import { Prisma, prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { emailSuppressed, handleSuppressed, istClock, istDay, istStart, loadSuppressions, logOutreachEvent } from "./common";
import { outreachConfig } from "./config";
import { buildOutreachMail, classifySendFailure, sendOutreachMail } from "./mailer";
import { markContacted } from "./messages.service";
import { getOutreachSettings } from "./settings";
import { LINK_ORDER, ackCheckedAt, ackedOf, fmtDay, lintContext, type LinkLike } from "./views";

const LOCK_MINUTES = 5;
const RETRY_MINUTES = [5, 20, 60];
const PAUSE_MS = { transport: 5 * 60_000, auth: 15 * 60_000, account: 15 * 60_000, limit: 60 * 60_000 } as const;
/** Different emails refused for policy in a row that mean the mailbox itself is being refused. */
const POLICY_STREAK = 3;
/** How long a block holds refused emails back. After that they use their tries and fail, so a person sees them under Failed. */
const POLICY_BLOCK_MAX_MS = 24 * 60 * 60_000;
/**
 * An approval's check counts as having seen an email approved or sent at least this long before it
 * read the queue. An approval's time is taken just before it is written, so one written while the
 * check was reading could carry an earlier time; the margin keeps that one counted as not seen.
 */
const SEEN_MARGIN_MS = 10_000;
const STALE_NOTE = "The server restarted while this was being sent. It may have gone out — check the mailbox's Sent folder before sending it again.";
const AMBIGUOUS_NOTE = "The connection dropped while this was being sent. It may have gone out — check the mailbox's Sent folder before sending it again.";

interface State {
  running: boolean;
  pausedUntil: number;
  hold: string | null;
  lastTickAt: number | null;
  /**
   * Different emails refused for policy (5.7.x / 4.7.x) since the last email that went out.
   * ⚠️ Emails, not refusals: one email refused on every try used to count three times and pause the
   * mailbox every hour for ever. And only a sent email ends the count: clearing it at each pause
   * let two more approved emails fail for good after every pause (review, 2026-12-02).
   */
  policyIds: string[];
  /**
   * The email tried before the one being sent, whatever happened to it, and the email refused for
   * policy last. ⚠️ An email is "another one" when EITHER differs: an outage of another email in
   * between (the last policy refusal alone said "same email" and failed the emails held back), or
   * this email's own outage just before its policy refusal (the last email tried alone said "same
   * email" and failed it) must not end a block (review, 2026-12-02).
   */
  lastClaimedId: string | null;
  lastPolicyId: string | null;
  /** When the current block first held an email back (null = no block). */
  blockSince: number | null;
}
const state: State = { running: false, pausedUntil: 0, hold: null, lastTickAt: null, policyIds: [], lastClaimedId: null, lastPolicyId: null, blockSince: null };

/** Why emails are not going out right now, for the portal (null = they are, or nothing is waiting). */
export function emailHold(): string | null {
  if (!outreachConfig.emailConfigured()) return "Email sending isn't set up on this server. Approved emails wait, or can be sent by hand and marked as sent.";
  return state.hold;
}

export function __resetOutreachEmailWorker(): void {
  state.running = false;
  state.pausedUntil = 0;
  state.hold = null;
  state.lastTickAt = null;
  state.policyIds = [];
  state.lastClaimedId = null;
  state.lastPolicyId = null;
  state.blockSince = null;
}

const hhmm = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

type Claimed = { id: string; campaign_id: string; party_id: string; contact_id: string | null; to_address: string | null; subject: string | null; body: string; attempts: number; ack_warnings: unknown; approved_at: Date | null };

export interface EmailTickResult {
  sent: number;
  hold: string | null;
}

export async function runOutreachEmailTick(deps: { now?: () => Date } = {}): Promise<EmailTickResult> {
  if (state.running) return { sent: 0, hold: state.hold };
  state.running = true;
  try {
    const now = (deps.now ?? (() => new Date()))();
    state.lastTickAt = now.getTime();

    // (2) A crash mid-send: never guess, never resend. `sentAt` records when it MAY have gone out,
    // and an email with a sentAt counts as sent for the repeat check, the daily cap and the gap,
    // whatever its status later becomes. ⚠️ This runs even while sending is switched off: a restart
    // made to switch sending off is exactly what leaves an email in 'sending' (review, 2026-12-02).
    await prisma.outreachMessage.updateMany({
      where: { status: "sending", lockedUntil: { lt: now } },
      data: { status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: STALE_NOTE, sentAt: now },
    });
    if (!outreachConfig.emailConfigured()) return { sent: 0, hold: emailHold() };

    const settings = await getOutreachSettings();
    const clock = istClock(now);
    const done = (hold: string | null): EmailTickResult => {
      state.hold = hold;
      return { sent: 0, hold };
    };
    if (state.pausedUntil > now.getTime()) return { sent: 0, hold: state.hold };
    if (!settings.email.sendDays.includes(clock.weekday) || clock.minutes < hhmm(settings.email.windowStart) || clock.minutes >= hhmm(settings.email.windowEnd)) {
      return done(`Emails go out ${settings.email.windowStart}–${settings.email.windowEnd} India time on the chosen days; approved emails wait until then.`);
    }
    const cap = Math.min(settings.email.dailyCap, outreachConfig.hardDailyCap());
    const dayStart = istStart(istDay(now));
    // "Went out" = has a sentAt: sent, or handed to the mail server with no clear answer (whatever
    // its status became after). sentById null = sent by this mailbox, not by a person.
    const [sentToday, last] = await Promise.all([
      prisma.outreachMessage.count({ where: { channel: "email", sentById: null, sentAt: { gte: dayStart } } }),
      prisma.outreachMessage.findFirst({ where: { channel: "email", sentById: null, sentAt: { not: null } }, orderBy: { sentAt: "desc" }, select: { sentAt: true } }),
    ]);
    if (sentToday >= cap) return done(`Today's limit of ${cap} emails is used; the rest go out tomorrow.`);
    if (last?.sentAt && now.getTime() - last.sentAt.getTime() < settings.email.minGapSeconds * 1000) return done(null);

    // (4) Claim one.
    // ⚠️ Instants are bound as ISO text and cast `::timestamptz AT TIME ZONE 'UTC'`: a bare bound
    // Date is compared through the session time zone, and the columns hold UTC wall-clock time.
    const nowIso = now.toISOString();
    const lockIso = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
    const claimed = await prisma.$queryRaw<Claimed[]>`
      UPDATE outreach_messages m
         SET status = 'sending', locked_until = (${lockIso}::timestamptz AT TIME ZONE 'UTC'), attempts = m.attempts + 1,
             updated_at = (${nowIso}::timestamptz AT TIME ZONE 'UTC')
       WHERE m.id = (
         SELECT id FROM outreach_messages
          WHERE status = 'approved' AND channel = 'email'
            AND (next_attempt_at IS NULL OR next_attempt_at <= (${nowIso}::timestamptz AT TIME ZONE 'UTC'))
          ORDER BY COALESCE(next_attempt_at, approved_at) ASC NULLS LAST, approved_at ASC NULLS LAST, id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING m.id, m.campaign_id, m.party_id, m.contact_id, m.to_address, m.subject, m.body, m.attempts, m.ack_warnings, m.approved_at`;
    const m = claimed[0];
    if (!m) return done(null);
    // Read before it is overwritten: the policy block below compares this email with the one before.
    const prevClaimed = state.lastClaimedId;
    state.lastClaimedId = m.id;

    // (5) Re-check everything approval checked.
    const stop = await blocker(m, settings, now);
    if (stop) {
      await prisma.outreachMessage.updateMany({
        where: { id: m.id, status: "sending" },
        data: stop.toDraft
          ? { status: "draft", approvedById: null, approvedAt: null, lockedUntil: null, nextAttemptAt: null, lastError: stop.reason, attempts: Math.max(0, m.attempts - 1), ackWarnings: Prisma.DbNull }
          : { status: "cancelled", lockedUntil: null, nextAttemptAt: null, lastError: stop.reason },
      });
      await logOutreachEvent(prisma, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: stop.toDraft ? "message_returned" : "message_cancelled", note: stop.reason });
      return done(null);
    }

    // (6) Send, outside any transaction.
    const mail = buildOutreachMail({ to: m.to_address!, subject: m.subject ?? "", body: m.body }, { senderName: settings.senderName, footer: settings.email.footer, postalAddress: settings.email.postalAddress, replyTo: settings.email.replyTo });
    try {
      const info = await sendOutreachMail(mail);
      await prisma.$transaction(async (tx) => {
        await tx.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data: { status: "sent", sentAt: now, smtpMessageId: info.messageId, lockedUntil: null, nextAttemptAt: null, lastError: null } });
        await markContacted(tx, m.campaign_id);
        await logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_sent", note: `Email to ${m.to_address}` });
      });
      state.hold = null;
      state.policyIds = [];
      state.lastPolicyId = null;
      state.blockSince = null;
      return { sent: 1, hold: null };
    } catch (err) {
      const f = classifySendFailure(err);
      if (f.kind === "transport") {
        // Not this message's fault: it goes back without using a try and the worker waits. It is
        // due again only when the pause ends, and the claim takes the email that has been due
        // longest (approval sets the due time), so after the pause the other approved emails are
        // tried before this one: one email can never hold the head of the queue.
        const resume = now.getTime() + PAUSE_MS[f.outage];
        await prisma.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data: { status: "approved", lockedUntil: null, attempts: Math.max(0, m.attempts - 1), nextAttemptAt: new Date(resume) } });
        state.pausedUntil = resume;
        const why = f.outage === "auth" ? "The outreach mailbox refused the login" : f.outage === "limit" ? "The outreach mailbox reached its daily sending limit" : f.outage === "account" ? "The mail server is refusing the outreach mailbox for now" : "The mail server can't be reached";
        console.error(`[outreach] email paused (${f.outage}): ${f.message.slice(0, 200)}`);
        return done(`${why}. Sending resumes by itself; approved emails wait.`);
      }
      if (f.kind === "recipient") {
        await prisma.$transaction(async (tx) => {
          await tx.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data: { status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: `The mail server refused this address: ${f.message}`.slice(0, 500) } });
          if (m.contact_id) await tx.outreachContact.updateMany({ where: { id: m.contact_id }, data: { status: "invalid" } });
          await logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_failed", note: `${m.to_address} was refused by its mail server` });
        });
        return done(null);
      }
      // Several different emails in a row refused for policy: the mailbox is being refused, not these
      // emails. From the third one on, a policy refusal puts the email back (without using a try) and
      // pauses sending for an hour, so approved emails wait while the block lasts; an email going out
      // ends it. ⚠️ Only when another email was tried or refused before it (see lastPolicyId): the same
      // email refused again with nothing else tried in between is that email's problem, and it uses its tries and fails
      // (it used to go back to waiting every hour for ever once two older emails had been refused;
      // review, 2026-12-02). And a block holds emails back for a day at most: after that they fail,
      // so a person sees them under Failed instead of a queue that never moves.
      if (f.kind === "message" && f.policy) {
        if (!state.policyIds.includes(m.id) && state.policyIds.length < 100) state.policyIds.push(m.id);
        // "The same email refused for policy again, with nothing else tried in between" is not a block.
        const another = (state.lastPolicyId !== null && state.lastPolicyId !== m.id) || (prevClaimed !== null && prevClaimed !== m.id);
        state.lastPolicyId = m.id;
        if (state.policyIds.length >= POLICY_STREAK && another) {
          const t = now.getTime();
          state.blockSince ??= t;
          if (t - state.blockSince < POLICY_BLOCK_MAX_MS) {
            const n = state.policyIds.length;
            const resume = t + PAUSE_MS.limit;
            state.pausedUntil = resume;
            await prisma.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data: { status: "approved", lockedUntil: null, attempts: Math.max(0, m.attempts - 1), nextAttemptAt: new Date(resume), lastError: f.message.slice(0, 500) } });
            console.error(`[outreach] email paused (${n} different emails refused for policy): ${f.message.slice(0, 200)}`);
            return done(`The mail server refused ${n} different emails in a row for policy or content reasons, so sending is paused for an hour. Check the outreach mailbox; approved emails wait.`);
          }
          console.error(`[outreach] the mail server has refused emails for policy for over a day; refused emails now fail: ${f.message.slice(0, 200)}`);
        }
      }
      if (f.kind === "message" && !f.permanent && m.attempts <= RETRY_MINUTES.length) {
        await prisma.outreachMessage.updateMany({
          where: { id: m.id, status: "sending" },
          data: { status: "approved", lockedUntil: null, nextAttemptAt: new Date(now.getTime() + RETRY_MINUTES[m.attempts - 1] * 60_000), lastError: f.message.slice(0, 500) },
        });
        return done(null);
      }
      const note = f.kind === "ambiguous" ? AMBIGUOUS_NOTE : `The mail server didn't accept it: ${f.message}`.slice(0, 500);
      await prisma.outreachMessage.updateMany({
        where: { id: m.id, status: "sending" },
        // An unclear failure keeps the moment it may have gone out (see step 2).
        data: { status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: note, ...(f.kind === "ambiguous" ? { sentAt: now } : {}) },
      });
      await logOutreachEvent(prisma, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_failed", note });
      return done(null);
    }
  } finally {
    state.running = false;
  }
}

/** Why a claimed email must not go out after all. `toDraft` = a person should look at it again. */
async function blocker(m: Claimed, settings: O.OutreachSettings, now: Date): Promise<{ reason: string; toDraft: boolean } | null> {
  if (!m.to_address) return { reason: "It has no address any more.", toDraft: true };
  const [lead, suppress, contact] = await Promise.all([
    prisma.outreachCampaign.findUnique({
      where: { id: m.campaign_id },
      select: { status: true, url: true, links: { orderBy: LINK_ORDER, select: { partyId: true, role: true, verified: true, party: { select: { id: true, kind: true, displayName: true, nameVerified: true, igHandle: true, doNotContact: true, contacts: { select: { name: true } } } } } } },
    }),
    loadSuppressions(),
    m.contact_id ? prisma.outreachContact.findUnique({ where: { id: m.contact_id }, select: { status: true, email: true, name: true } }) : null,
  ]);
  if (!lead) return { reason: "The lead was deleted.", toDraft: false };
  if (lead.status === "skipped" || lead.status === "lost" || lead.status === "won") return { reason: `The lead was marked ${O.LEAD_STATUS_LABEL[lead.status as O.LeadStatus]} before this went out.`, toDraft: false };
  const links: LinkLike[] = lead.links;
  const link = links.find((l) => l.partyId === m.party_id);
  if (!link) return { reason: "The party was removed from the lead.", toDraft: false };
  if (link.party.doNotContact || handleSuppressed(link.party.igHandle, suppress)) return { reason: "The party was marked do-not-contact.", toDraft: false };
  if (emailSuppressed(m.to_address, suppress)) return { reason: `${m.to_address} was put on the do-not-contact list.`, toDraft: false };
  if (contact?.status === "invalid") return { reason: "The contact's address was marked invalid.", toDraft: true };
  if (contact && (contact.email ?? null) !== m.to_address) return { reason: contact.email ? "The contact's address changed after approval." : "The contact's address was removed after approval.", toDraft: true };
  if (!m.contact_id) return { reason: "Its contact was removed after approval.", toDraft: true };
  // ⚠️ Another email reached this address after this one was approved (two drafts approved before
  // either left). Unless the approver knowingly accepted a second email, a person looks again.
  const acked = ackedOf(m.ack_warnings);
  const ackedCode = (code: string) => acked.some((k) => k === code || k.startsWith(`${code}:`));
  {
    // Another email that reached this address inside the repeat window, and that the approver was
    // NOT shown: one sent after the approval (unless it was already queued then and they ticked
    // that), or one sent before it that they didn't tick. ⚠️ A tick covers what it was about, never
    // a later email (a tick for "another email is queued" used to switch this check off; review,
    // 2026-12-02). Any email with a sentAt counts, including one that may have gone out.
    // ⚠️ "Shown" is judged against when the approval's checks READ the queue (`checkedAt`), less a
    // margin, never against when the approval was written: an email approved or sent in between was
    // not on the approver's screen (review, 2026-12-02). An approval stored before `checkedAt` existed
    // falls back to its approval time.
    const since = new Date(now.getTime() - settings.email.repeatDays * 86_400_000);
    const checked = ackCheckedAt(m.ack_warnings) ?? (m.approved_at ? new Date(m.approved_at) : null);
    const seenBefore = checked ? new Date(checked.getTime() - SEEN_MARGIN_MS) : null;
    const where: Prisma.OutreachMessageWhereInput = { id: { not: m.id }, toAddress: m.to_address, channel: "email", sentAt: { gte: since } };
    if (seenBefore && ackedCode("RECENTLY_CONTACTED")) where.sentAt = { gte: seenBefore > since ? seenBefore : since };
    if (seenBefore && ackedCode("ALREADY_QUEUED")) where.OR = [{ approvedAt: null }, { approvedAt: { gte: seenBefore } }];
    const other = await prisma.outreachMessage.findFirst({ where, orderBy: { sentAt: "desc" }, select: { sentAt: true } });
    if (other?.sentAt) return { reason: `This address already got an email from us on ${fmtDay(other.sentAt)}. Read this one again before it goes.`, toDraft: true };
  }
  // The text against TODAY's facts: a link un-verified after approval must stop the email.
  // With the party's contacts: an email that greets another contact than the one it goes to is stopped.
  const lint = O.lintMessage({ channel: "email", subject: m.subject, body: m.body }, lintContext(links, m.party_id, settings, lead.url, lead.links.find((l) => l.partyId === m.party_id)?.party.contacts.map((c) => c.name) ?? [], contact?.name ?? null));
  if (lint.errors.length) return { reason: `It no longer passes the checks: ${lint.errors[0].message}`, toDraft: true };
  // A text warning nobody ticked at approval (an @handle it names was corrected, a claim withdrawn):
  // a person reads it again before it goes.
  const fresh = O.unackedTextWarnings(lint, acked);
  if (fresh.length) return { reason: `It has a new warning since it was approved: ${fresh[0].message} Read it again before it goes.`, toDraft: true };
  return null;
}

let timer: NodeJS.Timeout | null = null;

/** Started from index.ts. A no-op tick while the outreach mailbox isn't configured. */
export function startOutreachEmailWorker(): void {
  if (timer) return;
  const loop = async (): Promise<void> => {
    try {
      await runOutreachEmailTick();
    } catch (e) {
      console.error("[outreach] email tick failed:", String((e as Error)?.message ?? e).slice(0, 300));
    }
    timer = setTimeout(loop, 60_000);
    timer.unref?.();
  };
  timer = setTimeout(loop, 5 * 60_000);
  timer.unref?.();
  console.log(`[outreach] email sender scheduled (${outreachConfig.emailConfigured() ? `from ${outreachConfig.fromAddress()}` : "no outreach mailbox configured: nothing is sent"})`);
}
