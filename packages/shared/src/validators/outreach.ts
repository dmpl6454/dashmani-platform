// Outreach request bodies (sales portal /outreach → /v1/sales/outreach/*).
import { z } from "zod";
import { normalizedEmail, safeString } from "../utils/sanitize";
import { isAdLibraryUrl, normalizeIgHandle, normalizeWebsite } from "../outreach/handles";
import {
  CHANNELS,
  CLASSIFICATIONS,
  CONTACT_STATUSES,
  LEAD_STATUSES,
  LINK_ROLES,
  MESSAGE_ORIGINS,
  OUTREACH_LIMITS,
  PARTY_KINDS,
  RECIPIENT_TYPES,
  REPLY_OUTCOMES,
  SUPPRESSION_KINDS,
  TONES,
  WATCH_KINDS,
} from "../outreach/types";
import { templateProblems } from "../outreach/personalise";

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-19").refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, "That date doesn't exist");
const text = (max: number) => safeString.pipe(z.string().max(max));
const optText = (max: number) => text(max).nullish().transform((v) => (v ? v : null));

/** "@handle", "handle" or an Instagram profile link → the bare lowercase handle. */
const handle = z
  .string()
  .max(300)
  .transform((v) => normalizeIgHandle(v))
  .refine((v): v is string => v !== null, "That isn't an Instagram handle (letters, digits, dots and underscores)");
const optHandle = z
  .string()
  .max(300)
  .nullish()
  .transform((v) => (v && v.trim() ? normalizeIgHandle(v) ?? "" : null))
  .refine((v) => v !== "", "That isn't an Instagram handle (letters, digits, dots and underscores)");
const optWebsite = z
  .string()
  .max(300)
  .nullish()
  .transform((v) => (v && v.trim() ? normalizeWebsite(v) ?? "" : null))
  .refine((v) => v !== "", "That isn't a website address");
const optAdLibrary = z
  .string()
  .max(2000)
  .nullish()
  .transform((v) => (v && v.trim() ? v.trim() : null))
  .refine((v) => v === null || isAdLibraryUrl(v), "Paste the ad's link from facebook.com/ads/library");
const optEmail = z.union([normalizedEmail, z.literal("").transform(() => null), z.null()]).optional();
const optPhone = z
  .string()
  .max(32)
  .nullish()
  .transform((v) => (v && v.trim() ? v.trim() : null))
  .refine((v) => v === null || /^[+0-9][0-9 ()\-.]{5,31}$/.test(v), "That isn't a phone number");

// ── Leads ─────────────────────────────────────────────────────────────────────────────────
export const outreachLeadCreateSchema = z
  .object({
    url: z.string().max(2000).nullish().transform((v) => (v && v.trim() ? v.trim() : null)),
    brandName: optText(160),
    brandNameVerified: z.boolean().optional(),
    brandHandle: optHandle,
    creatorName: optText(160),
    creatorHandle: optHandle,
    postedOn: day.nullish(),
    campaignName: optText(160),
    productName: optText(160),
    caption: optText(OUTREACH_LIMITS.captionMax),
    notes: optText(OUTREACH_LIMITS.notesMax),
    paidLabelSeen: z.boolean().optional(),
    adLibraryUrl: optAdLibrary,
  })
  .refine((v) => v.url || v.brandName || v.brandHandle, { message: "Add the campaign's link, or at least the brand", path: ["url"] });

/** One campaign link per line (an optional "@creator" after the link names who posted it). */
export const outreachLeadBulkSchema = z.object({ text: z.string().min(1, "Paste at least one link").max(100_000) });

export const outreachLeadUpdateSchema = z.object({
  postedOn: day.nullish(),
  campaignName: optText(160).optional(),
  productName: optText(160).optional(),
  caption: optText(OUTREACH_LIMITS.captionMax).optional(),
  notes: optText(OUTREACH_LIMITS.notesMax).optional(),
  ownerHandle: optHandle.optional(),
  paidLabelSeen: z.boolean().optional(),
  adLibraryUrl: optAdLibrary.optional(),
  /** A person's own call. null hands the label back to the rules. */
  classification: z.enum(CLASSIFICATIONS).nullish(),
  ownerId: uuid.nullish(),
});

export const outreachLeadStatusSchema = z.object({ status: z.enum(LEAD_STATUSES), note: optText(1000) });
export const outreachLeadClientSchema = z.object({ clientId: uuid.nullable() });

// ── Parties, links, contacts ──────────────────────────────────────────────────────────────
const partyFields = {
  kind: z.enum(PARTY_KINDS),
  displayName: optText(160),
  nameVerified: z.boolean().optional(),
  igHandle: optHandle,
  website: optWebsite,
  category: optText(80),
  notes: optText(OUTREACH_LIMITS.notesMax),
};
export const outreachPartyCreateSchema = z
  .object(partyFields)
  .refine((v) => v.displayName || v.igHandle, { message: "Give the name or the Instagram handle", path: ["displayName"] });

