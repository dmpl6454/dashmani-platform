// WhatsApp alert to the people assigned to a channel that has not posted for
// POSTING_ALERT_GAP_MINUTES (default 105 = 1 h 45 min), inside the posting watch's
// 07:00–23:00 IST window, Monday–Saturday, except the people on the skip list (see
// "Who is alerted"). Owner decisions 2026-12-16: only the assigned employees, ONE message per gap (a new gap starts when the channel posts again, or at 07:00 the next day),
// the dashboard keeps its own 2 h threshold. Since 2026-12-19 a person gets at most ONE WhatsApp
// in POSTING_ALERT_WHATSAPP_EVERY_DAYS (default 15); other gaps in that window are bell-only.
//
// It rides on the posting watch: the same Meta reads decide it (no extra API besides one
// confirming check at the alert deadline), and the same "silent only when confirmed" rule
// applies, so a channel we can't read is never alerted.
//
// Dark unless POSTING_ALERT_ENABLED=1 and WhatsApp is configured (WHATSAPP_*). The message
// is an approved WhatsApp template (business-initiated), WHATSAPP_POSTING_ALERT_TEMPLATE,
// body parameters: {{1}} employee name, {{2}} channel name, {{3}} "no post since" time (IST).
//
// The record that an alert went out is a notifications row with a deterministic id
// (user + channel + gap start), inserted ON CONFLICT DO NOTHING — so restarts and
// overlapping ticks never send twice, and the employee also sees it in the bell. No DDL.

import crypto from "crypto";
import { prisma } from "@dashmani/db";
import { whatsappConfig } from "../creator/creator-whatsapp-config";
import { templateText, wa } from "../creator/creator-whatsapp.service";
import { scrubSecrets } from "../../utils/token-crypto";
import { classifyChannel, windowAt, type WatchRules, type WatchSnapshot } from "./posting-watch-rules";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const IST_OFFSET_MS = 330 * MINUTE;
/** At most this many WhatsApp messages per tick; the rest go on the next one. */
const MAX_SENDS_PER_RUN = 30;

export function postingAlertConfig() {
  const raw = Number(process.env.POSTING_ALERT_GAP_MINUTES);
  const gapMinutes = Number.isFinite(raw) && raw >= 15 && raw <= 12 * 60 ? Math.round(raw) : 105;
  return {
    enabled: process.env.POSTING_ALERT_ENABLED === "1" && whatsappConfig.enabled(),
    gapMs: gapMinutes * MINUTE,
    template: (process.env.WHATSAPP_POSTING_ALERT_TEMPLATE || "posting_work_alert").trim(),
    whatsappEveryMs: whatsappEveryDays() * DAY,
  };
}

/** Owner, 2026-12-19: at most ONE WhatsApp per person in this many days (default 15); later
 *  gaps in that window are bell-only (`whatsapp: "recent"`). 0 = no limit. */
function whatsappEveryDays(): number {
  const raw = process.env.POSTING_ALERT_WHATSAPP_EVERY_DAYS;
  const v = raw == null || raw.trim() === "" ? 15 : Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 365 ? v : 15;
}

/** When each person was last sent a posting-alert WhatsApp (epoch ms). Rows store `sentAt`;
 *  rows from before it existed fall back to createdAt. */
async function lastWhatsappSent(userIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (userIds.length === 0) return out;
  const rows = await prisma.notification.findMany({
    where: {
      userId: { in: userIds },
      type: "GENERAL",
      AND: [{ metadata: { path: ["kind"], equals: "posting_alert" } }, { metadata: { path: ["whatsapp"], equals: "sending" } }],
    },
    select: { userId: true, metadata: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 20 * userIds.length,
  });
  for (const r of rows) {
    const at = Date.parse(String((r.metadata as { sentAt?: unknown } | null)?.sentAt ?? "")) || r.createdAt.getTime();
    if (at > (out.get(r.userId) ?? -Infinity)) out.set(r.userId, at);
  }
  return out;
}

/** The watch rules with the alert's gap: what "silent" means for an alert. */
export function alertRules(rules: WatchRules, gapMs = postingAlertConfig().gapMs): WatchRules {
  return { ...rules, gapMs };
}

// ── Who is alerted (owner, 2026-12-18) ──────────────────────────────────────────
// No alert on Sunday (IST). Never alerted: everyone in a team named in POSTING_ALERT_SKIP_TEAMS
// (org chart, comma-separated, case-insensitive; default "Moviefied" — they post on their own
// schedule; set it to "" for none), plus anyone in POSTING_ALERT_SKIP_EMAILS. A team member is
// anyone with the team as primary team or in team_memberships.

export function isSundayIST(nowMs: number): boolean {
  return new Date(nowMs + IST_OFFSET_MS).getUTCDay() === 0;
}

export interface AlertPlan {
  /** The rules an alert to this person is judged by; null = never alert them. */
  rulesFor(userId: string): WatchRules | null;
  /** The rule sets a channel's alerts need (for the early confirming check); [] = none. */
  rulesForChannel(assignees: ReadonlyArray<{ id: string }>): WatchRules[];
}

let skipMemo: { at: number; key: string; ids: Set<string> } | null = null;
const SKIP_TTL_MS = 5 * MINUTE;

const csvLower = (v: string) => [...new Set(v.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean))];

