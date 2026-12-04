// Outreach — read models: the facts a message may use, the checks a message must pass, and the
// wire shapes of parties and messages. Everything here is computed on READ from the current rows,
// so verifying a link or adding an address clears its check at once (nothing is cached).
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { emailSuppressed, handleSuppressed, jobsFor, loadSuppressions, namesOf, type SuppressionIndex } from "./common";
import { emailText } from "./mailer";

export const partyInclude = { contacts: { orderBy: [{ isDecisionMaker: "desc" as const }, { createdAt: "asc" as const }] } } satisfies Prisma.OutreachPartyInclude;
export type PartyRow = Prisma.OutreachPartyGetPayload<{ include: typeof partyInclude }>;
export type MessageRow = Prisma.OutreachMessageGetPayload<Record<string, never>>;

export interface LinkLike {
  partyId: string;
  role: string;
  verified: boolean;
  party: { id: string; kind: string; displayName: string | null; nameVerified: boolean; igHandle: string | null; doNotContact?: boolean };
}

/** What a party IS in this campaign: its link's role, or (for an unclassified mention) its own kind. */
/**
 * ONE order for a lead's parties, for every reader (the page, the variations, the approval check).
 * ⚠️ Links made together in one transaction share a timestamp, so `createdAt` alone shuffles them
 * between requests — and "the first brand" would change with it. The id settles ties.
 */
export const LINK_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];

export const kindInCampaign = (l: LinkLike): O.PartyKind => (l.role !== "mentioned" ? l.role : l.party.kind) as O.PartyKind;
export const recipientTypeFor = (l: LinkLike): O.RecipientType => O.recipientTypeOf(kindInCampaign(l));
export const partyLabel = (p: { displayName: string | null; igHandle: string | null }): string => p.displayName?.trim() || (p.igHandle ? `@${p.igHandle}` : "Unnamed");

function factsOf(l: LinkLike | undefined): O.PartyFacts | null {
  if (!l) return null;
  return { kind: kindInCampaign(l), name: l.party.displayName, nameVerified: l.party.nameVerified, handle: l.party.igHandle, linkVerified: l.verified };
}

/**
 * The facts one message may draw on. For each role the recipient itself is preferred (a brand
 * writes about ITS campaign), then a verified link, then the first one.
 * ⚠️ An unclassified "mentioned" link never fills a role: a tag in a caption is not a relationship.
 */
export function buildFacts(
  lead: { postedOn: Date | null; campaignName: string | null; url: string | null; productName: string | null },
  links: LinkLike[],
  recipientPartyId: string,
  contactName: string | null,
  settings: Pick<O.OutreachSettings, "senderName" | "senderPhone" | "networkReach">,
  today: string,
): O.OutreachFacts | null {
  const me = links.find((l) => l.partyId === recipientPartyId);
  if (!me) return null;
  const pick = (...roles: string[]): LinkLike | undefined => {
    const all = links.filter((l) => roles.includes(l.role));
    return all.find((l) => l.partyId === recipientPartyId) ?? all.find((l) => l.verified) ?? all[0];
  };
  return {
    recipient: { kind: kindInCampaign(me), name: me.party.displayName, nameVerified: me.party.nameVerified, handle: me.party.igHandle, contactName },
    brand: factsOf(pick("brand")),
    celebrity: factsOf(pick("creator")),
    agency: factsOf(pick("agency") ?? pick("pr_agency")),
    production: factsOf(pick("production_house")),
    campaign: { date: lead.postedOn ? lead.postedOn.toISOString().slice(0, 10) : null, name: lead.campaignName, url: lead.url, product: lead.productName },
    sender: { name: settings.senderName, phone: settings.senderPhone },
    networkReach: settings.networkReach,
    today,
  };
}

export function lintContext(
  links: LinkLike[],
  recipientPartyId: string,
  settings: Pick<O.OutreachSettings, "approvedClaims" | "senderName">,
  campaignUrl: string | null,
  contactNames: Array<string | null> = [],
  /** An email's contact: it must not greet another of the party's contacts. */
  recipientContactName: string | null = null,
): O.LintContext {
  return {
    campaignUrl,
    contactNames: contactNames.filter((n): n is string => Boolean(n?.trim())),
    recipientContactName: recipientContactName?.trim() || null,
    approvedClaims: settings.approvedClaims,
    senderName: settings.senderName,
    parties: links.map((l) => ({ name: l.party.displayName, nameVerified: l.party.nameVerified, handle: l.party.igHandle, linkVerified: l.verified, isRecipient: l.partyId === recipientPartyId })),
  };
}

