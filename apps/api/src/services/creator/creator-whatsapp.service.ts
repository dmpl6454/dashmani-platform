import crypto from "crypto";
import fs from "fs";
import os from "os";
import fsp from "fs/promises";
import path from "path";
import { Prisma, prisma } from "@dashmani/db";
import { formatPaise } from "@dashmani/shared/src/validators/campaign";
import { AppError } from "../../middleware/error-handler";
import { scrubSecrets } from "../../utils/token-crypto";
import { mediaSubdirs } from "../campaign/config";
import { logBookingEvent, resolveItemFiles, type Actor } from "../campaign/booking.service";
import { ensureMediaDirs, origPath, renderPath } from "../campaign/media.service";
import { loadTooHigh, renderTools } from "../campaign/render.service";
import { creatorLink } from "./creator-email";
import * as offers from "./creator-offers.service";
import { normaliseWhatsappNumber, whatsappConfig, whatsappSummary } from "./creator-whatsapp-config";
import { handleSignInMessage } from "./creator-whatsapp-signin";

/** A decline reason is at least this long (the portal's rule, creatorOfferDeclineSchema). */
const DECLINE_REASON_MIN = 10;

// WhatsApp booking requests for creators (owner, 2026-11-30): when our team approves a campaign,
// each creator who connected WhatsApp gets the request there — a low-resolution copy of the video
// (or the image), the page, the brand, the caption and the payout, with Approve / Decline buttons.
// Approve on WhatsApp is the SAME accept as in the portal (acceptOffer), so the post is then
// published on the creator's page by the publish worker, or handed to them when the API can't.
//
// ⚠️ RULES:
//  • WhatsApp is a second door into creator-offers.service, never a second set of rules: every
//    answer goes through acceptOffer / declineOffer, which re-check the owner, the deadline, the
//    page and the campaign. A button payload names an item; the creator is the one whose VERIFIED
//    number sent the message, so a payload for someone else's post is a 404.
//  • A number is only ever stored from a message that number sent us ("LINK <code>" from the
//    Settings page). Nothing typed into a form can point requests at someone else's phone, and the
//    message is the opt-in WhatsApp requires.
//  • Meta signs every webhook delivery (X-Hub-Signature-256, HMAC of the raw bytes with the app
//    secret). An unsigned or mis-signed delivery is refused before anything is read.
//  • The API never sends on the request path: approval only queues rows; a worker sends them
//    (durable across restarts, ≤ batch per minute, one small ffmpeg job at a time, skipped while
//    the box is busy). The email offer is unchanged and always sent — WhatsApp is in addition.
//  • A redelivered webhook is a no-op: inbound message ids are unique in the table.

const SYSTEM: Actor = { type: "system" };
const LINK_PURPOSE = "whatsapp_link";
const LINK_TTL_MS = 30 * 60_000;
const MAX_ATTEMPTS = 3;
const STALE_SENDING_MS = 10 * 60_000;
/** WhatsApp's own limits: 16 MB for a video, 5 MB for an image. We stay under both. */
const VIDEO_CAP = "15M";
const CAPTION_MAX = 450;

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const errText = (e: unknown) => scrubSecrets(e instanceof Error ? e.message : String(e)).slice(0, 400);

// ── Cloud API client (overridable in tests) ─────────────────────────────────────────────────

export class WaError extends Error {
  /**
   * refused = it surely did not go: Meta answered with an error, or the connection was never made
   * (DNS, refused). false = no answer (a timeout, a dropped connection): it may have gone.
   * status = the HTTP status Meta answered with, when it answered.
   */
  constructor(message: string, readonly permanent: boolean, readonly refused = false, readonly status?: number) {
    super(message);
  }
}

/** Errors that happen before a connection exists: nothing was sent. */
const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);
function neverConnected(e: unknown): boolean {
  for (let x: any = e, i = 0; x && i < 4; x = x.cause, i++) if (typeof x.code === "string" && NEVER_CONNECTED.has(x.code)) return true;
  return false;
}

/**
 * Meta answers some passing conditions with a 4xx (its error-codes page): rate limits (4, 80007,
 * 130429, 131056), "service unavailable" (2, 131016, 133004) and its generic "something went
 * wrong" (1, 131000). Those are tried again like a 5xx instead of failing the request for good.
 */
const TEMPORARY_META_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131056, 133004]);

async function graph(pathname: string, init: RequestInit, timeoutMs = 20_000): Promise<any> {
  // The Meta app has "Require app secret" on, so every call carries appsecret_proof
  // (HMAC-SHA256 of the token keyed with the app secret). Harmless when the setting is off.
  const proof = crypto.createHmac("sha256", whatsappConfig.appSecret()).update(whatsappConfig.accessToken()).digest("hex");
  const url = `https://graph.facebook.com/${whatsappConfig.graphVersion()}/${pathname}?appsecret_proof=${proof}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${whatsappConfig.accessToken()}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new WaError(`WhatsApp could not be reached: ${errText(e)}`, false, neverConnected(e));
  }
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = body?.error?.error_data?.details || body?.error?.message || `HTTP ${res.status}`;
    // 429, 5xx and Meta's temporary codes are worth another try; any other 4xx (bad template,
    // not on WhatsApp…) is not.
    const code = Number(body?.error?.code);
    const temporary = res.status >= 500 || res.status === 429 || TEMPORARY_META_CODES.has(code);
    throw new WaError(`WhatsApp refused it (${body?.error?.code ?? res.status}): ${String(m).slice(0, 300)}`, !temporary, true, res.status);
  }
  return body;
}

export const wa = {
  /** Upload a file to WhatsApp; returns its media id (valid 30 days). */
  async uploadMedia(file: string, mime: string): Promise<string> {
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("type", mime);
    form.set("file", new Blob([await fsp.readFile(file)], { type: mime }), path.basename(file));
    const r = await graph(`${whatsappConfig.phoneNumberId()}/media`, { method: "POST", body: form }, 90_000);
    if (!r?.id) throw new WaError("WhatsApp returned no media id", false);
    return String(r.id);
  },
  async sendJson(payload: Record<string, unknown>): Promise<string | null> {
    // Numbers are stored as digits with the country code. Meta adds OUR country code (+91) to a
    // number sent without "+", so a creator outside India would be messaged at the wrong number;
    // Meta asks for "+" and the country code (docs: WhatsApp user phone number formats).
    const to = typeof payload.to === "string" && /^\d{8,15}$/.test(payload.to) ? `+${payload.to}` : payload.to;
    const r = await graph(`${whatsappConfig.phoneNumberId()}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...payload, to }),
    });
    // WhatsApp says which account it used; a different one means the number we hold is off
    // (last four digits only in the log).
    const used = r?.contacts?.[0]?.wa_id;
    if (typeof used === "string" && typeof to === "string" && used !== to.replace(/^\+/, "")) {
      console.warn(`[creator-whatsapp] WhatsApp delivered to another number than asked (asked …${to.slice(-4)}, used …${used.slice(-4)})`);
    }
    return r?.messages?.[0]?.id ? String(r.messages[0].id) : null;
  },
};

/**
 * A plain reply. Only ever sent in answer to a message the creator just sent (WhatsApp's 24 h rule).
 * A reply WhatsApp REFUSED is stored as "failed", whatever its kind: a Decline prompt that never
 * reached the creator must not stay open, or their next unrelated message would become the reason.
 * With no answer at all (a timeout) it may have arrived, so it keeps its status. A failure Meta
 * reports later, by status webhook, closes an open prompt too (onStatus).
 */
