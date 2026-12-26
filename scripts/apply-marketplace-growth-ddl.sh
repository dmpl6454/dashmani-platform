#!/bin/bash
# One-shot pre-merge step for the creator marketplace PR (views-based numbers, tracked links, post
# results, creator payouts). Run it ON the production box as root, BEFORE merging the PR:
#
#   cd /opt/dashmani-platform && git fetch origin claude/sharp-hamilton-yb5lkc
#   git show origin/claude/sharp-hamilton-yb5lkc:scripts/apply-marketplace-growth-ddl.sh > /root/apply-marketplace-growth-ddl.sh
#   bash /root/apply-marketplace-growth-ddl.sh
#
# Same shape as scripts/apply-sales-vendors-ddl.sh:
#   1. extracts scripts/marketplace-growth-ddl.sql and schema.prisma from the PR branch (`git show`;
#      the checkout the apps run from is never touched);
#   2. takes DATABASE_URL (the dashmani app role) from apps/api/.env and refuses any other role;
#   3. read-only pre-flight: this is the platform database (campaign_booking_items and creators exist
#      and are owned by that role);
#   4. schema-only backup;
#   5. applies the DDL — one transaction, lock_timeout 3s, CREATE ... IF NOT EXISTS. It creates
#      eight NEW tables and touches no existing table, so nothing the portals use is locked;
#   6. verifies the 8 tables, 10 indexes and 2 foreign keys;
#   7. drift check (inspect only): no statement on the 8 new tables may remain between the database
#      and the PR's schema.prisma.
# It restarts nothing and changes no file in /opt/dashmani-platform. Safe to re-run. Exit 0 = every
# step passed; 1 = a step failed (the output says whether the DDL was applied); 2 = applied and
# verified but the drift check could not run.
set -uo pipefail

APP_DIR="${APP_DIR:-/opt/dashmani-platform}"
BRANCH="${BRANCH:-claude/sharp-hamilton-yb5lkc}"
EXPECT_ROLE="${EXPECT_ROLE:-dashmani}"
HEALTH_URL="${HEALTH_URL:-https://api.digitalsukoon.com/v1/health}"
WORK="/root/marketplace-growth-ddl-$(date +%Y%m%d-%H%M%S)"
[ -w /root ] || WORK="${TMPDIR:-/tmp}/marketplace-growth-ddl-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$WORK"
export PGCONNECT_TIMEOUT=10

NEW_TABLES="'campaign_target_profiles','campaign_item_stats','campaign_tracking','campaign_links','campaign_link_days','creator_payouts','creator_payout_items','creator_payout_accounts'"
NEW_TABLES_RE='campaign_target_profiles|campaign_item_stats|campaign_tracking|campaign_links|campaign_link_days|creator_payouts|creator_payout_items|creator_payout_accounts'

APPLIED=0
fail() {
  echo "FAIL: $*"
  if [ "$APPLIED" = "1" ]; then
    echo "The DDL itself IS applied (it committed in step 5) and is safe to leave in place — it only adds new tables and the running API ignores them."
    echo "Do NOT merge the creator marketplace PR yet: send this output and $WORK to Claude first."
  else
    echo "Nothing was changed in the database. Logs in $WORK"
  fi
  exit 1
}
health() { local c; c=$(curl -s -m 10 -o /dev/null -w "%{http_code}" "$HEALTH_URL" 2>/dev/null); [ -n "$c" ] && [ "$c" != "000" ] && echo "$c" || echo "unreachable"; }

cd "$APP_DIR" 2>/dev/null || fail "$APP_DIR missing — this must run on the prod box"

echo "==> 1. Fetch the PR branch and extract the DDL + schema (no checkout)"
git fetch -q origin "$BRANCH" || fail "git fetch origin $BRANCH"
git show "origin/$BRANCH:scripts/marketplace-growth-ddl.sql" > "$WORK/marketplace-growth-ddl.sql" || fail "scripts/marketplace-growth-ddl.sql is not on origin/$BRANCH"
git show "origin/$BRANCH:packages/db/prisma/schema.prisma" > "$WORK/schema.prisma" || fail "schema.prisma is not on origin/$BRANCH"
HEADSHORT=$(git rev-parse --short "origin/$BRANCH")
echo "    branch head: $(git rev-parse "origin/$BRANCH")"
echo "    DDL: $(wc -l < "$WORK/marketplace-growth-ddl.sql") lines, sha256 $(sha256sum "$WORK/marketplace-growth-ddl.sql" | cut -c1-12)"