export interface SendFacts {
  suppress: SuppressionIndex;
  /** The party's own do-not-contact flag (the column). */
  partyDoNotContact: boolean;
  /** The party's CURRENT Instagram handle: a handle on the do-not-contact list closes the whole party,
   *  and a DM must still go to the account the party has now. */
  partyHandle: string | null;
  contact: { status: string; email: string | null } | null;
  /** When this address last got an email from us (another message), if within the repeat window. */
  lastSentToAddress: Date | null;
  repeatDays: number;
  /** Other emails to this same address already approved and waiting to go out (when each was approved). */
  alsoQueued?: Date[];
  /** The lead's status: a closed lead (skipped, lost, won) sends nothing. */
  leadStatus?: string | null;
}

const CLOSED_LEAD = new Set(["skipped", "lost", "won"]);

/** "2 Dec" in India time. */
export const fmtDay = (d: Date) => {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][ist.getUTCMonth()]}`;
};
/** "2 Dec, 2:05 pm" in India time. */
export const fmtMoment = (d: Date) => {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const h = ist.getUTCHours();
  return `${fmtDay(d)}, ${h % 12 || 12}:${String(ist.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};

/**
 * Everything that decides whether a message may be approved: the text checks (shared with the
 * portal) plus what only the server knows — the address, the do-not-contact list, a recent email.
 */
export function messageChecks(m: { channel: string; subject: string | null; body: string; toAddress: string | null; toHandle: string | null; contactId?: string | null }, ctx: O.LintContext, send: SendFacts): O.LintResult {
  const r = O.lintMessage({ channel: m.channel as O.Channel, subject: m.subject, body: m.body }, ctx);
  const errors = [...r.errors];
  const warnings = [...r.warnings];
  // ⚠️ A party is closed by its own flag OR by its handle on the do-not-contact list (an opt-out by
  // Instagram, or a person adding the handle): the party page shows both as "do not contact", so
  // both must stop its emails as well as its DMs (review, 2026-12-02).
  if (send.partyDoNotContact || handleSuppressed(send.partyHandle, send.suppress)) errors.push({ code: "DO_NOT_CONTACT", message: "This party is marked do-not-contact." });
  // ⚠️ The email sender cancels a closed lead's emails, but a DM (and an email sent by hand) has no
  // sender to re-check it: the check lives here, so the card stops offering Copy / Open chat.
  if (send.leadStatus && CLOSED_LEAD.has(send.leadStatus)) {
    errors.push({ code: "LEAD_CLOSED", message: `This lead is marked ${O.LEAD_STATUS_LABEL[send.leadStatus as O.LeadStatus]}. Reopen it to send anything.` });
  }
  if (m.channel === "email") {
    if (!m.toAddress) errors.push({ code: "NO_ADDRESS", message: "Choose a contact with an email address." });
    else if (emailSuppressed(m.toAddress, send.suppress)) errors.push({ code: "SUPPRESSED", message: `${m.toAddress} is on the do-not-contact list.` });
    if (send.contact?.status === "invalid") errors.push({ code: "CONTACT_INVALID", message: "This contact's email address is marked invalid." });
    // An email is written to a contact. Its contact removed (the link is set to null), the address it
    // still holds belongs to nobody on the party any more.
    if (m.toAddress && m.contactId === null) errors.push({ code: "CONTACT_REMOVED", message: "This email's contact was removed. Choose who it goes to, or cancel it." });
    // A draft follows its contact's address by itself; an approved message keeps the one it was
    // approved with, and must not go to an address its contact no longer has (changed OR removed).
    if (send.contact && m.toAddress && (send.contact.email ?? null) !== m.toAddress) {
      errors.push({
        code: "CONTACT_CHANGED",
        message: send.contact.email ? `The contact's address is now ${send.contact.email}. Take this back to a draft to write to the new one.` : "This contact's email address was removed. Take this back to a draft and choose who it goes to.",
      });
    }
    // ⚠️ Each of these names its situation (the address, when the other email went out or was
    // approved): a tick is stored by its text, so a tick about one email must never cover another
    // ("Send again" carried a tick about one queued email onto a different one; review, 2026-12-02).
    if (send.contact && send.contact.status === "candidate") warnings.push({ code: "CONTACT_UNVERIFIED", message: `${m.toAddress ?? "This address"} was found automatically and nobody has verified it yet.` });
    if (send.lastSentToAddress) warnings.push({ code: "RECENTLY_CONTACTED", message: `This address already got an email from us on ${fmtMoment(send.lastSentToAddress)} (within ${send.repeatDays} days).` });
    if (send.alsoQueued?.length) {
      const latest = new Date(Math.max(...send.alsoQueued.map((d) => d.getTime())));
      warnings.push({
        code: "ALREADY_QUEUED",
        message: send.alsoQueued.length === 1
          ? `Another email to this address, approved ${fmtMoment(latest)}, is already waiting to go out.`
          : `${send.alsoQueued.length} other emails to this address are already waiting to go out (the latest approved ${fmtMoment(latest)}).`,
      });
    }
  } else {
    if (!m.toHandle) errors.push({ code: "NO_HANDLE", message: "This party has no Instagram handle to message." });
    // A draft follows the party's handle by itself; an approved DM keeps the one it was approved
    // with, and Copy / Open chat must never point at an account the party no longer has.
    else if ((send.partyHandle ?? null) !== m.toHandle) {
      errors.push({
        code: "HANDLE_CHANGED",
        message: send.partyHandle ? `This party's Instagram handle is now @${send.partyHandle}. Take this back to a draft to write to that account.` : "This party no longer has an Instagram handle. Take this back to a draft.",
      });
    } else if (handleSuppressed(m.toHandle, send.suppress)) errors.push({ code: "SUPPRESSED", message: `@${m.toHandle} is on the do-not-contact list.` });
  }
  return { errors, warnings };
}

const EMPTY: O.LintResult = { errors: [], warnings: [] };

/** The warning keys ticked at approval (stored as JSON). */
/**
 * What an approval recorded: the warnings ticked, and when its checks READ the queue and the sent
 * emails (`checkedAt`). Stored as `{ keys, checkedAt }`; an older plain list of keys still reads.
 */
function ackRecord(raw: unknown): { keys: string[]; checkedAt: Date | null } {
  const v = typeof raw === "string" ? (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })() : raw;
  const list = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { keys?: unknown }).keys) ? (v as { keys: unknown[] }).keys : [];
  const at = v && typeof v === "object" && !Array.isArray(v) ? (v as { checkedAt?: unknown }).checkedAt : null;
  const checkedAt = typeof at === "string" && !Number.isNaN(Date.parse(at)) ? new Date(at) : null;
  return { keys: list.filter((x): x is string => typeof x === "string"), checkedAt };
}
export const ackedOf = (raw: unknown): string[] => ackRecord(raw).keys;
export const ackCheckedAt = (raw: unknown): Date | null => ackRecord(raw).checkedAt;
/** Statuses whose checks still matter (a sent or cancelled message is history). */
const LIVE = new Set(["draft", "approved", "failed"]);

