// Outreach — messages: variations, drafts, approval and what happens after a message goes out.
//
// THE ONE RULE: nothing is sent without a person's approval, and a message can be approved only
// when every check passes (views.messageChecks: no unresolved placeholder, verified facts only,
// a real address that is not on the do-not-contact list) and every warning has been read.
//
// Emails are sent by the worker (email.worker.ts) through the dedicated outreach mailbox.
// Instagram DMs are NEVER automated: Meta's messaging API only lets a business answer someone who
// wrote first, so a DM is a draft a person copies, sends on Instagram and marks as sent.
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { writeVariants } from "./ai";
import { dateToDay, istDay, istStart, loadSuppressions, logOutreachEvent, type SuppressionIndex, withoutRecheckNote } from "./common";
import { outreachConfig } from "./config";
import { addSuppression } from "./parties.service";
import { canApprove, getOutreachSettings } from "./settings";
import { LINK_ORDER, buildFacts, lintContext, messageChecks, messageViews, partyInclude, queuedTo, recentlySent, recipientTypeFor, type LinkLike, type MessageRow } from "./views";

const MAX_MESSAGES_PER_LEAD = 100;
/** Checks about the recipient rather than the text (the editor checks the text itself). */
const RECIPIENT_CODES: ReadonlySet<string> = new Set([
  "DO_NOT_CONTACT", "NO_ADDRESS", "SUPPRESSED", "CONTACT_INVALID", "CONTACT_CHANGED", "CONTACT_REMOVED", "NO_HANDLE", "HANDLE_CHANGED", "LEAD_CLOSED",
  "CONTACT_UNVERIFIED", "RECENTLY_CONTACTED", "ALREADY_QUEUED",
]);

const leadForMessages = {
  links: { orderBy: LINK_ORDER, include: { party: { include: partyInclude } } },
} satisfies Prisma.OutreachCampaignInclude;
type LeadRow = Prisma.OutreachCampaignGetPayload<{ include: typeof leadForMessages }>;

async function loadLead(leadId: string): Promise<LeadRow> {
  const lead = await prisma.outreachCampaign.findUnique({ where: { id: leadId }, include: leadForMessages });
  if (!lead) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  return lead;
}
const linkLikes = (lead: LeadRow): LinkLike[] => lead.links.map((l) => ({ partyId: l.partyId, role: l.role, verified: l.verified, party: l.party }));
const contactMap = (lead: LeadRow) => new Map(lead.links.flatMap((l) => l.party.contacts).map((c) => [c.id, { id: c.id, partyId: c.partyId, name: c.name, status: c.status, email: c.email }]));

/**
 * Who a message goes to. ⚠️ A contact belongs to an EMAIL only: an Instagram message goes to the
 * party's ACCOUNT and is read by whoever runs it, so a contact's name must never greet it ("Hi
 * Rahul," in the brand's inbox). For a DM the contact is dropped, whatever the client sent.
 */
function recipient(lead: LeadRow, partyId: string, contactId: string | null | undefined, channel: O.Channel) {
  const link = lead.links.find((l) => l.partyId === partyId);
  if (!link) throw new AppError(400, "BAD_PARTY", "That party isn't part of this lead — add it to the lead first");
  if (channel !== "email") return { link, contact: null };
  const contact = contactId ? link.party.contacts.find((c) => c.id === contactId) ?? null : null;
  if (contactId && !contact) throw new AppError(400, "BAD_CONTACT", "That contact doesn't belong to this party");
  return { link, contact };
}

