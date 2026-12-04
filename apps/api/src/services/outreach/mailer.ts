// Outreach — the SMTP transport for approved emails.
//
// ⚠️ A DEDICATED mailbox (OUTREACH_SMTP_*). It never falls back to SMTP_USER: hr@digitalsukoon.com
// sends every portal's password resets, and cold email is exactly what gets a mailbox rate-limited
// or blocked. Without OUTREACH_SMTP_USER / _PASS nothing is ever sent.
//
// One message at a time on a plain (non-pooled) transport — the worker sends at most one email a
// tick — with 10–20 s connection / greeting / socket timeouts and a hard 30 s ceiling.
//
// classifySendFailure() answers the one question that matters for cold email: COULD IT HAVE GONE
// OUT? A failure before the message was handed over is retried; one the server refused is final
// for that address; anything in between is "ambiguous" and is never retried automatically — a
// person checks the Sent folder first. A cold email delivered twice is worse than one not sent.
//
// Injectable for tests (setOutreachMailer). Under NODE_ENV=test with nothing injected it REFUSES
// to send: vitest loads the repo's .env, which may hold real credentials.
import nodemailer from "nodemailer";
import { ipv4SmtpHost } from "../../utils/smtp-host";
import { MailPermanentError, MailTransportError, classifySendError } from "../pipeline/email-mailer";
import { outreachConfig } from "./config";

export interface OutreachMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
}
export interface OutreachMailer {
  sendMail(mail: OutreachMail): Promise<unknown>;
}

export type SendFailure =
  /** Nothing was handed over: the connection, the login or the sender account is unusable. Retry later. */
  | { kind: "transport"; outage: "transport" | "auth" | "account" | "limit"; message: string }
  /** The server refused this address for good. */
  | { kind: "recipient"; message: string }
  /** The server refused this message (a reply code). Not delivered; may be retried a few times.
   *  `policy` = a 5.7.x / 4.7.x status (content or policy): several in a row mean the mailbox itself is refused. */
  | { kind: "message"; message: string; permanent: boolean; policy?: boolean }
  /** It may have been delivered. Never retried automatically. */
  | { kind: "ambiguous"; message: string };

export const SEND_TIMEOUT_MS = 30_000;
/** Underlying socket errors that can only happen before a connection exists. */
const PRE_CONNECT = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|getaddrinfo|connect E/i;
/** An enhanced status about policy or content (5.7.x refused, 4.7.x deferred). */
const POLICY_STATUS = /\b[45]\.7\.\d{1,3}\b/;
/** Gmail's "Daily user sending limit exceeded": an outage of the mailbox, whatever the phase. */
const DAILY_LIMIT_STATUS = /\b5\.4\.5\b/;

