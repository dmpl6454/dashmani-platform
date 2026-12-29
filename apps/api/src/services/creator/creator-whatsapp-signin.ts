import crypto from "crypto";
import { prisma } from "@dashmani/db";
import { AppError } from "../../middleware/error-handler";
import { normaliseWhatsappNumber, whatsappConfig, whatsappHint } from "./creator-whatsapp-config";

// "Continue with WhatsApp" on the creator portal's sign-in and sign-up pages (owner, 2026-11-30).
//
// How it works: the browser asks for a sign-in (start), opens WhatsApp with "LOGIN <code>"
// already typed to our business number, and polls (status). The creator sends the message; the
// webhook (creator-whatsapp.service onMessage) hands it here. The message proves the number is
// theirs — exactly as "LINK <code>" does in Settings — so no template and no OTP is needed.
//
// ⚠️ RULES:
//  • The browser that started the sign-in is the only one that can finish it: it holds the poll
//    token (32 random bytes, only its hash is kept). The 8-character code alone gets nobody a
//    session.
//  • A number that already belongs to an account must CONFIRM on WhatsApp (Yes / No buttons)
//    before a session is issued. Someone talked into sending a code from their phone sees
//    "Someone is signing in to your account" and can say No.
//  • A number with no account gets no session until the profile step creates one
//    (creatorWhatsappSignup in creator-auth.service). It can never attach itself to an existing
//    account: an email that is already taken is a 409.
//  • Pending sign-ins live in memory (the API is one process). A restart ends them; the creator
//    taps the button again. Bounded: at most MAX_PENDING, 10 minutes each.

const TTL_MS = 10 * 60_000;
const MAX_PENDING = 2000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
export const LOGIN_PREFIX = "LOGIN";

type State = "waiting" | "confirming" | "verified" | "denied";

interface Pending {
  id: string;
  code: string;
  pollHash: string;
  expiresAt: number;
  state: State;
  number: string | null;
  /** The account the number belonged to when it was verified (null = a new number). */
  creatorId: string | null;
  seen: Set<string>;
}

const byPoll = new Map<string, Pending>();
const byCode = new Map<string, Pending>();
const byId = new Map<string, Pending>();
/** Inbound message ids already answered for a code we did not recognise (redelivery guard). */
const strayIds = new Set<string>();

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function drop(p: Pending) {
  byPoll.delete(p.pollHash);
  byCode.delete(p.code);
  byId.delete(p.id);
}

function sweep(now = Date.now()) {
  for (const p of byPoll.values()) if (p.expiresAt <= now) drop(p);
}

/** Test hook: forget every pending sign-in. */
export function resetWhatsappSignIns() {
  byPoll.clear();
  byCode.clear();
  byId.clear();
  strayIds.clear();
}

export function whatsappSignInAvailable(): boolean {
  return whatsappConfig.enabled() && !!whatsappConfig.displayNumber();
}

export function startWhatsappSignIn() {
  if (!whatsappSignInAvailable()) throw new AppError(503, "WHATSAPP_OFF", "Signing in with WhatsApp isn't available right now. Use your email or Google.");
  sweep();
  if (byPoll.size >= MAX_PENDING) throw new AppError(503, "BUSY", "Too many sign-ins right now. Please try again in a minute.");
  let code = "";
  do {
    code = Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  } while (byCode.has(code));
  const pollToken = crypto.randomBytes(32).toString("base64url");
  const p: Pending = {
    id: crypto.randomBytes(12).toString("base64url"),
    code,
    pollHash: sha256(pollToken),
    expiresAt: Date.now() + TTL_MS,
    state: "waiting",
    number: null,
    creatorId: null,
    seen: new Set(),
  };
  byPoll.set(p.pollHash, p);
  byCode.set(code, p);
  byId.set(p.id, p);
  const text = `${LOGIN_PREFIX} ${code}`;
  const display = whatsappConfig.displayNumber();
  return {
    pollToken,
    code,
    text,
    number: display.length === 12 && display.startsWith("91") ? `+91 ${display.slice(2, 7)} ${display.slice(7)}` : `+${display}`,
    url: `https://wa.me/${display}?text=${encodeURIComponent(text)}`,
    expiresAt: new Date(p.expiresAt).toISOString(),
  };
}

function find(pollToken: string): Pending {
  const p = byPoll.get(sha256(pollToken));
  if (!p || p.expiresAt <= Date.now()) {
    if (p) drop(p);
    throw new AppError(410, "WA_SIGNIN_EXPIRED", "This WhatsApp sign-in has expired. Tap Continue with WhatsApp to start again.");
  }
  return p;
}

export type WhatsappSignInStatus =
  | { status: "waiting" }
  | { status: "confirm_on_phone"; numberHint: string | null }
  | { status: "ready"; creatorId: string; number: string }
  | { status: "needs_profile"; number: string; numberHint: string | null };

/** What the polling browser sees. "ready" and a denial end the sign-in. */
export function readWhatsappSignIn(pollToken: string): WhatsappSignInStatus {
  const p = find(pollToken);
  if (p.state === "waiting") return { status: "waiting" };
  if (p.state === "confirming") return { status: "confirm_on_phone", numberHint: whatsappHint(p.number) };
  if (p.state === "denied") {
    drop(p);
    throw new AppError(403, "WA_SIGNIN_DENIED", "The sign-in was turned down on WhatsApp. Nobody was signed in.");
  }
  if (p.creatorId) {
    drop(p);
    return { status: "ready", creatorId: p.creatorId, number: p.number! };
  }
  return { status: "needs_profile", number: p.number!, numberHint: whatsappHint(p.number) };
}

