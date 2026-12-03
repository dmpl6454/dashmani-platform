import type { BugReportInput } from "@dashmani/shared/src/support/bug-report";
import { sendEmail } from "./email.service";

// Bug reports from digitalsukoon.com/report-bug (2026-12-03). Not stored: emailed to the team
// (BUG_REPORT_TO, default hello@digitalsukoon.com) with Reply-To = the reporter, like site enquiries.

const DEFAULT_TO = "hello@digitalsukoon.com";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function bugReportEmailHtml(r: BugReportInput): string {
  const rows: [string, string | undefined][] = [
    ["Where", r.site],
    ["Page", r.pageUrl],
    ["How bad", r.severity],
    ["What happened", r.whatHappened],
    ["Steps to repeat it", r.steps],
    ["Name", r.name],
    ["Email", r.email],
    ["Phone / WhatsApp", r.phone],
    ["Browser / device", r.device],
  ];
  const body = rows
    .map(([k, v]) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #eee;font-weight:600;color:#555;width:160px;vertical-align:top">${esc(k)}</td><td style="padding:8px 12px;border-bottom:1px solid #eee;white-space:pre-wrap">${v ? esc(v) : "—"}</td></tr>`)
    .join("");
  return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;margin:0;padding:24px;background:#f5f5f5"><div style="max-width:640px;margin:0 auto;background:#fff"><div style="background:#b91c1c;color:#fff;padding:20px 24px;font-size:18px;font-weight:700">Bug report · ${esc(r.severity)}</div><table style="width:100%;border-collapse:collapse;font-size:14px">${body}</table><p style="padding:16px 24px;margin:0;font-size:12px;color:#888">Reply to this email to answer ${esc(r.email)} directly.</p></div></body></html>`;
}

/** False when the email could not be sent (SMTP missing or failing). */
export async function submitBugReport(r: BugReportInput): Promise<boolean> {
  const where = r.site.split(" ")[0];
  const result = await sendEmail({
    to: process.env.BUG_REPORT_TO || DEFAULT_TO,
    subject: `[Bug] ${r.severity === "It blocks me" ? "BLOCKING · " : ""}${where}: ${r.whatHappened.slice(0, 70)}`,
    html: bugReportEmailHtml(r),
    replyTo: r.email,
    fromName: "Digital Sukoon Bug Report",
  });
  return result !== null;
}