// ── Variations ────────────────────────────────────────────────────────────────────────────
export async function getVariants(leadId: string, input: { partyId: string; contactId?: string | null; channel: O.Channel; ai?: boolean }): Promise<O.VariantsResponse> {
  const lead = await loadLead(leadId);
  const { link, contact } = recipient(lead, input.partyId, input.contactId, input.channel);
  const [settings, suppress] = await Promise.all([getOutreachSettings(), loadSuppressions()]);
  const links = linkLikes(lead);
  const today = istDay(new Date());
  const facts = buildFacts(lead, links, input.partyId, contact?.name ?? null, settings, today)!;
  const vars = O.resolveVariables(facts);
  const type = recipientTypeFor(link);
  const to = { address: input.channel === "email" ? contact?.email ?? null : null, handle: link.party.igHandle };
  const [recent, queued] = await Promise.all([recentlySent([to.address], settings.email.repeatDays), queuedTo([to.address])]);
  const ctx = lintContext(links, input.partyId, settings, lead.url, link.party.contacts.map((c) => c.name), input.channel === "email" ? contact?.name ?? null : null);
  const check = (subject: string | null, body: string) =>
    messageChecks({ channel: input.channel, subject, body, toAddress: to.address, toHandle: to.handle, contactId: contact?.id ?? null }, ctx, {
      suppress,
      partyDoNotContact: link.party.doNotContact,
      partyHandle: link.party.igHandle,
      leadStatus: lead.status,
      contact: contact ? { status: contact.status, email: contact.email } : null,
      lastSentToAddress: to.address ? recent.get(to.address)?.[0]?.sentAt ?? null : null,
      repeatDays: settings.email.repeatDays,
      alsoQueued: to.address ? (queued.get(to.address) ?? []).map((q) => q.approvedAt) : [],
    });

  const chosen = O.chooseTemplates(settings.templates, type, input.channel, vars, settings.tone);
  const variants: O.VariantView[] = chosen.usable.slice(0, O.OUTREACH_LIMITS.variantsMax).map((c) => {
    const subject = input.channel === "email" ? c.subject || null : null;
    return { origin: "template", templateKey: c.template.key, name: c.template.name, subject, body: c.body, lint: check(subject, c.body) };
  });

  let ai: O.VariantsResponse["ai"] = { status: "none", note: null };
  if (input.ai) {
    if (!outreachConfig.aiConfigured()) ai = { status: "off", note: "AI variations aren't set up on this server. The template variations above always work." };
    else {
      const resolved: Record<string, string> = {};
      for (const [k, v] of Object.entries(vars)) if (v.value != null && k !== "network_reach") resolved[k] = v.value;
      const r = await writeVariants({
        recipientType: type, channel: input.channel, tone: settings.tone, facts: resolved, reachClaim: settings.networkReach,
        examples: variants.slice(0, 3).map((v) => ({ subject: v.subject, body: v.body })), count: 3,
      });
      const allowed = {
        // Only handles the message may name: verified links, and the recipient itself.
        handles: links.filter((l) => l.verified || l.partyId === input.partyId).map((l) => l.party.igHandle).filter((h): h is string => Boolean(h)),
        urls: lead.url ? [lead.url] : [],
        texts: [...Object.values(resolved), ...settings.approvedClaims, settings.networkReach],
      };
      let kept = 0;
      const seen = new Set(variants.map((v) => v.body));
      for (const v of r.variants) {
        const subject = input.channel === "email" ? v.subject : null;
        const lint = check(subject, v.body);
        // Machine-written text must be CLEAN: no error, no text warning, nothing that isn't in the facts.
        // Warnings about the ADDRESS, not the words, say nothing about the text the model wrote.
        const textWarnings = lint.warnings.filter((w) => !["CONTACT_UNVERIFIED", "RECENTLY_CONTACTED", "ALREADY_QUEUED"].includes(w.code));
        const textErrors = lint.errors.filter((e) => !["NO_ADDRESS", "NO_HANDLE", "SUPPRESSED", "DO_NOT_CONTACT", "CONTACT_INVALID", "CONTACT_CHANGED", "CONTACT_REMOVED", "HANDLE_CHANGED", "RECIPIENT_UNVERIFIED", "LEAD_CLOSED"].includes(e.code));
        if (textErrors.length || textWarnings.length) continue;
        if (O.unsupportedFacts(`${subject ?? ""}\n${v.body}`, allowed).length) continue;
        if (seen.has(v.body)) continue;
        seen.add(v.body);
        kept++;
        variants.push({ origin: "ai", templateKey: null, name: `AI variation ${kept}`, subject, body: v.body, lint });
      }
      ai = r.status === "ok"
        ? { status: "ok", note: kept ? null : "The AI variations didn't pass the checks, so none are shown." }
        : { status: "failed", note: r.note };
    }
  }

  // What only the server knows about the recipient, whatever the text: the editor shows these too,
  // so it never says "Passes every check" for a message that can't be approved.
  const neutral = check(input.channel === "email" ? "-" : null, "-");
  const recipientChecks: O.LintResult = { errors: neutral.errors.filter((e) => RECIPIENT_CODES.has(e.code)), warnings: neutral.warnings.filter((w) => RECIPIENT_CODES.has(w.code)) };

  return {
    variables: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, { value: v.value, why: v.why }])),
    recipient: recipientChecks,
    variants,
    unusable: chosen.unusable.map((u) => ({ templateKey: u.template.key, name: u.template.name, missing: u.missing, why: [...new Set(u.why)] })),
    ai,
    to,
  };
}