async function reply(creatorId: string, to: string, text: string, itemId: string | null = null, kind = "reply", status = "sent") {
  let wamid: string | null = null;
  let error: string | null = null;
  let refused = false;
  try {
    wamid = await wa.sendJson({ to, type: "text", text: { preview_url: false, body: text.slice(0, 1000) } });
  } catch (e) {
    error = errText(e);
    refused = e instanceof WaError && e.refused;
    console.warn(`[creator-whatsapp] reply failed: ${error}`);
  }
  return prisma.creatorWhatsappMessage.create({
    data: { creatorId, itemId, direction: "out", kind, status: refused ? "failed" : status, wamid, body: text.slice(0, 1000), error },
  });
}

// ── Connecting a number (Settings → "Connect WhatsApp") ─────────────────────────────────────

/**
 * A one-time code the creator sends us FROM their WhatsApp ("LINK ABCD2345"). The reply proves
 * the number is theirs and is their opt-in. 30 minutes, single use; a new code ends the old one.
 */
export async function startWhatsappLink(creatorId: string) {
  if (!whatsappConfig.enabled() || !whatsappConfig.displayNumber()) throw new AppError(503, "WHATSAPP_OFF", "WhatsApp requests are not available yet.");
  // No look-alike characters (0/O, 1/I/L): the code is usually sent by the prefilled link, but may be typed.
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  await prisma.$transaction([
    prisma.creatorToken.updateMany({ where: { creatorId, purpose: LINK_PURPOSE, usedAt: null }, data: { usedAt: new Date() } }),
    prisma.creatorToken.create({ data: { creatorId, purpose: LINK_PURPOSE, tokenHash: sha256(`${LINK_PURPOSE}:${code}`), expiresAt } }),
  ]);
  const text = `LINK ${code}`;
  return { code, text, expiresAt, url: `https://wa.me/${whatsappConfig.displayNumber()}?text=${encodeURIComponent(text)}` };
}

/**
 * Stop booking requests on WhatsApp. The verified number is KEPT, so the creator can still use
 * "Continue with WhatsApp" to sign in (an account made on WhatsApp may have no other way in);
 * `forget` removes the number too. STOP on WhatsApp is the plain stop.
 */
export async function disconnectWhatsapp(creatorId: string, opts: { forget?: boolean } = {}) {
  const c = await prisma.creator.update({
    where: { id: creatorId },
    data: opts.forget ? { whatsappNumber: null, whatsappOptInAt: null } : { whatsappOptInAt: null },
  });
  await prisma.creatorWhatsappMessage.updateMany({ where: { creatorId, direction: "out", status: "queued" }, data: { status: "skipped", error: "WhatsApp was disconnected" } });
  // An open Decline prompt must not turn a later message into a reason after a reconnect.
  await prisma.creatorWhatsappMessage.updateMany({ where: { creatorId, kind: "decline_prompt", status: { in: PROMPT_OPEN } }, data: { status: "done" } });
  return whatsappSummary(c);
}

/** The code alphabet (no 0/O, 1/I/L): "Link uploaded" is not a code, whatever its length. */
const LINK_CODE_RE = /\bLINK[\s:-]*([A-Za-z0-9]{8})\b/i;
const CODE_SHAPE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

/**
 * "LINK <code>" from any number: that number now belongs to the code's creator. "unknown" = no
 * such code was ever issued (so the message is just words); "stale" = it was issued but is used,
 * replaced or expired.
 */
async function consumeLinkCode(code: string, from: string): Promise<{ creatorId: string } | "stale" | "unknown"> {
  const row = await prisma.creatorToken.findUnique({ where: { tokenHash: sha256(`${LINK_PURPOSE}:${code.toUpperCase()}`) } });
  if (!row || row.purpose !== LINK_PURPOSE) return "unknown";
  if (row.usedAt || row.expiresAt <= new Date()) return "stale";
  const used = await prisma.creatorToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (used.count !== 1) return "stale";
  await prisma.$transaction([
    // The sender has just proved the number is theirs, so an older claim on it ends.
    prisma.creator.updateMany({ where: { whatsappNumber: from, id: { not: row.creatorId } }, data: { whatsappNumber: null, whatsappOptInAt: null } }),
    prisma.creator.update({ where: { id: row.creatorId }, data: { whatsappNumber: from, whatsappOptInAt: new Date() } }),
  ]);
  return { creatorId: row.creatorId };
}

// ── Queueing (after staff approval commits) ─────────────────────────────────────────────────

