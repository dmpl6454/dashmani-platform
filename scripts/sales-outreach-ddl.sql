-- ============================================================================
-- scripts/sales-outreach-ddl.sql — Outreach in the sales portal (2026-12-02).
-- Models:   OutreachParty, OutreachContact, OutreachCampaign, OutreachCampaignParty,
--           OutreachMessage, OutreachEvent, OutreachSuppression, OutreachWatch, OutreachJob
-- Services: apps/api/src/services/outreach/*
--
-- Generated with
--   prisma migrate diff --from-schema-datamodel <origin/main schema.prisma>
--     --to-schema-datamodel packages/db/prisma/schema.prisma --script
-- then hand-edited like scripts/creator-whatsapp-ddl.sql: one transaction, lock_timeout 3s,
-- statement_timeout 60s, search_path pinned, IF NOT EXISTS everywhere, every FK guarded by a
-- pg_constraint lookup. Definitions are byte-identical to the generated output.
--
-- Additive: NINE new tables, their indexes, and seven foreign keys that all point at other NEW
-- tables. No ALTER on any existing table, no FK into users or clients — so no existing table is
-- locked at all. Apply on prod with scripts/apply-sales-outreach-ddl.sh BEFORE merging the PR.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_parties" (
    "id" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "kind_confirmed" BOOLEAN NOT NULL DEFAULT true,
    "display_name" VARCHAR(160),
    "name_verified" BOOLEAN NOT NULL DEFAULT false,
    "ig_handle" VARCHAR(30),
    "website" VARCHAR(300),
    "category" VARCHAR(80),
    "followers" INTEGER,
    "profile" JSONB,
    "profile_fetched_at" TIMESTAMP(3),
    "do_not_contact" BOOLEAN NOT NULL DEFAULT false,
    "do_not_contact_reason" VARCHAR(200),
    "notes" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_parties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_contacts" (
    "id" TEXT NOT NULL,
    "party_id" TEXT NOT NULL,
    "name" VARCHAR(120),
    "role" VARCHAR(40),
    "email" VARCHAR(254),
    "phone" VARCHAR(32),
    "source" VARCHAR(16) NOT NULL DEFAULT 'manual',
    "source_url" TEXT,
    "status" VARCHAR(12) NOT NULL DEFAULT 'candidate',
    "is_decision_maker" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_campaigns" (
    "id" TEXT NOT NULL,
    "platform" VARCHAR(16) NOT NULL DEFAULT 'instagram',
    "url" TEXT,
    "post_key" VARCHAR(512),
    "owner_handle" VARCHAR(30),
    "posted_on" DATE,
    "caption" TEXT,
    "campaign_name" VARCHAR(160),
    "product_name" VARCHAR(160),
    "classification" VARCHAR(24) NOT NULL DEFAULT 'insufficient',
    "classification_by" VARCHAR(8) NOT NULL DEFAULT 'rules',
    "confidence" INTEGER NOT NULL DEFAULT 0,
    "evidence" JSONB,
    "paid_label_seen" BOOLEAN NOT NULL DEFAULT false,
    "ad_library_url" TEXT,
    "branded_content" JSONB,
    "source" VARCHAR(16) NOT NULL DEFAULT 'manual',
    "status" VARCHAR(16) NOT NULL DEFAULT 'new',
    "owner_id" TEXT,
    "client_id" TEXT,
    "notes" TEXT,
    "last_activity_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_campaign_parties" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "party_id" TEXT NOT NULL,
    "role" VARCHAR(20) NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "source" VARCHAR(16) NOT NULL DEFAULT 'manual',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_campaign_parties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_messages" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "party_id" TEXT NOT NULL,
    "contact_id" TEXT,
    "recipient_type" VARCHAR(12) NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "to_address" VARCHAR(254),
    "to_handle" VARCHAR(30),
    "subject" VARCHAR(250),
    "body" TEXT NOT NULL,
    "origin" VARCHAR(12) NOT NULL DEFAULT 'manual',
    "template_key" VARCHAR(40),
    "status" VARCHAR(12) NOT NULL DEFAULT 'draft',
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "ack_warnings" JSONB,
    "sent_by_id" TEXT,
    "sent_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "locked_until" TIMESTAMP(3),
    "last_error" VARCHAR(500),
    "smtp_message_id" VARCHAR(300),
    "replied_at" TIMESTAMP(3),
    "reply_note" TEXT,
    "reply_outcome" VARCHAR(16),
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_events" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT,
    "party_id" TEXT,
    "message_id" TEXT,
    "actor_id" TEXT,
    "action" VARCHAR(40) NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outreach_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_suppressions" (
    "id" TEXT NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "value" VARCHAR(254) NOT NULL,
    "reason" VARCHAR(200),
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outreach_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_watch_handles" (
    "id" TEXT NOT NULL,
    "ig_handle" VARCHAR(30) NOT NULL,
    "label" VARCHAR(120),
    "kind" VARCHAR(12) NOT NULL DEFAULT 'creator',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "last_scan_at" TIMESTAMP(3),
    "last_scan_status" VARCHAR(16),
    "last_error" VARCHAR(300),
    "next_scan_at" TIMESTAMP(3),
    "last_seen_post_at" TIMESTAMP(3),
    "lease_until" TIMESTAMP(3),
    "leads_found" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_watch_handles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "outreach_jobs" (
    "id" TEXT NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "ref_id" TEXT NOT NULL,
    "state" VARCHAR(8) NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "lease_until" TIMESTAMP(3),
    "last_error" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_parties_ig_handle_key" ON "outreach_parties"("ig_handle");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_parties_kind_display_name_idx" ON "outreach_parties"("kind", "display_name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_contacts_email_idx" ON "outreach_contacts"("email");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_contacts_party_id_email_key" ON "outreach_contacts"("party_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_campaigns_post_key_key" ON "outreach_campaigns"("post_key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_campaigns_status_last_activity_at_idx" ON "outreach_campaigns"("status", "last_activity_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_campaigns_classification_idx" ON "outreach_campaigns"("classification");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_campaigns_client_id_idx" ON "outreach_campaigns"("client_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_campaign_parties_party_id_idx" ON "outreach_campaign_parties"("party_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_campaign_parties_campaign_id_party_id_key" ON "outreach_campaign_parties"("campaign_id", "party_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_messages_status_next_attempt_at_idx" ON "outreach_messages"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_messages_campaign_id_created_at_idx" ON "outreach_messages"("campaign_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_messages_to_address_sent_at_idx" ON "outreach_messages"("to_address", "sent_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_messages_party_id_idx" ON "outreach_messages"("party_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_events_campaign_id_created_at_idx" ON "outreach_events"("campaign_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_events_party_id_created_at_idx" ON "outreach_events"("party_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_suppressions_kind_value_key" ON "outreach_suppressions"("kind", "value");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_watch_handles_ig_handle_key" ON "outreach_watch_handles"("ig_handle");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_watch_handles_active_next_scan_at_idx" ON "outreach_watch_handles"("active", "next_scan_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "outreach_jobs_state_next_attempt_at_idx" ON "outreach_jobs"("state", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_jobs_kind_ref_id_key" ON "outreach_jobs"("kind", "ref_id");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_contacts_party_id_fkey') THEN
    ALTER TABLE "outreach_contacts" ADD CONSTRAINT "outreach_contacts_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "outreach_parties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_campaign_parties_campaign_id_fkey') THEN
    ALTER TABLE "outreach_campaign_parties" ADD CONSTRAINT "outreach_campaign_parties_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "outreach_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_campaign_parties_party_id_fkey') THEN
    ALTER TABLE "outreach_campaign_parties" ADD CONSTRAINT "outreach_campaign_parties_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "outreach_parties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_messages_campaign_id_fkey') THEN
    ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "outreach_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_messages_party_id_fkey') THEN
    ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "outreach_parties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_messages_contact_id_fkey') THEN
    ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "outreach_contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_events_campaign_id_fkey') THEN
    ALTER TABLE "outreach_events" ADD CONSTRAINT "outreach_events_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "outreach_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