async function skippedIds(nowMs: number): Promise<Set<string>> {
  const emailsRaw = process.env.POSTING_ALERT_SKIP_EMAILS ?? "";
  const teamsRaw = process.env.POSTING_ALERT_SKIP_TEAMS ?? "Moviefied";
  const key = `${emailsRaw}|${teamsRaw}`;
  if (skipMemo && skipMemo.key === key && nowMs >= skipMemo.at && nowMs - skipMemo.at < SKIP_TTL_MS) return skipMemo.ids;
  const emails = csvLower(emailsRaw);
  const teams = csvLower(teamsRaw);
  const insensitive = (v: string) => ({ equals: v, mode: "insensitive" as const });
  const units = teams.length
    ? await prisma.orgUnit.findMany({ where: { OR: teams.map((t) => ({ name: insensitive(t) })) }, select: { id: true } })
    : [];
  const unitIds = units.map((u) => u.id);
  const or = [
    ...emails.map((e) => ({ email: insensitive(e) })),
    ...(unitIds.length ? [{ orgUnitId: { in: unitIds } }, { teamMemberships: { some: { orgUnitId: { in: unitIds } } } }] : []),
  ];
  const rows = or.length ? await prisma.user.findMany({ where: { OR: or }, select: { id: true } }) : [];
  skipMemo = { at: nowMs, key, ids: new Set(rows.map((r) => r.id)) };
  return skipMemo.ids;
}

/** null = no alerts at all right now (Sunday, or the skip list can't be read). */
export async function alertPlan(watchRules: WatchRules, nowMs: number, gapMs = postingAlertConfig().gapMs): Promise<AlertPlan | null> {
  if (isSundayIST(nowMs)) return null;
  let skip: Set<string>;
  try {
    skip = await skippedIds(nowMs);
  } catch (e) {
    console.warn(`[posting-alert] skip list unreadable, no alerts this run: ${errText(e)}`);
    return null;
  }
  const rules = alertRules(watchRules, gapMs);
  const rulesFor = (userId: string) => (skip.has(userId) ? null : rules);
  return { rulesFor, rulesForChannel: (assignees) => (assignees.some((a) => !skip.has(a.id)) ? [rules] : []) };
}

export function resetAlertPeopleForTests(): void {
  skipMemo = null;
}

/** "98765 43210" → "919876543210"; "+91 98765 43210" stays; anything else → null (not sent). */
export function whatsappTo(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  if (d.length === 10) return `91${d}`;
  if (d.length === 12 && d.startsWith("91")) return d;
  return null;
}

