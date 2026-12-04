// Outreach (sales portal /outreach) — the shared vocabulary and the wire shapes.
// Spec: docs/superpowers/specs/2026-12-02-sales-outreach-design.md.
//
// ⚠️ Pure: no zod, no Node APIs. The sales portal imports these files BY PATH
// ("@dashmani/shared/src/outreach/…"), never through the barrel.

export const PARTY_KINDS = ["brand", "creator", "agency", "production_house", "management", "pr_agency"] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];
export const PARTY_KIND_LABEL: Record<PartyKind, string> = {
  brand: "Brand",
  creator: "Celebrity / creator",
  agency: "Agency",
  production_house: "Production house",
  management: "Talent management",
  pr_agency: "PR agency",
};
/** What to call a party on screen: its kind, or "Not classified" while the kind is only a placeholder. */
export const UNCLASSIFIED_LABEL = "Not classified";
export const partyKindLabel = (p: { kind: PartyKind; kindConfirmed: boolean }): string => (p.kindConfirmed ? PARTY_KIND_LABEL[p.kind] : UNCLASSIFIED_LABEL);

/**
 * A party's role in ONE campaign. "mentioned" = tagged in the caption and not yet classified by a
 * person: it feeds no message variable until staff say what it is and verify it.
 */
export const LINK_ROLES = [...PARTY_KINDS, "mentioned"] as const;
export type LinkRole = (typeof LINK_ROLES)[number];
export const LINK_ROLE_LABEL: Record<LinkRole, string> = { ...PARTY_KIND_LABEL, mentioned: "Mentioned (not classified)" };

/** The four template families of the PRD. */
export const RECIPIENT_TYPES = ["brand", "celebrity", "agency", "production"] as const;
export type RecipientType = (typeof RECIPIENT_TYPES)[number];
export const RECIPIENT_LABEL: Record<RecipientType, string> = {
  brand: "Brand",
  celebrity: "Celebrity / talent management",
  agency: "Agency",
  production: "Production house",
};

export function recipientTypeOf(kind: PartyKind): RecipientType {
  if (kind === "brand") return "brand";
  if (kind === "creator" || kind === "management") return "celebrity";
  if (kind === "production_house") return "production";
  return "agency";
}

export const CLASSIFICATIONS = ["confirmed_partnership", "confirmed_ad", "likely_paid", "organic", "insufficient"] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const CLASSIFICATION_LABEL: Record<Classification, string> = {
  confirmed_partnership: "Confirmed paid partnership",
  confirmed_ad: "Confirmed active advertisement",
  likely_paid: "Likely paid campaign",
  organic: "Organic brand mention",
  insufficient: "Insufficient evidence",
};

export const LEAD_STATUSES = ["new", "contacted", "replied", "opportunity", "won", "lost", "skipped"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const LEAD_STATUS_LABEL: Record<LeadStatus, string> = {
  new: "New",
  contacted: "Contacted",
  replied: "Replied",
  opportunity: "Opportunity",
  won: "Won",
  lost: "Lost",
  skipped: "Skipped",
};
/** Statuses that count as "still being worked". */
export const OPEN_LEAD_STATUSES: readonly LeadStatus[] = ["new", "contacted", "replied", "opportunity"];

export const CHANNELS = ["email", "instagram_dm"] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABEL: Record<Channel, string> = { email: "Email", instagram_dm: "Instagram DM" };

export const MESSAGE_STATUSES = ["draft", "approved", "sending", "sent", "failed", "cancelled"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const MESSAGE_ORIGINS = ["template", "ai", "manual"] as const;
export type MessageOrigin = (typeof MESSAGE_ORIGINS)[number];

export const TONES = ["conversational", "professional", "formal"] as const;
export type Tone = (typeof TONES)[number];
export const TONE_LABEL: Record<Tone, string> = { conversational: "Conversational", professional: "Professional", formal: "Formal" };

export const CONTACT_STATUSES = ["candidate", "verified", "invalid"] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];
export const CONTACT_SOURCES = ["website", "manual", "press", "instagram_bio"] as const;
export type ContactSource = (typeof CONTACT_SOURCES)[number];
/** Suggestions for a contact's role (free text is allowed). */
export const CONTACT_ROLES = [
  "Brand manager",
  "Marketing head",
  "Influencer marketing",
  "PR",
  "Talent manager",
  "Producer",
  "Executive producer",
  "Business development",
  "General enquiries",
] as const;

export const REPLY_OUTCOMES = ["interested", "not_now", "not_interested", "other"] as const;
export type ReplyOutcome = (typeof REPLY_OUTCOMES)[number];
export const REPLY_OUTCOME_LABEL: Record<ReplyOutcome, string> = {
  interested: "Interested",
  not_now: "Not right now",
  not_interested: "Not interested",
  other: "Other",
};

export const SUPPRESSION_KINDS = ["email", "domain", "handle"] as const;
export type SuppressionKind = (typeof SUPPRESSION_KINDS)[number];

export const WATCH_KINDS = ["creator", "brand"] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];

