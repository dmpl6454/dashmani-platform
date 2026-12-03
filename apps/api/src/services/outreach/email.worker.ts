// Outreach — the email sender. Sends APPROVED emails through the dedicated outreach mailbox, one
// at a time, slowly, inside office hours, and never twice.
//
// EACH TICK (every 60 s; the first one 5 minutes after boot)
//   1. nothing happens unless the outreach mailbox is configured (config.emailConfigured);
//   2. an email left in 'sending' past its lock (the process died mid-send) becomes FAILED with a
//      note to check the Sent folder — ⚠️ it is never re-sent automatically: nobody knows whether
//      it went out, and a cold email delivered twice is worse than one not sent. An email this
//      process knows about (a write that settles it failed) is not swept: that write is tried
//      again first (see settle);
//   3. the sending window (IST hours and weekdays), the daily cap and the gap between two emails
//      are checked — each from the DATABASE, so a restart cannot reset a counter. ⚠️ And nothing is
//      claimed while an earlier email is still 'sending' (not settled yet): it may have gone out,
//      and the cap and the gap could not count it;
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
//                     for an hour, instead of failing the whole queue. The block is kept in
//                     system_settings too, so a restart (every deploy) doesn't forget it
//        ambiguous  → 'failed' ("may have been sent — check before sending again")
//
// The overlap flag is claimed synchronously, before the first await.
import { Prisma, prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { OUTREACH_RECHECK_NOTE, emailSuppressed, handleSuppressed, istClock, istDay, istStart, loadSuppressions, logOutreachEvent, withoutRecheckNote } from "./common";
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
/** How long an email waits after its re-check failed with a server error: the 1st, 2nd and later times in a row. */
const RECHECK_RETRY_MINUTES = [5, 20, 60];
/** Re-checks in a row that failed with a server error before the email says so on its card. */
const RECHECK_NOTE_AFTER = 3;
const RECHECK_NOTE = OUTREACH_RECHECK_NOTE;
/**
 * The writes that settle an email are short transactions. ⚠️ They must wait for a connection at
 * least as long as a plain statement does. With a shorter wait (Prisma's 2 s default, then 10 s) a
 * busy pool failed exactly these writes while plain statements still went through, so an email that
 * was stopped or refused for good stayed 'sending', held the queue and was finally swept as "may
 * have gone out" (review, 2026-12-03). So `maxWait` is well above the pool's own wait (pool_timeout:
 * 20 s in @dashmani/db and in the production URL): the pool then decides for these writes exactly as
 * for a plain statement, even if pool_timeout is raised. The run limit is the production statement
 * timeout (60 s).
 */
const TX = { maxWait: 60_000, timeout: 60_000 } as const;
/** A write that settles a claimed email is tried again on this many ticks before step 2 takes over. */
const SETTLE_TRIES = 30;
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
   * The email refused for policy last, and whether any other email has been tried since then
   * (whatever happened to it). ⚠️ A refusal is "another email's" unless it is that same email again
   * with nothing else tried in between: neither an outage of another email in between nor this
   * email's own outage just before its refusal ends a block (review, 2026-12-02).
   */
  lastPolicyId: string | null;
  otherSincePolicy: boolean;
  /** When the current block first held an email back (null = no block). */
  blockSince: number | null;
  /** When the block's own pause ends (0 = none). */
  blockPausedUntil: number;
  /** The block was read from system_settings since this process started. */
  loaded: boolean;
  /** The block changed here but could not be saved: it is saved again on the next tick. */
  blockDirty: boolean;
  /** Writes that settle a claimed email and failed, by email id: see settle(). */
  unsettled: Map<string, { write: () => Promise<unknown>; tries: number }>;
  /** Re-checks in a row that failed with a server error, by email id and approval (a fresh approval starts a fresh count). */
  recheckFails: Map<string, number>;
}
const state: State = {
  running: false,
  pausedUntil: 0,
  hold: null,
  lastTickAt: null,
  policyIds: [],
  lastPolicyId: null,
  otherSincePolicy: false,
  blockSince: null,
  blockPausedUntil: 0,
  loaded: false,
  blockDirty: false,
  unsettled: new Map(),
  recheckFails: new Map(),
};