/** Wire views of a lead's messages, with their checks. */
export async function messageViews(
  messages: MessageRow[],
  links: LinkLike[],
  contacts: Map<string, { id: string; partyId: string; name: string | null; status: string; email: string | null }>,
  settings: O.OutreachSettings,
  lead: { url: string | null; status: string },
  suppress?: SuppressionIndex,
): Promise<O.OutreachMessageView[]> {
  if (!messages.length) return [];
  const idx = suppress ?? (await loadSuppressions());
  const names = await namesOf(messages.flatMap((m) => [m.approvedById, m.sentById, m.createdById]));
  const live = messages.filter((m) => LIVE.has(m.status) && m.channel === "email").map((m) => m.toAddress);
  const [recent, queued] = await Promise.all([recentlySent(live, settings.email.repeatDays), queuedTo(live)]);
  const partyOf = new Map(links.map((l) => [l.partyId, l]));
  return messages.map((m) => {
    const link = partyOf.get(m.partyId);
    const contact = m.contactId ? contacts.get(m.contactId) ?? null : null;
    const last = m.toAddress ? recent.get(m.toAddress)?.find((r) => r.id !== m.id)?.sentAt ?? null : null;
    const lint = LIVE.has(m.status) && link
      ? messageChecks(m, lintContext(links, m.partyId, settings, lead.url, [...contacts.values()].filter((c) => c.partyId === m.partyId).map((c) => c.name), m.channel === "email" ? contact?.name ?? null : null), {
          suppress: idx, partyDoNotContact: Boolean(link.party.doNotContact), partyHandle: link.party.igHandle, contact, lastSentToAddress: last, repeatDays: settings.email.repeatDays, leadStatus: lead.status,
          alsoQueued: m.toAddress ? (queued.get(m.toAddress) ?? []).filter((q) => q.id !== m.id).map((q) => q.approvedAt) : [],
        })
      : EMPTY;
    // ⚠️ An APPROVED message whose text has a warning nobody ticked (a handle it names was corrected,
    // a party was unlinked, an approved claim was withdrawn) can't go out until it is read again.
    // The email sender holds it back; a DM has no sender, so it becomes an error here and the card
    // stops offering Copy / Open chat.
    if (m.status === "approved" && lint !== EMPTY) {
      const fresh = O.unackedTextWarnings(lint, ackedOf(m.ackWarnings));
      if (fresh.length) {
        lint.errors.push(...fresh.map((w) => ({ code: "NEW_WARNING", message: `Since it was approved: ${w.message} Take it back to a draft to read it again.` })));
      }
    }
    return {
      id: m.id,
      campaignId: m.campaignId,
      partyId: m.partyId,
      partyName: link ? partyLabel(link.party) : "Removed party",
      contactId: m.contactId,
      contactName: contact?.name ?? null,
      recipientType: m.recipientType as O.RecipientType,
      channel: m.channel as O.Channel,
      toAddress: m.toAddress,
      toHandle: m.toHandle,
      subject: m.subject,
      body: m.body,
      // Sent by hand (no outreach mailbox), an email must still carry how to stop and the postal address.
      emailText: m.channel === "email" ? emailText(m.body, settings.email) : null,
      origin: m.origin as O.MessageOrigin,
      templateKey: m.templateKey,
      status: m.status as O.MessageStatus,
      lint,
      approvedBy: m.approvedById ? names.get(m.approvedById) ?? null : null,
      approvedAt: m.approvedAt?.toISOString() ?? null,
      sentAt: m.sentAt?.toISOString() ?? null,
      sentBy: m.sentById ? names.get(m.sentById) ?? null : null,
      sentByHand: Boolean(m.sentById),
      ackedWarnings: ackedOf(m.ackWarnings),
      attempts: m.attempts,
      lastError: m.lastError,
      repliedAt: m.repliedAt?.toISOString() ?? null,
      replyNote: m.replyNote,
      replyOutcome: (m.replyOutcome as O.ReplyOutcome | null) ?? null,
      createdBy: m.createdById ? names.get(m.createdById) ?? null : null,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
    };
  });
}

