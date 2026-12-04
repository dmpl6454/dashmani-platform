// Outreach — the background reader. It never runs on a request: a route only queues work.
//
//   profile job   a party's Instagram profile (followers, bio, website) + contacts printed in the bio
//   post job      a lead's own post (caption, date) → the rules re-classify it, tagged accounts are linked
//   site job      public business contacts on a party's own website (site-scan.ts)
//   watchlist     the newest posts of each watched account; a post that looks paid becomes a lead
//
// ⚠️ ALL queue state is in the database (outreach_jobs, outreach_watch_handles): a claimed row
// carries a 5-minute lease and is simply claimed again once it lapses, so a restart loses nothing.
// One tick at a time; the overlap flag is claimed before the first await.
//
// BUDGET (Meta's limits are shared with every other sync on this app): at most
// OUTREACH_MAX_CALLS_PER_HOUR Graph calls per rolling hour (default 120), a handful of jobs and
// two watched accounts per tick. A usage header ≥ 75 % or a rate-limit answer pauses every Meta
// read for max(15 min, Meta's own estimate); website scans go on. ONE api_usage row per tick.
//
// OUTREACH_DISCOVERY_ENABLED=0 stops it (the tick returns before touching the database).
import { prisma, Prisma } from "@dashmani/db";
import { outreach as O } from "@dashmani/shared";
import { recordApiUsage } from "../api-usage.service";
import { dayToDate, istDay, logOutreachEvent, queueJob } from "./common";
import { outreachConfig } from "./config";
import { insertLead, linkMentions, reclassify, type LeadParty } from "./leads.service";
import { brandedContent, defaultGraph, metaCaller, readMedia, readProfile, type GraphFn, type MetaCaller, type ReadContext } from "./meta";
import { getOutreachSettings } from "./settings";
import { contactsInText, scanSite, type FetchText, type FoundContact } from "./site-scan";

const LEASE_MINUTES = 5;
const RETRY_MINUTES = [2, 10];
const THROTTLE_PCT = 75;
const MIN_PAUSE_MS = 15 * 60_000;
const NO_META = "No Meta account with an Instagram business account is connected (staff portal → Account Growth).";

interface State {
  running: boolean;
  pausedUntil: number;
  pauseReason: string | null;
  calls: Array<{ at: number; n: number }>;
  lastTickAt: number | null;
  lastError: string | null;
}
const state: State = { running: false, pausedUntil: 0, pauseReason: null, calls: [], lastTickAt: null, lastError: null };

export function discoveryStatus(now = Date.now()) {
  return {
    enabled: outreachConfig.discoveryEnabled(),
    pausedUntil: state.pausedUntil > now ? new Date(state.pausedUntil).toISOString() : null,
    pauseReason: state.pausedUntil > now ? state.pauseReason : null,
    callsLastHour: state.calls.filter((c) => c.at > now - 3600_000).reduce((s, c) => s + c.n, 0),
    maxCallsPerHour: outreachConfig.maxCallsPerHour(),
    lastTickAt: state.lastTickAt ? new Date(state.lastTickAt).toISOString() : null,
  };
}

export function __resetOutreachDiscovery(): void {
  state.running = false;
  state.pausedUntil = 0;
  state.pauseReason = null;
  state.calls = [];
  state.lastTickAt = null;
  state.lastError = null;
}

