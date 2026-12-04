// Outreach — leads. A lead is one detected or submitted campaign: its post, the evidence that it
// was paid, who took part (the relationship map) and where the conversation stands.
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { AppError } from "../../middleware/error-handler";
import { dateToDay, dayToDate, jobView, loadSuppressions, logOutreachEvent, namesOf, queueJob } from "./common";
import { outreachConfig } from "./config";
import { findOrCreateParty, queueProfileIfNeeded, type PartyInput } from "./parties.service";
import { getOutreachSettings } from "./settings";
import { LINK_ORDER, messageViews, partyInclude, partyViews, type LinkLike } from "./views";

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const ROLE_ORDER: Record<string, number> = { brand: 0, creator: 1, agency: 2, production_house: 3, management: 4, pr_agency: 5, mentioned: 6 };
/** Mentions turned into "mentioned" parties per caption (a caption can tag thirty accounts). */
const MAX_MENTION_PARTIES = 8;

export interface LeadParty {
  party: PartyInput;
  role: O.LinkRole;
  verified: boolean;
  source: "manual" | "post_owner" | "caption_mention" | "branded_content";
}

export interface LeadCore {
  url: string | null;
  ownerHandle: string | null;
  postedOn: string | null;
  caption: string | null;
  campaignName: string | null;
  productName: string | null;
  notes: string | null;
  paidLabelSeen: boolean;
  adLibraryUrl: string | null;
  brandedContent: { partners: string[] } | null;
  source: O.LeadSource;
  actorId: string | null;
  parties: LeadParty[];
}

const classifyRow = (c: { caption: string | null; ownerHandle: string | null; url: string | null; paidLabelSeen: boolean; adLibraryUrl: string | null; brandedContent: Prisma.JsonValue | null }) =>
  O.classifyCampaign({
    caption: c.caption,
    ownerHandle: c.ownerHandle,
    campaignUrl: c.url,
    paidLabelSeen: c.paidLabelSeen,
    adLibraryUrl: c.adLibraryUrl,
    brandedContent: c.brandedContent && typeof c.brandedContent === "object" && !Array.isArray(c.brandedContent)
      ? { partners: Array.isArray((c.brandedContent as { partners?: unknown }).partners) ? ((c.brandedContent as { partners: unknown[] }).partners.filter((p) => typeof p === "string") as string[]) : [] }
      : null,
  });

/**
 * Create a lead (or return the one that already exists for that post). Used by the manual form,
 * the watchlist and Meta's branded content search, so every source applies the same rules.
 */
