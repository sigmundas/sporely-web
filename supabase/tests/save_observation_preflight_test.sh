#!/usr/bin/env bash
# supabase/save-observation-d4-preflight.sql, the read-only D4 preflight for
# 20261214120000_save_observation_rpc.sql: on a LOCAL database reset to the
# migration before D1 (20261209120000), the preflight must report the reviewed
# pre-D1 state (matches_reviewed_pre_d1 = t). It must also leave nothing
# behind (read-only). Then the migrations are applied and the D1 install check
# passes on that same state.
#
# LOCAL only; it resets the database itself (scripts/test-db-local.sh resets
# again before the next shell test).
set -euo pipefail

# Only on the isolated test stack of scripts/test-db-local.sh: it resets the
# database, and run on its own it would reset the development stack.
DB="${SUPABASE_DB_CONTAINER:-}"
case "${SUPABASE_PROJECT_ID:-}" in
  sporely-web-dbtest|sporely-web-dbtest-*) ;;
  *) echo "FAIL: run through scripts/test-db-local.sh (needs the isolated test stack)" >&2; exit 1 ;;
esac
[ "$DB" = "supabase_db_${SUPABASE_PROJECT_ID}" ] || { echo "FAIL: SUPABASE_DB_CONTAINER does not match the test stack" >&2; exit 1; }
P() { docker exec -i "$DB" psql -X -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
cd "$(dirname "$0")/../.."

PRE=20261209120000
supabase db reset --local --version "$PRE" > /dev/null 2>&1 || fail "reset to $PRE failed"
[ "$(P -c "select max(version) from supabase_migrations.schema_migrations")" = "$PRE" ] || fail "not at $PRE"

OUT="$(P -F '|' < supabase/save-observation-d4-preflight.sql)" || fail "preflight failed: $OUT"
ROW="$(printf '%s\n' "$OUT" | head -1)"
IFS='|' read -r MATCH FP LATEST _SUPA_V _SUPA_H _SERVER READ_ONLY HOLDERS _ <<<"$ROW"
echo "preflight on $PRE: matches=$MATCH fingerprint=$FP latest=$LATEST read_only=$READ_ONLY trigger=$HOLDERS"
[ "$LATEST" = "$PRE" ] || fail "preflight reports latest migration $LATEST"
[ "$MATCH" = t ] || fail "preflight does not match the reviewed pre-D1 state (fingerprint $FP)"
# The file's own transaction is read-only.
[ "$READ_ONLY" = on ] || fail "the preflight does not run in a read-only transaction"
[ "$HOLDERS" = "anon on public.spore_measurement_mosaics, authenticated on public.spore_measurement_mosaics" ] \
  || fail "unexpected effective TRIGGER holders before D1: $HOLDERS"

# A difference the migration would refuse is caught here first.
OUT2="$(P -F '|' <<SQL
BEGIN;
GRANT TRIGGER ON public.observations TO authenticated;
$(sed -e '/^BEGIN TRANSACTION READ ONLY;/d' -e '/^ROLLBACK;/d' supabase/save-observation-d4-preflight.sql)
ROLLBACK;
SQL
)" || fail "preflight with an extra grant failed: $OUT2"
[ "$(printf '%s\n' "$OUT2" | grep -v '^SET$' | head -1 | cut -d'|' -f1)" = f ] || fail "an extra TRIGGER grant was not detected"

# The D1 migration installs on exactly this state.
supabase migration up --local > /dev/null 2>&1 || fail "migration up from $PRE failed"
[ "$(P -c "select to_regprocedure('public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)') is not null")" = t ] \
  || fail "save_observation is not installed"
echo ok
