"use client";
import useSWR from "swr";
import { fetcher } from "./api";
import type {
  Classification,
  LeadStatus,
  MessageStatus,
  OutreachCapabilities,
  OutreachLead,
  OutreachLeadRow,
  OutreachPartyPage,
  OutreachPartyRow,
  OutreachQueueRow,
  OutreachSettings,
  OutreachSummary,
  OutreachSuppressionRow,
  OutreachWatchRow,
  Paged,
} from "@dashmani/shared/src/outreach/types";

// Outreach (/outreach) — SWR hooks over /v1/sales/outreach/*, and the few display helpers every
// outreach page shares. The rules (classifier, variables, checks) are the SHARED ones the API
// applies, imported by path from @dashmani/shared/src/outreach/*.

export interface ReaderStatus {
  enabled: boolean;
  pausedUntil: string | null;
  pauseReason: string | null;
  callsLastHour: number;
  maxCallsPerHour: number;
  lastTickAt: string | null;
}
export interface SettingsResponse {
  settings: OutreachSettings;
  capabilities: OutreachCapabilities;
}

const opts = { revalidateOnFocus: true, keepPreviousData: true, dedupingInterval: 2_000 };
const qs = (o: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const OUTREACH = "/sales/outreach";

export const useOutreachSummary = () => useSWR<OutreachSummary & { reader: ReaderStatus }>(`${OUTREACH}/summary`, fetcher, { ...opts, refreshInterval: 60_000 });
export const useOutreachSettings = () => useSWR<SettingsResponse>(`${OUTREACH}/settings`, fetcher, { ...opts, revalidateOnFocus: false });
export const useLeads = (f: { status?: string; classification?: string; q?: string; page?: number }) =>
  useSWR<Paged<OutreachLeadRow>>(`${OUTREACH}/leads${qs(f)}`, fetcher, { ...opts, refreshInterval: 60_000 });
/**
 * One record: never show the previous id's record while the next one loads (keepPreviousData off),
 * or a form open on one party could be saved onto the next. Polls every 5 s while a background read
 * is queued, so its result appears without a reload.
 */
const one = { revalidateOnFocus: true, dedupingInterval: 2_000 };
export const useLead = (id: string | null, busy: boolean) => useSWR<OutreachLead>(id ? `${OUTREACH}/leads/${id}` : null, fetcher, { ...one, refreshInterval: busy ? 5_000 : 0 });
export const useParties = (f: { kind?: string; q?: string; page?: number }) => useSWR<Paged<OutreachPartyRow>>(`${OUTREACH}/parties${qs(f)}`, fetcher, opts);
export const useParty = (id: string | null, busy: boolean) => useSWR<OutreachPartyPage>(id ? `${OUTREACH}/parties/${id}` : null, fetcher, { ...one, refreshInterval: busy ? 5_000 : 0 });
/**
 * ⚠️ No keepPreviousData: each tab is its own list. With it, a tab whose first load failed showed the
 * PREVIOUS tab's messages (drafts with Approve buttons under "Failed") behind a "couldn't refresh"
 * banner (review, 2026-12-02). A tab that never loaded now shows Loading, then the error.
 */
export const useQueue = (status: string) => useSWR<OutreachQueueRow[]>(`${OUTREACH}/messages${qs({ status })}`, fetcher, { ...one, refreshInterval: 30_000 });
export const useWatch = () => useSWR<{ rows: OutreachWatchRow[]; reader: ReaderStatus }>(`${OUTREACH}/watch`, fetcher, { ...opts, refreshInterval: 30_000 });
export const useSuppressions = () => useSWR<OutreachSuppressionRow[]>(`${OUTREACH}/suppressions`, fetcher, opts);

/**
 * Whether a queued background read can run right now. A page polls only for reads that can:
 * with the reader switched off a queued job would otherwise keep the page refetching for ever.
 */
type Queued = { state: string } | null | undefined;
export function readsPending(caps: OutreachCapabilities | undefined, meta: Queued[], site: Queued[]): boolean {
  if (!caps?.discoveryEnabled) return false;
  const queued = (j: Queued) => j?.state === "queued";
  return meta.some(queued) || (caps.siteScanEnabled && site.some(queued));
}
/** Why a queued Instagram read / website scan is not running, or null when it will run by itself. */
export const metaWaitReason = (caps: OutreachCapabilities): string | null =>
  !caps.discoveryEnabled ? "Waiting — automatic lookups are switched off" : !caps.metaConnected ? "Waiting — no Meta account is connected" : null;
export const siteWaitReason = (caps: OutreachCapabilities): string | null => (caps.siteScanEnabled ? null : "Waiting — website scans are switched off");

// ── Display ───────────────────────────────────────────────────────────────────────────────
const SUCCESS = "border-success text-success";
const INFO = "border-indigo-light text-indigo-light";
const WARN = "border-attention text-attention";
const DANGER = "border-danger text-danger";
const QUIET = "border-border text-ink-3";

export const CLASSIFICATION_TONE: Record<Classification, string> = {
  confirmed_partnership: SUCCESS,
  confirmed_ad: SUCCESS,
  likely_paid: INFO,
  organic: QUIET,
  insufficient: WARN,
};
export const LEAD_STATUS_TONE: Record<LeadStatus, string> = {
  new: INFO,
  contacted: WARN,
  replied: SUCCESS,
  opportunity: SUCCESS,
  won: SUCCESS,
  lost: DANGER,
  skipped: QUIET,
};
export const MESSAGE_STATUS_TONE: Record<MessageStatus, string> = {
  draft: QUIET,
  approved: INFO,
  sending: WARN,
  sent: SUCCESS,
  failed: DANGER,
  cancelled: QUIET,
};
export const MESSAGE_STATUS_LABEL: Record<MessageStatus, string> = {
  draft: "Draft",
  approved: "Approved",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** "Drools" / "@droolsindia" / "Unnamed". */
export const partyName = (p: { name?: string | null; displayName?: string | null; handle?: string | null; igHandle?: string | null } | null | undefined): string => {
  if (!p) return "—";
  const name = (p.name ?? p.displayName)?.trim();
  const handle = p.handle ?? p.igHandle;
  return name || (handle ? `@${handle}` : "Unnamed");
};

/** A slug for a new template key, from its name. */
export const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "template";

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