/**
 * Run the write that settles a claimed email: puts it back to waiting, stops it, or records that it
 * went out or was refused. ⚠️ If that write fails, the email would stay 'sending', and five minutes
 * later step 2 would mark it "may have gone out" and count it against the daily cap and the gap —
 * although this process knows what happened to it, and often the mail server was never asked. So
 * a failed write is kept, tried again at the start of every tick, and the email is kept out of step
 * 2 meanwhile (review, 2026-12-03). In memory only: after a restart nobody knows any more, and
 * step 2's note is the honest answer.
 */
async function settle(id: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
    state.unsettled.delete(id);
  } catch (err) {
    const tries = (state.unsettled.get(id)?.tries ?? 0) + 1;
    if (tries > SETTLE_TRIES || (state.unsettled.size >= 50 && !state.unsettled.has(id))) {
      state.unsettled.delete(id);
      console.error(`[outreach] gave up recording what happened to email ${id}; it will read "may have gone out": ${String(err).slice(0, 200)}`);
      return;
    }
    state.unsettled.set(id, { write, tries });
    console.error(`[outreach] couldn't record what happened to email ${id}; it is tried again on the next tick: ${String(err).slice(0, 200)}`);
  }
}

/**
 * ⚠️ The block lives in system_settings as well as here: every deploy restarts the API, and a block
 * forgotten mid-way failed the next two approved emails for good before it was noticed again
 * (review, 2026-12-02). Read once per process; written whenever it changes; never fails a tick.
 * ⚠️ One failed read or write must not undo that (review, 2026-12-03): the read counts as done only
 * once the database answered (false = nothing may be sent this tick; the next one reads again), and
 * a save that failed is made again on the next tick (`blockDirty`).
 */
export const OUTREACH_EMAIL_BLOCK_KEY = "outreach.emailBlock";
async function loadBlock(): Promise<boolean> {
  if (state.loaded) return true;
  let row: { value: string } | null;
  try {
    row = await prisma.systemSetting.findUnique({ where: { key: OUTREACH_EMAIL_BLOCK_KEY }, select: { value: true } });
  } catch (err) {
    console.error(`[outreach] couldn't read the saved email block; nothing is sent until it is read: ${String(err).slice(0, 200)}`);
    return false;
  }
  state.loaded = true;
  if (!row) return true;
  try {
    const v = JSON.parse(row.value) as Record<string, unknown>;
    state.policyIds = Array.isArray(v.policyIds) ? v.policyIds.filter((x): x is string => typeof x === "string").slice(0, 100) : [];
    state.lastPolicyId = typeof v.lastPolicyId === "string" ? v.lastPolicyId : null;
    state.otherSincePolicy = v.otherSincePolicy === true;
    state.blockSince = typeof v.blockSince === "number" && Number.isFinite(v.blockSince) ? v.blockSince : null;
    const until = typeof v.pausedUntil === "number" && Number.isFinite(v.pausedUntil) ? v.pausedUntil : 0;
    state.blockPausedUntil = until;
    if (until > state.pausedUntil) {
      state.pausedUntil = until;
      state.hold = "The mail server was refusing emails for policy or content reasons before a restart, so sending is still paused. Check the outreach mailbox; approved emails wait.";
    }
  } catch (err) {
    // A row nobody can read is no block.
    console.error(`[outreach] the saved email block is unreadable and is ignored: ${String(err).slice(0, 200)}`);
  }
  return true;
}
async function saveBlock(): Promise<void> {
  const value = JSON.stringify({ policyIds: state.policyIds, lastPolicyId: state.lastPolicyId, otherSincePolicy: state.otherSincePolicy, blockSince: state.blockSince, pausedUntil: state.blockPausedUntil });
  try {
    await prisma.systemSetting.upsert({ where: { key: OUTREACH_EMAIL_BLOCK_KEY }, create: { key: OUTREACH_EMAIL_BLOCK_KEY, value }, update: { value } });
    state.blockDirty = false;
  } catch (err) {
    state.blockDirty = true;
    console.error(`[outreach] couldn't save the email block; it is saved again on the next tick: ${String(err).slice(0, 200)}`);
  }
}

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
  state.lastPolicyId = null;
  state.otherSincePolicy = false;
  state.blockSince = null;
  state.blockPausedUntil = 0;
  // A fresh process reads the saved block again, and remembers nothing else.
  state.loaded = false;
  state.blockDirty = false;
  state.unsettled.clear();
  state.recheckFails.clear();
}

