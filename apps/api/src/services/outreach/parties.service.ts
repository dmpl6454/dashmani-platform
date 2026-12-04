// Outreach — parties (brands, celebrities, agencies, production houses …), their contacts, the
// do-not-contact list and the relationship map.
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { hasPermission } from "../../middleware/rbac";
import { likeLiteral } from "../../utils/like-literal";
import { dateToDay, handleSuppressed, loadSuppressions, logOutreachEvent, queueJob, namesOf } from "./common";
import { outreachConfig } from "./config";
import { partyInclude, partyViews } from "./views";

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

export interface PartyInput {
  kind: O.PartyKind;
  /** `kind` is only a placeholder: the account was seen tagged in a caption and nobody has said what it is. */
  kindGuess?: boolean;
  displayName?: string | null;
  nameVerified?: boolean;
  igHandle?: string | null;
  website?: string | null;
  category?: string | null;
  notes?: string | null;
}

/**
 * The party for an Instagram handle (one row per account) or, without a handle, for a name of the
 * same kind. Fills gaps on an existing row but never overwrites what is there: a name a person
 * verified stays, and so does its kind.
 * ⚠️ Runs OUTSIDE the caller's transaction: a unique-key race inside one would abort it. A party
 * left behind by a failed lead is harmless (it is just a directory entry).
 */
export async function findOrCreateParty(input: PartyInput, actorId: string | null): Promise<{ id: string; created: boolean }> {
  const handle = input.igHandle ?? null;
  const name = input.displayName?.trim() || null;
  const existing = handle
    ? await prisma.outreachParty.findUnique({ where: { igHandle: handle } })
    : name
      ? await prisma.outreachParty.findFirst({ where: { kind: input.kind, igHandle: null, displayName: { equals: likeLiteral(name), mode: "insensitive" } } })
      : null;
  if (existing) {
    const patch: Prisma.OutreachPartyUpdateInput = {};
    // A stated kind replaces a placeholder; a placeholder never replaces anything.
    if (!existing.kindConfirmed && !input.kindGuess) {
      patch.kind = input.kind;
      patch.kindConfirmed = true;
    }
    if (!existing.displayName && name) patch.displayName = name;
    if (input.nameVerified && !existing.nameVerified && name && (!existing.displayName || existing.displayName.toLowerCase() === name.toLowerCase())) patch.nameVerified = true;
    if (!existing.website && input.website) patch.website = input.website;
    if (!existing.category && input.category) patch.category = input.category;
    if (Object.keys(patch).length) await prisma.outreachParty.update({ where: { id: existing.id }, data: patch });
    return { id: existing.id, created: false };
  }
  try {
    const row = await prisma.outreachParty.create({
      data: {
        kind: input.kind,
        kindConfirmed: !input.kindGuess,
        displayName: name,
        nameVerified: Boolean(input.nameVerified && name),
        igHandle: handle,
        website: input.website ?? null,
        category: input.category ?? null,
        notes: input.notes ?? null,
        createdById: actorId,
      },
    });
    return { id: row.id, created: true };
  } catch (e) {
    if (!isUnique(e) || !handle) throw e;
    const row = await prisma.outreachParty.findUnique({ where: { igHandle: handle } });
    if (!row) throw e;
    return { id: row.id, created: false };
  }
}

/** Queue the Instagram profile read for a party that has a handle and no profile yet. */
export async function queueProfileIfNeeded(partyId: string): Promise<void> {
  const p = await prisma.outreachParty.findUnique({ where: { id: partyId }, select: { igHandle: true, profileFetchedAt: true } });
  if (p?.igHandle && !p.profileFetchedAt) await queueJob("profile", partyId);
}