export async function insertLead(core: LeadCore): Promise<{ id: string; created: boolean }> {
  const parsed = core.url ? O.parseCampaignUrl(core.url) : null;
  if (parsed && !parsed.ok) throw new AppError(400, "BAD_LINK", parsed.reason ?? "That link can't be added");
  if (parsed?.postKey) {
    const dup = await prisma.outreachCampaign.findUnique({ where: { postKey: parsed.postKey }, select: { id: true } });
    if (dup) return { id: dup.id, created: false };
  }
  const ownerHandle = core.ownerHandle ?? parsed?.ownerHandle ?? null;
  const cls = O.classifyCampaign({
    caption: core.caption, ownerHandle, campaignUrl: parsed?.url ?? null, paidLabelSeen: core.paidLabelSeen, adLibraryUrl: core.adLibraryUrl, brandedContent: core.brandedContent,
  });

  // Parties first, outside the transaction (see findOrCreateParty). One link per party: the first role wins.
  const wanted: LeadParty[] = [...core.parties];
  const named = new Set(wanted.map((w) => w.party.igHandle).filter(Boolean));
  for (const m of cls.mentions.slice(0, MAX_MENTION_PARTIES)) {
    if (!named.has(m)) wanted.push({ party: { kind: "brand", kindGuess: true, igHandle: m }, role: "mentioned", verified: false, source: "caption_mention" });
  }
  const links: Array<{ partyId: string; role: string; verified: boolean; source: string }> = [];
  const fresh: string[] = [];
  for (const w of wanted.slice(0, O.OUTREACH_LIMITS.partiesPerLead)) {
    const { id, created } = await findOrCreateParty(w.party, core.actorId);
    if (created) fresh.push(id);
    if (!links.some((l) => l.partyId === id)) links.push({ partyId: id, role: w.role, verified: w.verified, source: w.source });
  }

  let lead: { id: string };
  try {
    lead = await prisma.$transaction(async (tx) => {
      const c = await tx.outreachCampaign.create({
        data: {
          platform: parsed?.platform ?? "instagram",
          url: parsed?.url ?? null,
          postKey: parsed?.postKey ?? null,
          ownerHandle,
          postedOn: core.postedOn ? dayToDate(core.postedOn) : null,
          caption: core.caption,
          campaignName: core.campaignName,
          productName: core.productName,
          classification: cls.classification,
          classificationBy: "rules",
          confidence: cls.confidence,
          evidence: cls.evidence as unknown as Prisma.InputJsonValue,
          paidLabelSeen: core.paidLabelSeen,
          adLibraryUrl: core.adLibraryUrl,
          brandedContent: core.brandedContent ? (core.brandedContent as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          source: core.source,
          ownerId: core.actorId,
          notes: core.notes,
          createdById: core.actorId,
        },
        select: { id: true },
      });
      if (links.length) await tx.outreachCampaignParty.createMany({ data: links.map((l) => ({ campaignId: c.id, ...l })) });
      await logOutreachEvent(tx, { campaignId: c.id, actorId: core.actorId, action: "lead_created", note: `${O.LEAD_SOURCE_LABEL[core.source]} — ${O.CLASSIFICATION_LABEL[cls.classification]}` });
      return c;
    });
  } catch (e) {
    if (isUnique(e) && parsed?.postKey) {
      const dup = await prisma.outreachCampaign.findUnique({ where: { postKey: parsed.postKey }, select: { id: true } });
      if (dup) return { id: dup.id, created: false };
    }
    throw e;
  }

  // Background reads (never on the request path): the post itself, and each new party's profile.
  if (outreachConfig.discoveryEnabled()) {
    if ((parsed?.platform ?? "instagram") === "instagram" && parsed?.postKey?.startsWith("ig:") && ownerHandle && (!core.caption || !core.postedOn)) await queueJob("post", lead.id);
    for (const id of fresh) await queueProfileIfNeeded(id);
  }
  return { id: lead.id, created: true };
}

export interface LeadCreateInput {
  url?: string | null;
  brandName?: string | null;
  brandNameVerified?: boolean;
  brandHandle?: string | null;
  creatorName?: string | null;
  creatorHandle?: string | null;
  postedOn?: string | null;
  campaignName?: string | null;
  productName?: string | null;
  caption?: string | null;
  notes?: string | null;
  paidLabelSeen?: boolean;
  adLibraryUrl?: string | null;
}

/** A lead a person adds: what they typed about the brand and the creator is taken as verified. */
export async function createLead(input: LeadCreateInput, actorId: string): Promise<{ id: string; created: boolean }> {
  const parsed = input.url ? O.parseCampaignUrl(input.url) : null;
  if (parsed && !parsed.ok) throw new AppError(400, "BAD_LINK", parsed.reason ?? "That link can't be added");
  const owner = input.creatorHandle ?? parsed?.ownerHandle ?? null;
  const parties: LeadParty[] = [];
  if (input.brandHandle || input.brandName) {
    parties.push({ party: { kind: "brand", displayName: input.brandName, nameVerified: Boolean(input.brandNameVerified && input.brandName), igHandle: input.brandHandle }, role: "brand", verified: true, source: "manual" });
  }
  if ((owner || input.creatorName) && !(owner && owner === input.brandHandle)) {
    parties.push({ party: { kind: "creator", displayName: input.creatorName, igHandle: owner }, role: "creator", verified: true, source: input.creatorHandle ? "manual" : "post_owner" });
  }
  return insertLead({
    url: input.url ?? null,
    ownerHandle: owner,
    postedOn: input.postedOn ?? null,
    caption: input.caption ?? null,
    campaignName: input.campaignName ?? null,
    productName: input.productName ?? null,
    notes: input.notes ?? null,
    paidLabelSeen: Boolean(input.paidLabelSeen),
    adLibraryUrl: input.adLibraryUrl ?? null,
    brandedContent: null,
    source: "manual",
    actorId,
    parties,
  });
}

/** One campaign link per line; an optional "@creator" after the link names who posted it. */
export async function createLeadsBulk(text: string, actorId: string): Promise<{ created: number; existing: number; invalid: Array<{ line: string; reason: string }>; ids: string[] }> {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > O.OUTREACH_LIMITS.bulkLeads) throw new AppError(400, "TOO_MANY", `Add at most ${O.OUTREACH_LIMITS.bulkLeads} links at a time (this is ${lines.length})`);
  const out = { created: 0, existing: 0, invalid: [] as Array<{ line: string; reason: string }>, ids: [] as string[] };
  for (const line of lines) {
    const [first, ...rest] = line.split(/[\s,]+/).filter(Boolean);
    const hint = rest.map((r) => (r.startsWith("@") ? O.normalizeIgHandle(r) : null)).find(Boolean) ?? null;
    const parsed = O.parseCampaignUrl(first);
    if (!parsed.ok) {
      out.invalid.push({ line: line.slice(0, 200), reason: parsed.reason ?? "Not a campaign link" });
      continue;
    }
    const r = await createLead({ url: first, creatorHandle: hint }, actorId);
    out.ids.push(r.id);
    if (r.created) out.created++;
    else out.existing++;
  }
  return out;
}