/** The profile step created the account: the sign-in is used up. */
export function finishWhatsappSignIn(pollToken: string) {
  const p = byPoll.get(sha256(pollToken));
  if (p) drop(p);
}

// ── Webhook side ─────────────────────────────────────────────────────────────────────────────

type Send = (to: string, payload: Record<string, unknown>) => Promise<unknown>;

const textMsg = (body: string) => ({ type: "text", text: { preview_url: false, body } });

const LOGIN_RE = new RegExp(`\\b${LOGIN_PREFIX}[\\s:-]*([A-Za-z0-9]{8})\\b`, "i");
/** A token that could be one of our codes (no 0/O, 1/I/L): "password", "required", "problems" are not. */
const CODE_SHAPE = new RegExp(`^[${CODE_ALPHABET}]{8}$`);
/** A message that is nothing but "LOGIN <code>" (a full stop or "!" after it at most). */
const LOGIN_ONLY_RE = new RegExp(`^${LOGIN_PREFIX}[\\s:-]*[A-Za-z0-9]{8}[\\s.!]*$`, "i");

/**
 * A "LOGIN <code>" text or a Yes / No tap on our confirmation. Returns true when the message was
 * a sign-in message (handled here, whatever the outcome), false to let the booking flow have it.
 * Never throws for a failed send: the browser still learns the outcome by polling.
 */
export async function handleSignInMessage(
  m: { from: string; wamid: string; text: string | null; payload: string | null },
  send: Send,
): Promise<boolean> {
  const from = normaliseWhatsappNumber(m.from);
  if (!from) return false;
  const safeSend = async (payload: Record<string, unknown>) => {
    try {
      await send(from, payload);
    } catch (e) {
      console.warn(`[creator-whatsapp-signin] reply failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Yes / No on the confirmation for an existing account.
  const tap = m.payload?.match(/^login_(yes|no):([A-Za-z0-9_-]{8,40})$/);
  if (tap) {
    const p = byId.get(tap[2]);
    // Only the number that started the confirmation can answer it.
    if (!p || p.expiresAt <= Date.now() || p.number !== from || p.state !== "confirming") {
      if (!strayIds.has(m.wamid)) {
        remember(m.wamid);
        await safeSend(textMsg("That sign-in has already finished or expired. Nothing was changed."));
      }
      return true;
    }
    if (p.seen.has(m.wamid)) return true;
    p.seen.add(m.wamid);
    if (tap[1] === "yes") {
      p.state = "verified";
      await safeSend(textMsg("Signed in ✅ Go back to the browser — it opens your creator account in a moment."));
    } else {
      p.state = "denied";
      await safeSend(textMsg("OK — nobody was signed in. If you didn't ask to sign in, you can ignore this; your account is unchanged."));
    }
    return true;
  }

  const hit = m.text?.match(LOGIN_RE);
  if (!hit) return false;
  const code = hit[1].toUpperCase();
  const p = byCode.get(code);
  if (!p || p.expiresAt <= Date.now()) {
    // No such sign-in: only a message that is just "LOGIN <code>" is answered as a dead code.
    // "Login" with other words around it ("too many login attempts", a decline reason) is not a
    // sign-in and goes on to the booking flow: words like ATTEMPTS or REQUESTS have the shape of a
    // code, so the shape alone used to swallow such reasons.
    if (!CODE_SHAPE.test(code) || !LOGIN_ONLY_RE.test((m.text ?? "").trim())) return false;
    if (!strayIds.has(m.wamid)) {
      remember(m.wamid);
      await safeSend(textMsg("That sign-in code has expired or was already used. Go back to creators.digitalsukoon.com and tap Continue with WhatsApp again."));
    }
    return true;
  }
  if (p.seen.has(m.wamid)) return true; // a redelivered webhook
  p.seen.add(m.wamid);
  if (p.state !== "waiting") {
    await safeSend(textMsg("We already have this code. Go back to the browser to continue."));
    return true;
  }

  const owner = await prisma.creator.findUnique({ where: { whatsappNumber: from }, select: { id: true, name: true, status: true } });
  p.number = from;
  if (owner && owner.status === "closed") {
    // A closed account keeps nothing; this should not happen (closing clears the number).
    p.state = "denied";
    await safeSend(textMsg("The creator account for this number is closed. Email creators@digitalsukoon.com to reopen it."));
    return true;
  }
  if (owner) {
    p.creatorId = owner.id;
    p.state = "confirming";
    await safeSend({
      type: "interactive",
      interactive: {
        type: "button",
        body: {
          text:
            `Someone is signing in to your Digital Sukoon Creators account (${owner.name.slice(0, 60)}) on a browser. ` +
            "Tap Yes only if that is you, right now. Never send a sign-in code someone else gave you.",
        },
        action: {
          buttons: [
            { type: "reply", reply: { id: `login_yes:${p.id}`, title: "Yes, sign me in" } },
            { type: "reply", reply: { id: `login_no:${p.id}`, title: "No, it wasn't me" } },
          ],
        },
      },
    });
    return true;
  }
  p.state = "verified";
  await safeSend(textMsg("Number confirmed ✅ Go back to the browser to finish creating your creator account."));
  return true;
}

function remember(wamid: string) {
  if (strayIds.size >= 1000) strayIds.clear();
  strayIds.add(wamid);
}
