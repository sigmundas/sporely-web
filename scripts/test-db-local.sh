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
#      without its own top-level BEGIN runs inside BEGIN ... ROLLBACK, so no
#      fixture outlives it. A file that prints TAP (pgTAP) must print a plan
#      and report every planned test ok; a Postgres backend crash during a
#      file fails it, even a known failure;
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
#   SPORELY_DBTEST_PROJECT_ID   default sporely-web-dbtest; must start with it
#   SPORELY_DBTEST_PORT_BASE    default 55320 (uses base .. base+10)
# Inherited variables that could point the CLI, psql or the shell tests at
# another database or host (SUPABASE_SERVICES_HOSTNAME, SUPABASE_*_URL,
# DATABASE_URL, PG*, a TCP DOCKER_HOST, ...) are cleared or refused.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

PROJECT_ID="${SPORELY_DBTEST_PROJECT_ID:-sporely-web-dbtest}"
BASE="${SPORELY_DBTEST_PORT_BASE:-55320}"

# Files that fail on a fresh reset for a reason that is not local-only.
# Format: "<file name>|<signature>|<reason>". The signature is an extended
# regular expression (grep -E, without "|") for the known failure's own
# message. An entry matches by file name AND by failure: the file must fail,
# its log must contain the signature, and if it prints TAP results every
# "not ok" line must match the signature. A file that fails any other way is a plain FAIL, so a
# new regression in a known-failing file is not reported as XFAIL. If the file
# passes, the run fails so the entry gets removed.
# A file stops at its first failed check (a DO block raises, a shell test
# exits), so the checks after a known failure do not run: keep the known
# failure the last check of its file, or isolate it in a file of its own.
KNOWN_FAILURES=(
  "public_observation_point_prep_test.sql|^ERROR:  image C point should have all prep keys stripped, got .*\"contrastMethod\": \"Not_set\"|20260721120000 re-created get_public_observation without the 20260716140000 Not_set filter for per-point contrastMethod/mountReagent/stainReagent; the test still expects the keys stripped (its last check)"
  # The three below were written while their stage was the newest migration
  # and cannot pass at today's head without being rewritten. Each stops at its
  # known failure, so the checks after it do not run (tracked for rewriting
  # or retirement).
  "reference_client_capability_rollback_test.sh|^FAIL: rollback state differs from pre-stage$|the pre-stage fingerprint predates 20261002150000 (policy reference_curated_forks_contribution_reader_select), and reference_client_capability_test.sql now expects the 20261026180718 single-user behaviour, so it fails on a reset to 20261002120000 as well"
  "reference_client_devices_clear_stale_test.sh|^FAIL: guard should block$|since 20261026180718 private.reference_creation_blocked_by_older_client always returns false, so the guard the operator script clears never blocks; passes on a reset to 20261002120000"
  "shared_reference_backfill_migration_test.sh|^FAIL: migration up failed$|after its reset to 20261001091940 it runs migration up to the head, and the 20261125210000 precondition refuses its fixture contributions (accounts without a finished profile); it also expects 20261001113007 to be the newest migration"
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

# The project id names the stack this script resets and stops. It must be a
# dedicated test id: never config.toml's id (the dev stack), never one the CLI
# would normalize to something else (an empty id stops every local project),
# and never a hosted project ref.
PROD_REF="$(sed -n 's/^project_id *= *"\(.*\)"/\1/p' supabase/config.toml)"
[ "$PROJECT_ID" != "$PROD_REF" ] || die "SPORELY_DBTEST_PROJECT_ID must differ from config.toml's project_id"
case "$PROJECT_ID" in
  sporely-web-dbtest) ;;
  sporely-web-dbtest-*) case "${PROJECT_ID#sporely-web-dbtest-}" in *[!a-z0-9-]*|'') die "invalid project id: $PROJECT_ID" ;; esac ;;
  *) die "SPORELY_DBTEST_PROJECT_ID must be sporely-web-dbtest or sporely-web-dbtest-<suffix>" ;;
esac
case "$BASE" in
  [1-9][0-9][0-9][0-9]|[1-9][0-9][0-9][0-9][0-9]) [ "$BASE" -ge 1024 ] && [ "$BASE" -le 65000 ] || die "invalid port base: $BASE" ;;
  *) die "invalid port base: $BASE" ;;
esac

# Nothing inherited may redirect a connection away from the test stack.
case "${DOCKER_HOST:-}" in
  ''|unix://*) ;;
  *) die "DOCKER_HOST=$DOCKER_HOST: the test stack must run on the local Docker socket" ;;