// ── Drafts ────────────────────────────────────────────────────────────────────────────────
export interface MessageInput {
  partyId: string;
  contactId?: string | null;
  channel: O.Channel;
  subject?: string | null;
  body: string;
  origin?: O.MessageOrigin;
  templateKey?: string | null;
}

async function viewOne(id: string): Promise<O.OutreachMessageView> {
  const m = await prisma.outreachMessage.findUnique({ where: { id } });
  if (!m) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  const lead = await loadLead(m.campaignId);
  const settings = await getOutreachSettings();
  return (await messageViews([m], linkLikes(lead), contactMap(lead), settings, lead))[0];
}

export async function createMessage(leadId: string, input: MessageInput, actorId: string): Promise<O.OutreachMessageView> {
  const lead = await loadLead(leadId);
  const { link, contact } = recipient(lead, input.partyId, input.contactId, input.channel);
  if ((await prisma.outreachMessage.count({ where: { campaignId: leadId } })) >= MAX_MESSAGES_PER_LEAD) {
    throw new AppError(409, "TOO_MANY_MESSAGES", `A lead can hold at most ${MAX_MESSAGES_PER_LEAD} messages — delete old drafts first`);
  }
  const row = await prisma.$transaction(async (tx) => {
    const m = await tx.outreachMessage.create({
      data: {
        campaignId: leadId,
        partyId: input.partyId,
        contactId: contact?.id ?? null,
        recipientType: recipientTypeFor(link),
        channel: input.channel,
        toAddress: input.channel === "email" ? contact?.email ?? null : null,
        toHandle: input.channel === "instagram_dm" ? link.party.igHandle : null,
        subject: input.channel === "email" ? input.subject ?? null : null,
        body: input.body,
        origin: input.origin ?? "manual",
        templateKey: input.templateKey ?? null,
        createdById: actorId,
      },
    });
    await logOutreachEvent(tx, { campaignId: leadId, partyId: input.partyId, messageId: m.id, actorId, action: "message_drafted", note: O.CHANNEL_LABEL[input.channel] });
    return m;
  });
  return viewOne(row.id);
}

export async function updateMessage(id: string, input: { contactId?: string | null; subject?: string | null; body?: string }): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  if (cur.status !== "draft") throw new AppError(409, "MESSAGE_LOCKED", "Only a draft can be edited — take the approval back first");
  const data: Prisma.OutreachMessageUncheckedUpdateManyInput = {};
  if (input.body !== undefined) data.body = input.body;
  if (input.subject !== undefined && cur.channel === "email") data.subject = input.subject ?? null;
  if (input.contactId !== undefined) {
    const lead = await loadLead(cur.campaignId);
    const { contact } = recipient(lead, cur.partyId, input.contactId, cur.channel as O.Channel);
    data.contactId = contact?.id ?? null;
    if (cur.channel === "email") data.toAddress = contact?.email ?? null;
  }
  // Text typed by a person is theirs, whatever it started as.
  if (input.body !== undefined && input.body !== cur.body && cur.origin !== "manual") data.origin = "manual";
  if (Object.keys(data).length) {
    // A draft holds no ticks: whoever approves it ticks its warnings themselves.
    data.ackWarnings = Prisma.DbNull;
    const done = await prisma.outreachMessage.updateMany({ where: { id, status: "draft" }, data });
    if (!done.count) throw new AppError(409, "MESSAGE_LOCKED", "This message was approved a moment ago — take the approval back to edit it");
  }
  return viewOne(id);
}