const hhmm = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

type Claimed = { id: string; campaign_id: string; party_id: string; contact_id: string | null; to_address: string | null; subject: string | null; body: string; attempts: number; ack_warnings: unknown; approved_at: Date | null; last_error: string | null };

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

    // (2) First the writes an earlier tick could not make (see settle). Then a crash mid-send:
    // never guess, never resend. `sentAt` records when it MAY have gone out, and an email with a
    // sentAt counts as sent for the repeat check, the daily cap and the gap, whatever its status
    // later becomes. ⚠️ This runs even while sending is switched off: a restart made to switch
    // sending off is exactly what leaves an email in 'sending' (review, 2026-12-02).
    for (const [id, u] of [...state.unsettled]) await settle(id, u.write);
    const known = [...state.unsettled.keys()];
    await prisma.outreachMessage.updateMany({
      where: { status: "sending", lockedUntil: { lt: now }, ...(known.length ? { id: { notIn: known } } : {}) },
      data: { status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: STALE_NOTE, sentAt: now },
    });
    if (!outreachConfig.emailConfigured()) return { sent: 0, hold: emailHold() };
    const done = (hold: string | null): EmailTickResult => {
      state.hold = hold;
      return { sent: 0, hold };
    };
    // A block this process hasn't read yet may be on: nothing is claimed until it is known.
    if (!(await loadBlock())) return done(state.hold);
    if (state.blockDirty) await saveBlock();

    const settings = await getOutreachSettings();
    const clock = istClock(now);
    if (state.pausedUntil > now.getTime()) return { sent: 0, hold: state.hold };
    if (!settings.email.sendDays.includes(clock.weekday) || clock.minutes < hhmm(settings.email.windowStart) || clock.minutes >= hhmm(settings.email.windowEnd)) {
      return done(`Emails go out ${settings.email.windowStart}–${settings.email.windowEnd} India time on the chosen days; approved emails wait until then.`);
    }
    // ⚠️ An email still in 'sending' here was claimed and has not been settled: the write that
    // records what happened to it failed (see settle), or the process restarted mid-send. It may
    // have gone out, and it has no sentAt until it is settled, so the cap and the gap below could
    // not count it: with that write failing on every tick, one email a minute went out past both
    // (review, 2026-12-03). Nothing else is claimed until it is settled, by the retry at the top
    // of the tick or by step 2.
    if (await prisma.outreachMessage.count({ where: { channel: "email", status: "sending" } })) {
      return done("An earlier email is still being recorded. The next one goes out once that is done; approved emails wait.");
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
      RETURNING m.id, m.campaign_id, m.party_id, m.contact_id, m.to_address, m.subject, m.body, m.attempts, m.ack_warnings, m.approved_at, m.last_error`;
    const m = claimed[0];
    if (!m) return done(null);
    // Another email tried since the last policy refusal: the policy block below reads it.
    if (state.lastPolicyId !== null && state.lastPolicyId !== m.id && !state.otherSincePolicy) {
      state.otherSincePolicy = true;
      await saveBlock();
    }

    // Every write that settles this email from here on goes through settle(): one that fails must
    // not leave the email to step 2.
    const put = (data: Prisma.OutreachMessageUncheckedUpdateManyInput) => prisma.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data });
    // The same write inside a transaction, with what belongs to it (the trail row, the lead's
    // status). ⚠️ `rest` runs only when the email was still 'sending': a transaction that went
    // through while its answer was lost is retried by settle, and must not write its trail row twice.
    const putWith = (data: Prisma.OutreachMessageUncheckedUpdateManyInput, rest: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      prisma.$transaction(async (tx) => {
        const wrote = await tx.outreachMessage.updateMany({ where: { id: m.id, status: "sending" }, data });
        if (wrote.count) await rest(tx);
      }, TX);
    const failsKey = `${m.id}:${m.approved_at?.getTime() ?? 0}`;

    // (5) Re-check everything approval checked. ⚠️ A database error here must not leave it in
    // 'sending': five minutes later that reads as "may have gone out", although the mail server was
    // never asked. It goes back to waiting, without using a try (review, 2026-12-02). ⚠️ And an
    // email whose re-check fails every time must say so: it waited for ever with nothing on its
    // card. From the third failure in a row it carries a note and is tried hourly (review, 2026-12-03).
    let stop: Awaited<ReturnType<typeof blocker>>;
    try {
      stop = await blocker(m, settings, now);
    } catch (err) {
      const fails = (state.recheckFails.get(failsKey) ?? 0) + 1;
      if (state.recheckFails.size >= 500) state.recheckFails.clear();
      state.recheckFails.set(failsKey, fails);
      console.error(`[outreach] re-check before sending failed (${fails} in a row for email ${m.id}); the email waits: ${String(err).slice(0, 200)}`);
      const wait = RECHECK_RETRY_MINUTES[Math.min(fails, RECHECK_RETRY_MINUTES.length) - 1] * 60_000;
      await settle(m.id, () =>
        put({ status: "approved", lockedUntil: null, attempts: Math.max(0, m.attempts - 1), nextAttemptAt: new Date(now.getTime() + wait), ...(fails >= RECHECK_NOTE_AFTER ? { lastError: RECHECK_NOTE } : {}) }),
      );
      return done(null);
    }
    state.recheckFails.delete(failsKey);
    if (stop) {
      const reason = stop.reason;
      const toDraft = stop.toDraft;
      await settle(m.id, () =>
        putWith(
          toDraft
            ? { status: "draft", approvedById: null, approvedAt: null, lockedUntil: null, nextAttemptAt: null, lastError: reason, attempts: Math.max(0, m.attempts - 1), ackWarnings: Prisma.DbNull }
            : { status: "cancelled", lockedUntil: null, nextAttemptAt: null, lastError: reason },
          (tx) => logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: toDraft ? "message_returned" : "message_cancelled", note: reason }),
        ),
      );
      return done(null);
    }

    // (6) Send, outside any transaction.
    const mail = buildOutreachMail({ to: m.to_address!, subject: m.subject ?? "", body: m.body }, { senderName: settings.senderName, footer: settings.email.footer, postalAddress: settings.email.postalAddress, replyTo: settings.email.replyTo });
    let info: { messageId: string | null } | null = null;
    let threw = false;
    let failure: unknown = null;
    try {
      info = await sendOutreachMail(mail);
    } catch (err) {
      threw = true;
      failure = err;
    }
    if (!threw) {
      // It went out. ⚠️ From here on nothing may put it back to waiting: a database error while
      // recording it is not a send failure (it was read as one, by the same catch as the send, and
      // one with a connection code put the email back to be sent a second time; review, 2026-12-03).
      const messageId = info?.messageId ?? null;
      await settle(m.id, () =>
        putWith({ status: "sent", sentAt: now, smtpMessageId: messageId, lockedUntil: null, nextAttemptAt: null, lastError: null }, async (tx) => {
          await markContacted(tx, m.campaign_id);
          await logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_sent", note: `Email to ${m.to_address}` });
        }),
      );
      state.hold = null;
      if (state.policyIds.length || state.lastPolicyId !== null || state.blockSince !== null || state.blockPausedUntil) {
        state.policyIds = [];
        state.lastPolicyId = null;
        state.otherSincePolicy = false;
        state.blockSince = null;
        state.blockPausedUntil = 0;
        await saveBlock();
      }
      return { sent: 1, hold: null };
    }
    {
      const f = classifySendFailure(failure);
      if (f.kind === "transport") {
        // Not this message's fault: it goes back without using a try and the worker waits. It is
        // due again only when the pause ends, and the claim takes the email that has been due
        // longest (approval sets the due time), so after the pause the other approved emails are
        // tried before this one: one email can never hold the head of the queue.
        const resume = now.getTime() + PAUSE_MS[f.outage];
        // The check before sending has just passed: a note that it keeps failing is no longer true.
        await settle(m.id, () => put({ status: "approved", lockedUntil: null, attempts: Math.max(0, m.attempts - 1), nextAttemptAt: new Date(resume), ...withoutRecheckNote(m.last_error) }));
        state.pausedUntil = resume;
        const why = f.outage === "auth" ? "The outreach mailbox refused the login" : f.outage === "limit" ? "The outreach mailbox reached its daily sending limit" : f.outage === "account" ? "The mail server is refusing the outreach mailbox for now" : "The mail server can't be reached";
        console.error(`[outreach] email paused (${f.outage}): ${f.message.slice(0, 200)}`);
        return done(`${why}. Sending resumes by itself; approved emails wait.`);
      }
      if (f.kind === "recipient") {
        const refused = `The mail server refused this address: ${f.message}`.slice(0, 500);
        await settle(m.id, () =>
          putWith({ status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: refused }, async (tx) => {
            if (m.contact_id) await tx.outreachContact.updateMany({ where: { id: m.contact_id }, data: { status: "invalid" } });
            await logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_failed", note: `${m.to_address} was refused by its mail server` });
          }),
        );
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
        const another = (state.lastPolicyId !== null && state.lastPolicyId !== m.id) || state.otherSincePolicy;
        state.lastPolicyId = m.id;
        state.otherSincePolicy = false;
        if (state.policyIds.length >= POLICY_STREAK && another) {
          const t = now.getTime();
          state.blockSince ??= t;
          if (t - state.blockSince < POLICY_BLOCK_MAX_MS) {
            const n = state.policyIds.length;
            const resume = t + PAUSE_MS.limit;
            state.pausedUntil = resume;
            state.blockPausedUntil = resume;
            await saveBlock();
            const refusal = f.message.slice(0, 500);
            await settle(m.id, () => put({ status: "approved", lockedUntil: null, attempts: Math.max(0, m.attempts - 1), nextAttemptAt: new Date(resume), lastError: refusal }));
            console.error(`[outreach] email paused (${n} different emails refused for policy): ${f.message.slice(0, 200)}`);
            return done(`The mail server refused ${n} different emails in a row for policy or content reasons, so sending is paused for an hour. Check the outreach mailbox; approved emails wait.`);
          }
          console.error(`[outreach] the mail server has refused emails for policy for over a day; refused emails now fail: ${f.message.slice(0, 200)}`);
        }
        await saveBlock();
      }
      if (f.kind === "message" && !f.permanent && m.attempts <= RETRY_MINUTES.length) {
        const refusal = f.message.slice(0, 500);
        await settle(m.id, () => put({ status: "approved", lockedUntil: null, nextAttemptAt: new Date(now.getTime() + RETRY_MINUTES[m.attempts - 1] * 60_000), lastError: refusal }));
        return done(null);
      }
      const note = f.kind === "ambiguous" ? AMBIGUOUS_NOTE : `The mail server didn't accept it: ${f.message}`.slice(0, 500);
      const unclear = f.kind === "ambiguous";
      // An unclear failure keeps the moment it may have gone out (see step 2).
      await settle(m.id, () =>
        putWith({ status: "failed", lockedUntil: null, nextAttemptAt: null, lastError: note, ...(unclear ? { sentAt: now } : {}) }, (tx) =>
          logOutreachEvent(tx, { campaignId: m.campaign_id, partyId: m.party_id, messageId: m.id, action: "message_failed", note }),
        ),
      );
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