export async function listParties(q: { kind?: string; q?: string; page?: number; pageSize?: number }): Promise<O.Paged<O.OutreachPartyRow>> {
  const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 50));
  const page = Math.max(1, q.page ?? 1);
  const term = q.q?.trim().replace(/^@/, "");
  const where: Prisma.OutreachPartyWhereInput = {
    // A kind filter lists the parties somebody classified; "unclassified" lists the ones only seen tagged.
    ...(q.kind === "unclassified" ? { kindConfirmed: false } : q.kind && (O.PARTY_KINDS as readonly string[]).includes(q.kind) ? { kind: q.kind, kindConfirmed: true } : {}),
    ...(term
      ? { OR: [{ displayName: { contains: term, mode: "insensitive" } }, { igHandle: { contains: term.toLowerCase() } }, { website: { contains: term, mode: "insensitive" } }] }
      : {}),
  };
  const [total, rows, suppress] = await Promise.all([
    prisma.outreachParty.count({ where }),
    prisma.outreachParty.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true, kind: true, kindConfirmed: true, displayName: true, nameVerified: true, igHandle: true, website: true, category: true, followers: true, doNotContact: true, updatedAt: true,
        _count: { select: { contacts: true, links: true } },
      },
    }),
    loadSuppressions(),
  ]);
  return {
    total,
    page,
    pageSize,
    rows: rows.map((r) => ({
      id: r.id, kind: r.kind as O.PartyKind, kindConfirmed: r.kindConfirmed, displayName: r.displayName, nameVerified: r.nameVerified, igHandle: r.igHandle, website: r.website, category: r.category,
      // The same rule as the party page: its own flag OR its handle on the do-not-contact list.
      followers: r.followers, doNotContact: r.doNotContact || handleSuppressed(r.igHandle, suppress), contacts: r._count.contacts, campaigns: r._count.links, updatedAt: r.updatedAt.toISOString(),
    })),
  };
}

const ref = (p: { id: string; displayName: string | null; igHandle: string | null } | undefined | null): O.PartyRef | null => (p ? { id: p.id, name: p.displayName, handle: p.igHandle } : null);

export async function getParty(id: string): Promise<O.OutreachPartyPage> {
  const row = await prisma.outreachParty.findUnique({ where: { id }, include: partyInclude });
  if (!row) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  const [views, links, messages] = await Promise.all([
    partyViews([row]),
    prisma.outreachCampaignParty.findMany({
      where: { partyId: id },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: {
        role: true, verified: true,
        campaign: {
          select: {
            id: true, postedOn: true, campaignName: true, classification: true, status: true,
            links: { select: { role: true, verified: true, party: { select: { id: true, kind: true, kindConfirmed: true, displayName: true, igHandle: true } } } },
          },
        },
      },
    }),
    prisma.outreachMessage.findMany({
      where: { partyId: id },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: { id: true, campaignId: true, channel: true, status: true, subject: true, sentAt: true, repliedAt: true, createdAt: true },
    }),
  ]);
  const related = new Map<string, O.OutreachPartyPage["related"][number]>();
  for (const l of links) {
    for (const other of l.campaign.links) {
      if (other.party.id === id) continue;
      const cur = related.get(other.party.id) ?? { id: other.party.id, kind: other.party.kind as O.PartyKind, kindConfirmed: other.party.kindConfirmed, name: other.party.displayName, handle: other.party.igHandle, campaigns: 0 };
      cur.campaigns++;
      related.set(other.party.id, cur);
    }
  }
  return {
    party: views.get(id)!,
    campaigns: links.map((l) => ({
      id: l.campaign.id,
      role: l.role as O.LinkRole,
      verified: l.verified,
      postedOn: dateToDay(l.campaign.postedOn),
      campaignName: l.campaign.campaignName,
      classification: l.campaign.classification as O.Classification,
      status: l.campaign.status as O.LeadStatus,
      brand: ref(l.campaign.links.find((x) => x.role === "brand")?.party),
      creator: ref(l.campaign.links.find((x) => x.role === "creator")?.party),
    })),
    related: [...related.values()].sort((a, b) => b.campaigns - a.campaigns || (a.name ?? a.handle ?? "").localeCompare(b.name ?? b.handle ?? "")).slice(0, 50),
    messages: messages.map((m) => ({
      id: m.id, campaignId: m.campaignId, channel: m.channel as O.Channel, status: m.status as O.MessageStatus, subject: m.subject,
      sentAt: m.sentAt?.toISOString() ?? null, repliedAt: m.repliedAt?.toISOString() ?? null, createdAt: m.createdAt.toISOString(),
    })),
  };
}

export async function createParty(input: PartyInput, actorId: string): Promise<O.OutreachPartyPage> {
  const { id, created } = await findOrCreateParty(input, actorId);
  if (created) {
    await logOutreachEvent(prisma, { partyId: id, actorId, action: "party_created" });
    await queueProfileIfNeeded(id);
  }
  return getParty(id);
}