/**
 * address → ids of emails to it that are approved or being sent. ⚠️ "Recently contacted" only sees
 * emails that already LEFT; without this, two drafts to one address approved before either goes
 * out (bulk approve, two approvers) would both be sent minutes apart.
 */
export async function queuedTo(addresses: Array<string | null>): Promise<Map<string, Array<{ id: string; approvedAt: Date }>>> {
  const wanted = [...new Set(addresses.filter((a): a is string => Boolean(a)))];
  const out = new Map<string, Array<{ id: string; approvedAt: Date }>>();
  if (!wanted.length) return out;
  const rows = await prisma.outreachMessage.findMany({
    where: { toAddress: { in: wanted }, channel: "email", status: { in: ["approved", "sending"] } },
    select: { id: true, toAddress: true, approvedAt: true, updatedAt: true },
    take: 2000,
  });
  for (const r of rows) if (r.toAddress) out.set(r.toAddress, [...(out.get(r.toAddress) ?? []), { id: r.id, approvedAt: r.approvedAt ?? r.updatedAt }]);
  return out;
}

/**
 * address → emails already sent to it inside the repeat window (newest first). An email that may
 * have gone out (a crash or a dropped connection mid-send) keeps a sentAt and counts as sent,
 * whatever its status becomes: an unclear failure must never lead to a second email nobody
 * noticed (review, 2026-12-02).
 */