/** It may already have gone out: kept as the record that this address was written to. */
const KEPT_AS_RECORD = "This email may already have gone out, so it stays as the record that this address was written to";

export async function deleteMessage(id: string, actorId: string): Promise<void> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id }, select: { campaignId: true, partyId: true, status: true, sentAt: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  if (cur.sentAt) throw new AppError(409, "MESSAGE_IS_RECORD", KEPT_AS_RECORD);
  const done = await prisma.outreachMessage.deleteMany({ where: { id, status: { in: ["draft", "cancelled"] }, sentAt: null } });
  if (!done.count) throw new AppError(409, "MESSAGE_LOCKED", "Only a draft or a cancelled message can be deleted");
  await logOutreachEvent(prisma, { campaignId: cur.campaignId, partyId: cur.partyId, actorId, action: "message_deleted" });
}

// ── Approval ──────────────────────────────────────────────────────────────────────────────
interface Loaded {
  msg: MessageRow;
  lead: LeadRow;
  settings: O.OutreachSettings;
  checks: O.LintResult;
  /** When the checks read the queue and the sent emails to this address. */
  checkedAt: Date;
}

async function load(id: string, suppress?: SuppressionIndex): Promise<Loaded> {
  const msg = await prisma.outreachMessage.findUnique({ where: { id } });
  if (!msg) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  const lead = await loadLead(msg.campaignId);
  const settings = await getOutreachSettings();
  const idx = suppress ?? (await loadSuppressions());
  const link = lead.links.find((l) => l.partyId === msg.partyId);
  if (!link) throw new AppError(409, "PARTY_GONE", "This message's party is no longer part of the lead");
  const contact = msg.contactId ? link.party.contacts.find((c) => c.id === msg.contactId) ?? null : null;
  // Taken BEFORE the queue and the sent emails are read: an approval covers exactly what was there
  // then (the sender compares every other email to this instant, not to when the approval was written).
  const checkedAt = new Date();
  const [recent, queued] = await Promise.all([recentlySent([msg.toAddress], settings.email.repeatDays), msg.channel === "email" ? queuedTo([msg.toAddress]) : new Map<string, Array<{ id: string; approvedAt: Date }>>()]);
  const last = msg.toAddress ? recent.get(msg.toAddress)?.find((r) => r.id !== msg.id)?.sentAt ?? null : null;
  const checks = messageChecks(msg, lintContext(linkLikes(lead), msg.partyId, settings, lead.url, link.party.contacts.map((c) => c.name), msg.channel === "email" ? contact?.name ?? null : null), {
    suppress: idx,
    partyDoNotContact: link.party.doNotContact,
    partyHandle: link.party.igHandle,
    leadStatus: lead.status,
    contact: contact ? { status: contact.status, email: contact.email } : null,
    lastSentToAddress: last,
    repeatDays: settings.email.repeatDays,
    alsoQueued: msg.toAddress ? (queued.get(msg.toAddress) ?? []).filter((q) => q.id !== msg.id).map((q) => q.approvedAt) : [],
  });
  return { msg, lead, settings, checks, checkedAt };
}

/** The reason a message can't be approved right now, or null. `ack` = warning codes the approver has read. */
function refusal(checks: O.LintResult, ack: readonly string[]): { status: number; code: string; message: string } | null {
  if (checks.errors.length) {
    const more = checks.errors.length - 1;
    return { status: 422, code: "MESSAGE_NOT_READY", message: `${checks.errors[0].message}${more ? ` (and ${more} more)` : ""}` };
  }
  const unread = checks.warnings.filter((w) => !ack.includes(O.warningKey(w)));
  if (unread.length) return { status: 409, code: "WARNINGS_NOT_ACKNOWLEDGED", message: `Read and tick each warning first: ${unread.map((w) => w.message).join(" ")}` };
  return null;
}