/** One queued WhatsApp request per offered post whose creator connected WhatsApp. Never throws. */
export async function queueWhatsappOffers(offered: offers.OfferedItem[]) {
  if (!whatsappConfig.enabled() || offered.length === 0) return 0;
  try {
    const creators = await prisma.creator.findMany({
      where: { id: { in: [...new Set(offered.map((o) => o.creatorId))] }, status: "approved", whatsappNumber: { not: null }, whatsappOptInAt: { not: null } },
      select: { id: true },
    });
    const on = new Set(creators.map((c) => c.id));
    const wanted = offered.filter((o) => on.has(o.creatorId));
    if (wanted.length === 0) return 0;
    // One request per OFFER, not per item: a post the client fixed and sent back after a decline
    // (creator-resend.service) is a new offer with a later creator_offered_at and gets its own.
    // The read and the insert hold a lock per post, so the approval and the minute sweep can never
    // both find "no request" and both queue one (a slow pool used to make that possible).
    const ids = [...new Set(wanted.map((o) => o.itemId))].sort();
    const rows = await prisma.$transaction(async (tx) => {
      for (const id of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wa-offer:${id}`}))`;
      const items = await tx.campaignBookingItem.findMany({ where: { id: { in: ids } }, select: { id: true, creatorOfferedAt: true } });
      const offeredAt = new Map(items.map((i) => [i.id, i.creatorOfferedAt]));
      const already = await tx.creatorWhatsappMessage.findMany({
        where: { itemId: { in: ids }, direction: "out", kind: "offer", status: { notIn: ["failed", "skipped"] } },
        select: { itemId: true, createdAt: true },
      });
      const have = new Set(already.filter((a) => { const at = a.itemId ? offeredAt.get(a.itemId) : null; return !at || a.createdAt >= at; }).map((a) => a.itemId));
      const add = wanted.filter((o) => !have.has(o.itemId));
      if (add.length) await tx.creatorWhatsappMessage.createMany({ data: add.map((o) => ({ creatorId: o.creatorId, itemId: o.itemId, direction: "out", kind: "offer", status: "queued" })) });
      return add;
    });
    if (rows.length && whatsappConfig.sendOnQueue()) kickSend();
    return rows.length;
  } catch (e) {
    console.warn(`[creator-whatsapp] queueing failed: ${errText(e)}`);
    return 0;
  }
}

/**
 * A refusal that never goes away must not be retried at every restart: at most this many failed
 * or skipped requests per offer (a request that only waited is still queued and does not count).
 */
const MAX_DEAD_PER_OFFER = 5;
/** A request whose send got no answer may have reached the creator: it is never made again. */
const NO_ANSWER = "No answer from WhatsApp — it may have been delivered";
/** A request with less time than this left to answer is not sent (the email and the portal have it). */
const MIN_TIME_LEFT_MS = 30 * 60_000;

/**
 * Requests for posts that are STILL waiting for their creator but have no live WhatsApp request.
 * queueWhatsappOffers runs only at the moment of the offer, so without this:
 *  • a creator who connects WhatsApp after the offer email never gets that offer there;
 *  • an offer made while WhatsApp was switched off, or whose queueing failed, is never sent;
 *  • (retryBefore) a request that failed or was skipped stays dead after its cause is fixed —
 *    fixing a template or a setting changed nothing for the offers already made.
 * A request made for the offer counts as made, except a failed or skipped one made before
 * `retryBefore` (when the API started, or when the creator connected): that one is made again,
 * once — the new request is after `retryBefore`, so running this again changes nothing. At most
 * MAX_DEAD_PER_OFFER failed or skipped requests per offer, and never one whose send got no answer
 * (it may have gone). Same eligibility and one-request-per-offer rule
 * as queueWhatsappOffers. Never throws: returns null when the database could not be read.
 */
export async function queueOpenOffers(opts: { creatorId?: string; retryBefore?: Date; minAgeMs?: number } = {}): Promise<number | null> {
  if (!whatsappConfig.enabled()) return 0;
  try {
    const now = new Date();
    // Only creators who can get a request at all, so offers for creators without WhatsApp can
    // never crowd out the ones that matter.
    const creators = await prisma.creator.findMany({
      where: { ...(opts.creatorId ? { id: opts.creatorId } : {}), status: "approved", whatsappNumber: { not: null }, whatsappOptInAt: { not: null } },
      select: { id: true },
    });
    if (creators.length === 0) return 0;
    const open = await prisma.campaignBookingItem.findMany({
      where: {
        status: "awaiting_creator",
        targetType: "creator_asset",
        creatorId: { in: creators.map((c) => c.id) },
        OR: [{ creatorRespondBy: null }, { creatorRespondBy: { gt: new Date(now.getTime() + MIN_TIME_LEFT_MS) } }],
        // An offer made a moment ago is queued by the approval itself, right after its commit;
        // sweeping it too could make a second request for the same offer.
        ...(opts.minAgeMs ? { creatorOfferedAt: { lt: new Date(now.getTime() - opts.minAgeMs) } } : {}),
        booking: { status: { in: offers.BOOKING_LIVE } },
      },
      orderBy: { creatorOfferedAt: "desc" },
      take: 200,
      select: { id: true, creatorId: true, accountName: true, creatorOfferedAt: true },
    });
    let remade = 0;
    let candidates = open.flatMap((i) => (i.creatorId ? [{ itemId: i.id, creatorId: i.creatorId, accountName: i.accountName, offeredAt: i.creatorOfferedAt }] : []));
    if (candidates.length) {
      const rows = await prisma.creatorWhatsappMessage.findMany({
        where: { itemId: { in: candidates.map((c) => c.itemId) }, direction: "out", kind: "offer" },
        select: { itemId: true, createdAt: true, status: true, error: true },
      });
      const offeredAt = new Map(candidates.map((c) => [c.itemId, c.offeredAt]));
      const made = new Set<string>();
      const dead = new Map<string, number>();
      for (const r of rows) {
        if (!r.itemId) continue;
        const at = offeredAt.get(r.itemId);
        if (at && r.createdAt < at) continue; // a request for an earlier offer of this post
        const gone = r.status === "failed" || r.status === "skipped";
        if (gone) dead.set(r.itemId, (dead.get(r.itemId) ?? 0) + 1);
        if (r.status === "failed" && r.error?.startsWith(NO_ANSWER)) made.add(r.itemId);
        else if (!gone || !opts.retryBefore || r.createdAt >= opts.retryBefore) made.add(r.itemId);
      }
      candidates = candidates.filter((c) => !made.has(c.itemId) && (dead.get(c.itemId) ?? 0) < MAX_DEAD_PER_OFFER);
      remade = candidates.filter((c) => dead.has(c.itemId)).length;
    }
    if (candidates.length === 0) return 0;
    const n = await queueWhatsappOffers(candidates.map(({ itemId, creatorId, accountName }) => ({ itemId, creatorId, accountName })));
    if (n) console.log(`[creator-whatsapp] queued ${n} request(s) for offers that were still waiting${remade ? ` (${remade} made again after an earlier failure)` : ""}`);
    return n;
  } catch (e) {
    console.warn(`[creator-whatsapp] re-queueing open offers failed: ${errText(e)}`);
    return null;
  }
}

// ── Sending ─────────────────────────────────────────────────────────────────────────────────

/** A template text parameter: WhatsApp refuses newlines, tabs, runs of 5+ spaces and empty values. */
export function templateText(s: string | null | undefined, max = 200): string {
  const t = (s ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  if (!t) return "—";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** ffmpeg arguments for the small copy sent on WhatsApp (pure; tested). */
export function lowResArgs(input: string, output: string, kind: "video" | "image"): string[] {
  // Errors only, no progress lines: a failure's message is then the reason, not encoder chatter.
  const quiet = ["-hide_banner", "-loglevel", "error", "-nostats"];
  if (kind === "image") return [...quiet, "-y", "-i", input, "-vf", "scale='min(720,iw)':-2", "-frames:v", "1", "-q:v", "6", output];
  return [
    ...quiet, "-y", "-i", input,
    // 480 px wide at most, even dimensions, 24 fps: a preview to decide on, not the post itself.
    "-vf", "scale='min(480,iw)':-2,fps=24",
    // Main profile WITHOUT B-frames: Android WhatsApp does not play videos with B-frames (Meta's
    // media docs), and most creators are on Android.
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-bf", "0", "-pix_fmt", "yuv420p",
    "-crf", "30", "-maxrate", "700k", "-bufsize", "1400k",
    "-c:a", "aac", "-b:a", "64k", "-ac", "1",
    "-threads", "1", "-movflags", "+faststart",
    // Hard stop under WhatsApp's 16 MB limit: a very long video is cut short rather than refused.
    "-fs", VIDEO_CAP,
    output,
  ];
}

/** The file this page would post first (its own render when it has one), or null while not ready. */
async function firstFileOf(bookingId: string, itemId: string): Promise<{ file: string; kind: "video" | "image"; more: number } | null> {
  const files = ((await resolveItemFiles(bookingId)).get(itemId) ?? []).filter((f) => f.role === "creative");
  const f = files[0];
  if (!f || f.status !== "done") return null;
  const m = await prisma.campaignMedia.findFirst({ where: { id: f.mediaId, purgedAt: null }, select: { storageKey: true, ext: true, renderKey: true, renderStatus: true, kind: true } });
  if (!m) return null;
  let file: string | null;
  if (f.renderId) {
    const r = await prisma.campaignMediaRender.findFirst({ where: { id: f.renderId, mediaId: f.mediaId, status: "done" }, select: { renderKey: true } });
    file = r?.renderKey ? renderPath({ renderKey: r.renderKey, kind: m.kind }) : null;
  } else {
    file = (m.renderStatus === "done" ? renderPath(m) : null) ?? origPath(m);
  }
  if (!file || !fs.existsSync(file)) return null;
  return { file, kind: m.kind === "video" ? "video" : "image", more: files.length - 1 };
}

/** Each outcome carries the reason stored on the row, so "why didn't it go?" has an answer. */
type SendOutcome = { sent: true } | { wait: string } | { skipped: string };

/** Free memory is below what the preview needs (WHATSAPP_PREVIEW_MIN_FREE_MB). */
const shortOfMemory = () => os.freemem() < whatsappConfig.previewMinFreeMb() * 1048576;
/**
 * The preview's own busy rule: the render worker's LOAD limit, or memory below the preview's
 * floor. Not boxTooBusy's fixed 300 MB, which is for the render worker's 1080p encodes: the small
 * preview needs about 100 MB, and that rule held requests 10 minutes at a low load.
 */
const previewBusy = () => loadTooHigh() || shortOfMemory();

/** The note on a request held back while the box is busy. */
function busyNote(lowMemory: boolean): string {
  const load = os.loadavg()[0].toFixed(1);
  const freeMb = Math.round(os.freemem() / 1048576);
  return lowMemory
    ? `Waiting: the server is short of memory (${freeMb} MB free); it goes once ${whatsappConfig.previewMinFreeMb()} MB are free`
    : `Waiting: the server is busy (load ${load}); it goes at a quieter minute, or after ${whatsappConfig.busyWaitMinutes()} min anyway`;
}

/**
 * Requests WhatsApp accepted whose "sent" could not be written (the database was busy). They are
 * written at the next pass, and are never put back in the queue meanwhile: the request went.
 */
const pendingSent = new Map<string, { wamid: string | null; body: string }>();

async function writeSent(id: string, wamid: string | null, body: string): Promise<boolean> {
  try {
    await prisma.creatorWhatsappMessage.update({ where: { id }, data: { status: "sent", wamid, error: null, body } });
    return true;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") return true; // the row is gone: nothing to record
    console.warn(`[creator-whatsapp] request ${id} went, but recording it failed: ${errText(e)}`);
    return false;
  }
}

/** After WhatsApp accepted the request: record it, and never let a failure here send it again. */
async function markSent(id: string, wamid: string | null, body: string) {
  for (let i = 0; i < 3; i++) {
    if (await writeSent(id, wamid, body)) return;
    await new Promise((r) => setTimeout(r, 500 * (i + 1)));
  }
  pendingSent.set(id, { wamid, body });
}

async function sendOffer(msg: { id: string; creatorId: string; itemId: string | null; createdAt: Date }): Promise<SendOutcome> {
  const creator = await prisma.creator.findUnique({ where: { id: msg.creatorId }, select: { status: true, whatsappNumber: true, whatsappOptInAt: true } });
  if (!msg.itemId) return { skipped: "No post" };
  if (!creator) return { skipped: "The creator's account no longer exists" };
  if (creator.status !== "approved") return { skipped: `The creator's account is ${creator.status}` };
  if (!creator.whatsappNumber || !creator.whatsappOptInAt) return { skipped: "The creator turned WhatsApp requests off" };
  let offer: Awaited<ReturnType<typeof offers.getOffer>>;
  try {
    offer = await offers.getOffer(msg.creatorId, msg.itemId);
  } catch (e) {
    // Only "this post is not theirs any more" ends the request. A database blip is thrown and
    // retried like any other failure (it used to be recorded as if the offer had closed).
    if (e instanceof AppError && e.statusCode === 404) return { skipped: "The post is no longer this creator's" };
    throw e;
  }
  // Answered in the portal meanwhile, withdrawn, or past its deadline: nothing to ask.
  if (!offer.canAccept) return { skipped: "No longer waiting for an answer (answered, withdrawn or past its time)" };
  if (offer.respondBy && new Date(offer.respondBy).getTime() - Date.now() < MIN_TIME_LEFT_MS) {
    return { skipped: "Less than 30 minutes left to answer: not sent on WhatsApp (the email and the portal have it)" };
  }
  const item = await prisma.campaignBookingItem.findUnique({ where: { id: msg.itemId }, select: { bookingId: true, creatorOfferedAt: true, targetType: true, targetId: true } });
  if (!item) return { skipped: "The post no longer exists" };
  // A request still waiting from an EARLIER offer of this post (declined, fixed by the client and
  // sent back): the new offer has its own request, so this one must not go as well.
  if (item.creatorOfferedAt && msg.createdAt < item.creatorOfferedAt) return { skipped: "Replaced by a newer offer of the same post" };
  // Approve would be refused for a page that is not theirs any more or that our team switched
  // off (acceptOffer's own checks). A disconnected page still gets the request: Approve then tells
  // the creator to reconnect it, which they can do.
  if (item.targetType === "creator_asset") {
    const page = await prisma.creatorAsset.findUnique({ where: { id: item.targetId }, select: { creatorId: true, enabled: true } });
    if (!page || page.creatorId !== msg.creatorId) return { skipped: "The page is no longer linked to this creator" };
    if (!page.enabled) return { skipped: "Our team switched this page off" };
  }
  const first = await firstFileOf(item.bookingId, msg.itemId);
  if (!first) throw new WaError("The post's file is not ready", false);
  // The preview is one small nice'd ffmpeg job. While the box is busy it waits, but only for a
  // while: the creator's answer-by clock is running, and an unbounded wait used to hold requests
  // until the creator had answered by email, and then drop them without a trace. Only a high LOAD
  // is waited out that way: short of memory it waits however long (the box has 2 GB).
  const lowMemory = shortOfMemory();
  if (lowMemory || (loadTooHigh() && Date.now() - msg.createdAt.getTime() < whatsappConfig.busyWaitMinutes() * 60_000)) return { wait: busyNote(lowMemory) };

  await ensureMediaDirs();
  const out = path.join(mediaSubdirs.tmp(), `wa-${msg.id}.${first.kind === "video" ? "mp4" : "jpg"}`);
  let mediaId: string;
  try {
    await renderTools.run(lowResArgs(first.file, out, first.kind), 5 * 60_000);
    mediaId = await wa.uploadMedia(out, first.kind === "video" ? "video/mp4" : "image/jpeg");
  } finally {
    await fsp.rm(out, { force: true });
  }

  const window = offer.campaign.launchFrom && offer.campaign.launchTo
    ? offer.campaign.launchFrom === offer.campaign.launchTo
      ? offers.fmtIstDay(new Date(`${offer.campaign.launchFrom}T00:00:00Z`))
      : `${offers.fmtIstDay(new Date(`${offer.campaign.launchFrom}T00:00:00Z`))} to ${offers.fmtIstDay(new Date(`${offer.campaign.launchTo}T00:00:00Z`))}`
    : "see the portal";
  const caption = [offer.caption, (offer.hashtags ?? []).map((h: string) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].filter(Boolean).join(" ");
  const what = `${offer.platform.charAt(0).toUpperCase()}${offer.platform.slice(1)} ${offer.formatLabel}${first.more > 0 ? `, ${first.more + 1} files (first one shown)` : ""}`;
  const params = [
    templateText(offer.page.name, 80),
    templateText(what, 80),
    templateText(offer.campaign.brand, 80),
    templateText(window, 60),
    templateText(offer.payoutPaise != null ? formatPaise(offer.payoutPaise) : "see the portal", 30),
    templateText(caption || "(no caption)", CAPTION_MAX),
    templateText(offer.respondBy ? offers.fmtIst(new Date(offer.respondBy)) : "soon", 40),
  ];
  // Read again just before sending, after the preview (minutes on a busy box): the creator may
  // have answered by email or in the portal, staff may have withdrawn it, the post may have been
  // sent back as a new offer, or the creator may have turned WhatsApp off or moved their number.
  const still = await prisma.campaignBookingItem.count({
    where: {
      id: msg.itemId,
      creatorId: msg.creatorId,
      status: "awaiting_creator",
      OR: [{ creatorRespondBy: null }, { creatorRespondBy: { gt: new Date() } }],
      ...(item.creatorOfferedAt ? { creatorOfferedAt: { lte: msg.createdAt } } : {}),
    },
  });
  if (!still) return { skipped: "No longer waiting for an answer (answered, withdrawn, sent back or past its time) when the preview was ready" };
  const current = await prisma.creator.findUnique({ where: { id: msg.creatorId }, select: { status: true, whatsappNumber: true, whatsappOptInAt: true } });
  if (!current || current.status !== "approved" || !current.whatsappOptInAt || !current.whatsappNumber || current.whatsappNumber !== creator.whatsappNumber) {
    return { skipped: "The creator turned WhatsApp requests off or changed their number while the preview was made" };
  }
  if (item.targetType === "creator_asset") {
    const page = await prisma.creatorAsset.findUnique({ where: { id: item.targetId }, select: { creatorId: true, enabled: true } });
    if (!page || page.creatorId !== msg.creatorId || !page.enabled) return { skipped: "The page was switched off or unlinked while the preview was made" };
  }
  const wamid = await sendRequest({
    to: current.whatsappNumber,
    type: "template",
    template: {
      name: first.kind === "video" ? whatsappConfig.videoTemplate() : whatsappConfig.imageTemplate(),
      language: { code: whatsappConfig.offerTemplateLang() },
      components: [
        { type: "header", parameters: [first.kind === "video" ? { type: "video", video: { id: mediaId } } : { type: "image", image: { id: mediaId } }] },
        { type: "body", parameters: params.map((text) => ({ type: "text", text })) },
        { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: `accept:${msg.itemId}` }] },
        { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: `decline:${msg.itemId}` }] },
      ],
    },
  });
  // It has gone: from here on nothing may put it back in the queue (that sent it twice).
  await markSent(msg.id, wamid, `Request for ${offer.page.name}`.slice(0, 1000));
  // The history line only: if it fails, the request was still sent and must not go out again.
  try {
    await logBookingEvent(item.bookingId, SYSTEM, `Booking request sent to the creator on WhatsApp (${offer.page.name}, ${offer.format})`);
  } catch (e) {
    console.warn(`[creator-whatsapp] sent, but the history line failed: ${errText(e)}`);
  }
  return { sent: true };
}

