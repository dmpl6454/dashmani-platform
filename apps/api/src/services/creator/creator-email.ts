import { sendEmail, notifyAdminByEmail } from "../email.service";
import { creatorConfig } from "./creator-config";

// Creator-facing emails. ⚠️ Everything interpolated is escaped: names come from Meta / Google /
// the creator, and notifyAdminByEmail's own template does NOT escape (adminAlert escapes first).

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function button(href: string, label: string) {
  return `<a href="${esc(href)}" style="display:inline-block;background:#403cfa;color:#fff;text-decoration:none;padding:11px 20px;font-weight:700">${esc(label)}</a>`;
}

export function shell(title: string, body: string) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#f4f4f6;font-family:'Segoe UI',Arial,sans-serif;color:#111">
<div style="max-width:620px;margin:0 auto;background:#fff">
<div style="background:#000;color:#fff;padding:20px 28px"><div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;opacity:.7">Digital Sukoon Creators</div><h1 style="margin:6px 0 0;font-size:19px;font-weight:700">${esc(title)}</h1></div>
<div style="padding:24px 28px;font-size:14px;line-height:1.6">${body}</div>
<div style="padding:16px 28px;font-size:12px;color:#777;border-top:1px solid #eee">You are receiving this because you have a creator account at ${esc(creatorConfig.appUrl().replace(/^https?:\/\//, ""))}. Questions? Just reply.</div>
</div></body></html>`;
}

/** Send one creator email (no-op without SMTP, like every other mail in the app). */
export function sendCreatorEmail(to: string, subject: string, title: string, bodyHtml: string, opts: { replyTo?: string } = {}) {
  return sendEmail({ to, subject, html: shell(title, bodyHtml), fromName: "Digital Sukoon Creators", ...(opts.replyTo ? { replyTo: opts.replyTo } : {}) });
}

/** Where creators write to us (shown on the offer page and used as reply-to on offer emails). */
export const CREATOR_SUPPORT_EMAIL = "creators@digitalsukoon.com";

/** Staff alert with every value escaped first. `path` is an internal-portal path. */
export function adminAlert(subject: string, details: Array<{ label: string; value: string }>, path?: string) {
  return notifyAdminByEmail(
    subject,
    details.map((d) => ({ label: esc(d.label), value: esc(d.value) })),
    path,
  );
}

export const creatorLink = (path: string) => `${creatorConfig.appUrl()}${path.startsWith("/") ? path : `/${path}`}`;

// ── Creator marketplace payouts (F2, 2026-12-14) ──────────────────────────────────────────────
// Payment notices, and the security notice sent whenever payout or tax details change. Every value
// is escaped; amounts are integer paise; nothing here ever receives a full account number, UPI id,
// GSTIN or PAN — only the masked hints.

/** What a creator sees for a voided payment record (staff's own reason is never shown). */
export const PAYOUT_VOIDED_SENTENCE = "This payment record was cancelled. The posts are waiting for payment again.";

/** "₹1,23,456" / "₹1,23,456.50": Indian grouping, paise only when present. No locale APIs. */
export function inrText(paise: number): string {
  const neg = paise < 0;
  const abs = Math.abs(Math.round(paise));
  const whole = String(Math.floor(abs / 100));
  const frac = abs % 100;
  const last3 = whole.slice(-3);
  let rest = whole.slice(0, -3);
  const groups: string[] = [];
  while (rest.length > 2) {
    groups.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) groups.unshift(rest);
  const grouped = groups.length ? `${groups.join(",")},${last3}` : last3;
  return `${neg ? "-" : ""}₹${grouped}${frac ? `.${String(frac).padStart(2, "0")}` : ""}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1 Dec 2026" for a YYYY-MM-DD day. */
export function dayText(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]} ${y}`;
}

/** "14 Dec 2026, 3:05 pm" in IST. */
function istMomentText(at: Date): string {
  const ist = new Date(at.getTime() + 5.5 * 3600_000);
  const h = ist.getUTCHours();
  const m = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}, ${h % 12 || 12}:${m} ${h < 12 ? "am" : "pm"}`;
}

const istDayKey = (at: Date) => new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

// The security notices go out from the shared Gmail sender that also sends every password reset,
// so they are capped per IST day. Over the cap the change is still saved (the payout desk asks
// staff to confirm any details changed in the last 7 days anyway), no email goes, and the admin
// inbox hears about it once. In memory: the API is one process.
const noticeDay = { day: "", sent: 0, alerted: false };

function noticeDailyCap(): number {
  const raw = process.env.CREATOR_NOTICE_DAILY_CAP;
  const n = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 200;
}

export function __resetCreatorNoticeCapForTesting(): void {
  noticeDay.day = "";
  noticeDay.sent = 0;
  noticeDay.alerted = false;
}

export interface DetailsChangeNotice {
  creator: { id: string; email: string; name: string; status: string };
  /** payout = where we pay them (UPI / bank); tax = GSTIN or PAN. */
  what: "payout" | "tax";
  action: "set" | "changed" | "removed";
  /** Masked hints only, e.g. "UPI ri••••@okhdfc", "PAN ••••34F". */
  oldHint: string | null;
  newHint: string | null;
  at: Date;
}

/**
 * Tell the creator their payout or tax details changed (old hint → new hint, when), so a stranger
 * in their account can't quietly redirect a payment. A suspended creator's change also alerts the
 * admin inbox. Never throws, never blocks the change.
 */
export async function sendDetailsChangedNotice(n: DetailsChangeNotice): Promise<{ sent: boolean; capped: boolean }> {
  try {
    const thing = n.what === "payout" ? "payout details" : "tax details";
    if (n.creator.status === "suspended") {
      void adminAlert(
        `A suspended creator changed their ${thing}`,
        [
          { label: "Creator", value: `${n.creator.name} (${n.creator.email})` },
          { label: "Change", value: `${n.oldHint ?? "nothing on file"} → ${n.newHint ?? "removed"}` },
          { label: "When (IST)", value: istMomentText(n.at) },
        ],
        `/creators/${n.creator.id}`,
      ).catch(() => undefined);
    }
    const today = istDayKey(new Date());
    if (noticeDay.day !== today) {
      noticeDay.day = today;
      noticeDay.sent = 0;
      noticeDay.alerted = false;
    }
    if (noticeDay.sent >= noticeDailyCap()) {
      if (!noticeDay.alerted) {
        noticeDay.alerted = true;
        void adminAlert("Creator security notices reached today's limit", [
          { label: "What", value: "Changes to creators' payout or tax details are still saved, but no notice email goes out until tomorrow (IST)." },
          { label: "Limit", value: String(noticeDailyCap()) },
        ]).catch(() => undefined);
      }
      return { sent: false, capped: true };
    }
    noticeDay.sent++;
    const where = n.what === "payout" ? "The bank account or UPI id we pay you to" : "The tax details (GSTIN or PAN)";
    const verb = n.action === "set" ? "were added to" : n.action === "removed" ? "were removed from" : "were changed on";
    const subject = n.action === "set"
      ? `${n.what === "payout" ? "Payout" : "Tax"} details added to your account`
      : n.action === "removed"
        ? `Your ${thing} were removed`
        : `Your ${thing} were changed`;
    const row = (label: string, value: string) =>
      `<tr><td style="padding:4px 14px 4px 0;color:#555">${esc(label)}</td><td style="padding:4px 0"><b>${esc(value)}</b></td></tr>`;
    const body =
      `<p style="margin:0 0 12px">Hi ${esc(n.creator.name)},</p>` +
      `<p style="margin:0 0 12px">${esc(where)} ${verb} your creator account on <b>${esc(istMomentText(n.at))}</b> (IST).</p>` +
      `<table style="border-collapse:collapse;margin:0 0 14px">${row("Before", n.oldHint ?? "Nothing on file")}${row("Now", n.newHint ?? "Removed")}</table>` +
      `<p style="margin:0 0 12px">If you made this change, there's nothing to do.</p>` +
      `<p style="margin:0 0 12px"><b>If you didn't</b>, reply to this email straight away and change your password. Before we pay after details change, our team checks them with you.</p>` +
      `<p style="margin:18px 0">${button(creatorLink("/settings"), "Open settings")}</p>`;
    const result = await sendCreatorEmail(n.creator.email, subject, subject, body, { replyTo: CREATOR_SUPPORT_EMAIL });
    return { sent: !!result, capped: false };
  } catch (e) {
    console.warn(`[creator-payouts] details notice failed for ${n.creator.id}: ${e instanceof Error ? e.message : String(e)}`);
    return { sent: false, capped: false };
  }
}

export interface PayoutNoticeLine {
  page: string;
  formatLabel: string;
  brand: string;
  /** What this record paid for the post (0 = not paid). */
  amountPaise: number;
  /** The post's full payout. */
  fullPaise: number;
  /** Why it was paid less, or not at all. */
  reason: string | null;
}

export interface PayoutRecordedNotice {
  to: string;
  name: string;
  /** A closed account can't sign in: no "Open Earnings" button. */
  closed: boolean;
  code: string;
  /** YYYY-MM-DD, the day the money left our account. */
  paidOn: string;
  /** "bank transfer" / "UPI"; null = no "by …" in the sentence (mode other). */
  modeText: string | null;
  reference: string | null;
  /** Frozen at record time, e.g. "UPI ri••••@okhdfc". */
  paidToHint: string | null;
  grossPaise: number;
  gstPaise: number;
  tdsPaise: number;
  netPaise: number;
  lines: PayoutNoticeLine[];
}

/** The creator's payment notice (or, when every post on the record is withheld, the "won't be paid" notice). */
export function sendPayoutRecordedEmail(p: PayoutRecordedNotice) {
  const withheldOnly = p.grossPaise === 0;
  const lineHtml = p.lines
    .map((l) => {
      const amount = l.amountPaise === 0 ? "Not paid" : l.amountPaise < l.fullPaise ? `${inrText(l.amountPaise)} of ${inrText(l.fullPaise)}` : inrText(l.amountPaise);
      const why = l.reason ? `<div style="font-size:12px;color:#666">${esc(l.reason)}</div>` : "";
      return `<tr><td style="padding:6px 14px 6px 0;border-bottom:1px solid #eee">${esc(l.page)} · ${esc(l.formatLabel)} · ${esc(l.brand)}${why}</td><td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">${esc(amount)}</td></tr>`;
    })
    .join("");
  const total = (label: string, paise: number, strong = false) =>
    `<tr><td style="padding:4px 14px 4px 0;color:#555">${esc(label)}</td><td style="padding:4px 0;text-align:right">${strong ? "<b>" : ""}${esc(inrText(paise))}${strong ? "</b>" : ""}</td></tr>`;
  const openButton = p.closed ? "" : `<p style="margin:18px 0">${button(creatorLink("/earnings"), "Open Earnings")}</p>`;
  if (withheldOnly) {
    const subject = p.lines.length === 1 ? "A post won't be paid" : `${p.lines.length} posts won't be paid`;
    const body =
      `<p style="margin:0 0 12px">Hi ${esc(p.name)},</p>` +
      `<p style="margin:0 0 12px">Our team reviewed ${p.lines.length === 1 ? "this post" : "these posts"} and won't pay for ${p.lines.length === 1 ? "it" : "them"}:</p>` +
      `<table style="border-collapse:collapse;width:100%;margin:0 0 14px">${lineHtml}</table>` +
      `<p style="margin:0 0 12px">Record <b>${esc(p.code)}</b>. If you think this is a mistake, reply to this email.</p>` +
      openButton;
    return sendCreatorEmail(p.to, subject, "Not paid", body, { replyTo: CREATOR_SUPPORT_EMAIL });
  }
  const to = p.paidToHint ? ` to <b>${esc(p.paidToHint)}</b>` : "";
  const how = p.modeText ? ` by ${esc(p.modeText)}` : "";
  const ref = p.reference ? ` (reference ${esc(p.reference)})` : "";
  const body =
    `<p style="margin:0 0 12px">Hi ${esc(p.name)},</p>` +
    `<p style="margin:0 0 12px">We sent you <b>${esc(inrText(p.netPaise))}</b> on <b>${esc(dayText(p.paidOn))}</b>${to}${how}${ref}.</p>` +
    `<table style="border-collapse:collapse;width:100%;margin:0 0 14px">${lineHtml}</table>` +
    `<table style="border-collapse:collapse;margin:0 0 14px">` +
    total("Earned", p.grossPaise) +
    (p.gstPaise > 0 ? total("GST added", p.gstPaise) : "") +
    (p.tdsPaise > 0 ? total("TDS deducted (it shows in your Form 26AS)", -p.tdsPaise) : "") +
    total("Sent to you", p.netPaise, true) +
    `</table>` +
    `<p style="margin:0 0 12px">Payment record <b>${esc(p.code)}</b>. It may take a day or two to show in your account.</p>` +
    openButton +
    `<p style="margin:12px 0 0">Questions? Reply to this email.</p>`;
  return sendCreatorEmail(p.to, `We've sent you ${inrText(p.netPaise)} (${p.code})`, "Payment sent", body, { replyTo: CREATOR_SUPPORT_EMAIL });
}

/** A payment record we emailed about was cancelled: the fixed sentence, never staff's reason. */
export function sendPayoutCancelledEmail(p: { to: string; name: string; closed: boolean; code: string; paidOn: string }) {
  const body =
    `<p style="margin:0 0 12px">Hi ${esc(p.name)},</p>` +
    `<p style="margin:0 0 12px">${esc(PAYOUT_VOIDED_SENTENCE)}</p>` +
    `<p style="margin:0 0 12px">The record was <b>${esc(p.code)}</b>, dated ${esc(dayText(p.paidOn))} — please ignore our earlier email about it. If money for these posts already reached you, reply to this email and we'll sort it out.</p>` +
    (p.closed ? "" : `<p style="margin:18px 0">${button(creatorLink("/earnings"), "Open Earnings")}</p>`);
  return sendCreatorEmail(p.to, `A payment record was cancelled (${p.code})`, "Payment record cancelled", body, { replyTo: CREATOR_SUPPORT_EMAIL });
}