export interface DiscoveryDeps {
  graph?: GraphFn;
  fetchText?: FetchText;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

type Job = { id: string; kind: string; ref_id: string; attempts: number; lease_until: Date };
type Outcome = { state: "done" } | { state: "failed"; message: string } | { state: "retry"; message: string };

async function claimJobs(kinds: string[], limit: number): Promise<Job[]> {
  if (!kinds.length || limit <= 0) return [];
  return prisma.$queryRaw<Job[]>`
    UPDATE outreach_jobs j SET lease_until = (now() AT TIME ZONE 'UTC') + make_interval(mins => ${LEASE_MINUTES}::int)
     WHERE j.id IN (
       SELECT id FROM outreach_jobs
        WHERE state = 'queued' AND kind IN (${Prisma.join(kinds)})
          AND (next_attempt_at IS NULL OR next_attempt_at <= (now() AT TIME ZONE 'UTC'))
          AND (lease_until IS NULL OR lease_until < (now() AT TIME ZONE 'UTC'))
        ORDER BY created_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING j.id, j.kind, j.ref_id, j.attempts, j.lease_until`;
}

/**
 * Record a job's outcome — only while the job is still the one this tick leased.
 * ⚠️ A person can queue the same job again while it runs (a handle corrected, Look up, Scan
 * website): queueJob clears the lease, so this write misses and the new request stands. Without
 * the lease in the WHERE, "done" overwrote the re-queue and the new handle was never read
 * (review, 2026-12-02). `lease_until` is TIMESTAMP(3), so the value read back compares exactly.
 */
async function finish(job: Job, o: Outcome, free: boolean, now: Date): Promise<void> {
  const mine = { id: job.id, leaseUntil: job.lease_until };
  if (o.state === "done") {
    await prisma.outreachJob.updateMany({ where: mine, data: { state: "done", leaseUntil: null, nextAttemptAt: null, lastError: null } });
    return;
  }
  // A throttle or a spent hourly budget is OUR limit, not the subject's: it never uses up a try.
  if (o.state === "retry" && free) {
    await prisma.outreachJob.updateMany({ where: mine, data: { leaseUntil: null, nextAttemptAt: new Date(now.getTime() + 5 * 60_000), lastError: o.message.slice(0, 500) } });
    return;
  }
  if (o.state === "retry" && job.attempts < RETRY_MINUTES.length) {
    await prisma.outreachJob.updateMany({
      where: mine,
      data: { leaseUntil: null, attempts: job.attempts + 1, nextAttemptAt: new Date(now.getTime() + RETRY_MINUTES[job.attempts] * 60_000), lastError: o.message.slice(0, 500) },
    });
    return;
  }
  await prisma.outreachJob.updateMany({ where: mine, data: { state: "failed", leaseUntil: null, nextAttemptAt: null, lastError: o.message.slice(0, 500) } });
}

/** Store contacts found on a website or in a bio as CANDIDATES. Returns how many were new. */
async function storeContacts(partyId: string, found: FoundContact[], source: O.ContactSource): Promise<number> {
  if (!found.length) return 0;
  const have = await prisma.outreachContact.findMany({ where: { partyId }, select: { email: true, phone: true } });
  const emails = new Set(have.map((h) => h.email).filter(Boolean));
  const phones = new Set(have.map((h) => h.phone).filter(Boolean));
  let room = O.OUTREACH_LIMITS.contactsPerParty - have.length;
  let added = 0;
  for (const f of found) {
    if (room <= 0) break;
    if (f.email ? emails.has(f.email) : !f.phone || phones.has(f.phone)) continue;
    try {
      await prisma.outreachContact.create({
        data: { partyId, email: f.email, phone: f.phone, role: f.role, isDecisionMaker: f.decisionMaker, source, sourceUrl: f.sourceUrl.slice(0, 2000), status: "candidate" },
      });
      added++;
      room--;
      if (f.email) emails.add(f.email);
      if (f.phone) phones.add(f.phone);
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    }
  }
  return added;
}

async function doProfile(job: Job, ctx: ReadContext | null): Promise<Outcome> {
  const party = await prisma.outreachParty.findUnique({ where: { id: job.ref_id }, select: { id: true, igHandle: true, displayName: true, website: true, kind: true, kindConfirmed: true } });
  if (!party?.igHandle) return { state: "done" };
  if (!ctx) return { state: "failed", message: NO_META };
  const r = await readProfile(party.igHandle, ctx);
  if (r.kind !== "ok") return r.kind === "transient" ? { state: "retry", message: r.message } : { state: "failed", message: r.message };
  const p = r.profile;
  const website = party.website ?? p.website;
  // ⚠️ Every write is conditional on the party still having the handle that was READ: a person may
  // have corrected it while Meta answered, and the old account's profile, bio contacts and website
  // must never land on it (review, 2026-12-02). The re-queued lookup reads the new account.
  const same = { id: party.id, igHandle: party.igHandle };
  const done = await prisma.outreachParty.updateMany({
    where: same,
    data: { followers: p.followers, profile: { igId: p.igId, name: p.name, bio: p.bio, website: p.website } as Prisma.InputJsonValue, profileFetchedAt: new Date() },
  });
  if (!done.count) return { state: "done" };
  // Instagram's own display name is only a SUGGESTION: it stays unverified until a person confirms
  // it. Neither it nor the website overwrites what a person typed meanwhile.
  if (p.name) await prisma.outreachParty.updateMany({ where: { ...same, displayName: null }, data: { displayName: p.name } });
  if (p.website) await prisma.outreachParty.updateMany({ where: { ...same, website: null }, data: { website: p.website } });
  await storeContacts(party.id, contactsInText(p.bio, O.igProfileUrl(party.igHandle), party.kindConfirmed ? party.kind : null), "instagram_bio");
  if (website && outreachConfig.siteScanEnabled()) {
    const had = await prisma.outreachJob.findUnique({ where: { kind_refId: { kind: "site", refId: party.id } }, select: { id: true } });
    if (!had) await queueJob("site", party.id);
  }
  return { state: "done" };
}

async function doPost(job: Job, ctx: ReadContext | null): Promise<Outcome> {
  const lead = await prisma.outreachCampaign.findUnique({ where: { id: job.ref_id }, select: { id: true, postKey: true, ownerHandle: true, caption: true, postedOn: true } });
  if (!lead || !lead.postKey?.startsWith("ig:") || !lead.ownerHandle) return { state: "done" };
  if (!ctx) return { state: "failed", message: NO_META };
  const code = lead.postKey.slice(3);
  const r = await readMedia(lead.ownerHandle, ctx, { pages: 2, limit: 50, until: (m) => m.shortcode === code });
  if (r.kind !== "ok") return r.kind === "transient" ? { state: "retry", message: r.message } : { state: "failed", message: r.message };
  const hit = r.media.find((m) => m.shortcode === code);
  if (!hit) return { state: "failed", message: `This post isn't among the newest posts of @${lead.ownerHandle} that Meta lists (it is older, was deleted, or another account posted it).` };
  const caption = lead.caption ?? hit.caption;
  // Meta's caption and date fill only what is still empty NOW: a person may have typed one while Meta answered.
  if (hit.caption) await prisma.outreachCampaign.updateMany({ where: { id: lead.id, caption: null }, data: { caption: hit.caption } });
  if (hit.postedAt) await prisma.outreachCampaign.updateMany({ where: { id: lead.id, postedOn: null }, data: { postedOn: dayToDate(istDay(hit.postedAt)) } });
  await reclassify(prisma, lead.id);
  await linkMentions(lead.id, caption, lead.ownerHandle, null);
  await logOutreachEvent(prisma, { campaignId: lead.id, action: "post_read", note: "Caption and date read from Meta" });
  return { state: "done" };
}

async function doSite(job: Job, deps: DiscoveryDeps): Promise<Outcome> {
  const party = await prisma.outreachParty.findUnique({ where: { id: job.ref_id }, select: { id: true, website: true, kind: true, kindConfirmed: true } });
  if (!party?.website) return { state: "done" };
  // What a "talent@" mailbox means depends on what the party is — and only on a kind somebody confirmed.
  const r = await scanSite(party.website, deps.fetchText, deps.sleep, party.kindConfirmed ? party.kind : null);
  if (!r.ok) return { state: "failed", message: r.note ?? "The website couldn't be read." };
  const added = await storeContacts(party.id, r.contacts, "website");
  await logOutreachEvent(prisma, { partyId: party.id, action: "site_scanned", note: `${r.pages} page(s) read, ${added} new contact(s)` });
  return { state: "done" };
}

type Watch = { id: string; ig_handle: string; kind: string; last_seen_post_at: Date | null; leads_found: number };

async function scanWatch(w: Watch, ctx: ReadContext | null, everyHours: number, now: Date): Promise<void> {
  const later = (hours: number) => new Date(now.getTime() + hours * 3600_000);
  if (!ctx) {
    await prisma.outreachWatch.updateMany({ where: { id: w.id }, data: { leaseUntil: null, lastScanAt: now, lastScanStatus: "failed", lastError: NO_META, nextScanAt: later(6) } });
    return;
  }
  const r = await readMedia(w.ig_handle, ctx, { pages: 1, limit: 25 });
  if (r.kind !== "ok") {
    await prisma.outreachWatch.updateMany({
      where: { id: w.id },
      data: {
        leaseUntil: null, lastScanAt: now, lastScanStatus: r.kind === "not_found" ? "not_found" : "failed", lastError: r.message.slice(0, 300),
        // A handle Meta can't see is not asked about every hour.
        nextScanAt: later(r.kind === "not_found" ? 24 : 1),
      },
    });
    return;
  }
  const since = w.last_seen_post_at ?? new Date(now.getTime() - outreachConfig.watchLookbackDays() * 86_400_000);
  const ownerRole: O.LinkRole = w.kind === "brand" ? "brand" : "creator";
  const owner: LeadParty = { party: { kind: ownerRole as O.PartyKind, igHandle: w.ig_handle, displayName: r.profile.name }, role: ownerRole, verified: true, source: "post_owner" };
  const fresh = r.media.filter((m) => m.postedAt && m.postedAt > since && m.permalink).sort((a, b) => a.postedAt!.getTime() - b.postedAt!.getTime());
  let created = 0;
  let notes: string | null = null;
  // ⚠️ The cursor moves only over posts that were HANDLED, oldest first, and stops at the first one
  // that wasn't (the per-scan cap was reached, or adding it failed): the next scan starts there.
  // Moving it to the newest post in the page lost those posts for good (review, 2026-12-02).
  let cursor = w.last_seen_post_at;
  let stopped = false;
  for (const m of fresh) {
    if (created >= outreachConfig.watchMaxLeadsPerScan()) break;
    const cls = O.classifyCampaign({ caption: m.caption, ownerHandle: w.ig_handle });
    // Only a post that looks PAID becomes a lead. Organic posts are not stored at all.
    if (cls.classification !== "likely_paid") {
      if (!stopped) cursor = m.postedAt;
      continue;
    }
    try {
      const lead = await insertLead({
        url: m.permalink, ownerHandle: w.ig_handle, postedOn: istDay(m.postedAt!), caption: m.caption, campaignName: null, productName: null, notes: null,
        paidLabelSeen: false, adLibraryUrl: null, brandedContent: null, source: "watch", actorId: null, parties: [owner],
      });
      if (lead.created) created++;
      if (!stopped) cursor = m.postedAt;
    } catch (e) {
      notes = `A post couldn't be added: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
      stopped = true;
    }
  }

  // Meta's own branded content list (DARK unless switched on): the only source that CONFIRMS a paid partnership.
  if (outreachConfig.brandedContentEnabled() && ownerRole === "creator") {
    const bc = await brandedContent(w.ig_handle, istDay(since), istDay(now), ctx);
    if (bc.kind !== "ok") notes = `Branded content search: ${bc.message}`.slice(0, 300);
    else {
      for (const item of bc.items.slice(0, outreachConfig.watchMaxLeadsPerScan())) {
        const partners = item.partners.map((p) => p.name ?? (p.handle ? `@${p.handle}` : "")).filter(Boolean);
        try {
          const lead = await insertLead({
            url: item.url, ownerHandle: w.ig_handle, postedOn: item.createdAt ? istDay(item.createdAt) : null, caption: null, campaignName: null, productName: null, notes: null,
            paidLabelSeen: false, adLibraryUrl: null, brandedContent: { partners }, source: "branded_content", actorId: null,
            // Meta itself names the partner, so the link is a fact; the partner's display name still needs a person's eye.
            parties: [owner, ...item.partners.map((p): LeadParty => ({ party: { kind: "brand", displayName: p.name, igHandle: p.handle }, role: "brand", verified: true, source: "branded_content" }))],
          });
          if (lead.created) created++;
          else {
            // Already a lead (the watchlist found it first): Meta's listing upgrades it to confirmed.
            await prisma.outreachCampaign.updateMany({ where: { id: lead.id, brandedContent: { equals: Prisma.DbNull } }, data: { brandedContent: { partners } as Prisma.InputJsonValue } });
            await reclassify(prisma, lead.id);
          }
        } catch (e) {
          notes = `A branded post couldn't be added: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
        }
      }
    }
  }

  await prisma.outreachWatch.updateMany({
    where: { id: w.id },
    data: { leaseUntil: null, lastScanAt: now, lastScanStatus: "ok", lastError: notes, lastSeenPostAt: cursor, nextScanAt: later(everyHours), leadsFound: { increment: created } },
  });
}