const CHANGED = "This message was changed after you opened it — read it again before approving";

/**
 * ⚠️ Approval is of the text the APPROVER READ, not of whatever the row holds when the click
 * arrives. `seen` is the `updatedAt` their screen showed; any change to the draft since (the
 * words, the subject, the recipient, a take-back) moved `updatedAt`, so this refuses. The same
 * value sits in the WHERE below for an edit that lands between this read and the write.
 */
async function approveLoaded(l: Loaded, ack: readonly string[], seen: string, actorId: string): Promise<void> {
  if (l.msg.updatedAt.getTime() !== new Date(seen).getTime()) throw new AppError(409, "MESSAGE_CHANGED", CHANGED);
  const no = refusal(l.checks, ack);
  if (no) throw new AppError(no.status, no.code, no.message);
  const now = new Date();
  const done = await prisma.outreachMessage.updateMany({
    where: { id: l.msg.id, status: { in: ["draft", "failed"] }, updatedAt: l.msg.updatedAt },
    data: {
      // sentAt is cleared: a failed email sent again by an approver (after checking the Sent folder) starts over.
      status: "approved", approvedById: actorId, approvedAt: now, attempts: 0, nextAttemptAt: now, lockedUntil: null, lastError: null, sentAt: null,
      // Each warning ticked, by its code AND its words: a text warning that isn't in this list at send
      // time appeared after approval, and stops the message (the sender, the approved card). And when
      // the checks read the queue: an email approved or sent after that was not shown to the approver
      // (review, 2026-12-02: `approvedAt` is written after the read, so it covered emails approved in between).
      ackWarnings: { keys: [...new Set(l.checks.warnings.map(O.warningKey))], checkedAt: l.checkedAt.toISOString() } as unknown as Prisma.InputJsonValue,
    },
  });
  if (!done.count) throw new AppError(409, "MESSAGE_CHANGED", CHANGED);
  await logOutreachEvent(prisma, {
    campaignId: l.msg.campaignId, partyId: l.msg.partyId, messageId: l.msg.id, actorId, action: "message_approved",
    note: l.msg.channel === "email" ? `Email to ${l.msg.toAddress}` : `Instagram DM to @${l.msg.toHandle}`,
  });
}

export async function approveMessage(id: string, ack: string[], seen: string, actorId: string): Promise<O.OutreachMessageView> {
  const l = await load(id);
  if (l.msg.status !== "draft" && l.msg.status !== "failed") throw new AppError(409, "BAD_STATE", "Only a draft can be approved");
  if (!(await canApprove(actorId, l.settings))) throw new AppError(403, "CANNOT_APPROVE", "Only an admin can approve a message for sending (Settings decides who may)");
  await approveLoaded(l, ack, seen, actorId);
  return viewOne(id);
}

/** Approve several drafts at once. Only messages with NO error and NO warning go through: a warning needs a person to read it. */
export async function bulkApprove(items: Array<{ id: string; seen: string }>, actorId: string): Promise<{ approved: string[]; skipped: Array<{ id: string; reason: string }> }> {
  const settings = await getOutreachSettings();
  if (!(await canApprove(actorId, settings))) throw new AppError(403, "CANNOT_APPROVE", "Only an admin can approve a message for sending (Settings decides who may)");
  const suppress = await loadSuppressions();
  const out = { approved: [] as string[], skipped: [] as Array<{ id: string; reason: string }> };
  const done = new Set<string>();
  for (const { id, seen } of items) {
    if (done.has(id)) continue;
    done.add(id);
    try {
      const l = await load(id, suppress);
      if (l.msg.status !== "draft") {
        out.skipped.push({ id, reason: "Not a draft any more" });
        continue;
      }
      await approveLoaded(l, [], seen, actorId);
      out.approved.push(id);
    } catch (e) {
      out.skipped.push({ id, reason: e instanceof AppError ? e.message : "Couldn't be approved" });
    }
  }
  return out;
}

