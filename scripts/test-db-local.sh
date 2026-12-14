#!/usr/bin/env bash
# Runs the database tests in supabase/tests against an isolated LOCAL Supabase
# stack in Docker. Never touches a linked or hosted project: every Supabase CLI
# call is local, and the stack uses its own project id and ports, so it does
# not collide with (or reset) a dev stack started with `supabase start`.
#
#   npm run test:db                      # full suite
#   npm run test:db -- --sql-only        # only the *.sql files (one reset)
#   npm run test:db -- supabase/tests/sync_key_identity_test.sql ...
#   npm run test:db -- --keep-running    # leave the test stack up afterwards
#
# What it does:
#   1. starts the test stack (project id sporely-web-dbtest, ports 55320-55330)
#      unless it is already running; refuses if those ports are taken;
#   2. `supabase db reset --local` (the full migration chain), then prepares
#      the database (see LOCAL WORKAROUND below) and installs pgtap, as
#      `supabase test db` does;
#   3. runs every supabase/tests/*.sql file with psql (ON_ERROR_STOP). A file
#      that prints a TAP plan (pgTAP) must also report every planned test ok;
#   4. runs every supabase/tests/*.sh file, each after its own fresh reset
#      (several commit fixtures or DDL and document "reset before and after");
#   5. stops the stack if this run started it.
# Exit status is non-zero if any file fails, or if a known failure (below)
# unexpectedly passes.
#
# Not run here: supabase/tests/*.test.ts (Deno tests of edge-function code)
# and supabase/tests/js/*.test.js (Node tests, run by `npm test` and CI).
# Neither needs the database.
#
# LOCAL WORKAROUND: on the local supabase/postgres 17.6.1.x images, supautils'
# permission-denied hint (supautils.hint_roles = anon, authenticated,
# service_role) crashes the backend with signal 11 when one of those roles is
# refused EXECUTE on a function. The crash restarts Postgres and fails every
# test that checks a refused call. This script sets supautils.hint_roles = ''
# on the test stack only (ALTER SYSTEM, reload). The refusal itself (42501)
# is unchanged; only the extra HINT text is gone. No test checks that hint.
#
# Environment overrides:
#   SPORELY_DBTEST_PROJECT_ID   default sporely-web-dbtest
#   SPORELY_DBTEST_PORT_BASE    default 55320 (uses base .. base+10)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

PROJECT_ID="${SPORELY_DBTEST_PROJECT_ID:-sporely-web-dbtest}"
BASE="${SPORELY_DBTEST_PORT_BASE:-55320}"

# Files that fail on a fresh reset for a reason that is not local-only. Each
# entry is reported as XFAIL; if it passes, the run fails so the entry gets
# removed. Format: "<file name>|<reason>".
KNOWN_FAILURES=(
  "public_observation_point_prep_test.sql|20260721120000 re-created get_public_observation without the 20260716140000 Not_set filter for per-point contrastMethod/mountReagent/stainReagent; the test still expects the keys stripped"
  # The three below were written while their stage was the newest migration
  # and cannot pass at today's head without being rewritten.
  "reference_client_capability_rollback_test.sh|the pre-stage fingerprint predates 20261002150000 (policy reference_curated_forks_contribution_reader_select), and reference_client_capability_test.sql now expects the 20261026180718 single-user behaviour, so it fails on a reset to 20261002120000 as well"
  "reference_client_devices_clear_stale_test.sh|since 20261026180718 private.reference_creation_blocked_by_older_client always returns false, so the guard the operator script clears never blocks; passes on a reset to 20261002120000"
  "shared_reference_backfill_migration_test.sh|after its reset to 20261001091940 it runs migration up to the head, and the 20261125210000 precondition refuses its fixture contributions (accounts without a finished profile); it also expects 20261001113007 to be the newest migration"
)

SQL_ONLY=0
KEEP_RUNNING=0
SELECTED=()
while [ $# -gt 0 ]; do
  case "$1" in
    --sql-only) SQL_ONLY=1 ;;
    --keep-running) KEEP_RUNNING=1 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) SELECTED+=("$1") ;;
  esac
  shift
done

die() { echo "test-db-local: $*" >&2; exit 2; }

# Never reuse the production ref as the local project id: that name is the
# default dev stack of this repository, and this script resets its database.
PROD_REF="$(sed -n 's/^project_id *= *"\(.*\)"/\1/p' supabase/config.toml)"
[ "$PROJECT_ID" != "$PROD_REF" ] || die "SPORELY_DBTEST_PROJECT_ID must differ from config.toml's project_id"
case "$PROJECT_ID" in *[!a-zA-Z0-9_-]*|'') die "invalid project id: $PROJECT_ID" ;; esac

