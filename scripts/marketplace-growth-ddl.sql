-- ============================================================================
-- scripts/marketplace-growth-ddl.sql — creator marketplace: views-based numbers, tracked links,
-- post results and creator payouts (2026-12-14, from the Agentio teardown).
-- Models:   CampaignTargetProfile, CampaignItemStat, CampaignTracking, CampaignLink,
--           CampaignLinkDay, CreatorPayout, CreatorPayoutItem, CreatorPayoutAccount (all new)
-- Services: apps/api/src/services/campaign/target-stats.service.ts, item-stats.service.ts,
--           tracking.service.ts, plan.service.ts; services/creator/creator-payouts.service.ts,
--           creator-payout-account.service.ts
--
-- Generated with
--   prisma migrate diff --from-schema-datamodel <origin/main schema.prisma>
--     --to-schema-datamodel packages/db/prisma/schema.prisma --script
-- then hand-edited like scripts/sales-vendors-ddl.sql: one transaction, lock_timeout 3s,
-- statement_timeout 60s, search_path pinned, CREATE ... IF NOT EXISTS, foreign keys guarded by
-- pg_constraint lookups. Definitions are byte-identical to the generated output.
--
-- Purely additive: eight new tables. No ALTER of an existing table and no foreign key into one
-- (the two foreign keys join the new tables to each other), so nothing here can lock or slow a
-- table the portals use.
-- Apply on prod with scripts/apply-marketplace-growth-ddl.sh BEFORE merging the PR.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

-- CreateTable
CREATE TABLE IF NOT EXISTS "campaign_target_profiles" (
    "target_type" VARCHAR(16) NOT NULL,
    "target_id" VARCHAR(36) NOT NULL,
    "platform" VARCHAR(16) NOT NULL,
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "category" VARCHAR(60),
    "tags_updated_at" TIMESTAMP(3),
    "tags_updated_by" VARCHAR(48),
    "median_views" INTEGER,
    "median_engagements" INTEGER,
    "posts_sampled" INTEGER NOT NULL DEFAULT 0,
    "view_posts" INTEGER NOT NULL DEFAULT 0,
    "by_format" JSONB,
    "newest_post_at" TIMESTAMP(3),
    "oldest_post_at" TIMESTAMP(3),
    "stats_source" VARCHAR(24),
    "stats_fetched_at" TIMESTAMP(3),
    "stats_attempted_at" TIMESTAMP(3),
    "stats_error" VARCHAR(300),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_target_profiles_pkey" PRIMARY KEY ("target_type","target_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "campaign_item_stats" (
    "item_id" VARCHAR(36) NOT NULL,
    "booking_id" VARCHAR(36) NOT NULL,
    "views" INTEGER,
    "likes" INTEGER,
    "comments" INTEGER,
    "source" VARCHAR(24),
    "fetched_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_fetch_at" TIMESTAMP(3),
    "error" VARCHAR(300),
    "remote_ref" VARCHAR(80),
    "resolved_at" TIMESTAMP(3),
    "resolve_attempts" INTEGER NOT NULL DEFAULT 0,
    "relinked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_item_stats_pkey" PRIMARY KEY ("item_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "campaign_tracking" (
    "booking_id" VARCHAR(36) NOT NULL,
    "landing_url" VARCHAR(600),
    "coupon_code" VARCHAR(40),
    "previous_landing_url" VARCHAR(600),
    "links_off_at" TIMESTAMP(3),
    "off_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_tracking_pkey" PRIMARY KEY ("booking_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "campaign_links" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(12) NOT NULL,
    "booking_id" VARCHAR(36) NOT NULL,
    "target_type" VARCHAR(16) NOT NULL,
    "target_id" VARCHAR(36) NOT NULL,
    "platform" VARCHAR(16) NOT NULL,
    "handle" VARCHAR(100),
    "coupon_code" VARCHAR(40),
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "last_click_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "campaign_link_days" (
    "link_id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "campaign_link_days_pkey" PRIMARY KEY ("link_id","day")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "creator_payouts" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(16) NOT NULL,
    "creator_id" VARCHAR(36) NOT NULL,
    "paid_on" DATE NOT NULL,
    "mode" VARCHAR(16) NOT NULL,
    "reference" VARCHAR(80),
    "gross_paise" INTEGER NOT NULL,
    "gst_paise" INTEGER NOT NULL DEFAULT 0,
    "tds_paise" INTEGER NOT NULL DEFAULT 0,
    "net_paise" INTEGER NOT NULL,
    "note" VARCHAR(300),
    "tax_route" VARCHAR(4),
    "tax_hint" VARCHAR(80),
    "tax_details_enc" TEXT,
    "tds_section" VARCHAR(8),
    "tds_rate_bp" INTEGER,
    "invoice_ref" VARCHAR(120),
    "invoice_date" DATE,
    "paid_to_kind" VARCHAR(8),
    "paid_to_hint" VARCHAR(80),
    "paid_to_enc" TEXT,
    "paid_to_updated_at" TIMESTAMP(3),
    "account_change_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(12) NOT NULL DEFAULT 'recorded',
    "void_reason" VARCHAR(300),
    "voided_at" TIMESTAMP(3),
    "voided_by_id" VARCHAR(36),
    "created_by_id" VARCHAR(36) NOT NULL,
    "emailed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_payouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "creator_payout_items" (
    "id" TEXT NOT NULL,
    "payout_id" TEXT NOT NULL,
    "item_id" VARCHAR(36) NOT NULL,
    "active_item_id" VARCHAR(36),
    "amount_paise" INTEGER NOT NULL,
    "full_paise" INTEGER NOT NULL,
    "adjust_reason" VARCHAR(300),
    "permalink" VARCHAR(500),

    CONSTRAINT "creator_payout_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "creator_payout_accounts" (
    "creator_id" VARCHAR(36) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "details_enc" TEXT NOT NULL,
    "hint" VARCHAR(80) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_payout_accounts_pkey" PRIMARY KEY ("creator_id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "campaign_target_profiles_stats_attempted_at_idx" ON "campaign_target_profiles"("stats_attempted_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "campaign_item_stats_next_fetch_at_idx" ON "campaign_item_stats"("next_fetch_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "campaign_item_stats_booking_id_idx" ON "campaign_item_stats"("booking_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_links_code_key" ON "campaign_links"("code");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_links_booking_id_target_type_target_id_key" ON "campaign_links"("booking_id", "target_type", "target_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "creator_payouts_code_key" ON "creator_payouts"("code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_payouts_creator_id_paid_on_idx" ON "creator_payouts"("creator_id", "paid_on");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "creator_payout_items_active_item_id_key" ON "creator_payout_items"("active_item_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_payout_items_payout_id_idx" ON "creator_payout_items"("payout_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_payout_items_item_id_idx" ON "creator_payout_items"("item_id");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_link_days_link_id_fkey') THEN
    ALTER TABLE "campaign_link_days" ADD CONSTRAINT "campaign_link_days_link_id_fkey" FOREIGN KEY ("link_id") REFERENCES "campaign_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'creator_payout_items_payout_id_fkey') THEN
    ALTER TABLE "creator_payout_items" ADD CONSTRAINT "creator_payout_items_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "creator_payouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;


COMMIT;