/**
 * The /messages call of a request. With no answer at all (a timeout, a dropped connection) it may
 * have reached the creator: it is given up at once and never made again, so a creator does not
 * get the same request several times. A refusal is handled as before.
 */
async function sendRequest(payload: Record<string, unknown>): Promise<string | null> {
  try {
    return await wa.sendJson(payload);
  } catch (e) {
    if (e instanceof WaError && !e.refused) throw new WaError(`${NO_ANSWER}, so it is not sent again (${e.message})`, true, false);
    throw e;
  }
}

/** Send queued requests: ≤ batch per run, each claimed with a conditional write. */
async function sendQueued(): Promise<number> {
  // Requests that went but could not be recorded: record them now.
  for (const [id, p] of [...pendingSent]) if (await writeSent(id, p.wamid, p.body)) pendingSent.delete(id);
  // A send that died mid-flight (restart) is tried again; Meta de-duplicates nothing, but the
  // claim below means a row is only ever in one send at a time. A request known to have gone is
  // never put back (pendingSent).
  await prisma.creatorWhatsappMessage.updateMany({
    where: {
      direction: "out", kind: "offer", status: "sending", updatedAt: { lt: new Date(Date.now() - STALE_SENDING_MS) },
      ...(pendingSent.size ? { id: { notIn: [...pendingSent.keys()] } } : {}),
    },
    data: { status: "queued" },
  });
  const due = await prisma.creatorWhatsappMessage.findMany({
    where: { direction: "out", kind: "offer", status: "queued" },
    orderBy: { createdAt: "asc" },
    take: whatsappConfig.batch(),
    select: { id: true, creatorId: true, itemId: true, attempts: true, createdAt: true, error: true },
  });
  let sent = 0;
  for (const m of due) {
    const claim = await prisma.creatorWhatsappMessage.updateMany({ where: { id: m.id, status: "queued" }, data: { status: "sending" } });
    if (claim.count !== 1) continue;
    try {
      const r = await sendOffer(m);
      if ("sent" in r) {
        sent++;
        // Sent on a busy box (after its wait ran out): one such preview per pass, not three.
        if (previewBusy()) break;
      } else if ("wait" in r) {
        // The reason stays on the row (the server check script and the database show it).
        await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: "queued", error: r.wait } });
        if (!m.error?.startsWith("Waiting")) console.log(`[creator-whatsapp] request ${m.id} waiting: ${r.wait}`);
        break; // the box is busy: leave the rest for a later tick
      } else await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: "skipped", error: r.skipped } });
    } catch (e) {
      const attempts = m.attempts + 1;
      const final = (e instanceof WaError && e.permanent) || attempts >= MAX_ATTEMPTS;
      const why = errText(e);
      await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: final ? "failed" : "queued", attempts, error: why } });
      if (final && m.itemId) {
        try {
          // One history line per reason: a retry after a restart that fails the same way adds none.
          const same = await prisma.creatorWhatsappMessage.count({ where: { itemId: m.itemId, direction: "out", kind: "offer", status: "failed", error: why, id: { not: m.id } } });
          const item = same ? null : await prisma.campaignBookingItem.findUnique({ where: { id: m.itemId }, select: { bookingId: true, accountName: true } });
          if (item) {
            await logBookingEvent(
              item.bookingId,
              SYSTEM,
              why.startsWith(NO_ANSWER)
                ? `The WhatsApp request for ${item.accountName} got no answer from WhatsApp — it may have reached the creator, so it is not sent again; the creator also has the email and the portal`
                : `The WhatsApp request for ${item.accountName} could not be sent (${why.slice(0, 160)}) — the creator still has the email and the portal`,
            );
          }
        } catch (err) {
          console.warn(`[creator-whatsapp] the history line for a failed request failed: ${errText(err)}`);
        }
      }
      console.warn(`[creator-whatsapp] send failed (${final ? "gave up" : "will retry"}): ${why}`);
      // A failure can come after the preview was made: on a busy box, one per pass.
      if (previewBusy()) break;
    }
  }
  return sent;
}

