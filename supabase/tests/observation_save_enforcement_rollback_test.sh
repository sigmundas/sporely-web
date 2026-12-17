#!/usr/bin/env bash
# D5 (20261217120000_enforce_observation_save_rpc.sql): preflight, idempotency
# and rollback, on a LOCAL stack.
#
#   1. Reset to 20261214130000 (D4 applied, D5 not). The read-only preflight
#      supabase/observation-save-d5-preflight.sql reports matches_pre_d5 = t
#      and leaves nothing behind; its raw ACLs are recorded.
#   2. The D5 file applied with psql (not `migration up`, so a later
#      migration does not interfere), while a legacy PATCH admitted before it
#      holds its transaction open: D5 waits for it (lock drain), then
#      matches_post_d5 = t. The file run again (idempotent): same state.
#   3. supabase/rollbacks/20261217120000_rollback.sql: matches_pre_d5 = t and
#      the raw ACLs and write-stop rows equal step 1 exactly; run twice, same.
#      An operator's own write-stop row for one of D5's versions is kept by
#      D5 and survives the rollback.
#   4. On the rolled-back state observation_save_enforcement_test.sql FAILS
#      (the test discriminates); after the migration file again it passes.
#
# LOCAL only; it resets the database itself (scripts/test-db-local.sh resets
# again before the next shell test).
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-}"
case "${SUPABASE_PROJECT_ID:-}" in
  sporely-web-dbtest|sporely-web-dbtest-*) ;;
  *) echo "FAIL: run through scripts/test-db-local.sh (needs the isolated test stack)" >&2; exit 1 ;;
esac
[ "$DB" = "supabase_db_${SUPABASE_PROJECT_ID}" ] || { echo "FAIL: SUPABASE_DB_CONTAINER does not match the test stack" >&2; exit 1; }
P() { docker exec -i "$DB" psql -X -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
cd "$(dirname "$0")/../.."

MIG=supabase/migrations/20261217120000_enforce_observation_save_rpc.sql
RB=supabase/rollbacks/20261217120000_rollback.sql
PF=supabase/observation-save-d5-preflight.sql
TEST=supabase/tests/observation_save_enforcement_test.sql

# First row of the preflight:
# "<pre>|<post>|<fingerprint>|<latest>|<d1>|<purge>|<read_only>|<write_stop_missing>".
summary() { P -F '|' < "$PF" | sed -n 1p | cut -d'|' -f1-8; }
# Raw ACLs and every write-stop row (section 2 and 4), without timestamps.
acls() { P -F '|' < "$PF" | grep -E '^(acl |write stop\|)' | cut -d'|' -f1-3; }

PRE=20261214130000
supabase db reset --local --version "$PRE" > /dev/null 2>&1 || fail "reset to $PRE failed"
[ "$(P -c "select max(version) from supabase_migrations.schema_migrations")" = "$PRE" ] || fail "not at $PRE"
# The reset restores supautils.hint_roles. Step 4 runs refused calls, which
# crash the local images' supautils with it set: re-apply the test runner's
# LOCAL WORKAROUND (scripts/test-db-local.sh) on this test stack only.
docker exec -e PGPASSWORD=postgres -i "$DB" psql -X -q -At -h 127.0.0.1 -U supabase_admin -d postgres \
  -c "ALTER SYSTEM SET supautils.hint_roles = ''" -c "SELECT pg_reload_conf()" > /dev/null \
  || fail "could not apply the supautils.hint_roles workaround"
for _ in $(seq 1 10); do
  [ -z "$(P -c 'SHOW supautils.hint_roles')" ] && break
  sleep 1
done
[ -z "$(P -c 'SHOW supautils.hint_roles')" ] || fail "supautils.hint_roles is still set"

S="$(summary)"; echo "pre-D5:   $S"
IFS='|' read -r M_PRE M_POST FP LATEST D1 PURGE RO _ <<<"$S"
[ "$LATEST" = "$PRE" ] || fail "preflight reports latest migration $LATEST"
[ "$RO" = on ] || fail "the preflight does not run in a read-only transaction"
[ "$D1" = t ] && [ "$PURGE" = t ] || fail "D1 not installed or purge job inactive at $PRE"
[ "$M_PRE" = t ] && [ "$M_POST" = f ] || fail "pre-D5 state not recognised (fingerprint $FP)"
ACL_PRE="$(acls)"
grep -q '^acl table public.observations|postgres=arwdDxtm/postgres,service_role=arwdDxtm/postgres,authenticated=arwd/postgres$' <<<"$ACL_PRE" \
  || fail "unexpected pre-D5 table ACL: $ACL_PRE"
# The preflight changed nothing.
[ "$(acls)" = "$ACL_PRE" ] || fail "the preflight changed the state"

# An operator's row for one of D5's versions, with its own reason: D5 keeps
# it (and still counts the version as listed), the rollback keeps it.
P -c "insert into private.sync_client_write_block (client_version, reason) values ('1.0.1', 'operator test row')" > /dev/null
ACL_PRE="$(acls)"

# A legacy PATCH admitted before D5 and still open: the migration must wait
# for it (lock drain), then commit; the write lands before the revoke.
OWNER=00000000-0000-4000-8000-0000000d5b01
P > /dev/null <<SQL
INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at)
  VALUES ('$OWNER', 'authenticated', 'authenticated', 'd5-drain@example.test', '{}', now(), now());
