-- Creator pages added by link (Instagram / YouTube / X) — 2026-11-30.
-- A creator page no longer needs a Facebook connection: connection_id becomes nullable and a page
-- added by profile link carries the code the creator puts in their bio, and when it was verified.
-- Additive only. ADD COLUMN with a constant default and DROP NOT NULL are catalog-only changes
-- (no table rewrite); the lock is brief and bounded by lock_timeout.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE creator_assets ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS source VARCHAR(8) NOT NULL DEFAULT 'meta';
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS profile_url VARCHAR(300);
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS verify_code VARCHAR(16);
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP(3);
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS verified_by_id VARCHAR(36);
ALTER TABLE creator_assets ADD COLUMN IF NOT EXISTS verify_error VARCHAR(300);
COMMIT;