/** Statuses of a decline prompt still waiting for the creator's reason. */
const PROMPT_OPEN = ["awaiting_reason", "reminded"];

/**
 * A prompt from an EARLIER offer of the post (declined, fixed by the brand and sent back): it
 * belongs to the old offer, so it must neither remind about nor decline the new one.
 */
async function promptIsStale(p: { itemId: string | null; createdAt: Date }): Promise<boolean> {
  if (!p.itemId) return true;
  const it = await prisma.campaignBookingItem.findUnique({ where: { id: p.itemId }, select: { creatorOfferedAt: true } });
  return !!it?.creatorOfferedAt && p.createdAt < it.creatorOfferedAt;
}

/**
 * A creator tapped Decline and has not sent the reason yet (2026-12-01, owner: a decline always
 * carries a reason the brand can act on). Nothing is declined without one: after
 * WHATSAPP_DECLINE_REASON_MIN the creator is reminded ONCE (still inside WhatsApp's 24 h window,
 * they wrote to us when they tapped), and the prompt stays open until the offer itself closes
 * (answered, withdrawn, or the answer-by time — which records "No answer in time"). Returns how
 * many reminders were sent.
 */
async function settleDeclinePrompts(): Promise<number> {
  const cutoff = new Date(Date.now() - whatsappConfig.declineReasonMinutes() * 60_000);
  const due = await prisma.creatorWhatsappMessage.findMany({
    where: { direction: "out", kind: "decline_prompt", status: { in: PROMPT_OPEN }, createdAt: { lte: cutoff } },
    orderBy: { createdAt: "asc" },
    take: 20,
    select: { id: true, creatorId: true, itemId: true, status: true, createdAt: true },
  });
  let n = 0;
  for (const p of due) {
    let open = false;
    try {
      open = !!p.itemId && (await offers.getOffer(p.creatorId, p.itemId)).canDecline && !(await promptIsStale(p));
    } catch {
      open = false;
    }
    // The offer closed another way (answered in the portal, withdrawn, expired): nothing to ask.
    if (!open) {
      await prisma.creatorWhatsappMessage.updateMany({ where: { id: p.id, status: { in: PROMPT_OPEN } }, data: { status: "done" } });
      continue;
    }
    if (p.status !== "awaiting_reason") continue;
    const claim = await prisma.creatorWhatsappMessage.updateMany({ where: { id: p.id, status: "awaiting_reason" }, data: { status: "reminded" } });
    if (claim.count !== 1) continue;
    const c = await prisma.creator.findUnique({ where: { id: p.creatorId }, select: { whatsappNumber: true, whatsappOptInAt: true } });
    if (!c?.whatsappNumber || !c.whatsappOptInAt) continue;
    await reply(p.creatorId, c.whatsappNumber, DECLINE_REMINDER, p.itemId, "reminder");
    n++;
  }
  return n;
}

