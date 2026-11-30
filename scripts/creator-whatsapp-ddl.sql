-- ============================================================================
-- scripts/creator-whatsapp-ddl.sql — WhatsApp booking requests for creators (2026-11-30).
-- Model:    CreatorWhatsappMessage (new); Creator.whatsappNumber + whatsappOptInAt (new columns)
-- Service:  apps/api/src/services/creator/creator-whatsapp.service.ts
--
-- Generated with
--   prisma migrate diff --from-schema-datamodel <origin/main schema.prisma>
--     --to-schema-datamodel packages/db/prisma/schema.prisma --script
-- then hand-edited like scripts/sales-vendors-ddl.sql: one transaction, lock_timeout 3s,
-- statement_timeout 60s, search_path pinned, IF NOT EXISTS everywhere, the FK guarded by a
-- pg_constraint lookup. Definitions are byte-identical to the generated output.
--
-- Additive: two nullable columns on creators (catalog-only, a brief ACCESS EXCLUSIVE lock), a
-- unique index on the new (empty) column, and one new table with a cascading FK to creators.
-- Apply on prod with scripts/apply-creator-whatsapp-ddl.sh BEFORE merging the PR.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

-- AlterTable
ALTER TABLE "creators" ADD COLUMN IF NOT EXISTS "whatsapp_number" VARCHAR(16),
ADD COLUMN IF NOT EXISTS "whatsapp_opt_in_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE IF NOT EXISTS "creator_whatsapp_messages" (
    "id" TEXT NOT NULL,
    "creator_id" TEXT NOT NULL,
    "item_id" VARCHAR(36),
    "direction" VARCHAR(8) NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "wamid" VARCHAR(160),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "body" VARCHAR(1000),
    "error" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_whatsapp_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "creator_whatsapp_messages_wamid_key" ON "creator_whatsapp_messages"("wamid");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_whatsapp_messages_status_created_at_idx" ON "creator_whatsapp_messages"("status", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_whatsapp_messages_creator_id_kind_status_idx" ON "creator_whatsapp_messages"("creator_id", "kind", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "creator_whatsapp_messages_item_id_idx" ON "creator_whatsapp_messages"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "creators_whatsapp_number_key" ON "creators"("whatsapp_number");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'creator_whatsapp_messages_creator_id_fkey') THEN
    ALTER TABLE "creator_whatsapp_messages" ADD CONSTRAINT "creator_whatsapp_messages_creator_id_fkey" FOREIGN KEY ("creator_id") REFERENCES "creators"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