export const LEAD_SOURCES = ["manual", "watch", "branded_content"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const LEAD_SOURCE_LABEL: Record<LeadSource, string> = {
  manual: "Added by hand",
  watch: "Watchlist",
  branded_content: "Meta branded content search",
};

export const OUTREACH_LIMITS = {
  captionMax: 5000,
  notesMax: 4000,
  /** Instagram refuses a longer direct message. */
  dmMax: 1000,
  emailBodyMax: 4000,
  subjectMax: 150,
  /** "Short" (PRD rule 6): above this many words a message gets a warning. */
  wordsWarn: 130,
  bulkLeads: 50,
  watchMax: 200,
  templatesMax: 60,
  claimsMax: 10,
  contactsPerParty: 40,
  partiesPerLead: 20,
  variantsMax: 12,
} as const;

// ── Evidence ──────────────────────────────────────────────────────────────────────────────
export type EvidenceKind =
  | "branded_content_api" // Meta's branded content search listed the post
  | "paid_label" //          a person saw Instagram's "Paid partnership" label on the post
  | "ad_library" //          a person pasted the ad's Meta Ad Library link
  | "disclosure" //          #ad, #sponsored, "paid partnership with" … in the caption
  | "partnership_phrase" //  #collab, "in collaboration with", "brand ambassador" …
  | "promo" //               "use code", "link in bio", "shop now" …
  | "mention" //             another account tagged in the caption
  | "note";

export interface Evidence {
  kind: EvidenceKind;
  /** What was found, in plain words. */
  label: string;
  /** The exact text that matched, or a person's note. */
  detail: string | null;
  url: string | null;
  /** Points this adds to the "likely paid" score (0 for confirming evidence). */
  weight: number;
}

// ── Lint ──────────────────────────────────────────────────────────────────────────────────
export interface LintIssue {
  code: string;
  message: string;
}
export interface LintResult {
  /** A message with an error can never be approved. */
  errors: LintIssue[];
  /** Each warning must be acknowledged by the approver. */
  warnings: LintIssue[];
}

// ── Templates and settings ────────────────────────────────────────────────────────────────
export interface OutreachTemplate {
  key: string;
  name: string;
  recipientType: RecipientType;
  /** "any" = offered for email and for Instagram DMs. */
  channel: Channel | "any";
  tone: Tone | null;
  /** Email subject (ignored for a DM). May use variables. */
  subject: string;
  body: string;
  /** Variables that must resolve although the text never prints them (e.g. a verified celebrity link). */
  requires: string[];
  active: boolean;
}

export interface OutreachEmailRules {
  /** Emails per IST day, across everyone. */
  dailyCap: number;
  /** Seconds between two sends. */
  minGapSeconds: number;
  /** "HH:MM" IST. Emails go out only inside this window. */
  windowStart: string;
  windowEnd: string;
  /** 0 = Sunday … 6 = Saturday. */
  sendDays: number[];
  /** No second email to the same address within this many days. */
  repeatDays: number;
  /** Added under every email. */
  footer: string;
  postalAddress: string;
  replyTo: string | null;
}

export interface OutreachSettings {
  senderName: string;
  senderPhone: string;
  /** Audience and performance claims a message may make. Anything else numeric gets a warning. */
  approvedClaims: string[];
  /** What {network_reach} prints. Must be one of approvedClaims. */
  networkReach: string;
  tone: Tone;
  /** Who may approve a message for sending: "admin" = Admin / Super Admin, "sales" = anyone who can manage. */
  approver: "admin" | "sales";
  email: OutreachEmailRules;
  watch: { everyHours: 6 | 12 | 24 };
  templates: OutreachTemplate[];
}

export interface OutreachCapabilities {
  canManage: boolean;
  canApprove: boolean;
  canAdmin: boolean;
  /** The dedicated outreach mailbox is set up on the server. */
  emailConfigured: boolean;
  emailFrom: string | null;
  /** The background reader (profiles, posts, watchlist) is switched on. */
  discoveryEnabled: boolean;
  /** Website contact scans are on (they also need `discoveryEnabled`). */
  siteScanEnabled: boolean;
  /** A Meta account with an Instagram business account is connected. */
  metaConnected: boolean;
  brandedContentEnabled: boolean;
  aiConfigured: boolean;
}

// ── Wire shapes (API ↔ portal) ────────────────────────────────────────────────────────────
export interface JobView {
  state: "queued" | "done" | "failed";
  error: string | null;
  updatedAt: string;
}

export interface OutreachContactView {
  id: string;
  partyId: string;
  name: string | null;
  role: string | null;
  email: string | null;
  phone: string | null;
  source: ContactSource;
  sourceUrl: string | null;
  status: ContactStatus;
  isDecisionMaker: boolean;
  /** The address or its domain is on the do-not-contact list. */
  suppressed: boolean;
  lastEmailedAt: string | null;
  createdAt: string;
}

export interface OutreachPartyView {
  id: string;
  kind: PartyKind;
  /** False while `kind` is only a placeholder (seen tagged in a caption, never classified): show "Not classified". */
  kindConfirmed: boolean;
  displayName: string | null;
  nameVerified: boolean;
  igHandle: string | null;
  website: string | null;
  category: string | null;
  followers: number | null;
  /** From the Instagram profile, as Meta reports it (never edited by us). */
  profileName: string | null;
  bio: string | null;
  profileFetchedAt: string | null;
  /** Closed to outreach: its own flag OR its handle on the do-not-contact list. */
  doNotContact: boolean;
  /** The party's own flag (what the "Never write to this party" box sets). */
  doNotContactFlag: boolean;
  /** Its Instagram handle is on the do-not-contact list (removed there, by an admin). */
  handleSuppressed: boolean;
  doNotContactReason: string | null;
  notes: string | null;
  lookup: JobView | null;
  siteScan: JobView | null;
  contacts: OutreachContactView[];
  createdAt: string;
}

export interface OutreachLinkView {
  id: string;
  role: LinkRole;
  verified: boolean;
  source: string;
  party: OutreachPartyView;
}

export interface OutreachMessageView {
  id: string;
  campaignId: string;
  partyId: string;
  partyName: string;
  contactId: string | null;
  contactName: string | null;
  recipientType: RecipientType;
  channel: Channel;
  toAddress: string | null;
  toHandle: string | null;
  subject: string | null;
  body: string;
  /** For an email: the text exactly as the mailbox would send it (with the footer and the postal
   *  address), for sending it by hand. Null for a DM. */
  emailText: string | null;
  origin: MessageOrigin;
  templateKey: string | null;
  status: MessageStatus;
  /** Computed on read from the current facts — so verifying a link clears its error at once. */
  lint: LintResult;
  /** The warnings the approver ticked (outreach.warningKey), for "Send again" to start from. */
  ackedWarnings: string[];
  approvedBy: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  sentBy: string | null;
  /** True when a person sent it from their own mailbox / Instagram and marked it. */
  sentByHand: boolean;
  attempts: number;
  lastError: string | null;
  repliedAt: string | null;
  replyNote: string | null;
  replyOutcome: ReplyOutcome | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutreachEventView {
  id: string;
  action: string;
  note: string | null;
  actor: string | null;
  createdAt: string;
}

export interface PartyRef {
  id: string;
  name: string | null;
  handle: string | null;
}

export interface OutreachLeadRow {
  id: string;
  platform: string;
  url: string | null;
  postedOn: string | null;
  campaignName: string | null;
  classification: Classification;
  confidence: number;
  status: LeadStatus;
  source: LeadSource;
  brand: PartyRef | null;
  creator: PartyRef | null;
  messageCount: number;
  drafts: number;
  sent: number;
  replied: number;
  owner: string | null;
  lastActivityAt: string;
  createdAt: string;
}

export interface OutreachLead extends OutreachLeadRow {
  ownerHandle: string | null;
  caption: string | null;
  productName: string | null;
  notes: string | null;
  evidence: Evidence[];
  classificationBy: "rules" | "staff";
  paidLabelSeen: boolean;
  adLibraryUrl: string | null;
  ownerId: string | null;
  client: { id: string; companyName: string } | null;
  links: OutreachLinkView[];
  messages: OutreachMessageView[];
  events: OutreachEventView[];
  postRead: JobView | null;
}

export interface OutreachWatchRow {
  id: string;
  igHandle: string;
  label: string | null;
  kind: WatchKind;
  active: boolean;
  lastScanAt: string | null;
  lastScanStatus: string | null;
  lastError: string | null;
  nextScanAt: string | null;
  leadsFound: number;
  createdAt: string;
}

export interface OutreachSuppressionRow {
  id: string;
  kind: SuppressionKind;
  value: string;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface OutreachSummary {
  leads: Record<LeadStatus, number>;
  /** Messages written and waiting for an approver. */
  drafts: number;
  /** Approved emails waiting for the sender, and approved DMs waiting to be sent by hand. */
  queuedEmails: number;
  queuedDms: number;
  failed: number;
  sentToday: number;
  sentThisWeek: number;
  repliesThisWeek: number;
  dailyCap: number;
  /** Why emails are not going out right now, or null. */
  emailHold: string | null;
}

export interface VariantView {
  origin: MessageOrigin;
  templateKey: string | null;
  name: string;
  subject: string | null;
  body: string;
  lint: LintResult;
}

export interface VariantsResponse {
  variables: Record<string, { value: string | null; why: string | null }>;
  variants: VariantView[];
  /** Templates that can't be used yet, and what each still needs. */
  unusable: Array<{ templateKey: string; name: string; missing: string[]; why: string[] }>;
  ai: { status: "ok" | "off" | "failed" | "none"; note: string | null };
  /** Who the message would go to. */
  to: { address: string | null; handle: string | null };
  /**
   * What only the server knows about the RECIPIENT (the do-not-contact list, the address, a recent
   * email, a closed lead), whatever the text says. The editor shows these with its own text checks.
   */
  recipient: LintResult;
}

export interface OutreachPartyRow {
  id: string;
  kind: PartyKind;
  kindConfirmed: boolean;
  displayName: string | null;
  nameVerified: boolean;
  igHandle: string | null;
  website: string | null;
  category: string | null;
  followers: number | null;
  doNotContact: boolean;
  contacts: number;
  campaigns: number;
  updatedAt: string;
}

export interface OutreachPartyPage {
  party: OutreachPartyView;
  /** Every campaign this party took part in. */
  campaigns: Array<{ id: string; role: LinkRole; verified: boolean; postedOn: string | null; campaignName: string | null; classification: Classification; status: LeadStatus; brand: PartyRef | null; creator: PartyRef | null }>;
  /** The relationship map: who else appears in those campaigns, and how often. */
  related: Array<{ id: string; kind: PartyKind; kindConfirmed: boolean; name: string | null; handle: string | null; campaigns: number }>;
  messages: Array<{ id: string; campaignId: string; channel: Channel; status: MessageStatus; subject: string | null; sentAt: string | null; repliedAt: string | null; createdAt: string }>;
}

/** A message in the approval / sending queue, with the lead it belongs to. */
export interface OutreachQueueRow extends OutreachMessageView {
  lead: { id: string; brand: PartyRef | null; creator: PartyRef | null; postedOn: string | null; classification: Classification; status: LeadStatus };
}

export interface Paged<T> {
  total: number;
  page: number;
  pageSize: number;
  rows: T[];
}