const STALE_LINK =
  "That code has expired, was already used, or was replaced by a newer one. Open Settings in the creator portal, tap Connect WhatsApp again and send the new message.";

/**
 * The payload carries the action and the label is what the creator saw. Payloads are bound to the
 * template's buttons by position (index 0 = Approve, 1 = Decline), so a template approved with its
 * buttons the other way round would turn a Decline tap into an accept. When the label contradicts
 * the action, nothing is done. A label contradicts only when it has the other action's words and
 * none of its own ("Can't accept" is a decline, "Approve - no changes" an approve).
 * ⚠️ scripts/whatsapp-check.sh applies the same rule to the template's buttons: change both.
 */
const APPROVE_WORDS = /\b(approve|approved|accept|accepted|yes|ok|okay|sure)\b/i;
const DECLINE_WORDS = /\b(decline|declined|disapprove|reject|rejected|no|not|cannot|can['’]?t|don['’]?t|won['’]?t|unable|pass)\b/i;
export function buttonContradicts(action: string, label: string | null): boolean {
  if (!label) return false;
  const yes = APPROVE_WORDS.test(label);
  const no = DECLINE_WORDS.test(label);
  if (action === "accept") return no && !yes;
  if (action === "decline") return yes && !no;
  return false;
}

const DECLINE_ASK =
  "Tell us why in one message — we share it with the brand so they can fix the post and send it back to you. Changed your mind? Tap Approve on the request instead.";
const DECLINE_REMINDER =
  "Your decline isn't recorded yet: send the reason in one message (the brand sees it so they can fix the post). Or tap Approve on the request.";

let ticking = false;
let kickAgain = false;
/** When this API started: requests that failed or were skipped before it are made again, once (queueOpenOffers). */
let startedAt = new Date();
/**
 * Creators who just connected, and when: their earlier failed or skipped requests are made again,
 * once. Kept for a few passes, so an offer too young at that moment is caught once it is old enough.
 */
const connectedAt = new Map<string, Date>();
/** Offers younger than this are left to the approval that made them (see queueOpenOffers). */
const SWEEP_MIN_AGE_MS = 2 * 60_000;
/** Tests only: behave like a freshly started API (failed requests from before now are made again). */
export function resetWhatsappStartForTests() {
  startedAt = new Date();
  connectedAt.clear();
  pendingSent.clear();
}

/**
 * Run a send pass now, off the request path. If a pass is already running, one more runs right
 * after it, so a row queued mid-pass is not left for the next minute.
 */
function kickSend() {
  setImmediate(() => {
    if (ticking) {
      kickAgain = true; // runWhatsappTick runs once more when the current pass ends
      return;
    }
    void runWhatsappTick();
  });
}

/** Cron entry (every minute): overlap guard claimed before the first await. Never throws. */
export async function runWhatsappTick(): Promise<{ sent: number; reminded: number }> {
  if (ticking || !whatsappConfig.enabled()) return { sent: 0, reminded: 0 };
  ticking = true;
  try {
    // Open offers without a live request get one first, so this pass sends them too. All the
    // sweeps run here, inside the one-pass-at-a-time guard, so two can never queue the same offer.
    // Each sweep can run again harmlessly (what it queues counts as made), so a database error
    // only means the next pass does it.
    for (const [creatorId, at] of [...connectedAt]) {
      const n = await queueOpenOffers({ creatorId, retryBefore: at, minAgeMs: SWEEP_MIN_AGE_MS });
      if (n !== null && Date.now() - at.getTime() > SWEEP_MIN_AGE_MS + 60_000) connectedAt.delete(creatorId);
    }
    await queueOpenOffers({ retryBefore: startedAt, minAgeMs: SWEEP_MIN_AGE_MS });
    const sent = await sendQueued();
    const reminded = await settleDeclinePrompts();
    return { sent, reminded };
  } catch (e) {
    console.error(`[creator-whatsapp] tick failed: ${errText(e)}`);
    return { sent: 0, reminded: 0 };
  } finally {
    ticking = false;
    if (kickAgain) {
      kickAgain = false;
      kickSend();
    }
  }
}

// ── Webhook (Meta → us) ─────────────────────────────────────────────────────────────────────

/** GET verification when the webhook is first saved in the Meta dashboard. */
export function verifyWebhookChallenge(mode: unknown, token: unknown, challenge: unknown): string {
  const expected = whatsappConfig.verifyToken();
  const given = typeof token === "string" ? token : "";
  const ok = mode === "subscribe" && !!expected && expected.length === given.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  if (!ok || typeof challenge !== "string") throw new AppError(403, "FORBIDDEN", "Verification failed");
  return challenge;
}

export function verifyWebhookSignature(raw: Buffer, header: string | undefined): boolean {
  const secret = whatsappConfig.appSecret();
  if (!secret || !header) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`);
  const given = Buffer.from(header);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function onAccept(creatorId: string, from: string, itemId: string) {
  // A Decline tapped earlier on the same post is overtaken by this Approve.
  await prisma.creatorWhatsappMessage.updateMany({ where: { creatorId, itemId, kind: "decline_prompt", status: { in: PROMPT_OPEN } }, data: { status: "done" } });
  try {
    const o = await offers.acceptOffer(creatorId, itemId);
    const link = creatorLink(`/offers/view?id=${itemId}`);
    const text = o.status === "queued"
      ? `Approved ✅ ${o.page.name}: we will post it on your page automatically${o.scheduledFor ? ` on ${offers.fmtIst(new Date(o.scheduledFor))} IST` : ""}. Nothing more to do.`
      : `Approved ✅ ${o.page.name}. ${o.note ?? "You post this one yourself."} The files, caption and the box for the post's link are here: ${link}`;
    await reply(creatorId, from, text, itemId);
  } catch (e) {
    await reply(creatorId, from, e instanceof AppError && e.statusCode < 500 ? e.message : "Something went wrong on our side. Please answer in the portal: " + creatorLink("/offers"), itemId);
    if (!(e instanceof AppError) || e.statusCode >= 500) console.error(`[creator-whatsapp] accept failed: ${errText(e)}`);
  }
}

async function onDeclineTap(creatorId: string, from: string, itemId: string) {
  let open = false;
  try {
    open = (await offers.getOffer(creatorId, itemId)).canDecline;
  } catch {
    open = false;
  }
  if (!open) return void (await reply(creatorId, from, "This post has already been answered, or its time to answer has passed.", itemId));
  await reply(
    creatorId,
    from,
    DECLINE_ASK,
    itemId,
    "decline_prompt",
    "awaiting_reason",
  );
}

const OPT_OUT_RE = /^\W*(please\s+)?(stop|unsubscribe)(\s+(it|this|that|please|now|sending|messaging|texting|messages?|me|them|these|all|everything|whatsapp))*\W*$/i;

async function onText(creatorId: string, from: string, text: string) {
  const t = text.trim();
  // WhatsApp's policy: an opt-out is honoured however it is written ("Stop.", "please stop",
  // "stop sending me messages", "unsubscribe me"). Checked before an open Decline prompt, so a
  // short opt-out never becomes a reason; a longer sentence with "stop" in it stays text.
  if (OPT_OUT_RE.test(t)) {
    await disconnectWhatsapp(creatorId);
    return void (await reply(creatorId, from, "Stopped. You will not get booking requests on WhatsApp. They still arrive by email and in the portal; turn WhatsApp back on in Settings."));
  }
  // An open prompt waits for its reason until the offer closes (settleDeclinePrompts ends it then).
  const prompt = await prisma.creatorWhatsappMessage.findFirst({
    where: { creatorId, direction: "out", kind: "decline_prompt", status: { in: PROMPT_OPEN } },
    orderBy: { createdAt: "desc" },
    select: { id: true, itemId: true, createdAt: true },
  });
  if (prompt && (await promptIsStale(prompt))) {
    await prisma.creatorWhatsappMessage.updateMany({ where: { id: prompt.id, status: { in: PROMPT_OPEN } }, data: { status: "done" } });
  }
  if (!prompt?.itemId || (await promptIsStale(prompt))) {
    return void (await reply(creatorId, from, `To answer a booking, tap Approve or Decline on the request, or open ${creatorLink("/offers")}. Questions: creators@digitalsukoon.com`));
  }
  const reason = t.replace(/\s+/g, " ").slice(0, 500);
  // The same rule as the portal: a reason the brand can act on, not "no" or "ok".
  if (reason.length < DECLINE_REASON_MIN) {
    return void (await reply(creatorId, from, "Please send the reason in a full sentence (what should the brand change?). The brand sees it.", prompt.itemId));
  }
  const claim = await prisma.creatorWhatsappMessage.updateMany({ where: { id: prompt.id, status: { in: PROMPT_OPEN } }, data: { status: "done" } });
  if (claim.count !== 1) return;
  try {
    const o = await offers.declineOffer(creatorId, prompt.itemId, reason);
    await reply(creatorId, from, `Declined: ${o.page.name}. We have passed your reason to the brand; if they fix the post they may send it back to you to decide again.`, prompt.itemId);
  } catch (e) {
    await reply(creatorId, from, e instanceof AppError && e.statusCode < 500 ? e.message : "Something went wrong on our side. Please answer in the portal: " + creatorLink("/offers"), prompt.itemId);
  }
}

/** Stale-code replies already sent to numbers we do not know (Meta redelivers; no row stores them). */
const staleReplied = new Set<string>();
function rememberStaleReply(wamid: string) {
  staleReplied.add(wamid);
  if (staleReplied.size > 500) staleReplied.delete(staleReplied.values().next().value as string);
}

/**
 * Meta tells us (in a signed delivery) that a WhatsApp user moved to a new number. The old number,
 * which a carrier may give to someone else, gets nothing more: it is removed from the account.
 * ⚠️ The new number is NOT stored. whatsapp_number is also the "Continue with WhatsApp" sign-in
 * identity, and the only proof here is the webhook signature: anyone holding the app secret could
 * otherwise put their own number on a creator's account and sign in as them. The creator
 * reconnects in Settings (the LINK code proves the new number through their own session). No reply.
 */
async function dropChangedNumber(oldNumber: string) {
  const c = await prisma.creator.findUnique({ where: { whatsappNumber: oldNumber }, select: { id: true } });
  if (!c) return;
  await disconnectWhatsapp(c.id, { forget: true });
  console.log(`[creator-whatsapp] creator ${c.id} changed their WhatsApp number: the old one was removed; they reconnect in Settings`);
}

async function onMessage(m: any) {
  const from = normaliseWhatsappNumber(typeof m?.from === "string" ? m.from : null);
  const wamid = typeof m?.id === "string" ? m.id.slice(0, 160) : null;
  if (m?.type === "system" && m.system?.type === "user_changed_number") {
    const raw = typeof m.system.wa_id === "string" ? m.system.wa_id : typeof m.system.new_wa_id === "string" ? m.system.new_wa_id : null;
    const to = normaliseWhatsappNumber(raw);
    if (from && to && to !== from) await dropChangedNumber(from);
    return;
  }
  if (!from && typeof m?.from_user_id === "string") {
    // A WhatsApp user with a username can write to us without their phone number (Meta's
    // business-scoped user ids). We match creators by number, so such a LINK, LOGIN or tap
    // cannot be matched: at least say so in the log instead of dropping it in silence.
    warnSometimes("no-number", (n) => `${n} message(s) arrived from WhatsApp usernames without a phone number and could not be matched to a creator`);
  }
  if (!from || !wamid) return;
  const text: string | null = m.type === "text" && typeof m.text?.body === "string" ? m.text.body : null;
  const payload: string | null =
    m.type === "button" && typeof m.button?.payload === "string" ? m.button.payload
    : m.type === "interactive" && typeof m.interactive?.button_reply?.id === "string" ? m.interactive.button_reply.id
    : null;

  // "LOGIN <code>" and the Yes / No on its confirmation belong to "Continue with WhatsApp" on the
  // sign-in pages (creator-whatsapp-signin.ts); they may come from a number we have never seen.
  if (await handleSignInMessage({ from, wamid, text, payload }, (to, body) => wa.sendJson({ to, ...body }))) return;

  // "LINK <code>" may come from a number we have never seen: it is how a number becomes known.
  // The code may have text around it ("Hi LINK ABCD2345 thanks"); only a code we issued counts,
  // so "Link uploaded" or "Link attached" are just words.
  const hit = text?.match(LINK_CODE_RE);
  const code = hit && CODE_SHAPE.test(hit[1].toUpperCase()) ? hit[1].toUpperCase() : null;
  const link = code ? await consumeLinkCode(code, from) : null;
  const staleLink = link === "stale";
  let creatorId: string | null = link && typeof link === "object" ? link.creatorId : null;
  const linked = !!creatorId;
  if (!creatorId) {
    const c = await prisma.creator.findUnique({ where: { whatsappNumber: from }, select: { id: true, whatsappOptInAt: true, status: true } });
    if (!c || !c.whatsappOptInAt || c.status === "closed") {
      // Someone who sent us one of our codes, used or expired, is trying to connect: tell them it
      // didn't work (it was silence, so the card just went back to its button). Once per message:
      // Meta redelivers. Anyone else who did not ask gets nothing.
      if (staleLink && c?.status !== "closed" && !staleReplied.has(wamid)) {
        rememberStaleReply(wamid);
        try {
          await wa.sendJson({ to: from, type: "text", text: { preview_url: false, body: STALE_LINK } });
        } catch (e) {
          console.warn(`[creator-whatsapp] reply to a stale LINK code failed: ${errText(e)}`);
        }
      }
      return;
    }
    creatorId = c.id;
  }

  // The unique message id makes a redelivery a no-op.
  try {
    await prisma.creatorWhatsappMessage.create({
      data: { creatorId, direction: "in", kind: payload ? "button" : text != null ? "text" : "other", status: "handled", wamid, body: (payload ?? text ?? m.type ?? "").toString().slice(0, 1000) },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return;
    throw e;
  }

  if (linked) {
    await reply(creatorId, from, "Connected ✅ Booking requests for your pages will come here, with Approve and Decline buttons. Send STOP at any time to turn this off.");
    // Offers that came before they connected (only the email had them) are sent in the next pass.
    connectedAt.set(creatorId, new Date());
    if (whatsappConfig.sendOnQueue()) kickSend();
    return;
  }
  if (staleLink) return void (await reply(creatorId, from, STALE_LINK));
  if (payload) {
    const [action, itemId] = payload.split(":");
    if (!UUID_RE.test(itemId ?? "")) return;
    // A tap on an OLDER request for the same post (it was declined, fixed by the brand and sent
    // back): that message shows the old caption, so it must not answer the new offer.
    const contextId = typeof m.context?.id === "string" ? m.context.id.slice(0, 160) : null;
    if (contextId) {
      const old = await prisma.creatorWhatsappMessage.findUnique({ where: { wamid: contextId }, select: { kind: true, itemId: true, createdAt: true } });
      if (old?.kind === "offer" && old.itemId === itemId) {
        const it = await prisma.campaignBookingItem.findUnique({ where: { id: itemId }, select: { creatorOfferedAt: true } });
        if (it?.creatorOfferedAt && old.createdAt < it.creatorOfferedAt) {
          return void (await reply(creatorId, from, `This request was replaced by a newer one for the same post (the brand changed it). Please answer the newest request, or here: ${creatorLink(`/offers/view?id=${itemId}`)}`, itemId));
        }
      }
    }
    const label = m.type === "button" && typeof m.button?.text === "string" ? m.button.text : null;
    if (buttonContradicts(action, label)) {
      console.error(`[creator-whatsapp] the template's buttons look swapped: "${action}" arrived on a button labelled "${String(label).slice(0, 40)}". Fix the template's button order (Approve first).`);
      return void (await reply(creatorId, from, `Sorry, these buttons don't match what they do, so we have not recorded anything. Please answer in the portal: ${creatorLink(`/offers/view?id=${itemId}`)}`, itemId));
    }
    if (action === "accept") return onAccept(creatorId, from, itemId);
    if (action === "decline") return onDeclineTap(creatorId, from, itemId);
    return;
  }
  if (text != null) return onText(creatorId, from, text);
  await reply(creatorId, from, `We can only read text here. To answer a booking, tap Approve or Decline on the request, or open ${creatorLink("/offers")}`);
}

/** Delivery receipts: delivered / read, or a failure Meta reports after accepting the send. */
async function onStatus(s: any) {
  const wamid = typeof s?.id === "string" ? s.id.slice(0, 160) : null;
  const status = typeof s?.status === "string" ? s.status : "";
  if (!wamid || !["delivered", "read", "failed"].includes(status)) return;
  const row = await prisma.creatorWhatsappMessage.findUnique({ where: { wamid }, select: { id: true, kind: true, status: true, itemId: true } });
  if (!row) return;
  const why = String(s.errors?.[0]?.title ?? s.errors?.[0]?.message ?? "not delivered").slice(0, 200);
  if (row.kind === "decline_prompt") {
    // The question never reached the creator (Meta reports it after accepting the send): close it,
    // or their next unrelated message would become the decline reason.
    if (status === "failed") await prisma.creatorWhatsappMessage.updateMany({ where: { id: row.id, status: { in: PROMPT_OPEN } }, data: { status: "failed", error: why } });
    return;
  }
  if (row.kind !== "offer") return;
  if (status === "failed") {
    const res = await prisma.creatorWhatsappMessage.updateMany({ where: { id: row.id, status: { not: "failed" } }, data: { status: "failed", error: why } });
    // One History line per reason, as for a send that failed at once.
    const same = res.count === 1 && row.itemId
      ? await prisma.creatorWhatsappMessage.count({ where: { itemId: row.itemId, direction: "out", kind: "offer", status: "failed", error: why, id: { not: row.id } } })
      : 0;
    if (res.count === 1 && row.itemId && !same) {
      const item = await prisma.campaignBookingItem.findUnique({ where: { id: row.itemId }, select: { bookingId: true, accountName: true } });
      if (item) await logBookingEvent(item.bookingId, SYSTEM, `WhatsApp could not deliver the request for ${item.accountName} (${why}) — the creator still has the email and the portal`);
    }
    return;
  }
  // delivered never overwrites read.
  await prisma.creatorWhatsappMessage.updateMany({ where: { id: row.id, status: { in: status === "read" ? ["sent", "delivered"] : ["sent"] } }, data: { status } });
}

/**
 * A warning at most once per 10 minutes per kind, with how many happened since the last one.
 * Refused or ignored deliveries used to leave no trace in our logs at all.
 */
const warned = new Map<string, { at: number; count: number }>();
function warnSometimes(kind: string, message: (count: number) => string) {
  const w = warned.get(kind) ?? { at: 0, count: 0 };
  w.count++;
  if (Date.now() - w.at >= 10 * 60_000) {
    console.warn(`[whatsapp-webhook] ${message(w.count)}`);
    w.at = Date.now();
    w.count = 0;
  }
  warned.set(kind, w);
}

/**
 * One webhook delivery. The signature is checked on the raw bytes first; a delivery for another
 * phone number id is ignored. Each message is handled on its own, so one bad one cannot lose the rest.
 */
export async function handleWhatsappWebhook(raw: Buffer, signature: string | undefined) {
  if (!whatsappConfig.enabled()) throw new AppError(503, "WHATSAPP_OFF", "WhatsApp is not configured");
  if (!verifyWebhookSignature(raw, signature)) {
    warnSometimes("signature", (n) => `refused ${n} delivery(ies) with a wrong or missing signature: if these come from Meta, WHATSAPP_APP_SECRET is not the secret of the Meta app that sends them`);
    throw new AppError(400, "BAD_SIGNATURE", "Signature mismatch");
  }
  let body: any;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AppError(400, "BAD_BODY", "Not JSON");
  }
  let handled = 0;
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      if (change?.field !== "messages") continue;
      if (v?.metadata?.phone_number_id !== whatsappConfig.phoneNumberId()) {
        warnSometimes("number", (n) => `ignored ${n} delivery(ies) for phone number id ${String(v?.metadata?.phone_number_id ?? "?").slice(0, 24)}, which is not WHATSAPP_PHONE_NUMBER_ID`);
        continue;
      }
      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        try {
          await onMessage(m);
          handled++;
        } catch (e) {
          console.error(`[creator-whatsapp] message failed: ${errText(e)}`);
        }
      }
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        try {
          await onStatus(s);
        } catch (e) {
          console.error(`[creator-whatsapp] status failed: ${errText(e)}`);
        }
      }
    }
  }
  if (handled) console.log(`[whatsapp-webhook] handled ${handled} message(s)`);
  return { handled };
}