INSERT INTO public.profiles (id, username, display_name, is_banned) VALUES ('$OWNER', 'd5_drain', 'D5 Drain', false);
INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE
  VALUES (99175001, '$OWNER', '2026-12-01', 'private', false, 'n0');
SQL
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
P > "$TMP/a.log" 2>&1 <<SQL &
BEGIN;
SELECT set_config('request.jwt.claims', '{"sub":"$OWNER","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
UPDATE public.observations SET notes = 'legacy in flight' WHERE id = 99175001;
RESET ROLE;
SELECT 'd5-drain-holding', pg_sleep(4);
COMMIT;
SQL
A_PID=$!
for _ in $(seq 1 50); do
  [ "$(P -c "select count(*) from pg_stat_activity where query like '%d5-drain-holding%' and pid <> pg_backend_pid()")" -ge 1 ] && break
  sleep 0.1
done
P < "$MIG" > "$TMP/mig.log" 2>&1 &
M_PID=$!
WAITED=no
for _ in $(seq 1 30); do
  if [ "$(P -c "select count(*) from pg_stat_activity where query like '%SHARE ROW EXCLUSIVE%' and wait_event_type = 'Lock' and pid <> pg_backend_pid()")" -ge 1 ]; then
    WAITED=yes; break
  fi
  sleep 0.1
done
wait "$A_PID" || { cat "$TMP/a.log"; fail "the in-flight legacy PATCH failed"; }
wait "$M_PID" || { cat "$TMP/mig.log"; fail "the migration failed after the drain"; }
[ "$WAITED" = yes ] || fail "the migration did not wait for the in-flight writer"
[ "$(P -c "select notes from public.observations where id = 99175001")" = "legacy in flight" ] \
  || fail "the admitted write did not land before the revoke"

S="$(summary)"; echo "post-D5:  $S"
IFS='|' read -r M_PRE M_POST FP _ _ _ _ MISSING <<<"$S"
[ "$M_POST" = t ] && [ "$M_PRE" = f ] || fail "post-D5 state not recognised (fingerprint $FP, missing '$MISSING')"
[ "$(P -c "select reason from private.sync_client_write_block where client_version = '1.0.1'")" = "operator test row" ] \
  || fail "D5 replaced the operator's row"
ACL_POST="$(acls)"

P < "$MIG" > /dev/null || fail "running the migration again failed"
[ "$(summary | cut -d'|' -f1-3)" = "f|t|$FP" ] || fail "the migration is not idempotent"
[ "$(acls)" = "$ACL_POST" ] || fail "running the migration again changed the raw ACLs"

P < "$RB" > /dev/null || fail "rollback failed"
S="$(summary)"; echo "rollback: $S"
[ "$(cut -d'|' -f1-2 <<<"$S")" = "t|f" ] || fail "rollback does not restore the pre-D5 state: $S"
[ "$(acls)" = "$ACL_PRE" ] || { diff <(echo "$ACL_PRE") <(acls) >&2 || true; fail "rollback ACLs differ from pre-D5"; }
P < "$RB" > /dev/null || fail "second rollback failed"
[ "$(acls)" = "$ACL_PRE" ] || fail "rollback is not idempotent"

# The enforcement test must fail on the rolled-back state ...
OUT="$( { echo 'BEGIN;'; sed -e '/^BEGIN;$/d' -e '/^ROLLBACK;$/d' "$TEST"; echo 'ROLLBACK;'; } | P 2>&1 || true)"
grep -q '^not ok' <<<"$OUT" || fail "observation_save_enforcement_test.sql passes without D5"
echo "without D5: $(grep -c '^not ok' <<<"$OUT") enforcement checks fail, as they must"

# ... and pass again once the migration is re-applied.
P < "$MIG" > /dev/null || fail "re-applying the migration after the rollback failed"
OUT="$(P < "$TEST" 2>&1)" || fail "enforcement test errored after re-apply: $OUT"
grep -q '^not ok' <<<"$OUT" && fail "enforcement test fails after re-apply: $(grep '^not ok' <<<"$OUT")"
[ "$(summary | cut -d'|' -f1-2)" = "f|t" ] || fail "re-applied state not recognised"
echo ok
