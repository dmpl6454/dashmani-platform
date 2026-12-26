import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { Prisma, prisma } from "@dashmani/db";
import { formatPaise } from "@dashmani/shared/src/validators/campaign";
import { fitPostText } from "@dashmani/shared/src/campaign/links";
import { AppError } from "../../middleware/error-handler";
import { scrubSecrets } from "../../utils/token-crypto";
import { mediaSubdirs } from "../campaign/config";
import { logBookingEvent, resolveItemFiles, type Actor } from "../campaign/booking.service";
import { ensureMediaDirs, origPath, renderPath } from "../campaign/media.service";
import { boxTooBusy, renderTools } from "../campaign/render.service";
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

class WaError extends Error {
  constructor(message: string, readonly permanent: boolean) {
    super(message);
  }
}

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
    throw new WaError(`WhatsApp could not be reached: ${errText(e)}`, false);
  }
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = body?.error?.error_data?.details || body?.error?.message || `HTTP ${res.status}`;
    // 429 and 5xx are worth another try; any other 4xx (bad template, not on WhatsApp…) is not.
    throw new WaError(`WhatsApp refused it (${body?.error?.code ?? res.status}): ${String(m).slice(0, 300)}`, res.status < 500 && res.status !== 429);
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
    const r = await graph(`${whatsappConfig.phoneNumberId()}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
    });
    return r?.messages?.[0]?.id ? String(r.messages[0].id) : null;
  },
};

/** A plain reply. Only ever sent in answer to a message the creator just sent (WhatsApp's 24 h rule). */
async function reply(creatorId: string, to: string, text: string, itemId: string | null = null, kind = "reply", status = "sent") {
  let wamid: string | null = null;
  let error: string | null = null;
  try {
    wamid = await wa.sendJson({ to, type: "text", text: { preview_url: false, body: text.slice(0, 1000) } });
  } catch (e) {
    error = errText(e);
    console.warn(`[creator-whatsapp] reply failed: ${error}`);
  }
  return prisma.creatorWhatsappMessage.create({
    data: { creatorId, itemId, direction: "out", kind, status: error && kind === "reply" ? "failed" : status, wamid, body: text.slice(0, 1000), error },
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
  return whatsappSummary(c);
}

/** "LINK <code>" from any number: that number now belongs to the code's creator. Returns the creator id. */
async function consumeLinkCode(code: string, from: string): Promise<string | null> {
  const row = await prisma.creatorToken.findUnique({ where: { tokenHash: sha256(`${LINK_PURPOSE}:${code.toUpperCase()}`) } });
  if (!row || row.purpose !== LINK_PURPOSE || row.usedAt || row.expiresAt <= new Date()) return null;
  const used = await prisma.creatorToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (used.count !== 1) return null;
  await prisma.$transaction([
    // The sender has just proved the number is theirs, so an older claim on it ends.
    prisma.creator.updateMany({ where: { whatsappNumber: from, id: { not: row.creatorId } }, data: { whatsappNumber: null, whatsappOptInAt: null } }),
    prisma.creator.update({ where: { id: row.creatorId }, data: { whatsappNumber: from, whatsappOptInAt: new Date() } }),
  ]);
  return row.creatorId;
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
    const items = await prisma.campaignBookingItem.findMany({ where: { id: { in: wanted.map((o) => o.itemId) } }, select: { id: true, creatorOfferedAt: true } });
    const offeredAt = new Map(items.map((i) => [i.id, i.creatorOfferedAt]));
    const already = await prisma.creatorWhatsappMessage.findMany({
      where: { itemId: { in: wanted.map((o) => o.itemId) }, direction: "out", kind: "offer", status: { notIn: ["failed", "skipped"] } },
      select: { itemId: true, createdAt: true },
    });
    const have = new Set(already.filter((a) => { const at = a.itemId ? offeredAt.get(a.itemId) : null; return !at || a.createdAt >= at; }).map((a) => a.itemId));
    const rows = wanted.filter((o) => !have.has(o.itemId));
    if (rows.length) await prisma.creatorWhatsappMessage.createMany({ data: rows.map((o) => ({ creatorId: o.creatorId, itemId: o.itemId, direction: "out", kind: "offer", status: "queued" })) });
    if (rows.length && whatsappConfig.sendOnQueue()) kickSend();
    return rows.length;
  } catch (e) {
    console.warn(`[creator-whatsapp] queueing failed: ${errText(e)}`);
    return 0;
  }
}

// ── Sending ─────────────────────────────────────────────────────────────────────────────────

/** A template text parameter: WhatsApp refuses newlines, tabs, runs of 5+ spaces and empty values. */
export function templateText(s: string | null | undefined, max = 200): string {
  const t = (s ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  if (!t) return "—";
  if (t.length <= max) return t;
  // Never cut between the two halves of an emoji: WhatsApp would get a broken character.
  let end = max - 1;
  const unit = t.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  return `${t.slice(0, end).trimEnd()}…`;
}

/**
 * The caption in the WhatsApp request: one line of at most `max` characters — the caption and its
 * hashtags, then the tracking line ("Use code X"), which is never cut: the caption is shortened
 * instead (pure; tested).
 */
export function whatsappCaption(caption: string | null | undefined, hashtags: readonly string[], line: string | null | undefined, max = CAPTION_MAX): string {
  const flat = (s: string) => s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  let body = caption ?? "";
  if (line && body.trimEnd().endsWith(line)) body = body.trimEnd().slice(0, -line.length);
  const head = flat([body, hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")].join(" "));
  // fitPostText, not a plain slice: the cut never falls between the two halves of an emoji.
  if (!line) return templateText(fitPostText(head || "(no caption)", max), max);
  const tail = flat(line);
  return head ? `${fitPostText(head, Math.max(0, max - tail.length - 3))} · ${tail}` : tail;
}

/** ffmpeg arguments for the small copy sent on WhatsApp (pure; tested). */
export function lowResArgs(input: string, output: string, kind: "video" | "image"): string[] {
  if (kind === "image") return ["-y", "-i", input, "-vf", "scale='min(720,iw)':-2", "-frames:v", "1", "-q:v", "6", output];
  return [
    "-y", "-i", input,
    // 480 px wide at most, even dimensions, 24 fps: a preview to decide on, not the post itself.
    "-vf", "scale='min(480,iw)':-2,fps=24",
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-pix_fmt", "yuv420p",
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

type SendOutcome = "sent" | "wait" | "skipped";

async function sendOffer(msg: { id: string; creatorId: string; itemId: string | null }): Promise<SendOutcome> {
  const creator = await prisma.creator.findUnique({ where: { id: msg.creatorId }, select: { status: true, whatsappNumber: true, whatsappOptInAt: true } });
  if (!msg.itemId || !creator || creator.status !== "approved" || !creator.whatsappNumber || !creator.whatsappOptInAt) return "skipped";
  let offer: Awaited<ReturnType<typeof offers.getOffer>>;
  try {
    offer = await offers.getOffer(msg.creatorId, msg.itemId);
  } catch {
    return "skipped";
  }
  // Answered in the portal meanwhile, withdrawn, or past its deadline: nothing to ask.
  if (!offer.canAccept) return "skipped";
  const item = await prisma.campaignBookingItem.findUnique({ where: { id: msg.itemId }, select: { bookingId: true } });
  if (!item) return "skipped";
  const first = await firstFileOf(item.bookingId, msg.itemId);
  if (!first) throw new WaError("The post's file is not ready", false);
  if (boxTooBusy()) return "wait";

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
  const caption = whatsappCaption(offer.caption, offer.hashtags ?? [], offer.trackingLine);
  const what = `${offer.platform.charAt(0).toUpperCase()}${offer.platform.slice(1)} ${offer.formatLabel}${first.more > 0 ? `, ${first.more + 1} files (first one shown)` : ""}`;
  const params = [
    templateText(offer.page.name, 80),
    templateText(what, 80),
    templateText(offer.campaign.brand, 80),
    templateText(window, 60),
    templateText(offer.payoutPaise != null ? formatPaise(offer.payoutPaise) : "see the portal", 30),
    templateText(caption, CAPTION_MAX),
    templateText(offer.respondBy ? offers.fmtIst(new Date(offer.respondBy)) : "soon", 40),
  ];
  const wamid = await wa.sendJson({
    to: creator.whatsappNumber,
    type: "template",
    template: {
      name: first.kind === "video" ? whatsappConfig.videoTemplate() : whatsappConfig.imageTemplate(),
      language: { code: whatsappConfig.templateLang() },
      components: [
        { type: "header", parameters: [first.kind === "video" ? { type: "video", video: { id: mediaId } } : { type: "image", image: { id: mediaId } }] },
        { type: "body", parameters: params.map((text) => ({ type: "text", text })) },
        { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: `accept:${msg.itemId}` }] },
        { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: `decline:${msg.itemId}` }] },
      ],
    },
  });
  await prisma.creatorWhatsappMessage.update({ where: { id: msg.id }, data: { status: "sent", wamid, error: null, body: `Request for ${offer.page.name}`.slice(0, 1000) } });
  await logBookingEvent(item.bookingId, SYSTEM, `Booking request sent to the creator on WhatsApp (${offer.page.name}, ${offer.format})`);
  return "sent";
}

/** Send queued requests: ≤ batch per run, each claimed with a conditional write. */
async function sendQueued(): Promise<number> {
  // A send that died mid-flight (restart) is tried again; Meta de-duplicates nothing, but the
  // claim below means a row is only ever in one send at a time.
  await prisma.creatorWhatsappMessage.updateMany({
    where: { direction: "out", kind: "offer", status: "sending", updatedAt: { lt: new Date(Date.now() - STALE_SENDING_MS) } },
    data: { status: "queued" },
  });
  const due = await prisma.creatorWhatsappMessage.findMany({
    where: { direction: "out", kind: "offer", status: "queued" },
    orderBy: { createdAt: "asc" },
    take: whatsappConfig.batch(),
    select: { id: true, creatorId: true, itemId: true, attempts: true },
  });
  let sent = 0;
  for (const m of due) {
    const claim = await prisma.creatorWhatsappMessage.updateMany({ where: { id: m.id, status: "queued" }, data: { status: "sending" } });
    if (claim.count !== 1) continue;
    try {
      const r = await sendOffer(m);
      if (r === "sent") sent++;
      else if (r === "wait") {
        await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: "queued" } });
        break; // the box is busy: leave the rest for a later tick
      } else await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: "skipped", error: "No longer waiting for an answer" } });
    } catch (e) {
      const attempts = m.attempts + 1;
      const final = (e instanceof WaError && e.permanent) || attempts >= MAX_ATTEMPTS;
      await prisma.creatorWhatsappMessage.update({ where: { id: m.id }, data: { status: final ? "failed" : "queued", attempts, error: errText(e) } });
      if (final && m.itemId) {
        const item = await prisma.campaignBookingItem.findUnique({ where: { id: m.itemId }, select: { bookingId: true, accountName: true } });
        if (item) await logBookingEvent(item.bookingId, SYSTEM, `The WhatsApp request for ${item.accountName} could not be sent (${errText(e).slice(0, 160)}) — the creator still has the email and the portal`);
      }
      console.warn(`[creator-whatsapp] send failed (${final ? "gave up" : "will retry"}): ${errText(e)}`);
    }
  }
  return sent;
}

/** Statuses of a decline prompt still waiting for the creator's reason. */
const PROMPT_OPEN = ["awaiting_reason", "reminded"];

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
    select: { id: true, creatorId: true, itemId: true, status: true },
  });
  let n = 0;
  for (const p of due) {
    let open = false;
    try {
      open = !!p.itemId && (await offers.getOffer(p.creatorId, p.itemId)).canDecline;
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

const DECLINE_ASK =
  "Tell us why in one message — we share it with the brand so they can fix the post and send it back to you. Changed your mind? Tap Approve on the request instead.";
const DECLINE_REMINDER =
  "Your decline isn't recorded yet: send the reason in one message (the brand sees it so they can fix the post). Or tap Approve on the request.";

let ticking = false;
let kickAgain = false;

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

async function onText(creatorId: string, from: string, text: string) {
  const t = text.trim();
  if (/^stop$/i.test(t)) {
    await disconnectWhatsapp(creatorId);
    return void (await reply(creatorId, from, "Stopped. You will not get booking requests on WhatsApp. They still arrive by email and in the portal; turn WhatsApp back on in Settings."));
  }
  // An open prompt waits for its reason until the offer closes (settleDeclinePrompts ends it then).
  const prompt = await prisma.creatorWhatsappMessage.findFirst({
    where: { creatorId, direction: "out", kind: "decline_prompt", status: { in: PROMPT_OPEN } },
    orderBy: { createdAt: "desc" },
    select: { id: true, itemId: true },
  });
  if (!prompt?.itemId) {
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

async function onMessage(m: any) {
  const from = normaliseWhatsappNumber(typeof m?.from === "string" ? m.from : null);
  const wamid = typeof m?.id === "string" ? m.id.slice(0, 160) : null;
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
  const link = text?.trim().match(/^LINK[\s:-]*([A-Za-z0-9]{8})$/i);
  let creatorId: string | null = null;
  let linked = false;
  if (link) {
    creatorId = await consumeLinkCode(link[1], from);
    linked = !!creatorId;
  }
  if (!creatorId) {
    const c = await prisma.creator.findUnique({ where: { whatsappNumber: from }, select: { id: true, whatsappOptInAt: true, status: true } });
    // A stranger, or a number that opted out: say nothing (never message someone who did not ask).
    if (!c || !c.whatsappOptInAt || c.status === "closed") return;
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

  if (linked) return void (await reply(creatorId, from, "Connected ✅ Booking requests for your pages will come here, with Approve and Decline buttons. Send STOP at any time to turn this off."));
  if (link) return void (await reply(creatorId, from, "That code has expired or was already used. Open Settings in the creator portal and tap Connect WhatsApp again."));
  if (payload) {
    const [action, itemId] = payload.split(":");
    if (!UUID_RE.test(itemId ?? "")) return;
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
  if (!row || row.kind !== "offer") return;
  if (status === "failed") {
    const why = String(s.errors?.[0]?.title ?? s.errors?.[0]?.message ?? "not delivered").slice(0, 200);
    const res = await prisma.creatorWhatsappMessage.updateMany({ where: { id: row.id, status: { not: "failed" } }, data: { status: "failed", error: why } });
    if (res.count === 1 && row.itemId) {
      const item = await prisma.campaignBookingItem.findUnique({ where: { id: row.itemId }, select: { bookingId: true, accountName: true } });
      if (item) await logBookingEvent(item.bookingId, SYSTEM, `WhatsApp could not deliver the request for ${item.accountName} (${why}) — the creator still has the email and the portal`);
    }
    return;
  }
  // delivered never overwrites read.
  await prisma.creatorWhatsappMessage.updateMany({ where: { id: row.id, status: { in: status === "read" ? ["sent", "delivered"] : ["sent"] } }, data: { status } });
}

/**
 * One webhook delivery. The signature is checked on the raw bytes first; a delivery for another
 * phone number id is ignored. Each message is handled on its own, so one bad one cannot lose the rest.
 */
export async function handleWhatsappWebhook(raw: Buffer, signature: string | undefined) {
  if (!whatsappConfig.enabled()) throw new AppError(503, "WHATSAPP_OFF", "WhatsApp is not configured");
  if (!verifyWebhookSignature(raw, signature)) throw new AppError(400, "BAD_SIGNATURE", "Signature mismatch");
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
      if (change?.field !== "messages" || v?.metadata?.phone_number_id !== whatsappConfig.phoneNumberId()) continue;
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
  return { handled };
}
