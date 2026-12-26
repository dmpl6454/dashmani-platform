import { prisma } from "@dashmani/db";
import { beforeEach, afterAll } from "vitest";
import { flushSalesBackground } from "../src/services/sales/common";

// Smart invoicing (spec-00 §5.2): each feature PR deletes the "-- smart-invoicing/<f> (PR n): "
// prefix of ITS OWN commented line only (a TRUNCATE naming a missing table fails). The `--` lines
// are SQL comments Postgres ignores.
const TRUNCATE_SQL = `
    TRUNCATE TABLE youtube_connections,
      outreach_jobs, outreach_watch_handles, outreach_suppressions, outreach_events, outreach_messages, outreach_campaign_parties, outreach_campaigns, outreach_contacts, outreach_parties,
      link_post_snapshots, link_batch_items, link_posts, link_batches,
      sales_tally_items, sales_tally_runs, sales_tally_parties,
      sales_einvoices, sales_recurring_invoices, sales_refunds, sales_events, sales_credit_notes,
      finance_filed_files, finance_filed_years,
      sales_confirmation_files, sales_balance_confirmations, sales_gstr1_docs, sales_gstr1_uploads, sales_tds_entries, sales_tds_uploads, sales_tds_deductors,
      sales_brs_signoffs,
      sales_payment_allocations, sales_payments,
      sales_bank_lines, sales_bank_statements, sales_bank_accounts,
      sales_invoice_items, sales_invoices,
      sales_import_invoices, sales_imports,
      sales_order_items, sales_orders, sales_quote_items, sales_quotes, sales_sequences, client_billing_profiles,
      pipeline_project_pages, pipeline_project_revenue, sales_external_pages, sales_vendors,
      pipeline_activity, pipeline_documents, pipeline_shoots, pipeline_version_comments, pipeline_deliverables, pipeline_reviews, pipeline_versions, pipeline_email_outbox, pipeline_messages, pipeline_participants, pipeline_projects, pipeline_phases, pipeline_board_state,
      campaign_link_days, campaign_links, campaign_tracking, campaign_item_stats, campaign_target_profiles,
      creator_payout_items, creator_payouts, creator_payout_accounts,
      meta_deletion_requests, creator_whatsapp_messages, creator_page_prices, creator_assets, creator_connections, creator_oauth_states, creator_tokens, creator_refresh_tokens, creators,
      campaign_media_renders, campaign_booking_events, campaign_payments, campaign_booking_items, campaign_media, campaign_bookings, campaign_rate_cards, razorpay_webhook_events,
      content_posts, approvals, project_files, project_tasks, project_accounts, projects,
      client_refresh_tokens, client_users, client_invites, clients,
      task_comments, tasks, link_metrics_latest, link_metrics, report_links, daily_reports, account_growth_snapshots, account_assignments,
      meta_asset_demographics, meta_asset_metrics, meta_asset_daily, meta_post_watch,
      meta_posts, meta_assets, meta_connections, meta_oauth_states, social_accounts, platforms,
      link_content_entities, link_content, entities, announcements,
      otp_tokens, audit_logs, attendance, leave_requests, refresh_tokens,
      user_roles, role_permissions, users, roles, org_units, settings
    CASCADE
  `;

/**
 * TRUNCATE every table between tests, retrying on deadlock.
 *
 * ⚠️ WHY THE RETRY EXISTS. Several service paths write FIRE-AND-FORGET (audit logs,
 * recordApiUsage, dispatchNotification) — they are deliberately not awaited so a logging
 * failure can never break a request. That means when a test returns, one of those INSERTs
 * can still be in flight on a DIFFERENT pooled connection. This beforeEach then asks for an
 * AccessExclusiveLock (TRUNCATE) while that INSERT holds a RowExclusiveLock on one of the
 * same tables and is itself waiting on a table TRUNCATE has already locked — a genuine
 * lock-order inversion, which Postgres resolves by killing one side with SQLSTATE 40P01.
 *
 * Observed in CI as `tests/leaderboard-engagement.test.ts` failing 5 tests on one run and
 * passing on the next with byte-identical code (it failed on a docs-only commit), i.e. a
 * pure flake — but a flaky gate trains people to ignore CI, so it is worth handling.
 *
 * 40P01 is transient BY DEFINITION: Postgres kills one participant precisely so the other
 * can proceed, so the loser simply needs to run again. Whichever side lost, by the time we
 * retry the in-flight write has finished or been rolled back. Only deadlock is retried —
 * every other error still fails the test immediately, so this cannot mask a real bug.
 *
 * The file's original comment already noted these "async audit log writes that may land
 * between transaction steps"; this handles the deadlock that race actually produces.
 */
/**
 * Wait until no OTHER backend on this database is running a query.
 *
 * ⚠️ This is the half that actually prevents the deadlock rather than recovering from it.
 * Retrying the TRUNCATE only helps when TRUNCATE is the side Postgres chooses to kill; when
 * it picks the other side, the victim is the in-flight fire-and-forget INSERT — and if that
 * INSERT belonged to the test currently running, THAT test fails and no amount of retrying
 * here can save it. Draining first means the lock-order inversion never forms.
 *
 * Prisma pools several connections, so an unawaited audit-log / recordApiUsage /
 * dispatchNotification write from the previous test is typically still active on a different
 * backend when the next test's beforeEach fires. Idle pooled connections are state='idle' and
 * are correctly ignored — only genuinely running statements block us.
 *
 * Bounded to ~1s total: this is best-effort, and truncateAll()'s retry remains the backstop.
 */
async function waitForQuiesce(maxWaitMs = 1000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state = 'active'
      `;
      if (!rows[0] || rows[0].n === 0) return;
    } catch {
      return; // pg_stat_activity unavailable → fall through to the retrying TRUNCATE
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function truncateAll(attempts = 5): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$executeRawUnsafe(TRUNCATE_SQL);
      return;
    } catch (err: unknown) {
      const e = err as { code?: string; meta?: { code?: string }; message?: string };
      const isDeadlock =
        e?.code === "40P01" ||
        e?.meta?.code === "40P01" ||
        String(e?.message ?? "").includes("deadlock detected");
      if (!isDeadlock || attempt >= attempts) throw err;
      // Brief linear backoff to let the competing write drain before we relock.
      await new Promise((r) => setTimeout(r, 50 * attempt));
    }
  }
}

/**
 * Self-heal for posting-watch.test.ts, which briefly renames meta_post_watch to prove the
 * feature pauses cleanly while its table is missing. A run interrupted mid-test (Ctrl-C, a
 * killed fork) would otherwise leave the table renamed, and the TRUNCATE below — which
 * names it — would then fail every test in every later run. Once per file.
 */
let renamedTablesHealed = false;
async function healRenamedTables(): Promise<void> {
  if (renamedTablesHealed) return;
  renamedTablesHealed = true;
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF to_regclass('public.meta_post_watch_away') IS NOT NULL AND to_regclass('public.meta_post_watch') IS NULL THEN
      ALTER TABLE "meta_post_watch_away" RENAME TO "meta_post_watch";
    END IF;
  END $$`);
}

beforeEach(async () => {
  // Background sales work (invoice emails, billing an online payment) finishes on intact data first.
  await flushSalesBackground();
  await healRenamedTables();
  // Drain first (prevents the deadlock forming), then truncate (retries if one forms anyway).
  await waitForQuiesce();
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});
