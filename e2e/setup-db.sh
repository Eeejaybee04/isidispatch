#!/usr/bin/env bash
# Builds the E2E database: Supabase stub + migrations + demo seed + fixture accounts.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${E2E_DB:-isidispatch_e2e}
PSQL="psql -v ON_ERROR_STOP=1 -q -X"
dropdb --if-exists "$DB" >/dev/null 2>&1 || true
createdb "$DB"
$PSQL -d "$DB" -f supabase/tests/00_supabase_stub.sql 2>/dev/null
for f in supabase/migrations/*.sql; do $PSQL -d "$DB" -f "$f" 2>&1 | grep -v NOTICE || true; done
$PSQL -d "$DB" -f supabase/seed.sql
$PSQL -d "$DB" -f e2e/fixtures.sql
echo "E2E database $DB ready"