/** One id per (person, channel, gap). Same inputs ⇒ same uuid. */
export function alertId(userId: string, channelKey: string, silentSince: number): string {
  const h = crypto.createHash("md5").update(`posting-alert:${userId}:${channelKey}:${silentSince}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** "2:05 PM" in IST. */
export function istClock(ms: number): string {
  const d = new Date(ms + IST_OFFSET_MS);
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}

export interface AlertChannel {
  key: string;
  name: string;
  pageKeys: string[];
  assignees: ReadonlyArray<{ id: string; name: string }>;
}

export interface DueAlert {
  userId: string;
  userName: string;
  channelKey: string;
  channelName: string;
  silentSince: number;
}

/** Pure: who should be alerted now. Only CONFIRMED silence (never "verifying" or "can't check"),
 *  each person judged by their own rules (plan.rulesFor: their day's start, or never). */
export function alertsDue(
  channels: AlertChannel[],
  snapOf: (pageKey: string) => WatchSnapshot,
  nowMs: number,
  plan: Pick<AlertPlan, "rulesFor">,
): DueAlert[] {
  const out: DueAlert[] = [];
  for (const ch of channels) {
    const snaps = ch.pageKeys.map(snapOf);
    const byRules = new Map<WatchRules, ReturnType<typeof classifyChannel>>();
    for (const a of ch.assignees) {
      const rules = plan.rulesFor(a.id);
      if (!rules) continue;
      let st = byRules.get(rules);
      if (!st) {
        const win = windowAt(nowMs, rules);
        st = win.active ? classifyChannel(snaps, nowMs, rules, win) : { state: "closed" };
        byRules.set(rules, st);
      }
      if (st.state !== "silent") continue;
      out.push({ userId: a.id, userName: a.name, channelKey: ch.key, channelName: ch.name, silentSince: st.silentSince });
    }
  }
  return out;
}

const errText = (e: unknown) => scrubSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);

/**
 * Record and send the alerts that are due. Never throws (a failure must not touch the
 * posting watch). A transient WhatsApp failure removes the record so a later tick retries;
 * a permanent one (bad number, template refused) keeps it, so nobody is retried every minute.
 */
export async function sendPostingAlerts(
  channels: AlertChannel[],
  snapOf: (pageKey: string) => WatchSnapshot,
  nowMs: number,
  watchRules: WatchRules,
): Promise<{ recorded: number; sent: number; failed: number }> {
  const res = { recorded: 0, sent: 0, failed: 0 };
  const cfg = postingAlertConfig();
  if (!cfg.enabled) return res;
  try {
    const plan = await alertPlan(watchRules, nowMs, cfg.gapMs);
    if (!plan) return res;
    const due = alertsDue(channels, snapOf, nowMs, plan);
    if (due.length === 0) return res;

    const ids = due.map((d) => alertId(d.userId, d.channelKey, d.silentSince));
    const already = new Set(
      (await prisma.notification.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id),
    );
    const fresh = due.filter((_, i) => !already.has(ids[i])).slice(0, MAX_SENDS_PER_RUN);
    if (fresh.length === 0) return res;

    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set(fresh.map((d) => d.userId))] }, status: "ACTIVE", deletedAt: null },
      select: { id: true, phone: true },
    });
    const phoneOf = new Map(users.map((u) => [u.id, u.phone]));
    const lastSent = cfg.whatsappEveryMs > 0 ? await lastWhatsappSent(users.map((u) => u.id)) : new Map<string, number>();

    for (const d of fresh) {
      if (!phoneOf.has(d.userId)) continue; // left or deactivated since the set was read
      const id = alertId(d.userId, d.channelKey, d.silentSince);
      const since = istClock(d.silentSince);
      const number = whatsappTo(phoneOf.get(d.userId));
      const recent = number != null && nowMs - (lastSent.get(d.userId) ?? -Infinity) < cfg.whatsappEveryMs;
      const to = recent ? null : number;
      // Claim first: whoever inserts the row is the only one who sends.
      const claimed = await prisma.notification.createMany({
        data: [{
          id,
          userId: d.userId,
          type: "GENERAL",
          title: `No post on ${d.channelName}`,
          message: `${d.channelName} has had no new post since ${since}. Please post now.`,
          metadata: { kind: "posting_alert", channelKey: d.channelKey, silentSince: new Date(d.silentSince).toISOString(), whatsapp: to ? "sending" : recent ? "recent" : "no_number", ...(to ? { sentAt: new Date(nowMs).toISOString() } : {}) },
        }],
        skipDuplicates: true,
      });
      if (claimed.count === 0) continue;
      res.recorded++;
      if (!to) continue;
      try {
        await wa.sendJson({
          to,
          type: "template",
          template: {
            name: cfg.template,
            language: { code: whatsappConfig.templateLang() },
            components: [{
              type: "body",
              parameters: [templateText(d.userName, 60), templateText(d.channelName, 80), templateText(since, 20)].map((text) => ({ type: "text", text })),
            }],
          },
        });
        res.sent++;
        lastSent.set(d.userId, nowMs); // a second silent channel in this run is bell-only too
      } catch (e) {
        res.failed++;
        // A refusal Meta answered with a 4xx (other than 429) is not retried here, even one of the
        // codes the booking requests treat as temporary: an alert is resent at every writing tick,
        // with no attempt count, so those codes would make it retry all day.
        const w = e as { permanent?: boolean; refused?: boolean; status?: number };
        const permanent = w?.permanent === true || (w?.refused === true && typeof w.status === "number" && w.status < 500 && w.status !== 429);
        console.warn(`[posting-alert] WhatsApp to user ${d.userId} failed (${permanent ? "not retried" : "will retry"}): ${errText(e)}`);
        if (permanent) {
          await prisma.notification.update({ where: { id }, data: { metadata: { kind: "posting_alert", channelKey: d.channelKey, silentSince: new Date(d.silentSince).toISOString(), whatsapp: "failed" } } }).catch(() => {});
        } else {
          await prisma.notification.delete({ where: { id } }).catch(() => {});
        }
      }
    }
  } catch (e) {
    console.warn(`[posting-alert] skipped: ${errText(e)}`);
  }
  return res;
}
