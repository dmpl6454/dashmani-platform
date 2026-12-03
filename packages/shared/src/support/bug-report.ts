import { z } from "zod";
import { safeString, normalizedEmail } from "../utils/sanitize";

// Bug reports from digitalsukoon.com/report-bug (2026-12-03, owner ask). Not stored: each report is
// emailed to the team (BUG_REPORT_TO, default hello@digitalsukoon.com) with Reply-To = the reporter.
// The WhatsApp support button on every portal links here with ?site=&page= prefilled.

/** Where the problem happened — the domains and subdomains we run. */
export const BUG_REPORT_SITES = [
  "digitalsukoon.com (website)",
  "client.digitalsukoon.com (client portal)",
  "creators.digitalsukoon.com (creator portal)",
  "portal.digitalsukoon.com (staff portal)",
  "hr.digitalsukoon.com (HR portal)",
  "sales.digitalsukoon.com (sales portal)",
  "billing.digitalsukoon.com (billing portal)",
  "jobs.digitalsukoon.com (jobs portal)",
  "WhatsApp",
  "Something else",
] as const;

export const BUG_REPORT_SEVERITIES = ["It blocks me", "It's annoying", "Small / cosmetic"] as const;

/** Map a hostname to the matching site label (prefill from ?site=). */
export function bugSiteForHost(host: string | null | undefined): (typeof BUG_REPORT_SITES)[number] | null {
  const h = (host ?? "").toLowerCase().replace(/^www\./, "");
  return BUG_REPORT_SITES.find((s) => s.split(" ")[0] === h) ?? null;
}

export const bugReportSchema = z.object({
  site: z.enum(BUG_REPORT_SITES),
  pageUrl: safeString.pipe(z.string().max(500)).optional(),
  severity: z.enum(BUG_REPORT_SEVERITIES),
  whatHappened: safeString.pipe(z.string().min(10, "Tell us what went wrong (at least 10 characters)").max(3000)),
  steps: safeString.pipe(z.string().max(3000)).optional(),
  name: safeString.pipe(z.string().max(120)).optional(),
  email: z.string({ required_error: "Email is required" }).trim().min(1, "Email is required").pipe(normalizedEmail),
  phone: safeString.pipe(z.string().max(30)).optional(),
  /** Browser and screen, filled in by the form (helps reproduce). */
  device: safeString.pipe(z.string().max(300)).optional(),
  // Honeypot: hidden from people. A filled one is answered "ok" and dropped.
  website: z.string().max(500).optional(),
});
export type BugReportInput = z.infer<typeof bugReportSchema>;
