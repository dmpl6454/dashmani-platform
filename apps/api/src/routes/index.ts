import { Router } from "express";
import healthRoutes from "./health.routes";
import webVitalsRoutes from "./web-vitals.routes";
import authRoutes from "./auth.routes";
import roleRoutes from "./role.routes";
import employeeRoutes from "./employee.routes";
import teamRoutes from "./team.routes";
import attendanceRoutes from "./attendance.routes";
import taskRoutes from "./task.routes";
import accountRoutes from "./account.routes";
import clientRoutes from "./client.routes";
import projectRoutes from "./project.routes";
import contentRoutes from "./content.routes";
import analyticsRoutes from "./analytics.routes";
import hrAuthRoutes from "./hr-auth.routes";
import hrRoutes from "./hr.routes";
import adminReportsRoutes from "./admin-reports.routes";
import notificationRoutes from "./notification.routes";
import adminFeaturesRoutes from "./admin-features.routes";
import hrFeaturesRoutes from "./hr-features.routes";
import publicJobsRoutes from "./public-jobs.routes";
import publicStatsRoutes from "./public-stats.routes";
import publicEnquiryRoutes from "./public-enquiry.routes";
import publicBugReportRoutes from "./public-bug-report.routes";
import metaOauthRoutes from "./meta-oauth.routes";
import metaRoutes from "./meta.routes";
import youtubeOauthRoutes from "./youtube-oauth.routes";
import postingWatchRoutes from "./posting-watch.routes";
import channelRoutes from "./channel.routes";
import overviewRoutes from "./overview.routes";
import pipelineRoutes from "./pipeline.routes";
import campaignClientRoutes from "./campaign-client.routes";
import campaignAdminRoutes from "./campaign-admin.routes";
import salesRoutes from "./sales.routes";
import salesAccountsRoutes from "./sales-accounts.routes";
import salesTallyRoutes from "./sales-tally.routes";
import salesImportRoutes from "./sales-import.routes";
import salesBankRoutes from "./sales-bank.routes";
import salesReconcileRoutes from "./sales-reconcile.routes";
import salesLinksRoutes from "./sales-links.routes";
import salesVendorsRoutes from "./sales-vendors.routes";
import salesOutreachRoutes from "./sales-outreach.routes";
import creatorAuthRoutes from "./creator-auth.routes";
import creatorRoutes from "./creator.routes";
import creatorMetaRoutes from "./creator-meta.routes";
import creatorAdminRoutes from "./creator-admin.routes";
import campaignLinksRoutes from "./campaign-links.routes";
import campaignTrackingRoutes from "./campaign-tracking.routes";
import campaignPlanRoutes from "./campaign-plan.routes";
import marketplaceStatsRoutes from "./marketplace-stats.routes";
import creatorPayoutsRoutes from "./creator-payouts.routes";
import metaPlatformRoutes from "./meta-platform.routes";

const router = Router();

// Tracked campaign links (/go/:code): public, unauthenticated, first so nothing else can capture it.
router.use(campaignLinksRoutes);
router.use(healthRoutes);
router.use(webVitalsRoutes);
router.use(authRoutes);
router.use(roleRoutes);
router.use(employeeRoutes);
router.use(teamRoutes);
router.use(attendanceRoutes);
router.use(taskRoutes);
router.use(accountRoutes);
router.use(clientRoutes);
// Self-serve campaign booking: client portal + the signed /campaign-media links.
router.use(campaignClientRoutes);
// The client's landing link + coupon codes, and the budget planner (/client/campaigns/:id/…).
router.use(campaignTrackingRoutes);
router.use(campaignPlanRoutes);
router.use(projectRoutes);
router.use(contentRoutes);
router.use(analyticsRoutes);
router.use(hrAuthRoutes);
router.use(hrRoutes);
// Pipeline (spec §3.1): directly after hrRoutes. Owns only /pipeline/*; its error
// middleware is scoped to /pipeline so it never sees another router's errors.
router.use(pipelineRoutes);
// Meta OAuth mounts BEFORE the admin routers: /admin/meta/oauth/start must not
// be captured by any parameterised /admin/:x route declared later.
router.use(metaOauthRoutes);
router.use(metaRoutes);
// YouTube channel connect for campaign auto-upload (/admin/youtube/*, /youtube/oauth/callback).
router.use(youtubeOauthRoutes);
// Posting watch (/admin/meta/posting-watch*): beside the Meta routes, for the same reason.
router.use(postingWatchRoutes);
// Same placement rationale as metaRoutes: /admin/channels must not be captured by a
// parameterised /admin/:x route declared later.
router.use(channelRoutes);
router.use(overviewRoutes);
// Campaign review queue + rate cards (/admin/campaigns*, /admin/campaign-rate-cards).
router.use(campaignAdminRoutes);
// Sales portal (sales.digitalsukoon.com): /sales/* — staff only, gated on the `sales` permission.
router.use(salesRoutes);
// Smart invoicing feature routers (spec-00 §2.1), in PR order. Each owns its own /sales/<feature>/
// paths; they start empty and are filled by their feature PRs.
router.use(salesAccountsRoutes);
router.use(salesTallyRoutes);
router.use(salesImportRoutes);
router.use(salesBankRoutes);
// smart-invoicing: reconcile (PR 5 + PR 6) — /sales/reconcile/…
router.use(salesReconcileRoutes);
// Link Analytics — /sales/links/… (docs/link-analytics/SPEC.md)
router.use(salesLinksRoutes);
// External pages + vendors, and a Pipeline campaign's page list and revenue (2026-11-18).
router.use(salesVendorsRoutes);
// Outreach (sales portal /outreach, 2026-12-02): after every other sales router — sales-seams.test.ts
// pins the order of the first six, and /sales/outreach/* collides with none of them.
router.use(salesOutreachRoutes);
// Creator portal (creators.digitalsukoon.com): /creator/* (own auth, dark unless CREATORS_ENABLED=1),
// the staff review queue /admin/creators* (before any parameterised /admin/:x router), and Meta's
// app-wide deauthorize / data-deletion callbacks.
router.use(creatorAuthRoutes);
router.use(creatorRoutes);
router.use(creatorMetaRoutes);
router.use(creatorAdminRoutes);
// Creator marketplace growth (2026-12-14): typical views, tags and the standard rate
// (/admin/marketplace/*, /admin/campaign-targets/*, /creator/pages/:id/tags), and creator
// earnings and payouts (/creator/earnings, /creator/me/payout-account, /admin/creator-payouts*).
router.use(marketplaceStatsRoutes);
router.use(creatorPayoutsRoutes);
router.use(metaPlatformRoutes);
router.use(adminReportsRoutes);
router.use(notificationRoutes);
router.use(adminFeaturesRoutes);
router.use(hrFeaturesRoutes);
router.use(publicJobsRoutes);
router.use(publicStatsRoutes);
router.use(publicEnquiryRoutes);
router.use(publicBugReportRoutes);

export default router;