export const outreachPartyUpdateSchema = z.object({
  kind: z.enum(PARTY_KINDS).optional(),
  displayName: optText(160).optional(),
  nameVerified: z.boolean().optional(),
  igHandle: optHandle.optional(),
  website: optWebsite.optional(),
  category: optText(80).optional(),
  notes: optText(OUTREACH_LIMITS.notesMax).optional(),
  doNotContact: z.boolean().optional(),
  doNotContactReason: optText(200).optional(),
});

export const outreachLinkCreateSchema = z
  .object({
    partyId: uuid.optional(),
    party: z.object(partyFields).optional(),
    role: z.enum(LINK_ROLES),
    verified: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.partyId) !== Boolean(v.party), { message: "Pick an existing party or describe a new one", path: ["partyId"] })
  .refine((v) => !v.party || v.party.displayName || v.party.igHandle, { message: "Give the name or the Instagram handle", path: ["party"] });

export const outreachLinkUpdateSchema = z
  .object({ role: z.enum(LINK_ROLES).optional(), verified: z.boolean().optional() })
  .refine((v) => v.role !== undefined || v.verified !== undefined, { message: "Nothing to change" });

const contactFields = {
  name: optText(120),
  role: optText(40),
  email: optEmail,
  phone: optPhone,
  isDecisionMaker: z.boolean().optional(),
  status: z.enum(CONTACT_STATUSES).optional(),
  sourceUrl: z.string().max(2000).nullish().transform((v) => (v && /^https?:\/\//i.test(v.trim()) ? v.trim() : null)),
};
export const outreachContactCreateSchema = z
  .object(contactFields)
  .refine((v) => v.email || v.phone || v.name, { message: "Add a name, an email or a phone number", path: ["email"] });
/**
 * ⚠️ Every field is OPTIONAL OUTERMOST: `optText` turns a missing value into null, so without the
 * outer `.optional()` a one-field update ({ status: "verified" } from the Verify button) erased the
 * contact's name, role, phone and source (review, 2026-12-02). Absent = unchanged; null = clear it.
 */
export const outreachContactUpdateSchema = z.object({
  name: contactFields.name.optional(),
  role: contactFields.role.optional(),
  email: contactFields.email,
  phone: contactFields.phone.optional(),
  isDecisionMaker: contactFields.isDecisionMaker,
  status: contactFields.status,
  sourceUrl: contactFields.sourceUrl.optional(),
});

// ── Messages ──────────────────────────────────────────────────────────────────────────────
export const outreachVariantsSchema = z.object({
  partyId: uuid,
  contactId: uuid.nullish(),
  channel: z.enum(CHANNELS),
  /** Also ask for AI-written variations (slower; the templates always come back). */
  ai: z.boolean().optional(),
});

// ⚠️ NOT safeString: a message is plain text sent as typed. Stripping "<…>" here would also hide
// an unfilled "<brand name>" placeholder from the check that exists to catch it.
const messageBody = z.string().max(OUTREACH_LIMITS.emailBodyMax + 500).transform((v) => v.replace(/\r\n/g, "\n").trim());
const messageSubject = z.string().max(OUTREACH_LIMITS.subjectMax + 100).nullish().transform((v) => (v ? v.trim() : null));

export const outreachMessageCreateSchema = z.object({
  partyId: uuid,
  contactId: uuid.nullish(),
  channel: z.enum(CHANNELS),
  subject: messageSubject,
  body: messageBody,
  origin: z.enum(MESSAGE_ORIGINS).optional(),
  templateKey: z.string().max(40).nullish(),
});

export const outreachMessageUpdateSchema = z.object({
  contactId: uuid.nullish(),
  subject: messageSubject.optional(),
  body: messageBody.optional(),
});

/** `ack` = the warning codes the approver has read (every warning must be in it). */
/**
 * `seen` = the message's `updatedAt` exactly as the approver's screen showed it. Approval is of
 * THAT text and that recipient: if anyone changed the draft since, the approval is refused and the
 * approver reads it again. Required, so no caller can approve words it never showed.
 */
const seen = z.string().datetime({ message: "Reload the message and read it again before approving" });
/** The warnings the approver ticked, each as "CODE:its message" (outreach.warningKey). */
const ack = z.array(z.string().max(700)).max(40).optional();
export const outreachApproveSchema = z.object({ ack, seen });
/** "Send again": the warnings ticked now, on top of the ones ticked at approval. */
export const outreachRetrySchema = z.object({ ack });
export const outreachBulkApproveSchema = z.object({ items: z.array(z.object({ id: uuid, seen })).min(1).max(50) });
export const outreachMarkSentSchema = z.object({ note: optText(500) });
export const outreachReplySchema = z.object({
  note: text(4000).pipe(z.string().min(1, "Write what they said")),
  repliedOn: day.nullish(),
  outcome: z.enum(REPLY_OUTCOMES).optional(),
  /** They asked not to be contacted: the address / handle goes on the do-not-contact list. */
  optOut: z.boolean().optional(),
});

// ── Settings ──────────────────────────────────────────────────────────────────────────────
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 10:00");
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Use lowercase letters, digits and dashes");

// Template text is NOT passed through safeString: a "<…>" that a person typed must reach the
// placeholder check, and templates are rendered as plain text everywhere.
export const outreachTemplateSchema = z
  .object({
    key: slug,
    name: text(80).pipe(z.string().min(1, "Give the template a name")),
    recipientType: z.enum(RECIPIENT_TYPES),
    channel: z.enum([...CHANNELS, "any"] as [string, ...string[]]).transform((v) => v as "email" | "instagram_dm" | "any"),
    tone: z.enum(TONES).nullish().transform((v) => v ?? null),
    subject: z.string().max(OUTREACH_LIMITS.subjectMax).transform((v) => v.trim()),
    body: z.string().max(OUTREACH_LIMITS.emailBodyMax).transform((v) => v.replace(/\r\n/g, "\n").trim()),
    requires: z.array(z.string().max(40)).max(10).optional().transform((v) => v ?? []),
    active: z.boolean().optional().transform((v) => v ?? true),
  })
  .superRefine((t, ctx) => {
    for (const problem of templateProblems(t)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${t.name || t.key}: ${problem}`, path: ["body"] });
  });

export const outreachSettingsSchema = z
  .object({
    senderName: text(80).pipe(z.string().min(1, "Add the sender's name")),
    senderPhone: z.string().max(32).transform((v) => v.trim()).refine((v) => v === "" || /^[+0-9][0-9 ()\-.]{5,31}$/.test(v), "That isn't a phone number"),
    approvedClaims: z.array(text(120).pipe(z.string().min(1))).max(OUTREACH_LIMITS.claimsMax),
    networkReach: text(120),
    tone: z.enum(TONES),
    approver: z.enum(["admin", "sales"]),
    email: z.object({
      dailyCap: z.number().int().min(1).max(200),
      minGapSeconds: z.number().int().min(30).max(3600),
      windowStart: hhmm,
      windowEnd: hhmm,
      sendDays: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day").max(7).transform((d) => [...new Set(d)].sort()),
      repeatDays: z.number().int().min(1).max(365),
      footer: text(300),
      postalAddress: text(300),
      replyTo: z.union([normalizedEmail, z.literal("").transform(() => null), z.null()]).optional().transform((v) => v ?? null),
    }),
    watch: z.object({ everyHours: z.union([z.literal(6), z.literal(12), z.literal(24)]) }),
    templates: z.array(outreachTemplateSchema).max(OUTREACH_LIMITS.templatesMax),
  })
  .superRefine((s, ctx) => {
    if (s.email.windowStart >= s.email.windowEnd) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "The sending window must end after it starts", path: ["email", "windowEnd"] });
    const keys = s.templates.map((t) => t.key);
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Two templates share the key “${dup}”`, path: ["templates"] });
    // {network_reach} prints this, so it must itself be an approved claim.
    if (s.networkReach && !s.approvedClaims.some((c) => c.toLowerCase() === s.networkReach.toLowerCase())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "The reach claim must be one of the approved claims", path: ["networkReach"] });
    }
  });