esac
unset SUPABASE_SERVICES_HOSTNAME SUPABASE_API_EXTERNAL_URL SUPABASE_DB_URL SUPABASE_ACCESS_TOKEN \
  DATABASE_URL PGHOST PGHOSTADDR PGPORT PGUSER PGPASSWORD PGDATABASE PGSERVICE PGSERVICEFILE PGPASSFILE \
  API_URL ANON_KEY SERVICE_ROLE_KEY JWT_SECRET

SQL_FILES=(); SH_FILES=()
if [ ${#SELECTED[@]} -gt 0 ]; then
  for f in "${SELECTED[@]}"; do
    f="supabase/tests/${f##*/}" # only files directly in supabase/tests
    [ -f "$f" ] || die "no such test in supabase/tests: $f"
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

# One run per test stack at a time: a second run would reset the first's
# database under it, and the first would stop the stack the second uses.
LOCK="${TMPDIR:-/tmp}/sporely-dbtest-${PROJECT_ID}.lock"
mkdir "$LOCK" 2>/dev/null || die "another run holds $LOCK (remove it if no run is active)"
LOCKED=1

running() { [ -n "$(docker ps -q --filter "name=^${DB}\$")" ]; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

cleanup() {
  if [ "$STARTED" = 1 ] && [ "$KEEP_RUNNING" = 0 ]; then
    echo "Stopping the test stack ($PROJECT_ID)..."
    supabase stop --no-backup >/dev/null 2>&1 || echo "warning: supabase stop failed" >&2
  fi
  [ "${LOCKED:-0}" = 1 ] && rmdir "$LOCK" 2>/dev/null
  return 0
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
  local i hint applied=0
  for i in $(seq 1 10); do
    if hint="$(docker exec "$DB" psql -X -At -U postgres -c 'SHOW supautils.hint_roles' 2>/dev/null)" \
        && [ -z "$hint" ]; then
      applied=1; break
    fi
    sleep 1
  done
  [ "$applied" = 1 ] || die "supautils.hint_roles is still set after the reload"
  docker exec -i "$DB" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions" >/dev/null \
    || die "could not install pgtap"
}

reset_db() {
  supabase db reset --local > "$LOG_DIR/reset.log" 2>&1 \
    || { tail -40 "$LOG_DIR/reset.log"; die "supabase db reset --local failed"; }
  prepare_db
  CRASH_MARK="$(crash_count)"
}

crash_count() { docker logs "$DB" 2>&1 | grep -c 'terminated by signal' || true; }
CRASH_MARK=0
TOTAL_CRASHES=0

take_crashes() { # sets NEW_CRASHES to the crashes since the mark, moves the mark
  local now; now="$(crash_count)"
  NEW_CRASHES=$((now - CRASH_MARK))
  CRASH_MARK="$now"
}

known_entry() { # <file name>: prints "<signature>|<reason>" of its entry
  local entry
  for entry in "${KNOWN_FAILURES[@]}"; do
    [ "${entry%%|*}" = "$1" ] && { echo "${entry#*|}"; return 0; }
  done
  return 1
}

# <log> <signature>: the failure in the log is the known one. The log holds the
# signature, and every failing TAP result (if any) matches it.
known_failure_matches() {
  grep -Eq -- "$2" "$1" || return 1
  local other
  other="$(grep -E '^not ok [0-9]+' "$1" | grep -v '# TODO' | grep -Evc -- "$2")"
  [ "$other" = 0 ]
}

PASS=0; FAIL=0; XFAIL=0; XPASS=0
FAILED_FILES=()

record() { # <file> <ok 0|1> <detail> <log> [crashes]
  local name; name="$(basename "$1")"
  local reason
  if [ "${5:-0}" -gt 0 ]; then # a crash is never an expected failure
    TOTAL_CRASHES=$((TOTAL_CRASHES + $5))
    FAIL=$((FAIL + 1)); FAILED_FILES+=("$name (Postgres backend crashed)")
    printf 'FAIL  %s  Postgres backend crashed %s time(s) during this file\n' "$name" "$5"
    sed 's/^/      | /' "$4" | tail -15
    return
  fi
  local entry signature
  if entry="$(known_entry "$name")"; then
    signature="${entry%%|*}"; reason="${entry#*|}"
    if [ "$2" = 1 ]; then
      XPASS=$((XPASS + 1)); FAILED_FILES+=("$name (known failure now passes: remove it from KNOWN_FAILURES)")
      printf 'XPASS %s\n' "$name"
    elif known_failure_matches "$4" "$signature"; then
      XFAIL=$((XFAIL + 1))
      printf 'XFAIL %s  (%s)\n' "$name" "$reason"
    else
      FAIL=$((FAIL + 1)); FAILED_FILES+=("$name (a known-failing file failed in another way)")
      printf 'FAIL  %s  %s; not its known failure /%s/\n' "$name" "$3" "$signature"
      sed 's/^/      | /' "$4" | tail -15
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

has_own_transaction() { grep -qiE '^[[:space:]]*(BEGIN|START[[:space:]]+TRANSACTION)[[:space:]]*;' "$1"; }

run_sql() {
  local f="$1" log="$LOG_DIR/$(basename "$1").log" rc planned results distinct failing crashes
  wait_ready || die "database did not become ready"
  if has_own_transaction "$f"; then
    docker exec -i "$DB" psql -X -q -A -t -U postgres -d postgres -v ON_ERROR_STOP=1 < "$f" > "$log" 2>&1
  else # no fixture outlives the file
    { echo 'BEGIN;'; cat "$f"; echo; echo 'ROLLBACK;'; } \
      | docker exec -i "$DB" psql -X -q -A -t -U postgres -d postgres -v ON_ERROR_STOP=1 > "$log" 2>&1
  fi
  rc=$?
  take_crashes; crashes="$NEW_CRASHES"
  planned="$(sed -n 's/^1\.\.\([0-9][0-9]*\)$/\1/p' "$log" | head -1)"
  # TAP results: "ok N" / "not ok N", a "# TODO" result counts as run.
  results="$(grep -cE '^(not )?ok [0-9]+' "$log")"
  distinct="$(grep -E '^(not )?ok [0-9]+' "$log" | sed -E 's/^(not )?ok ([0-9]+).*/\2/' | sort -u | grep -c .)"
  failing="$(grep -E '^not ok [0-9]+' "$log" | grep -vc '# TODO')"
  if [ -n "$planned" ] || [ "$results" -gt 0 ]; then
    if [ "$rc" = 0 ] && [ -n "$planned" ] && [ "$failing" = 0 ] && [ "$results" = "$planned" ] \
        && [ "$distinct" = "$planned" ] && ! grep -q '^# Looks like' "$log"; then
      record "$f" 1 "pgTAP $results/$planned" "$log" "$crashes"
    else
      record "$f" 0 "psql exit $rc, pgTAP plan ${planned:-missing}, results $results, failing $failing" "$log" "$crashes"
    fi
  elif [ "$rc" = 0 ]; then
    record "$f" 1 "" "$log" "$crashes"
  else
    record "$f" 0 "psql exit $rc" "$log" "$crashes"
  fi
}

run_sh() {
  local f="$1" log="$LOG_DIR/$(basename "$1").log" rc crashes
  reset_db
  # Local stack keys for the tests that call the REST API. The URL must be
  # this test stack's own API port, or the REST tests could write elsewhere.
  local env_out api_url; env_out="$(supabase status -o env 2>/dev/null)"
  api_url="$(printf '%s\n' "$env_out" | sed -n 's/^API_URL="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')"
  case "$api_url" in
    "http://127.0.0.1:${SUPABASE_API_PORT}"|"http://localhost:${SUPABASE_API_PORT}") ;;
    *) die "supabase status reports API_URL '$api_url', not the test stack's port $SUPABASE_API_PORT" ;;
  esac
  API_URL="$api_url" \
  ANON_KEY="$(printf '%s\n' "$env_out" | sed -n 's/^ANON_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
  SERVICE_ROLE_KEY="$(printf '%s\n' "$env_out" | sed -n 's/^SERVICE_ROLE_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
  JWT_SECRET="$(printf '%s\n' "$env_out" | sed -n 's/^JWT_SECRET="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p')" \
    bash "$f" > "$log" 2>&1
  rc=$?
  take_crashes; crashes="$NEW_CRASHES"
  if [ "$rc" = 0 ]; then record "$f" 1 "" "$log" "$crashes"; else record "$f" 0 "exit $rc" "$log" "$crashes"; fi
}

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

echo
echo "Summary: $PASS passed, $FAIL failed, $XFAIL known failures, $XPASS known failures passed unexpectedly"
[ "$TOTAL_CRASHES" = 0 ] || echo "Postgres backend crashes: $TOTAL_CRASHES (each fails its file)"
echo "Logs: $LOG_DIR"
if [ $((FAIL + XPASS)) -gt 0 ]; then
  printf 'Failed: %s\n' "${FAILED_FILES[@]}"
  exit 1
fi
exit 0