export interface PartyPatch {
  kind?: O.PartyKind;
  displayName?: string | null;
  nameVerified?: boolean;
  igHandle?: string | null;
  website?: string | null;
  category?: string | null;
  notes?: string | null;
  doNotContact?: boolean;
  doNotContactReason?: string | null;
}

export async function updateParty(id: string, input: PartyPatch, actorId: string): Promise<O.OutreachPartyPage> {
  const cur = await prisma.outreachParty.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  const data: Prisma.OutreachPartyUpdateInput = {};
  const notes: string[] = [];
  if (input.kind !== undefined) {
    if (input.kind !== cur.kind) data.kind = input.kind;
    // A person saying what it is settles it, even when they pick what the placeholder happened to be.
    if (!cur.kindConfirmed) {
      data.kindConfirmed = true;
      notes.push(`classified: ${O.PARTY_KIND_LABEL[input.kind]}`);
    }
  }
  if (input.displayName !== undefined && (input.displayName ?? null) !== cur.displayName) {
    data.displayName = input.displayName ?? null;
    // A changed name is a new, unconfirmed name unless this same save verifies it.
    if (input.nameVerified !== true) data.nameVerified = false;
    notes.push("name changed");
  }
  const nameAfter = input.displayName !== undefined ? input.displayName : cur.displayName;
  if (input.nameVerified !== undefined) {
    if (input.nameVerified && !nameAfter?.trim()) throw new AppError(400, "NAME_REQUIRED", "Type the name before marking it verified");
    if (input.nameVerified !== cur.nameVerified || data.nameVerified !== undefined) {
      data.nameVerified = input.nameVerified;
      notes.push(input.nameVerified ? "name verified" : "name marked unverified");
    }
  }
  let handleChanged = false;
  if (input.igHandle !== undefined && (input.igHandle ?? null) !== cur.igHandle) {
    if (input.igHandle) {
      const taken = await prisma.outreachParty.findUnique({ where: { igHandle: input.igHandle }, select: { id: true, displayName: true } });
      if (taken && taken.id !== id) throw new AppError(409, "HANDLE_TAKEN", `@${input.igHandle} already belongs to ${taken.displayName ?? "another party"} — open that one instead`);
    }
    // ⚠️ A handle on the do-not-contact list closes the whole party. Changing it would reopen the
    // party without anyone taking the entry off the list, so it is an approver's call too.
    if (cur.igHandle && handleSuppressed(cur.igHandle, await loadSuppressions()) && !(await hasPermission(actorId, "sales", "approve"))) {
      throw new AppError(403, "HANDLE_ON_DO_NOT_CONTACT", `@${cur.igHandle} is on the do-not-contact list. Only an admin can change this party's handle`);
    }
    data.igHandle = input.igHandle ?? null;
    // The stored profile described the OLD account.
    data.profile = Prisma.DbNull;
    data.profileFetchedAt = null;
    data.followers = null;
    handleChanged = true;
    notes.push("handle changed");
  }
  if (input.website !== undefined && (input.website ?? null) !== cur.website) data.website = input.website ?? null;
  if (input.category !== undefined) data.category = input.category ?? null;
  if (input.notes !== undefined) data.notes = input.notes ?? null;
  if (input.doNotContact !== undefined && input.doNotContact !== cur.doNotContact) {
    // ⚠️ Taking a party OFF do-not-contact reopens every contact it has, so it is an approver's call,
    // like removing an entry from the do-not-contact list (review, 2026-12-02). Marking one is anyone's.
    if (!input.doNotContact && !(await hasPermission(actorId, "sales", "approve"))) {
      throw new AppError(403, "CANNOT_LIFT_DO_NOT_CONTACT", "Only an admin can take a party off the do-not-contact list");
    }
    data.doNotContact = input.doNotContact;
    data.doNotContactReason = input.doNotContact ? input.doNotContactReason ?? null : null;
    notes.push(input.doNotContact ? "marked do-not-contact" : "do-not-contact lifted");
  } else if (input.doNotContactReason !== undefined && cur.doNotContact) data.doNotContactReason = input.doNotContactReason ?? null;

  // ⚠️ Messages that NAME the old handle or the old name (to this party or to anyone else in its
  // campaigns) would go out naming an account or a name a person just corrected: approved ones go
  // back to a draft, drafts get a note. ⚠️ They are chosen INSIDE the transaction, after the party is
  // changed, and drafts are touched too (the note moves `updatedAt`): an approval that was in flight
  // either committed first (and is taken back here) or finds its draft changed (409 MESSAGE_CHANGED).
  // Chosen from a read made before the transaction, a draft approved in between went out naming the
  // old name (review, 2026-12-02).
  const oldName = cur.displayName?.trim() ?? "";
  // Two-letter names count: the checks treat "LG" as a name too.
  const renamed = data.displayName !== undefined && oldName.length >= 2;
  const oldHandle = handleChanged ? cur.igHandle : null;

  if (Object.keys(data).length) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.outreachParty.update({ where: { id }, data });
        if (handleChanged) {
          // A DM goes to the party's ACCOUNT. Drafts follow the new handle; an approved DM still points
          // at the old account (and its text may name it), so it goes back to be read again.
          const toHandle = input.igHandle ?? null;
          await tx.outreachMessage.updateMany({ where: { partyId: id, channel: "instagram_dm", status: "draft" }, data: { toHandle } });
          await tx.outreachMessage.updateMany({
            where: { partyId: id, channel: "instagram_dm", status: { in: ["approved", "failed"] } },
            data: { status: "draft", toHandle, approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, lastError: "The party's Instagram handle changed, so it went back to a draft. Read it again before approving." },
          });
        }
        if (renamed || oldHandle) {
          const leadIds = (await tx.outreachCampaignParty.findMany({ where: { partyId: id }, select: { campaignId: true } })).map((l) => l.campaignId);
          // Approved (and failed, unsent) messages are read on their own: drafts, which pile up, must
          // never crowd them out of the cap (review, 2026-12-02). Drafts get their own read.
          const sel = { id: true, subject: true, body: true } as const;
          const [live, drafts] = leadIds.length
            ? await Promise.all([
                tx.outreachMessage.findMany({ where: { campaignId: { in: leadIds }, OR: [{ status: "approved" }, { status: "failed", sentAt: null }] }, select: sel, take: 2000 }),
                tx.outreachMessage.findMany({ where: { campaignId: { in: leadIds }, status: "draft" }, select: sel, orderBy: { updatedAt: "desc" }, take: 2000 }),
              ])
            : [[], []];
          // What each message names: the old name, the old handle, or both. The note says which, so a
          // person looking for it finds it.
          const said = (m: { subject: string | null; body: string }) => {
            const text = `${m.subject ?? ""}\n${m.body}`;
            const byName = renamed && O.namesParty(text, { name: oldName });
            const byHandle = Boolean(oldHandle) && O.namesParty(text, { handle: oldHandle });
            return byName && byHandle ? `“${oldName}” and @${oldHandle}, a name and a handle this party no longer has` : byName ? `“${oldName}”, a name this party no longer has` : byHandle ? `@${oldHandle}, a handle this party no longer has` : null;
          };
          const groups = (rows: Array<{ id: string; subject: string | null; body: string }>) => {
            const by = new Map<string, string[]>();
            for (const m of rows) {
              const what = said(m);
              if (what) by.set(what, [...(by.get(what) ?? []), m.id]);
            }
            return by;
          };
          // Drafts first: the note moves their `updatedAt`, so an approval waiting on the row finds it changed.
          for (const [what, ids] of groups(drafts)) {
            await tx.outreachMessage.updateMany({ where: { id: { in: ids }, status: "draft" }, data: { lastError: `This message names ${what}. Read it again before approving.` } });
          }
          for (const [what, ids] of groups([...live, ...drafts])) {
            // A draft approved since it was read is taken back too.
            await tx.outreachMessage.updateMany({
              where: { id: { in: ids }, OR: [{ status: "approved" }, { status: "failed", sentAt: null }] },
              data: { status: "draft", approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, lastError: `This message names ${what}, so it went back to a draft. Read it again before approving.` },
            });
          }
        }
      });
    } catch (e) {
      if (isUnique(e)) throw new AppError(409, "HANDLE_TAKEN", "That Instagram handle already belongs to another party");
      throw e;
    }
    if (notes.length) await logOutreachEvent(prisma, { partyId: id, actorId, action: "party_updated", note: notes.join(", ") });
    if (handleChanged && input.igHandle) await queueJob("profile", id);
  }
  return getParty(id);
}