export function classifySendFailure(err: unknown): SendFailure {
  const e = err as { code?: unknown; responseCode?: unknown; command?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const message = (typeof e?.message === "string" ? e.message : String(err)).slice(0, 400);
  const responseCode = typeof e?.responseCode === "number" ? e.responseCode : undefined;
  if (code === "EOUTREACHTIMEOUT") return { kind: "ambiguous", message };
  if (code === "ETESTMAILER" || code === "EDNS" || code === "EAUTH" || code === "ETLS") {
    return { kind: "transport", outage: code === "EAUTH" ? "auth" : "transport", message };
  }
  if (code === "ETIMEDOUT") {
    // nodemailer's two connect-phase timeouts; its bare "Timeout" is an idle socket, possibly mid-message.
    return /connection timeout|greeting never received/i.test(message) ? { kind: "transport", outage: "transport", message } : { kind: "ambiguous", message };
  }
  if (code === "ESOCKET" || code === "ECONNECTION") {
    return PRE_CONNECT.test(message) ? { kind: "transport", outage: "transport", message } : { kind: "ambiguous", message };
  }
  // ⚠️ A reply to THIS message or THIS recipient (RCPT TO / DATA) is about the message, even with a
  // 5.7.x / 4.7.x policy status. Gmail's content block "552-5.7.0" is the common one. The pipeline's
  // classifier reads any 5.7.x as "the account is refused", whatever the phase. For Outreach that
  // sent the same email back to the head of the queue after every pause, so nothing else ever went
  // out (review, 2026-12-02). 421 (the server is closing) and 5.4.5 (the daily limit) stay outages,
  // and a refusal at MAIL FROM or AUTH is still about the mailbox. The worker pauses after several
  // policy refusals in a row, which is what an account-wide block looks like.
  const command = typeof e?.command === "string" ? e.command : "";
  const reply = `${typeof (e as { response?: unknown })?.response === "string" ? (e as { response: string }).response : ""} ${message}`;
  if (responseCode !== undefined && responseCode !== 421 && (command === "DATA" || command === "RCPT TO") && !DAILY_LIMIT_STATUS.test(reply)) {
    const policy = POLICY_STATUS.test(reply);
    if (command === "RCPT TO" && responseCode >= 500 && !policy) return { kind: "recipient", message };
    return { kind: "message", message, permanent: responseCode >= 500, policy };
  }
  const known = classifySendError(err);
  if (known instanceof MailPermanentError) return { kind: "recipient", message };
  if (known instanceof MailTransportError) return { kind: "transport", outage: known.outage, message };
  // A reply code means the server answered and did NOT accept the message.
  if (responseCode !== undefined) return { kind: "message", message, permanent: responseCode >= 500 };
  return { kind: "ambiguous", message };
}

let injected: OutreachMailer | null = null;
let transport: nodemailer.Transporter | null = null;

/** Tests only: route every send to `m` (null restores the real transport). */
export function setOutreachMailer(m: OutreachMailer | null): void {
  injected = m;
}

async function realTransport(): Promise<nodemailer.Transporter> {
  if (transport) return transport;
  const s = outreachConfig.smtp();
  // ⚠️ Never a bare hostname: Gmail refuses this box's logins over IPv6 (utils/smtp-host.ts).
  transport = nodemailer.createTransport({
    ...(await ipv4SmtpHost(s.host)),
    port: s.port,
    secure: s.secure,
    auth: { user: s.user, pass: s.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transport;
}

/** Send one email. Resolves with the server's message id; rejects with the original error (see classifySendFailure). */
export async function sendOutreachMail(mail: OutreachMail): Promise<{ messageId: string | null }> {
  let mailer: OutreachMailer;
  if (injected) mailer = injected;
  else if (process.env.NODE_ENV === "test") throw Object.assign(new Error("no mailer injected under NODE_ENV=test (refusing real SMTP)"), { code: "ETESTMAILER" });
  else {
    const t = await realTransport();
    mailer = { sendMail: (m) => t.sendMail(m) };
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const ceiling = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`send timed out after ${SEND_TIMEOUT_MS} ms`), { code: "EOUTREACHTIMEOUT" })), SEND_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const info = (await Promise.race([mailer.sendMail(mail), ceiling])) as { messageId?: unknown } | undefined;
    return { messageId: typeof info?.messageId === "string" ? info.messageId.slice(0, 300) : null };
  } catch (err) {
    if ((err as { code?: string })?.code === "EOUTREACHTIMEOUT" && !injected) {
      // Close the connection so the abandoned message cannot be delivered late.
      try {
        transport?.close();
      } catch {
        /* a broken transport is discarded either way */
      }
      transport = null;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The text every email carries: the approved body, then the line on how to stop and the postal address. */
export function emailText(body: string, s: { footer: string; postalAddress: string }): string {
  const tail = [s.footer.trim(), s.postalAddress.trim()].filter(Boolean).join("\n");
  return tail ? `${body.trim()}\n\n--\n${tail}` : body.trim();
}

/** The email as sent: the approved text, then the footer and the postal address. Plain text first. */
export function buildOutreachMail(m: { to: string; subject: string; body: string }, s: { senderName: string; footer: string; postalAddress: string; replyTo: string | null }): OutreachMail {
  const from = outreachConfig.fromAddress() ?? "";
  const tail = [s.footer.trim(), s.postalAddress.trim()].filter(Boolean).join("\n");
  const text = emailText(m.body, s);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111">${esc(m.body.trim()).replace(/\n/g, "<br>")}${
    tail ? `<br><br><span style="color:#666;font-size:12px">${esc(tail).replace(/\n/g, "<br>")}</span>` : ""
  }</div>`;
  const replyTo = s.replyTo || from;
  return {
    // A display name is plain text in a quoted string: drop anything that could break out of it.
    from: `"${s.senderName.replace(/["\\\r\n]/g, "").trim() || "Digital Sukoon"}" <${from}>`,
    to: m.to,
    subject: m.subject.replace(/[\r\n]+/g, " ").trim(),
    text,
    html,
    replyTo,
    headers: { "List-Unsubscribe": `<mailto:${replyTo}?subject=unsubscribe>` },
  };
}