/** Take an approval back (before the email has left). */
export async function unapproveMessage(id: string, actorId: string): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id }, select: { campaignId: true, partyId: true, status: true, sentAt: true, lastError: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  // ⚠️ A failed email that may have gone out never becomes a draft: a draft can be edited and
  // pointed at another address, and the record of where it may have gone would be lost.
  if (cur.status === "failed" && cur.sentAt) throw new AppError(409, "MAY_HAVE_GONE_OUT", "It may already have gone out. Check the Sent folder, then mark that it went out, send it again, or cancel it");
  const done = await prisma.outreachMessage.updateMany({
    where: { id, OR: [{ status: "approved" }, { status: "failed", sentAt: null }] },
    // A draft is not "waiting" and is not "tried again every hour": the sender's note about its checks goes.
    data: { status: "draft", approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, ...withoutRecheckNote(cur.lastError) },
  });
  if (!done.count) throw new AppError(409, "BAD_STATE", "It is being sent right now, or has already gone");
  await logOutreachEvent(prisma, { campaignId: cur.campaignId, partyId: cur.partyId, messageId: id, actorId, action: "message_unapproved" });
  return viewOne(id);
}

export async function cancelMessage(id: string, actorId: string): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id }, select: { campaignId: true, partyId: true, lastError: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  const done = await prisma.outreachMessage.updateMany({ where: { id, status: { in: ["draft", "approved", "failed"] } }, data: { status: "cancelled", nextAttemptAt: null, lockedUntil: null, ...withoutRecheckNote(cur.lastError) } });
  if (!done.count) throw new AppError(409, "BAD_STATE", "It is being sent right now, or has already gone");
  await logOutreachEvent(prisma, { campaignId: cur.campaignId, partyId: cur.partyId, messageId: id, actorId, action: "message_cancelled" });
  return viewOne(id);
}

/** new → contacted, the first time anything goes out for a lead. */
export async function markContacted(db: Prisma.TransactionClient | typeof prisma, campaignId: string): Promise<void> {
  await db.outreachCampaign.updateMany({ where: { id: campaignId, status: "new" }, data: { status: "contacted" } });
}

/**
 * A person sent an APPROVED message themselves — a DM on Instagram, or an email from their own
 * mailbox while the outreach mailbox isn't set up — and records it.
 */
export async function markSent(id: string, note: string | null, actorId: string): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id }, select: { campaignId: true, partyId: true, channel: true, status: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  if (cur.status === "draft") throw new AppError(409, "NOT_APPROVED", "It needs approval before it is sent");
  await prisma.$transaction(async (tx) => {
    const done = await tx.outreachMessage.updateMany({ where: { id, status: "approved" }, data: { status: "sent", sentById: actorId, sentAt: new Date(), nextAttemptAt: null, lockedUntil: null, lastError: null } });
    if (!done.count) throw new AppError(409, "BAD_STATE", "It is being sent right now, or has already gone");
    await markContacted(tx, cur.campaignId);
    await logOutreachEvent(tx, { campaignId: cur.campaignId, partyId: cur.partyId, messageId: id, actorId, action: "message_sent", note: `${O.CHANNEL_LABEL[cur.channel as O.Channel]}, sent by hand${note ? ` — ${note}` : ""}` });
  });
  return viewOne(id);
}

/**
 * A failed email that MAY have gone out did go out (a person found it in the Sent folder): it
 * becomes sent, at the moment it was handed to the mail server, as sent by the mailbox.
 */