/** One tick. Returns what it processed (0/0 = nothing to do, or switched off). */
export async function runOutreachDiscoveryTick(deps: DiscoveryDeps = {}): Promise<{ jobs: number; watches: number }> {
  if (state.running || !outreachConfig.discoveryEnabled()) return { jobs: 0, watches: 0 };
  state.running = true;
  try {
    const now = (deps.now ?? (() => new Date()))();
    const nowMs = now.getTime();
    state.lastTickAt = nowMs;
    state.calls = state.calls.filter((c) => c.at > nowMs - 3600_000);
    const callsLeft = outreachConfig.maxCallsPerHour() - state.calls.reduce((s, c) => s + c.n, 0);
    const metaOk = state.pausedUntil <= nowMs && callsLeft >= 2;

    const usage = { calls: 0, max: Math.max(0, callsLeft), maxPct: 0, regainMinutes: null as number | null, rateLimited: false };
    let caller: MetaCaller | null | undefined;
    const ctx = async (): Promise<ReadContext | null> => {
      if (caller === undefined) caller = await metaCaller();
      return caller ? { graph: deps.graph ?? defaultGraph, caller, usage } : null;
    };
    const spent = () => usage.rateLimited || usage.calls >= usage.max;

    let jobs = 0;
    for (const job of metaOk ? await claimJobs(["profile", "post"], outreachConfig.jobsPerTick()) : []) {
      let o: Outcome;
      try {
        o = spent() ? { state: "retry", message: "This hour's lookups are used; it will continue by itself." } : job.kind === "profile" ? await doProfile(job, await ctx()) : await doPost(job, await ctx());
      } catch (e) {
        state.lastError = String((e as Error)?.message ?? e).slice(0, 300);
        o = { state: "retry", message: "Something went wrong while reading this; it will be tried again." };
      }
      await finish(job, o, o.state === "retry" && spent(), now);
      jobs++;
    }
    // Website scans don't touch Meta: at most one a tick (each reads up to four pages, politely).
    for (const job of outreachConfig.siteScanEnabled() ? await claimJobs(["site"], 1) : []) {
      let o: Outcome;
      try {
        o = await doSite(job, deps);
      } catch (e) {
        state.lastError = String((e as Error)?.message ?? e).slice(0, 300);
        o = { state: "failed", message: "The website couldn't be read." };
      }
      await finish(job, o, false, now);
      jobs++;
    }

    let watches = 0;
    if (metaOk && !spent() && outreachConfig.watchPerTick() > 0) {
      const due = await prisma.$queryRaw<Watch[]>`
        UPDATE outreach_watch_handles w SET lease_until = (now() AT TIME ZONE 'UTC') + make_interval(mins => ${LEASE_MINUTES}::int)
         WHERE w.id IN (
           SELECT id FROM outreach_watch_handles
            WHERE active = true
              AND (next_scan_at IS NULL OR next_scan_at <= (now() AT TIME ZONE 'UTC'))
              AND (lease_until IS NULL OR lease_until < (now() AT TIME ZONE 'UTC'))
            ORDER BY next_scan_at ASC NULLS FIRST
            LIMIT ${outreachConfig.watchPerTick()}
            FOR UPDATE SKIP LOCKED)
        RETURNING w.id, w.ig_handle, w.kind, w.last_seen_post_at, w.leads_found`;
      if (due.length) {
        const everyHours = (await getOutreachSettings()).watch.everyHours;
        for (const w of due) {
          if (spent()) {
            await prisma.outreachWatch.updateMany({ where: { id: w.id }, data: { leaseUntil: null } });
            continue;
          }
          try {
            await scanWatch(w, await ctx(), everyHours, now);
          } catch (e) {
            state.lastError = String((e as Error)?.message ?? e).slice(0, 300);
            await prisma.outreachWatch.updateMany({ where: { id: w.id }, data: { leaseUntil: null, lastScanAt: now, lastScanStatus: "failed", lastError: "Something went wrong while scanning; it will be tried again.", nextScanAt: new Date(nowMs + 3600_000) } });
          }
          watches++;
        }
      }
    }

    if (usage.calls) {
      state.calls.push({ at: nowMs, n: usage.calls });
      recordApiUsage({ provider: "meta", operation: "meta-oauth:outreach", calls: usage.calls, units: usage.calls });
    }
    if (usage.rateLimited || usage.maxPct >= THROTTLE_PCT) {
      state.pausedUntil = nowMs + Math.min(Math.max(MIN_PAUSE_MS, (usage.regainMinutes ?? 0) * 60_000), 6 * 3600_000);
      state.pauseReason = usage.rateLimited ? "Meta asked us to slow down" : `Meta usage at ${Math.round(usage.maxPct)}%`;
    }
    return { jobs, watches };
  } finally {
    state.running = false;
  }
}

let timer: NodeJS.Timeout | null = null;

/** Started from index.ts. Ticks every 20 s while there is work, else every OUTREACH_TICK_MS (60 s). */
export function startOutreachDiscoveryWorker(): void {
  if (!outreachConfig.discoveryEnabled() || timer) return;
  const loop = async (): Promise<void> => {
    let busy = false;
    try {
      const r = await runOutreachDiscoveryTick();
      busy = r.jobs + r.watches > 0;
    } catch (e) {
      state.lastError = String((e as Error)?.message ?? e).slice(0, 300);
      console.error("[outreach] discovery tick failed:", state.lastError);
    }
    timer = setTimeout(loop, busy ? 20_000 : outreachConfig.tickMs());
    timer.unref?.();
  };
  timer = setTimeout(loop, outreachConfig.bootDelayMs());
  timer.unref?.();
  console.log(`[outreach] background reader scheduled (first tick in ${Math.round(outreachConfig.bootDelayMs() / 1000)}s)`);
}