export type OutreachSettingsInput = z.infer<typeof outreachSettingsSchema>;

// ── Do-not-contact list and watchlist ─────────────────────────────────────────────────────
/**
 * A do-not-contact domain as it is matched: the part after the "@". A pasted website
 * ("https://www.drools.com/in/"), "@drools.com" or "www.drools.com" is reduced to "drools.com".
 * ⚠️ "www.drools.com" used to be stored as typed and never matched an address at drools.com, so the
 * list showed the brand blocked while its addresses stayed emailable (review, 2026-12-02).
 */
export function suppressionDomain(raw: string): string {
  let s = raw.trim().toLowerCase();
  const scheme = s.indexOf("://");
  if (scheme >= 0 && scheme < 12) s = s.slice(scheme + 3);
  while (s.startsWith("@")) s = s.slice(1);
  const cut = s.search(/[/?#]/);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/:\d{1,5}$/, "");
  while (s.endsWith(".")) s = s.slice(0, -1);
  if (s.startsWith("www.")) s = s.slice(4);
  return s;
}

export const outreachSuppressionCreateSchema = z
  .object({ kind: z.enum(SUPPRESSION_KINDS), value: z.string().max(254).transform((v) => v.trim().toLowerCase()), reason: optText(200) })
  .superRefine((v, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["value"] });
    if (v.kind === "email" && !z.string().email().safeParse(v.value).success) bad("That isn't an email address");
    if (v.kind === "domain") {
      const d = suppressionDomain(v.value);
      if (d.includes("@")) bad("Use the part after the @, like example.com");
      else if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(d)) bad("Use a domain like example.com");
    }
    if (v.kind === "handle" && !normalizeIgHandle(v.value)) bad("That isn't an Instagram handle");
  })
  .transform((v) =>
    v.kind === "handle" ? { ...v, value: normalizeIgHandle(v.value) ?? v.value } : v.kind === "domain" ? { ...v, value: suppressionDomain(v.value) } : v,
  );

export const outreachWatchCreateSchema = z.object({ igHandle: handle, label: optText(120), kind: z.enum(WATCH_KINDS).optional() });
export const outreachWatchUpdateSchema = z.object({ label: optText(120).optional(), kind: z.enum(WATCH_KINDS).optional(), active: z.boolean().optional() });