export async function deleteParty(id: string, actorId: string): Promise<void> {
  const cur = await prisma.outreachParty.findUnique({ where: { id }, select: { id: true, doNotContact: true, _count: { select: { links: true, messages: true } } } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  if (cur._count.links || cur._count.messages) throw new AppError(409, "PARTY_IN_USE", "This party is part of a lead — remove it from the lead first");
  // ⚠️ Deleting a do-not-contact party and adding it again would lift the flag: that needs the same
  // permission as lifting it (review, 2026-12-02).
  if (cur.doNotContact && !(await hasPermission(actorId, "sales", "approve"))) {
    throw new AppError(403, "CANNOT_LIFT_DO_NOT_CONTACT", "This party is marked do-not-contact. Only an admin can delete it");
  }
  await prisma.$transaction([
    prisma.outreachJob.deleteMany({ where: { refId: id, kind: { in: ["profile", "site"] } } }),
    prisma.outreachParty.delete({ where: { id } }),
  ]);
}

export async function requestLookup(id: string): Promise<void> {
  const p = await prisma.outreachParty.findUnique({ where: { id }, select: { igHandle: true } });
  if (!p) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  if (!p.igHandle) throw new AppError(409, "NO_HANDLE", "Add the Instagram handle first");
  if (!outreachConfig.discoveryEnabled()) throw new AppError(409, "DISCOVERY_OFF", "Automatic lookups are switched off on this server");
  await queueJob("profile", id);
}

export async function requestSiteScan(id: string): Promise<void> {
  const p = await prisma.outreachParty.findUnique({ where: { id }, select: { website: true } });
  if (!p) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  if (!p.website) throw new AppError(409, "NO_WEBSITE", "Add the website first");
  if (!outreachConfig.discoveryEnabled() || !outreachConfig.siteScanEnabled()) throw new AppError(409, "DISCOVERY_OFF", "Website scans are switched off on this server");
  await queueJob("site", id);
}

// ── Contacts ──────────────────────────────────────────────────────────────────────────────
export interface ContactInput {
  name?: string | null;
  role?: string | null;
  email?: string | null;
  phone?: string | null;
  isDecisionMaker?: boolean;
  status?: O.ContactStatus;
  sourceUrl?: string | null;
}

export async function addContact(partyId: string, input: ContactInput, actorId: string): Promise<O.OutreachPartyPage> {
  const party = await prisma.outreachParty.findUnique({ where: { id: partyId }, select: { id: true, _count: { select: { contacts: true } } } });
  if (!party) throw new AppError(404, "NOT_FOUND", "That party doesn't exist");
  if (party._count.contacts >= O.OUTREACH_LIMITS.contactsPerParty) throw new AppError(409, "TOO_MANY_CONTACTS", `A party can hold at most ${O.OUTREACH_LIMITS.contactsPerParty} contacts — remove one first`);
  try {
    await prisma.outreachContact.create({
      data: {
        partyId, name: input.name ?? null, role: input.role ?? null, email: input.email ?? null, phone: input.phone ?? null,
        isDecisionMaker: Boolean(input.isDecisionMaker), source: "manual", sourceUrl: input.sourceUrl ?? null,
        // A contact a person typed is one they vouch for.
        status: input.status ?? "verified", createdById: actorId,
      },
    });
  } catch (e) {
    if (isUnique(e)) throw new AppError(409, "CONTACT_EXISTS", "This party already has a contact with that email");
    throw e;
  }
  await logOutreachEvent(prisma, { partyId, actorId, action: "contact_added", note: input.email ?? input.name ?? input.phone ?? null });
  return getParty(partyId);
}

export async function updateContact(id: string, input: ContactInput, actorId: string): Promise<O.OutreachPartyPage> {
  const cur = await prisma.outreachContact.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That contact doesn't exist");
  const data: Prisma.OutreachContactUpdateInput = {};
  if (input.name !== undefined) data.name = input.name ?? null;
  if (input.role !== undefined) data.role = input.role ?? null;
  if (input.email !== undefined) data.email = input.email ?? null;
  if (input.phone !== undefined) data.phone = input.phone ?? null;
  if (input.isDecisionMaker !== undefined) data.isDecisionMaker = input.isDecisionMaker;
  if (input.status !== undefined) data.status = input.status;
  if (input.sourceUrl !== undefined) data.sourceUrl = input.sourceUrl ?? null;
  const after = { name: input.name !== undefined ? input.name : cur.name, email: input.email !== undefined ? input.email : cur.email, phone: input.phone !== undefined ? input.phone : cur.phone };
  if (!after.name && !after.email && !after.phone) throw new AppError(400, "EMPTY_CONTACT", "A contact needs a name, an email or a phone number");
  const ops: Prisma.PrismaPromise<unknown>[] = [prisma.outreachContact.update({ where: { id }, data })];
  if (input.email !== undefined && (input.email ?? null) !== cur.email) {
    // A message keeps a snapshot of who it goes to. Drafts follow the contact's new address.
    // ⚠️ An email already APPROVED to the old address goes back to a draft, whether the address was
    // changed or removed: the person who approved it approved a different recipient (review, 2026-12-02).
    const toAddress = input.email ?? null;
    ops.push(
      prisma.outreachMessage.updateMany({ where: { contactId: id, channel: "email", status: "draft" }, data: { toAddress } }),
      // ⚠️ Not an email that may already have gone out (failed with a sentAt): it keeps the address
      // it may have reached and its "check the Sent folder" note; CONTACT_CHANGED stops it being sent again.
      prisma.outreachMessage.updateMany({
        where: { contactId: id, channel: "email", OR: [{ status: "approved" }, { status: "failed", sentAt: null }] },
        data: { status: "draft", toAddress, approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, lastError: "Its contact's address changed, so it went back to a draft. Read it again before approving." },
      }),
    );
  }
  try {
    await prisma.$transaction(ops);
  } catch (e) {
    if (isUnique(e)) throw new AppError(409, "CONTACT_EXISTS", "This party already has a contact with that email");
    throw e;
  }
  if (input.status !== undefined && input.status !== cur.status) await logOutreachEvent(prisma, { partyId: cur.partyId, actorId, action: "contact_updated", note: `${cur.email ?? cur.name ?? "contact"} → ${input.status}` });
  return getParty(cur.partyId);
}

export async function deleteContact(id: string): Promise<O.OutreachPartyPage> {
  const cur = await prisma.outreachContact.findUnique({ where: { id }, select: { partyId: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That contact doesn't exist");
  // Sent messages keep their own copy of the address (to_address); drafts lose their recipient.
  // ⚠️ So does an email already APPROVED to this contact: it keeps its own copy of the address and
  // would otherwise still go out to someone a person just removed. It goes back to a draft.
  await prisma.$transaction([
    prisma.outreachMessage.updateMany({ where: { contactId: id, channel: "email", status: "draft" }, data: { toAddress: null } }),
    // An email that may already have gone out keeps its address and note (CONTACT_REMOVED stops a resend).
    prisma.outreachMessage.updateMany({
      where: { contactId: id, channel: "email", OR: [{ status: "approved" }, { status: "failed", sentAt: null }] },
      data: { status: "draft", toAddress: null, approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, lastError: "Its contact was removed, so it went back to a draft. Choose who it goes to." },
    }),
    prisma.outreachContact.delete({ where: { id } }),
  ]);
  return getParty(cur.partyId);
}

// ── Do-not-contact list ───────────────────────────────────────────────────────────────────
export async function listSuppressions(): Promise<O.OutreachSuppressionRow[]> {
  const rows = await prisma.outreachSuppression.findMany({ orderBy: { createdAt: "desc" }, take: 1000 });
  const names = await namesOf(rows.map((r) => r.createdById));
  return rows.map((r) => ({ id: r.id, kind: r.kind as O.SuppressionKind, value: r.value, reason: r.reason, createdBy: r.createdById ? names.get(r.createdById) ?? null : null, createdAt: r.createdAt.toISOString() }));
}

export async function addSuppression(input: { kind: O.SuppressionKind; value: string; reason?: string | null }, actorId: string | null, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<void> {
  await db.outreachSuppression.upsert({
    where: { kind_value: { kind: input.kind, value: input.value } },
    create: { kind: input.kind, value: input.value, reason: input.reason ?? null, createdById: actorId },
    update: input.reason ? { reason: input.reason } : {},
  });
}

export async function removeSuppression(id: string): Promise<void> {
  await prisma.outreachSuppression.deleteMany({ where: { id } });
}
