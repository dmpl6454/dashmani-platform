-- ============================================================================
-- scripts/campaign-post-timing-ddl.sql — feature-only DDL for "Post now / Schedule" on the
-- client campaign form (owner ask, 2026-11-30).
-- Model:    CampaignBooking (+postTiming, +postAt)
-- Service:  apps/api/src/services/campaign/booking.service.ts, publish.service.ts (dueAtFor)
--
-- Same shape as scripts/campaign-event-price-ddl.sql: one transaction, lock_timeout 3s,
-- statement_timeout 60s, search_path pinned, ADD COLUMN IF NOT EXISTS. Purely additive: two
-- nullable columns (null = the old earliest/latest window). Safe to re-run.
-- Apply on prod with scripts/apply-campaign-post-timing-ddl.sh BEFORE merging the PR.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

-- AlterTable
ALTER TABLE "campaign_bookings" ADD COLUMN IF NOT EXISTS "post_timing" VARCHAR(8),
ADD COLUMN IF NOT EXISTS "post_at" TIMESTAMP(3);

COMMIT;