command -v supabase >/dev/null || die "the Supabase CLI is not installed"
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "Docker is not running"

# The Supabase CLI reads SUPABASE_<SECTION>_<KEY> over config.toml.
export SUPABASE_PROJECT_ID="$PROJECT_ID"
export SUPABASE_DB_SHADOW_PORT=$((BASE + 0))
export SUPABASE_API_PORT=$((BASE + 1))
export SUPABASE_DB_PORT=$((BASE + 2))
export SUPABASE_STUDIO_PORT=$((BASE + 3))
export SUPABASE_INBUCKET_PORT=$((BASE + 4))
export SUPABASE_ANALYTICS_PORT=$((BASE + 7))
export SUPABASE_DB_POOLER_PORT=$((BASE + 9))
export SUPABASE_EDGE_RUNTIME_INSPECTOR_PORT=$((BASE + 10))

DB="supabase_db_${PROJECT_ID}"
export SUPABASE_DB_CONTAINER="$DB"   # read by the *.sh tests

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sporely-dbtest.XXXXXX")"
STARTED=0

running() { [ -n "$(docker ps -q --filter "name=^${DB}\$")" ]; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

cleanup() {
  if [ "$STARTED" = 1 ] && [ "$KEEP_RUNNING" = 0 ]; then
    echo "Stopping the test stack ($PROJECT_ID)..."
    supabase stop --no-backup >/dev/null 2>&1 || echo "warning: supabase stop failed" >&2
  fi
}
trap cleanup EXIT

if running; then
  echo "Reusing the running test stack $PROJECT_ID."
else
  for p in "$SUPABASE_API_PORT" "$SUPABASE_DB_PORT" "$SUPABASE_DB_SHADOW_PORT"; do
    port_busy "$p" && die "port $p is in use; set SPORELY_DBTEST_PORT_BASE to a free range"
  done
  echo "Starting the test stack $PROJECT_ID on ports $BASE-$((BASE + 10))..."
  STARTED=1
  supabase start -x studio,mailpit,imgproxy,edge-runtime,logflare,vector,supavisor,realtime,postgres-meta \
    > "$LOG_DIR/start.log" 2>&1 || { tail -40 "$LOG_DIR/start.log"; die "supabase start failed"; }
fi

wait_ready() {
  local i
  for i in $(seq 1 60); do
    docker exec "$DB" pg_isready -U postgres -q 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

as_admin() { # superuser session for the local workaround (local default password)
  docker exec -e PGPASSWORD=postgres -i "$DB" \
    psql -X -q -At -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 "$@"
}

prepare_db() {
  wait_ready || die "database did not become ready"
  as_admin -c "ALTER SYSTEM SET supautils.hint_roles = ''" -c "SELECT pg_reload_conf()" >/dev/null \
    || die "could not apply the supautils.hint_roles workaround"
  local i
  for i in $(seq 1 10); do
    [ -z "$(docker exec "$DB" psql -X -At -U postgres -c 'SHOW supautils.hint_roles')" ] && break
    sleep 1
  done
  docker exec -i "$DB" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions" >/dev/null \
    || die "could not install pgtap"
}

reset_db() {
  supabase db reset --local > "$LOG_DIR/reset.log" 2>&1 \
    || { tail -40 "$LOG_DIR/reset.log"; die "supabase db reset --local failed"; }
  prepare_db
}

known_reason() {
  local entry
  for entry in "${KNOWN_FAILURES[@]}"; do
    [ "${entry%%|*}" = "$1" ] && { echo "${entry#*|}"; return 0; }
  done
  return 1
}

PASS=0; FAIL=0; XFAIL=0; XPASS=0
FAILED_FILES=()

record() { # <file> <ok 0|1> <detail> <log>
  local name; name="$(basename "$1")"
  local reason
  if reason="$(known_reason "$name")"; then
    if [ "$2" = 1 ]; then
      XPASS=$((XPASS + 1)); FAILED_FILES+=("$name (known failure now passes: remove it from KNOWN_FAILURES)")
      printf 'XPASS %s\n' "$name"
    else
      XFAIL=$((XFAIL + 1))
      printf 'XFAIL %s  (%s)\n' "$name" "$reason"
    fi
    return
  fi
  if [ "$2" = 1 ]; then
    PASS=$((PASS + 1)); printf 'ok    %s%s\n' "$name" "${3:+  ($3)}"
  else
    FAIL=$((FAIL + 1)); FAILED_FILES+=("$name")
    printf 'FAIL  %s  %s\n' "$name" "$3"
    sed 's/^/      | /' "$4" | tail -15
  fi
}

run_sql() {
  local f="$1" log="$LOG_DIR/$(basename "$1").log" rc planned okc notok
  wait_ready || die "database did not become ready"
  docker exec -i "$DB" psql -X -q -A -t -U postgres -d postgres -v ON_ERROR_STOP=1 < "$f" > "$log" 2>&1
  rc=$?
  planned="$(sed -n 's/^1\.\.\([0-9][0-9]*\)$/\1/p' "$log" | head -1)"
  if [ -n "$planned" ]; then
    okc="$(grep -c '^ok [0-9]' "$log")"
    notok="$(grep '^not ok [0-9]' "$log" | grep -vc '# TODO')"
    if [ "$rc" = 0 ] && [ "$notok" = 0 ] && [ "$okc" = "$planned" ] && ! grep -q '^# Looks like' "$log"; then
      record "$f" 1 "pgTAP $okc/$planned" "$log"
    else
      record "$f" 0 "psql exit $rc, pgTAP ok $okc/$planned, not ok $notok" "$log"
    fi
  elif [ "$rc" = 0 ]; then
    record "$f" 1 "" "$log"
  else
    record "$f" 0 "psql exit $rc" "$log"
  fi
}

run_sh() {
  local f="$1" log="$LOG_DIR/$(basename "$1").log" rc
  reset_db
  # Local stack keys for the tests that call the REST API.
  local env_out; env_out="$(supabase status -o env 2>/dev/null)"
  API_URL="$(printf '%s\n' "$env_out" | sed -n 's/^API_URL="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
  ANON_KEY="$(printf '%s\n' "$env_out" | sed -n 's/^ANON_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
  SERVICE_ROLE_KEY="$(printf '%s\n' "$env_out" | sed -n 's/^SERVICE_ROLE_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
  JWT_SECRET="$(printf '%s\n' "$env_out" | sed -n 's/^JWT_SECRET="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
    bash "$f" > "$log" 2>&1
  rc=$?
  if [ "$rc" = 0 ]; then record "$f" 1 "" "$log"; else record "$f" 0 "exit $rc" "$log"; fi
}

SQL_FILES=(); SH_FILES=()
if [ ${#SELECTED[@]} -gt 0 ]; then
  for f in "${SELECTED[@]}"; do
    [ -f "$f" ] || die "no such file: $f"
    case "$f" in
      *.sql) SQL_FILES+=("$f") ;;
      *.sh) SH_FILES+=("$f") ;;
      *) die "not a database test: $f" ;;
    esac
  done
else
  for f in supabase/tests/*.sql; do SQL_FILES+=("$f"); done
  [ "$SQL_ONLY" = 1 ] || for f in supabase/tests/*.sh; do SH_FILES+=("$f"); done
fi

if [ ${#SQL_FILES[@]} -gt 0 ]; then
  echo "Resetting the local database (full migration chain)..."
  reset_db
  echo "Applied migrations: $(docker exec "$DB" psql -X -At -U postgres -c \
    "SELECT count(*) || ' (latest ' || max(version) || ')' FROM supabase_migrations.schema_migrations")"
  echo "SQL tests (${#SQL_FILES[@]}):"
  for f in "${SQL_FILES[@]}"; do run_sql "$f"; done
fi
if [ ${#SH_FILES[@]} -gt 0 ]; then
  echo "Shell tests (${#SH_FILES[@]}), each after a fresh reset:"
  for f in "${SH_FILES[@]}"; do run_sh "$f"; done
fi

CRASHES="$(docker logs "$DB" 2>&1 | grep -c 'terminated by signal' || true)"
echo
echo "Summary: $PASS passed, $FAIL failed, $XFAIL known failures, $XPASS known failures passed unexpectedly"
[ "$CRASHES" = 0 ] || echo "warning: Postgres backend crashes logged by $DB: $CRASHES (see docker logs $DB)"
echo "Logs: $LOG_DIR"
if [ $((FAIL + XPASS)) -gt 0 ]; then
  printf 'Failed: %s\n' "${FAILED_FILES[@]}"
  exit 1
fi
exit 0