echo "==> 2. DATABASE_URL (the app role) from apps/api/.env"
DBURL=$(grep -hE '^DATABASE_URL=' "$APP_DIR/apps/api/.env" "$APP_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)
DBURL="${DBURL%\"}"; DBURL="${DBURL#\"}"; DBURL="${DBURL%\'}"; DBURL="${DBURL#\'}"; DBURL="${DBURL%%\?*}"
[ -n "$DBURL" ] || fail "no DATABASE_URL in $APP_DIR/apps/api/.env"
q() { psql "$DBURL" -X -At -v ON_ERROR_STOP=1 -c "$1"; }
ROLE=$(q "SELECT current_user" 2> "$WORK/connect.err") || fail "cannot connect: $(head -c 300 "$WORK/connect.err")"
echo "    connected as: $ROLE  (database $(q "SELECT current_database()"))"
[ "$ROLE" = "$EXPECT_ROLE" ] || fail "connected as '$ROLE', expected '$EXPECT_ROLE'. Never apply as postgres."

echo "==> 3. Pre-flight (read-only)"
HEALTH_BEFORE=$(health); echo "    API health before: $HEALTH_BEFORE"
for t in campaign_booking_items creators; do
  OWNER=$(q "SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='$t'")
  [ -n "$OWNER" ] || fail "table $t does not exist — is this the platform database?"
  [ "$OWNER" = "$ROLE" ] || fail "table $t is owned by '$OWNER', not '$ROLE'"
done
echo "    campaign_booking_items, creators: present, owned by $ROLE"
TABLES_BEFORE=$(q "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ($NEW_TABLES)")
echo "    state: $TABLES_BEFORE of 8 new tables already present"

echo "==> 4. Schema-only backup"
pg_dump "$DBURL" --schema-only --no-owner --no-privileges --lock-wait-timeout=5s > "$WORK/pre-ddl-schema.sql" 2> "$WORK/pg_dump.err"
[ $? -eq 0 ] && [ -s "$WORK/pre-ddl-schema.sql" ] || { head -c 500 "$WORK/pg_dump.err"; fail "schema dump failed — wait a minute and re-run"; }
echo "    $WORK/pre-ddl-schema.sql ($(wc -c < "$WORK/pre-ddl-schema.sql") bytes)"

echo "==> 5. Apply the DDL (one transaction)"
PGAPPNAME=marketplace-growth-ddl psql "$DBURL" -X -v ON_ERROR_STOP=1 -f "$WORK/marketplace-growth-ddl.sql" 2>&1 | tee "$WORK/apply.log"
DDL_EXIT=${PIPESTATUS[0]}
echo "    ddl exit=$DDL_EXIT"
if [ "$DDL_EXIT" -ne 0 ]; then
  fail "DDL did not apply — see $WORK/apply.log (one transaction, so it rolled back)"
fi
APPLIED=1

echo "==> 6. Verify"
TABLES=$(q "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ($NEW_TABLES)")
echo "    new tables: $TABLES (expected 8)"; [ "$TABLES" = "8" ] || fail "expected the 8 new tables"
INDEXES=$(q "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND tablename IN ($NEW_TABLES) AND indexname NOT LIKE '%_pkey'")
echo "    indexes: $INDEXES (expected 10)"; [ "$INDEXES" = "10" ] || fail "expected 10 indexes on the new tables"
FKS=$(q "SELECT count(*) FROM pg_constraint WHERE conname IN ('campaign_link_days_link_id_fkey','creator_payout_items_payout_id_fkey')")
echo "    foreign keys: $FKS (expected 2)"; [ "$FKS" = "2" ] || fail "expected 2 foreign keys"
OWNED=$(q "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ($NEW_TABLES) AND tableowner = '$ROLE'")
echo "    owned by $ROLE: $OWNED (expected 8)"; [ "$OWNED" = "8" ] || fail "the new tables must be owned by $ROLE"

echo "==> 7. Drift check against the PR's schema.prisma (inspect only, never applied)"
DRIFT_RAN=0
if [ -d "$APP_DIR/packages/db" ] && (cd "$APP_DIR/packages/db" && DATABASE_URL="$DBURL" timeout 300 npx --no-install prisma migrate diff \
      --from-url "$DBURL" --to-schema-datamodel "$WORK/schema.prisma" --script > "$WORK/drift.sql" 2> "$WORK/drift.err"); then
  echo "    $(grep -cvE '^\s*(--.*)?$' "$WORK/drift.sql" || true) drift line(s) in $WORK/drift.sql (known hand-built indexes are expected):"
  grep -vE '^\s*(--.*)?$' "$WORK/drift.sql" | head -20 | sed 's/^/      /'
  if grep -qiE "$NEW_TABLES_RE" "$WORK/drift.sql"; then
    fail "the database still differs from the PR schema on the new tables — do NOT merge; see $WORK/drift.sql"
  fi
  echo "    no drift on the new tables"; DRIFT_RAN=1
else
  echo "    WARNING: could not run prisma migrate diff: $(head -c 300 "$WORK/drift.err" 2>/dev/null)"
fi

HEALTH_AFTER=$(health); echo "    API health after: $HEALTH_AFTER (before: $HEALTH_BEFORE)"
echo
if [ "$DRIFT_RAN" != "1" ]; then
  echo "APPLIED AND VERIFIED (steps 5-6), but the drift check did not run. Logs in $WORK."
  exit 2
fi
echo "ALL DONE — DDL applied as $ROLE and verified. Logs in $WORK."
echo "Safe to merge the creator marketplace PR while its head is still $HEADSHORT; re-run this (no-op) if commits land after."
echo "Until the PR is merged and deployed, do NOT run 'prisma db push' on prod: main's schema would drop the new (empty) tables."