export async function confirmWentOut(id: string, actorId: string): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id }, select: { campaignId: true, partyId: true, status: true, sentAt: true, toAddress: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  if (cur.status !== "failed" || !cur.sentAt) throw new AppError(409, "BAD_STATE", "Only an email that may have gone out can be marked as gone");
  await prisma.$transaction(async (tx) => {
    const done = await tx.outreachMessage.updateMany({ where: { id, status: "failed", sentAt: { not: null } }, data: { status: "sent", lastError: null, nextAttemptAt: null, lockedUntil: null } });
    if (!done.count) throw new AppError(409, "BAD_STATE", "It changed a moment ago — reload it");
    await markContacted(tx, cur.campaignId);
    await logOutreachEvent(tx, { campaignId: cur.campaignId, partyId: cur.partyId, messageId: id, actorId, action: "message_sent", note: `Email to ${cur.toAddress}: checked in the Sent folder, it went out` });
  });
  return viewOne(id);
}

/** A failed email goes back to the queue. An approver decides, after checking it did not already go out. */
export async function retryMessage(id: string, ack: string[], actorId: string): Promise<O.OutreachMessageView> {
  const l = await load(id);
  if (l.msg.status !== "failed") throw new AppError(409, "BAD_STATE", "Only a failed message can be sent again");
  if (!(await canApprove(actorId, l.settings))) throw new AppError(403, "CANNOT_APPROVE", "Only an admin can approve a message for sending (Settings decides who may)");
  // ⚠️ Sending again is a new approval of what is true NOW: only the warnings ticked in this request
  // count. The card starts from what was ticked before, and every warning names its situation, so
  // an old tick can only cover the same situation (review, 2026-12-02).
  await approveLoaded(l, ack, l.msg.updatedAt.toISOString(), actorId);
  return viewOne(id);
}

export async function logReply(id: string, input: { note: string; repliedOn?: string | null; outcome?: O.ReplyOutcome; optOut?: boolean }, actorId: string): Promise<O.OutreachMessageView> {
  const cur = await prisma.outreachMessage.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That message doesn't exist");
  if (cur.status !== "sent") throw new AppError(409, "BAD_STATE", "A reply can only be logged on a message that was sent");
  const today = istDay(new Date());
  if (input.repliedOn && input.repliedOn > today) throw new AppError(400, "FUTURE_DATE", "The reply date can't be in the future");
  // Correcting a logged reply keeps WHEN it came unless its day is changed: otherwise fixing a typo
  // moved it to now (and into "replies this week").
  const repliedAt = cur.repliedAt && istDay(cur.repliedAt) === (input.repliedOn ?? today)
    ? cur.repliedAt
    : input.repliedOn && input.repliedOn !== today ? new Date(istStart(input.repliedOn).getTime() + 12 * 3600_000) : new Date();
  await prisma.$transaction(async (tx) => {
    await tx.outreachMessage.update({ where: { id }, data: { repliedAt, replyNote: input.note, replyOutcome: input.outcome ?? "other" } });
    await tx.outreachCampaign.updateMany({ where: { id: cur.campaignId, status: { in: ["new", "contacted"] } }, data: { status: "replied" } });
    if (input.optOut) {
      // They asked us to stop: the address, the handle and the party itself are closed to outreach.
      if (cur.toAddress) await addSuppression({ kind: "email", value: cur.toAddress.toLowerCase(), reason: "Asked not to be contacted" }, actorId, tx);
      if (cur.toHandle) await addSuppression({ kind: "handle", value: cur.toHandle.toLowerCase(), reason: "Asked not to be contacted" }, actorId, tx);
      await tx.outreachParty.update({ where: { id: cur.partyId }, data: { doNotContact: true, doNotContactReason: "Asked not to be contacted" } });
      await tx.outreachMessage.updateMany({ where: { partyId: cur.partyId, status: { in: ["draft", "approved", "failed"] } }, data: { status: "cancelled", nextAttemptAt: null, lockedUntil: null, lastError: "The recipient asked not to be contacted" } });
    }
    await logOutreachEvent(tx, {
      campaignId: cur.campaignId, partyId: cur.partyId, messageId: id, actorId, action: "reply_logged",
      note: `${O.REPLY_OUTCOME_LABEL[input.outcome ?? "other"]}${input.optOut ? " — asked not to be contacted" : ""}: ${input.note.slice(0, 300)}`,
    });
  });
  return viewOne(id);
}

