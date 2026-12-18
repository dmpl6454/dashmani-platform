// Types
export * from "./types/api";
export * from "./types/auth";
export * from "./types/rbac";
export * from "./types/employee";
export * from "./types/attendance";
export * from "./types/task";
export * from "./types/account";
export * from "./types/client";
export * from "./types/content";
export * from "./types/analytics";

// Constants
export * from "./constants/permissions";
export * from "./constants/roles";

// HR Types & Validators
export * from "./types/hr";
export * from "./validators/hr";

// Pipeline (HR portal v1) — spec docs/superpowers/specs/2026-09-26-pipeline-design.md
export * from "./types/pipeline";
export * from "./pipeline/constants";
export * from "./pipeline/rank";
export * from "./pipeline/mentions";
export * from "./pipeline/text";
export * from "./pipeline/sync-state";
export * from "./pipeline/store";
export * from "./pipeline/body-tokens";
export * from "./pipeline/compose";
export * as pipelineValidators from "./validators/pipeline";
export * as pipelineWork from "./pipeline/work";
export * as pipelineDocs from "./pipeline/documents";
export * from "./pipeline/file-tokens";
export * from "./pipeline/card-status";
export * from "./pipeline/dashboard";
export * from "./pipeline/activity";

// Utils
export * from "./utils/status";
export * from "./utils/sanitize";
export * from "./utils/pluralize";
export * from "./utils/date";
export * from "./utils/titleCase";
export * from "./utils/levenshtein";
export * from "./utils/social-insights";
export * from "./utils/youtube";
export * from "./utils/instagram";
export * from "./utils/facebook";
export * from "./utils/canonical-url";
export * from "./utils/snapchat";

// Submission gaps (Links Analytics) — response shapes + the pure selection / day-series /
// CSV-row logic shared by the API export and the internal portal panel.
export * from "./types/submission-gaps";
export * from "./utils/submission-gaps";

// Account Growth "All" tab — ⚠️ DELIBERATELY NOT RE-EXPORTED HERE. Import the module by
// path, "@dashmani/shared/src/growth/combine". In this barrel it rode in the shared chunk
// of every internal page that imports the barrel (+2.6 kB gz on 23 routes), and importing
// the barrel from the growth page pulled zod and every validator into it (measured
// /accounts/growth 127 → 156 kB First Load JS). scripts/ci/guards.sh enforces the path.

// Pipeline (pure, shared by the API tests and the HR portal)
export * from "./pipeline/refresh";
// Pipeline date / time labels and the bootstrap re-check decisions (2026-10-01)
export * from "./pipeline/time";

// Notification bells (P3/P4) — pure rules shared by the HR and internal bells
export * from "./pipeline/bell";

// Validators
export * as authValidators from "./validators/auth";
export * as employeeValidators from "./validators/employee";
export * as attendanceValidators from "./validators/attendance";
export * as taskValidators from "./validators/task";
export * as accountValidators from "./validators/account";
export * as clientValidators from "./validators/client";
export * as creatorValidators from "./validators/creator";
// sales.digitalsukoon.com (2026-10-26): validators + GST arithmetic (frontends import these by path).
export * from "./validators/sales";
export * from "./sales/gst";
export * from "./sales/companies";
// Smart invoicing (spec-00 §2.7): TDS rules shared by accounts, import and bank.
export * from "./sales/tds";
// smart-invoicing: accounts (PR 1)
export * from "./sales/accounts";
// smart-invoicing: reconcile (PR 5)
export * from "./sales/recon";

// smart-invoicing: bank (PR 4)
export * from "./sales/bank";
export * as contentValidators from "./validators/content";
export * as offerLetterValidators from "./validators/offer-letter";
export { generateOfferLetterSchema } from "./validators/offer-letter";
export type { GenerateOfferLetterInput } from "./validators/offer-letter";
export * as siteEnquiryValidators from "./validators/site-enquiry";
export { siteEnquirySchema, SITE_ENQUIRY_INTENTS, SITE_ENQUIRY_BUDGETS } from "./validators/site-enquiry";
export type { SiteEnquiryInput } from "./validators/site-enquiry";

// Self-serve campaign booking (client portal "Start a campaign")
export * from "./validators/campaign";
export * as linkAnalytics from "./link-analytics/parse";
export * as linkAnalyticsValidators from "./validators/link-analytics";
// Creator marketplace growth (2026-12-14): the portals import ./campaign/* and this module BY PATH;
// only the API uses the namespace.
export * as marketplaceValidators from "./validators/marketplace";

// Outreach (sales portal /outreach, 2026-12-02): the pure rules (classifier, message
// personalisation, checks) and the request validators. The sales portal imports the files under
// ./outreach BY PATH; only the API uses these namespaces.
export * as outreach from "./outreach";
export * as outreachValidators from "./validators/outreach";