const ref = (p: { id: string; displayName: string | null; igHandle: string | null } | undefined | null): O.PartyRef | null => (p ? { id: p.id, name: p.displayName, handle: p.igHandle } : null);
const pickRole = <T extends { role: string; verified: boolean }>(links: T[], role: string): T | undefined => links.find((l) => l.role === role && l.verified) ?? links.find((l) => l.role === role);

export interface LeadQuery {
  status?: string;
  classification?: string;
  source?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

export async function listLeads(q: LeadQuery): Promise<O.Paged<O.OutreachLeadRow>> {
  const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 50));
  const page = Math.max(1, q.page ?? 1);
  const term = q.q?.trim();
  const handleTerm = term?.replace(/^@/, "").toLowerCase();
  const where: Prisma.OutreachCampaignWhereInput = {
    ...(q.status === "open" ? { status: { in: [...O.OPEN_LEAD_STATUSES] } } : q.status && (O.LEAD_STATUSES as readonly string[]).includes(q.status) ? { status: q.status } : {}),
    ...(q.classification && (O.CLASSIFICATIONS as readonly string[]).includes(q.classification) ? { classification: q.classification } : {}),
    ...(q.source && (O.LEAD_SOURCES as readonly string[]).includes(q.source) ? { source: q.source } : {}),
    ...(term
      ? {
          OR: [
            { campaignName: { contains: term, mode: "insensitive" } },
            { productName: { contains: term, mode: "insensitive" } },
            { ownerHandle: { contains: handleTerm } },
            { links: { some: { party: { OR: [{ displayName: { contains: term, mode: "insensitive" } }, { igHandle: { contains: handleTerm } }] } } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.outreachCampaign.count({ where }),
    prisma.outreachCampaign.findMany({
      where,
      orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true, platform: true, url: true, postedOn: true, campaignName: true, classification: true, confidence: true, status: true, source: true, ownerId: true,
        lastActivityAt: true, createdAt: true,
        links: { select: { role: true, verified: true, party: { select: { id: true, displayName: true, igHandle: true } } } },
      },
    }),
  ]);
  const ids = rows.map((r) => r.id);
  const [byStatus, replied, names] = await Promise.all([
    ids.length ? prisma.outreachMessage.groupBy({ by: ["campaignId", "status"], where: { campaignId: { in: ids } }, _count: { _all: true } }) : [],
    ids.length ? prisma.outreachMessage.groupBy({ by: ["campaignId"], where: { campaignId: { in: ids }, repliedAt: { not: null } }, _count: { _all: true } }) : [],
    namesOf(rows.map((r) => r.ownerId)),
  ]);
  const count = (id: string, status?: string) => byStatus.filter((b) => b.campaignId === id && (!status || b.status === status)).reduce((s, b) => s + b._count._all, 0);
  const repliedOf = new Map(replied.map((r) => [r.campaignId, r._count._all]));
  return {
    total,
    page,
    pageSize,
    rows: rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      url: r.url,
      postedOn: dateToDay(r.postedOn),
      campaignName: r.campaignName,
      classification: r.classification as O.Classification,
      confidence: r.confidence,
      status: r.status as O.LeadStatus,
      source: r.source as O.LeadSource,
      brand: ref(pickRole(r.links, "brand")?.party),
      creator: ref(pickRole(r.links, "creator")?.party),
      messageCount: count(r.id),
      drafts: count(r.id, "draft"),
      sent: count(r.id, "sent"),
      replied: repliedOf.get(r.id) ?? 0,
      owner: r.ownerId ? names.get(r.ownerId) ?? null : null,
      lastActivityAt: r.lastActivityAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

const leadInclude = {
  links: { orderBy: LINK_ORDER, include: { party: { include: partyInclude } } },
  messages: { orderBy: { createdAt: "desc" as const }, take: 100 },
  events: { orderBy: { createdAt: "desc" as const }, take: 60 },
} satisfies Prisma.OutreachCampaignInclude;

export async function getLead(id: string): Promise<O.OutreachLead> {
  const c = await prisma.outreachCampaign.findUnique({ where: { id }, include: leadInclude });
  if (!c) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  const [settings, suppress, postJob, client, names] = await Promise.all([
    getOutreachSettings(),
    loadSuppressions(),
    prisma.outreachJob.findUnique({ where: { kind_refId: { kind: "post", refId: id } } }),
    c.clientId ? prisma.client.findUnique({ where: { id: c.clientId }, select: { id: true, companyName: true } }) : null,
    namesOf([c.ownerId, ...c.events.map((e) => e.actorId)]),
  ]);
  const parties = await partyViews(c.links.map((l) => l.party), suppress);
  const linkLikes: LinkLike[] = c.links.map((l) => ({ partyId: l.partyId, role: l.role, verified: l.verified, party: l.party }));
  const contacts = new Map(c.links.flatMap((l) => l.party.contacts).map((x) => [x.id, { id: x.id, partyId: x.partyId, name: x.name, status: x.status, email: x.email }]));
  const messages = await messageViews(c.messages, linkLikes, contacts, settings, c, suppress);
  const count = (status?: string) => c.messages.filter((m) => !status || m.status === status).length;
  return {
    id: c.id,
    platform: c.platform,
    url: c.url,
    postedOn: dateToDay(c.postedOn),
    campaignName: c.campaignName,
    classification: c.classification as O.Classification,
    confidence: c.confidence,
    status: c.status as O.LeadStatus,
    source: c.source as O.LeadSource,
    brand: ref(pickRole(c.links, "brand")?.party),
    creator: ref(pickRole(c.links, "creator")?.party),
    messageCount: count(),
    drafts: count("draft"),
    sent: count("sent"),
    replied: c.messages.filter((m) => m.repliedAt).length,
    owner: c.ownerId ? names.get(c.ownerId) ?? null : null,
    lastActivityAt: c.lastActivityAt.toISOString(),
    createdAt: c.createdAt.toISOString(),
    ownerHandle: c.ownerHandle,
    caption: c.caption,
    productName: c.productName,
    notes: c.notes,
    evidence: Array.isArray(c.evidence) ? (c.evidence as unknown as O.Evidence[]) : [],
    classificationBy: c.classificationBy === "staff" ? "staff" : "rules",
    paidLabelSeen: c.paidLabelSeen,
    adLibraryUrl: c.adLibraryUrl,
    ownerId: c.ownerId,
    client: client ?? null,
    links: [...c.links]
      .sort((a, b) => (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9))
      .map((l) => ({ id: l.id, role: l.role as O.LinkRole, verified: l.verified, source: l.source, party: parties.get(l.partyId)! })),
    messages,
    events: c.events.map((e) => ({ id: e.id, action: e.action, note: e.note, actor: e.actorId ? names.get(e.actorId) ?? null : null, createdAt: e.createdAt.toISOString() })),
    postRead: jobView(postJob),
  };
}

export interface LeadPatch {
  postedOn?: string | null;
  campaignName?: string | null;
  productName?: string | null;
  caption?: string | null;
  notes?: string | null;
  ownerHandle?: string | null;
  paidLabelSeen?: boolean;
  adLibraryUrl?: string | null;
  classification?: O.Classification | null;
  ownerId?: string | null;
}

/**
 * Re-run the rules on a lead's current text and signals. A label a person set stays theirs (only
 * the evidence is refreshed); `handBack` returns it to the rules.
 */
export async function reclassify(db: Prisma.TransactionClient | typeof prisma, id: string, handBack = false): Promise<void> {
  const c = await db.outreachCampaign.findUnique({ where: { id } });
  if (!c) return;
  const cls = classifyRow(c);
  const byRules = handBack || c.classificationBy !== "staff";
  await db.outreachCampaign.update({
    where: { id },
    data: {
      evidence: cls.evidence as unknown as Prisma.InputJsonValue,
      ...(byRules ? { classification: cls.classification, confidence: cls.confidence, classificationBy: "rules" } : {}),
    },
  });
}

/** Tag the accounts a caption mentions as "mentioned" parties of the lead (unverified, unclassified). */
export async function linkMentions(leadId: string, caption: string | null, ownerHandle: string | null, actorId: string | null): Promise<string[]> {
  const mentions = O.extractMentions(caption, ownerHandle ? [ownerHandle] : []).slice(0, MAX_MENTION_PARTIES);
  if (!mentions.length) return [];
  const have = await prisma.outreachCampaignParty.findMany({ where: { campaignId: leadId }, select: { partyId: true, party: { select: { igHandle: true } } } });
  const haveHandles = new Set(have.map((h) => h.party.igHandle).filter(Boolean));
  const room = O.OUTREACH_LIMITS.partiesPerLead - have.length;
  const added: string[] = [];
  for (const m of mentions.filter((x) => !haveHandles.has(x)).slice(0, Math.max(0, room))) {
    const { id, created } = await findOrCreateParty({ kind: "brand", kindGuess: true, igHandle: m }, actorId);
    try {
      await prisma.outreachCampaignParty.create({ data: { campaignId: leadId, partyId: id, role: "mentioned", verified: false, source: "caption_mention" } });
      added.push(id);
    } catch (e) {
      if (!isUnique(e)) throw e;
    }
    if (created && outreachConfig.discoveryEnabled()) await queueProfileIfNeeded(id);
  }
  return added;
}

export async function updateLead(id: string, input: LeadPatch, actorId: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaign.findUnique({ where: { id } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  if (input.ownerId) {
    const u = await prisma.user.findFirst({ where: { id: input.ownerId, status: "ACTIVE", deletedAt: null }, select: { id: true } });
    if (!u) throw new AppError(400, "BAD_OWNER", "That person isn't an active team member");
  }
  const data: Prisma.OutreachCampaignUpdateInput = {};
  if (input.postedOn !== undefined) data.postedOn = input.postedOn ? dayToDate(input.postedOn) : null;
  if (input.campaignName !== undefined) data.campaignName = input.campaignName ?? null;
  if (input.productName !== undefined) data.productName = input.productName ?? null;
  if (input.caption !== undefined) data.caption = input.caption ?? null;
  if (input.notes !== undefined) data.notes = input.notes ?? null;
  if (input.ownerHandle !== undefined) data.ownerHandle = input.ownerHandle ?? null;
  if (input.paidLabelSeen !== undefined) data.paidLabelSeen = input.paidLabelSeen;
  if (input.adLibraryUrl !== undefined) data.adLibraryUrl = input.adLibraryUrl ?? null;
  if (input.ownerId !== undefined) data.ownerId = input.ownerId ?? null;
  if (input.classification) {
    data.classification = input.classification;
    data.classificationBy = "staff";
    data.confidence = 100;
  }
  const signals = input.caption !== undefined || input.paidLabelSeen !== undefined || input.adLibraryUrl !== undefined || input.ownerHandle !== undefined;
  await prisma.$transaction(async (tx) => {
    if (Object.keys(data).length) await tx.outreachCampaign.update({ where: { id }, data });
    if (signals || input.classification === null) await reclassify(tx, id, input.classification === null);
    const notes: string[] = [];
    if (input.classification) notes.push(`classified by hand: ${O.CLASSIFICATION_LABEL[input.classification]}`);
    if (input.classification === null) notes.push("classification handed back to the rules");
    if (input.paidLabelSeen !== undefined && input.paidLabelSeen !== cur.paidLabelSeen) notes.push(input.paidLabelSeen ? "paid partnership label seen" : "paid partnership label unticked");
    if (input.adLibraryUrl !== undefined && (input.adLibraryUrl ?? null) !== cur.adLibraryUrl) notes.push(input.adLibraryUrl ? "Ad Library link added" : "Ad Library link removed");
    if (input.postedOn !== undefined && (input.postedOn ?? null) !== dateToDay(cur.postedOn)) notes.push("campaign date changed");
    if (notes.length) await logOutreachEvent(tx, { campaignId: id, actorId, action: "lead_updated", note: notes.join("; ") });
  });
  if (input.caption !== undefined && input.caption) await linkMentions(id, input.caption, input.ownerHandle !== undefined ? input.ownerHandle ?? null : cur.ownerHandle, actorId);
  return getLead(id);
}

/** Statuses a person may set by hand. "contacted" and "replied" also happen by themselves. */
export async function setLeadStatus(id: string, status: O.LeadStatus, note: string | null, actorId: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaign.findUnique({ where: { id }, select: { status: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  if (cur.status !== status) {
    await prisma.$transaction(async (tx) => {
      await tx.outreachCampaign.update({ where: { id }, data: { status } });
      await logOutreachEvent(tx, { campaignId: id, actorId, action: "status_changed", note: `${O.LEAD_STATUS_LABEL[cur.status as O.LeadStatus] ?? cur.status} → ${O.LEAD_STATUS_LABEL[status]}${note ? ` — ${note}` : ""}` });
    });
  } else if (note) await logOutreachEvent(prisma, { campaignId: id, actorId, action: "note", note });
  return getLead(id);
}

export async function setLeadClient(id: string, clientId: string | null, actorId: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaign.findUnique({ where: { id }, select: { clientId: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  let name: string | null = null;
  if (clientId) {
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { companyName: true } });
    if (!client) throw new AppError(400, "BAD_CLIENT", "That client doesn't exist");
    name = client.companyName;
  }
  if ((clientId ?? null) !== cur.clientId) {
    await prisma.$transaction(async (tx) => {
      await tx.outreachCampaign.update({ where: { id }, data: { clientId } });
      await logOutreachEvent(tx, { campaignId: id, actorId, action: clientId ? "client_linked" : "client_unlinked", note: name });
    });
  }
  return getLead(id);
}

export async function deleteLead(id: string): Promise<void> {
  const cur = await prisma.outreachCampaign.findUnique({ where: { id }, select: { id: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  // ⚠️ Anything but a draft or a cancelled message keeps the lead: a FAILED email may have gone out
  // (a crash or a dropped connection mid-send), and its row is the only record that this address
  // was written to — deleting the lead would delete it too (review, 2026-12-02).
  const gone = await prisma.outreachMessage.count({ where: { campaignId: id, OR: [{ status: { notIn: ["draft", "cancelled"] } }, { sentAt: { not: null } }] } });
  if (gone) throw new AppError(409, "LEAD_HAS_MESSAGES", "Messages for this lead were approved, sent or tried — mark it Skipped or Lost instead of deleting it");
  await prisma.$transaction([
    prisma.outreachJob.deleteMany({ where: { kind: "post", refId: id } }),
    prisma.outreachCampaign.delete({ where: { id } }),
  ]);
}

/** Read the post again (caption, date) through Meta. */
export async function refreshLead(id: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaign.findUnique({ where: { id }, select: { platform: true, postKey: true, ownerHandle: true } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  if (!outreachConfig.discoveryEnabled()) throw new AppError(409, "DISCOVERY_OFF", "Automatic lookups are switched off on this server");
  if (cur.platform !== "instagram" || !cur.postKey?.startsWith("ig:")) throw new AppError(409, "NOT_READABLE", "Only an Instagram post or reel can be read automatically");
  if (!cur.ownerHandle) throw new AppError(409, "NO_OWNER", "Add the handle of the account that posted it first");
  await queueJob("post", id);
  return getLead(id);
}

// ── The relationship map ──────────────────────────────────────────────────────────────────
export async function addLink(leadId: string, input: { partyId?: string; party?: PartyInput; role: O.LinkRole; verified?: boolean }, actorId: string): Promise<O.OutreachLead> {
  const lead = await prisma.outreachCampaign.findUnique({ where: { id: leadId }, select: { id: true, _count: { select: { links: true } } } });
  if (!lead) throw new AppError(404, "NOT_FOUND", "That lead doesn't exist");
  if (lead._count.links >= O.OUTREACH_LIMITS.partiesPerLead) throw new AppError(409, "TOO_MANY_PARTIES", `A lead can hold at most ${O.OUTREACH_LIMITS.partiesPerLead} parties`);
  let partyId = input.partyId ?? null;
  let fresh = false;
  if (partyId) {
    if (!(await prisma.outreachParty.findUnique({ where: { id: partyId }, select: { id: true } }))) throw new AppError(400, "BAD_PARTY", "That party doesn't exist");
  } else if (input.party) {
    const r = await findOrCreateParty(input.party, actorId);
    partyId = r.id;
    fresh = r.created;
  }
  if (!partyId) throw new AppError(400, "BAD_PARTY", "Pick a party");
  try {
    await prisma.$transaction(async (tx) => {
      // What a person adds by hand is taken as verified unless they say otherwise.
      await tx.outreachCampaignParty.create({ data: { campaignId: leadId, partyId: partyId!, role: input.role, verified: input.verified ?? input.role !== "mentioned", source: "manual" } });
      // Linking a so-far-unclassified account with a role says what it is.
      if (input.role !== "mentioned") await tx.outreachParty.updateMany({ where: { id: partyId!, kindConfirmed: false }, data: { kind: input.role, kindConfirmed: true } });
      await logOutreachEvent(tx, { campaignId: leadId, partyId, actorId, action: "party_linked", note: O.LINK_ROLE_LABEL[input.role] });
    });
  } catch (e) {
    if (isUnique(e)) throw new AppError(409, "ALREADY_LINKED", "That party is already part of this lead — change its role instead");
    throw e;
  }
  if (fresh && outreachConfig.discoveryEnabled()) await queueProfileIfNeeded(partyId);
  return getLead(leadId);
}

export async function updateLink(leadId: string, linkId: string, input: { role?: O.LinkRole; verified?: boolean }, actorId: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaignParty.findFirst({ where: { id: linkId, campaignId: leadId } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That party isn't part of this lead");
  const role = input.role ?? (cur.role as O.LinkRole);
  // An unclassified mention can't be "verified": verified AS WHAT?
  const verified = role === "mentioned" ? false : input.verified ?? cur.verified;
  await prisma.$transaction(async (tx) => {
    await tx.outreachCampaignParty.update({ where: { id: linkId }, data: { role, verified } });
    // The party's kind was only a placeholder from a caption tag: now a person has said what it is.
    if (role !== "mentioned") await tx.outreachParty.updateMany({ where: { id: cur.partyId, kindConfirmed: false }, data: { kind: role, kindConfirmed: true } });
    const notes: string[] = [];
    if (role !== cur.role) notes.push(`role: ${O.LINK_ROLE_LABEL[role]}`);
    if (verified !== cur.verified) notes.push(verified ? "link verified" : "link marked unverified");
    if (notes.length) await logOutreachEvent(tx, { campaignId: leadId, partyId: cur.partyId, actorId, action: "party_link_changed", note: notes.join("; ") });
  });
  return getLead(leadId);
}

export async function removeLink(leadId: string, linkId: string, actorId: string): Promise<O.OutreachLead> {
  const cur = await prisma.outreachCampaignParty.findFirst({ where: { id: linkId, campaignId: leadId } });
  if (!cur) throw new AppError(404, "NOT_FOUND", "That party isn't part of this lead");
  // A cancelled email that may have gone out (it keeps a sentAt) is a record too.
  const kept = await prisma.outreachMessage.count({ where: { campaignId: leadId, partyId: cur.partyId, OR: [{ status: { notIn: ["draft", "cancelled"] } }, { sentAt: { not: null } }] } });
  if (kept) throw new AppError(409, "PARTY_HAS_MESSAGES", "Messages to this party were approved or sent, so it stays on the lead");
  // ⚠️ Messages to the lead's OTHER parties that name the removed one would go out naming a party
  // that is no longer part of this campaign (verified facts only): approved ones go back to a draft,
  // drafts get a note (review, 2026-12-02). Chosen inside the transaction, drafts first, for the same
  // reason as a rename (parties.service updateParty): an approval in flight is taken back or refused.
  const party = await prisma.outreachParty.findUnique({ where: { id: cur.partyId }, select: { displayName: true, igHandle: true } });
  const who = party?.displayName?.trim() || (party?.igHandle ? `@${party.igHandle}` : "a party");
  const note = `This message names ${who}, which was removed from this lead. Read it again before approving.`;
  await prisma.$transaction(async (tx) => {
    // Approved (and failed, unsent) messages and drafts are read separately, so drafts never crowd
    // the others out of the cap.
    const sel = { id: true, subject: true, body: true } as const;
    const where = { campaignId: leadId, partyId: { not: cur.partyId } };
    const [live, drafts] = party
      ? await Promise.all([
          tx.outreachMessage.findMany({ where: { ...where, OR: [{ status: "approved" }, { status: "failed", sentAt: null }] }, select: sel, take: 2000 }),
          tx.outreachMessage.findMany({ where: { ...where, status: "draft" }, select: sel, orderBy: { updatedAt: "desc" }, take: 2000 }),
        ])
      : [[], []];
    const naming = [...live, ...drafts].filter((m) => O.namesParty(`${m.subject ?? ""}\n${m.body}`, { name: party?.displayName, handle: party?.igHandle })).map((m) => m.id);
    if (naming.length) {
      await tx.outreachMessage.updateMany({ where: { id: { in: naming }, status: "draft" }, data: { lastError: note } });
      await tx.outreachMessage.updateMany({
        where: { id: { in: naming }, OR: [{ status: "approved" }, { status: "failed", sentAt: null }] },
        data: { status: "draft", approvedById: null, approvedAt: null, nextAttemptAt: null, lockedUntil: null, ackWarnings: Prisma.DbNull, lastError: note },
      });
    }
    await tx.outreachMessage.deleteMany({ where: { campaignId: leadId, partyId: cur.partyId, status: { in: ["draft", "cancelled"] }, sentAt: null } });
    await tx.outreachCampaignParty.delete({ where: { id: linkId } });
    await logOutreachEvent(tx, { campaignId: leadId, partyId: cur.partyId, actorId, action: "party_unlinked" });
  });
  return getLead(leadId);
}