// ── The queue and the numbers ─────────────────────────────────────────────────────────────
const QUEUE_STATUSES: Record<string, string[]> = { draft: ["draft"], approved: ["approved", "sending"], failed: ["failed"], sent: ["sent"] };

export async function listQueue(q: { status?: string; channel?: string }): Promise<O.OutreachQueueRow[]> {
  const statuses = QUEUE_STATUSES[q.status ?? "draft"] ?? QUEUE_STATUSES.draft;
  const messages = await prisma.outreachMessage.findMany({
    where: { status: { in: statuses }, ...(q.channel === "email" || q.channel === "instagram_dm" ? { channel: q.channel } : {}) },
    orderBy: q.status === "sent" ? { sentAt: "desc" } : { createdAt: "asc" },
    take: 200,
  });
  if (!messages.length) return [];
  const leads = await prisma.outreachCampaign.findMany({ where: { id: { in: [...new Set(messages.map((m) => m.campaignId))] } }, include: leadForMessages });
  const byId = new Map(leads.map((l) => [l.id, l]));
  const [settings, suppress] = await Promise.all([getOutreachSettings(), loadSuppressions()]);
  const out: O.OutreachQueueRow[] = [];
  for (const lead of leads) {
    const mine = messages.filter((m) => m.campaignId === lead.id);
    const views = await messageViews(mine, linkLikes(lead), contactMap(lead), settings, lead, suppress);
    const party = (role: string) => {
      const l = lead.links.find((x) => x.role === role && x.verified) ?? lead.links.find((x) => x.role === role);
      return l ? { id: l.party.id, name: l.party.displayName, handle: l.party.igHandle } : null;
    };
    for (const v of views) {
      out.push({ ...v, lead: { id: lead.id, brand: party("brand"), creator: party("creator"), postedOn: dateToDay(lead.postedOn), classification: lead.classification as O.Classification, status: lead.status as O.LeadStatus } });
    }
  }
  const order = new Map(messages.map((m, i) => [m.id, i]));
  return out.filter((r) => byId.has(r.campaignId)).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** Emails the worker sent today (IST) — what the daily cap counts (including ones that may have gone out, whatever their status now). Hand-sent ones don't use the mailbox. */
export async function workerSentToday(now = new Date()): Promise<number> {
  return prisma.outreachMessage.count({ where: { channel: "email", sentById: null, sentAt: { gte: istStart(istDay(now)) } } });
}

export async function getSummary(emailHold: string | null): Promise<O.OutreachSummary> {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const [byStatus, drafts, queuedEmails, queuedDms, failed, sentToday, sentThisWeek, repliesThisWeek, settings] = await Promise.all([
    prisma.outreachCampaign.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.outreachMessage.count({ where: { status: "draft" } }),
    prisma.outreachMessage.count({ where: { status: { in: ["approved", "sending"] }, channel: "email" } }),
    prisma.outreachMessage.count({ where: { status: "approved", channel: "instagram_dm" } }),
    prisma.outreachMessage.count({ where: { status: "failed" } }),
    prisma.outreachMessage.count({ where: { status: "sent", sentAt: { gte: istStart(istDay(now)) } } }),
    prisma.outreachMessage.count({ where: { status: "sent", sentAt: { gte: weekAgo } } }),
    prisma.outreachMessage.count({ where: { repliedAt: { gte: weekAgo } } }),
    getOutreachSettings(),
  ]);
  const leads = Object.fromEntries(O.LEAD_STATUSES.map((s) => [s, 0])) as Record<O.LeadStatus, number>;
  for (const b of byStatus) if (b.status in leads) leads[b.status as O.LeadStatus] = b._count._all;
  return { leads, drafts, queuedEmails, queuedDms, failed, sentToday, sentThisWeek, repliesThisWeek, dailyCap: Math.min(settings.email.dailyCap, outreachConfig.hardDailyCap()), emailHold };
}
