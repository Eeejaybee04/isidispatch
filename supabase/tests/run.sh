#!/usr/bin/env bash
# Runs all migrations + seed + tests against a throwaway local PostgreSQL DB.
# Usage: supabase/tests/run.sh   (requires psql/createdb on PATH and a running server)
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${TEST_DB:-isidispatch_test}
PSQL="psql -v ON_ERROR_STOP=1 -q -X"
dropdb --if-exists "$DB" >/dev/null 2>&1 || true
createdb "$DB"
$PSQL -d "$DB" -f tests/00_supabase_stub.sql
for f in migrations/*.sql; do echo "migrate: $f"; $PSQL -d "$DB" -f "$f"; done
echo "seed: seed.sql"; $PSQL -d "$DB" -f seed.sql
for f in tests/[1-9]*.sql; do echo "test: $f"; $PSQL -d "$DB" -f "$f"; done
echo "ALL DATABASE TESTS PASSED"