export async function recentlySent(addresses: Array<string | null>, repeatDays: number, now = new Date()): Promise<Map<string, Array<{ id: string; sentAt: Date }>>> {
  const wanted = [...new Set(addresses.filter((a): a is string => Boolean(a)))];
  const out = new Map<string, Array<{ id: string; sentAt: Date }>>();
  if (!wanted.length) return out;
  const rows = await prisma.outreachMessage.findMany({
    // Keyed on sentAt, not on the status: an email that may have gone out stays counted after it is
    // cancelled (only an approver's "Send again" clears its sentAt, after checking the Sent folder).
    where: { toAddress: { in: wanted }, channel: "email", sentAt: { gte: new Date(now.getTime() - repeatDays * 86_400_000) } },
    select: { id: true, toAddress: true, sentAt: true },
    orderBy: { sentAt: "desc" },
    take: 2000,
  });
  for (const r of rows) {
    if (!r.toAddress || !r.sentAt) continue;
    const list = out.get(r.toAddress) ?? [];
    list.push({ id: r.id, sentAt: r.sentAt });
    out.set(r.toAddress, list);
  }
  return out;
}

/** Wire views of parties with their contacts, lookup state and do-not-contact flags. */
export async function partyViews(parties: PartyRow[], suppress?: SuppressionIndex): Promise<Map<string, O.OutreachPartyView>> {
  const out = new Map<string, O.OutreachPartyView>();
  if (!parties.length) return out;
  const idx = suppress ?? (await loadSuppressions());
  const ids = parties.map((p) => p.id);
  const [jobs, lastEmailed] = await Promise.all([
    jobsFor(ids.flatMap((id) => [{ kind: "profile" as const, refId: id }, { kind: "site" as const, refId: id }])),
    prisma.outreachMessage.groupBy({ by: ["contactId"], where: { partyId: { in: ids }, channel: "email", status: "sent", contactId: { not: null } }, _max: { sentAt: true } }),
  ]);
  const lastOf = new Map(lastEmailed.map((r) => [r.contactId as string, r._max.sentAt]));
  for (const p of parties) {
    const profile = (p.profile ?? null) as { name?: string | null; bio?: string | null } | null;
    out.set(p.id, {
      id: p.id,
      kind: p.kind as O.PartyKind,
      kindConfirmed: p.kindConfirmed,
      displayName: p.displayName,
      nameVerified: p.nameVerified,
      igHandle: p.igHandle,
      website: p.website,
      category: p.category,
      followers: p.followers,
      profileName: profile?.name ?? null,
      bio: profile?.bio ?? null,
      profileFetchedAt: p.profileFetchedAt?.toISOString() ?? null,
      doNotContact: p.doNotContact || handleSuppressed(p.igHandle, idx),
      doNotContactFlag: p.doNotContact,
      handleSuppressed: handleSuppressed(p.igHandle, idx),
      doNotContactReason: p.doNotContactReason,
      notes: p.notes,
      lookup: jobs.get(`profile:${p.id}`) ?? null,
      siteScan: jobs.get(`site:${p.id}`) ?? null,
      contacts: p.contacts.map((c) => ({
        id: c.id,
        partyId: c.partyId,
        name: c.name,
        role: c.role,
        email: c.email,
        phone: c.phone,
        source: c.source as O.ContactSource,
        sourceUrl: c.sourceUrl,
        status: c.status as O.ContactStatus,
        isDecisionMaker: c.isDecisionMaker,
        suppressed: emailSuppressed(c.email, idx),
        lastEmailedAt: lastOf.get(c.id)?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
      createdAt: p.createdAt.toISOString(),
    });
  }
  return out;
}
