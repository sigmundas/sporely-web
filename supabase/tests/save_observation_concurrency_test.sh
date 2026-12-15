#!/usr/bin/env bash
# Two-session races for 20261214120000_save_observation_rpc.sql (sync-integrity
# milestone D1; D0 contract revision 4.1 §3.1, §3.6, §3.7, §6).
#
# Pattern of media_key_retirement_concurrency_test.sh: session A runs one call
# and holds its transaction open (pg_sleep); session B then runs the other and
# must be observed WAITING in pg_stat_activity before A commits. Cases:
#   1  one mutation id on two observations at once: B waits on the mutation
#      lock, then answers mutation_id_reused; nothing of B is written
#   2  one mutation id, same observation, delivered twice at once: B waits on
#      the row lock, then answers replay; one receipt, one bump
#   3  budget atomicity from an absent budget row: two first saves of an
#      owner; B waits for A's budget row; the count is exact (2)
#   4  budget atomicity at the limit: 599 admitted, two saves at once; B waits,
#      then answers rate_limited; the count is 600
#   5  settle against an in-flight delivery of the same id: settle queues
#      first and records abandoned; the delivery then replays abandoned and
#      writes nothing
#   6  a child INSERT that holds the rate bucket (the reference-use sync's
#      order: bucket, then a foreign-key KEY SHARE on the observation) against
#      a taxon save on that observation: no deadlock (§3.7, FOR NO KEY UPDATE)
#   7  REPEATABLE READ and SERIALIZABLE callers get
#      sporely_requires_read_committed
#
# Fixtures are COMMITTED (separate sessions need them), so run it only against
# a freshly reset LOCAL database, as npm run test:db does:
#   supabase db reset --local && bash supabase/tests/save_observation_concurrency_test.sh
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_sporely-web-dbtest}"
P() { docker exec -i "$DB" psql -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
LOG="$(mktemp -d "${TMPDIR:-/tmp}/save_observation_race.XXXXXX")"
U1=00000000-0000-4000-8000-0000000d1b01
U2=00000000-0000-4000-8000-0000000d1b02

[ "$(P -c "select count(*) from public.taxonomy_v2_releases where release_id = 'tax-2099.12.15-01'")" = 0 ] \
  || fail "fixtures exist; run against a freshly reset local database"

cleanup() {
  P >/dev/null 2>&1 <<SQL || true
DELETE FROM public.comments WHERE user_id IN ('$U1', '$U2');
DELETE FROM public.observations WHERE user_id IN ('$U1', '$U2');
DELETE FROM public.profiles WHERE id IN ('$U1', '$U2');
DELETE FROM auth.users WHERE id IN ('$U1', '$U2');
DELETE FROM private.shared_reference_rate_buckets;
DELETE FROM public.taxonomy_v2_taxa WHERE release_id = 'tax-2099.12.15-01';
DELETE FROM public.taxonomy_v2_concepts WHERE first_seen_release_id = 'tax-2099.12.15-01';
DELETE FROM public.taxonomy_v2_releases WHERE release_id = 'tax-2099.12.15-01';
SQL
  rm -rf "$LOG"
}
trap cleanup EXIT

P >/dev/null <<SQL
INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('$U1', 'authenticated', 'authenticated', 'd1-race-a@example.test', '{}', now(), now()),
  ('$U2', 'authenticated', 'authenticated', 'd1-race-b@example.test', '{}', now(), now());
INSERT INTO public.profiles (id, username, is_banned) VALUES ('$U1', 'd1_race_a', false), ('$U2', 'd1_race_b', false);
INSERT INTO public.taxonomy_v2_releases (
  release_id, taxonomy_schema_version, export_schema_version, manifest_schema_version,
  exporter_version, scope_predicate_id, source_gz_sha256, source_sqlite_sha256,
  whole_export_sha256, manifest_sha256, generated_at, status, row_counts,
  authoritative_namespace_counts, legacy_source_counts, dangling_parent_count,
  dangling_parent_report, source_manifest
) VALUES ('tax-2099.12.15-01', 2, 1, 1, 'test', 'test', repeat('1', 64), repeat('2', 64), repeat('3', 64),
          repeat('4', 64), now(), 'active', '{}', '{}', '{}', 0, '{}', '{}');
INSERT INTO public.taxonomy_v2_concepts (sporely_taxon_id, first_seen_release_id) VALUES (991501, 'tax-2099.12.15-01');
INSERT INTO public.taxonomy_v2_taxa (release_id, sporely_taxon_id, genus, specific_epithet, canonical_scientific_name,
  taxon_rank, canonical_source_system, canonical_external_id)
VALUES ('tax-2099.12.15-01', 991501, 'Amanita', 'muscaria', 'Amanita muscaria', 'species', 'test', 'a-1');
INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99150001, '$U1', '2026-12-01', 'public', false, 'n0'),
  (99150002, '$U1', '2026-12-01', 'public', false, 'n0'),
  (99150011, '$U2', '2026-12-01', 'public', false, 'n0'),
  (99150012, '$U2', '2026-12-01', 'public', false, 'n0');
SQL

# A session prologue: the user's JWT and a web User-Agent, as PostgREST sets them.
as_user() {
  cat <<SQL
SELECT set_config('request.jwt.claims', json_build_object('sub', '$1', 'role', 'authenticated')::text, false);
SELECT set_config('request.jwt.claim.sub', '$1', false);
SELECT set_config('request.headers', '{"user-agent": "Mozilla/5.0 race"}', false);
SET ROLE authenticated;
SQL
}

# save <user> <obs> <version> <mutation> <changes> [identity]: one call, as
# its own statement, printing the answer.
save_sql() {
  local ident="${6:-NULL}"
  echo "SELECT public.save_observation($2, $3, '$4', '$5'::jsonb, $ident);"
}

# Waits until another backend whose query contains $1 waits on a lock. The
# pattern must not contain quotes; a failing probe fails the test.
wait_for_waiter() {
  local pattern="$1" i n
  case "$pattern" in *"'"*) fail "wait_for_waiter: no quotes in patterns" ;; esac
  for i in $(seq 1 50); do
    n="$(P -c "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%$pattern%' AND pid <> pg_backend_pid()")" \
      || fail "wait_for_waiter: probe failed"
    case "$n" in ''|*[!0-9]*) fail "wait_for_waiter: probe answered '$n'" ;; esac
    [ "$n" != 0 ] && return 0
    sleep 0.1
  done
  return 1
}

M1=00000000-0000-4000-9000-00000000d101
M2=00000000-0000-4000-9000-00000000d102
M5=00000000-0000-4000-9000-00000000d105

# --- 1. One mutation id on two observations at once -------------------------
{ as_user "$U1"; echo "BEGIN;"; save_sql "$U1" 99150001 1 "$M1" '{"notes": "a1"}'; echo "SELECT pg_sleep(2); COMMIT;"; } \
  | P >"$LOG/1a" 2>&1 &
A=$!
sleep 0.5
{ as_user "$U1"; save_sql "$U1" 99150002 1 "$M1" '{"notes": "b1"}'; } | P >"$LOG/1b" 2>&1 &
B=$!
wait_for_waiter "99150002, 1, " || fail "case 1: B did not wait on the mutation lock"
wait $A; wait $B || true
grep -q '"status": "updated"' "$LOG/1a" || fail "case 1: A did not update: $(cat "$LOG/1a")"
grep -q 'mutation_id_reused' "$LOG/1b" || fail "case 1: B was not refused as mutation_id_reused: $(cat "$LOG/1b")"
[ "$(P -c "select notes from public.observations where id = 99150002")" = n0 ] || fail "case 1: B wrote"
pass "1 one mutation id on two observations: the second waits, then mutation_id_reused"

# --- 2. The same delivery twice at once --------------------------------------
{ as_user "$U1"; echo "BEGIN;"; save_sql "$U1" 99150002 1 "$M2" '{"notes": "a2"}'; echo "SELECT pg_sleep(2); COMMIT;"; } \
  | P >"$LOG/2a" 2>&1 &
A=$!
sleep 0.5
{ as_user "$U1"; save_sql "$U1" 99150002 1 "$M2" '{"notes": "a2"}'; } | P >"$LOG/2b" 2>&1 &
B=$!
wait_for_waiter "$M2" || fail "case 2: B did not wait on the row lock"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/2a" || fail "case 2: A did not update: $(cat "$LOG/2a")"
grep -q '"status": "replay"' "$LOG/2b" || fail "case 2: B did not replay: $(cat "$LOG/2b")"
[ "$(P -c "select row_version from public.observations where id = 99150002")" = 2 ] || fail "case 2: version moved twice"
[ "$(P -c "select count(*) from private.observation_save_receipts where mutation_id = '$M2'")" = 1 ] || fail "case 2: receipts"
pass "2 the same delivery twice at once: one write, the second replays"

# --- 3. Budget atomicity from an absent budget row ---------------------------
[ "$(P -c "select count(*) from private.observation_save_budget where user_id = '$U2'")" = 0 ] || fail "case 3: budget row exists"
{ as_user "$U2"; echo "BEGIN;"; save_sql "$U2" 99150011 1 00000000-0000-4000-9000-00000000d131 '{"notes": "a3"}'; echo "SELECT pg_sleep(2); COMMIT;"; } \
  | P >"$LOG/3a" 2>&1 &
A=$!
sleep 0.5
{ as_user "$U2"; save_sql "$U2" 99150012 1 00000000-0000-4000-9000-00000000d132 '{"notes": "b3"}'; } | P >"$LOG/3b" 2>&1 &
B=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d132" || fail "case 3: B did not wait for A's budget row"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/3a" && grep -q '"status": "updated"' "$LOG/3b" || fail "case 3: $(cat "$LOG/3a" "$LOG/3b")"
[ "$(P -c "select admitted from private.observation_save_budget where user_id = '$U2'")" = 2 ] || fail "case 3: admitted is not 2"
pass "3 two first saves: the second waits for the first's budget row; the count is exact"

# --- 4. Budget atomicity at the limit ----------------------------------------
P -c "UPDATE private.observation_save_budget SET admitted = 599, window_start = now() WHERE user_id = '$U2'" >/dev/null
{ as_user "$U2"; echo "BEGIN;"; save_sql "$U2" 99150011 2 00000000-0000-4000-9000-00000000d141 '{"notes": "a4"}'; echo "SELECT pg_sleep(2); COMMIT;"; } \
  | P >"$LOG/4a" 2>&1 &
A=$!
sleep 0.5
{ as_user "$U2"; save_sql "$U2" 99150012 2 00000000-0000-4000-9000-00000000d142 '{"notes": "b4"}'; } | P >"$LOG/4b" 2>&1 &
B=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d142" || fail "case 4: B did not wait on the budget row"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/4a" || fail "case 4: A did not update: $(cat "$LOG/4a")"
grep -q '"status": "rate_limited"' "$LOG/4b" || fail "case 4: B was not rate_limited: $(cat "$LOG/4b")"
[ "$(P -c "select admitted from private.observation_save_budget where user_id = '$U2'")" = 600 ] || fail "case 4: admitted is not 600"
[ "$(P -c "select notes from public.observations where id = 99150012")" = b3 ] || fail "case 4: B wrote"
pass "4 at the limit: the second save waits, then is rate_limited; the count stops at 600"

# --- 5. Settle against an in-flight delivery ---------------------------------
# X holds the row; settle queues on the row first, then the delivery.
{ echo "BEGIN; SELECT 1 FROM public.observations WHERE id = 99150001 FOR NO KEY UPDATE; SELECT pg_sleep(2); COMMIT;"; } \
  | P >"$LOG/5x" 2>&1 &
X=$!
sleep 0.5
{ as_user "$U1"; echo "SELECT public.settle_save_attempt(99150001, '$M5');"; } | P >"$LOG/5s" 2>&1 &
S=$!
wait_for_waiter "settle_save_attempt(99150001" || fail "case 5: settle did not wait"
{ as_user "$U1"; save_sql "$U1" 99150001 2 "$M5" '{"notes": "late"}'; } | P >"$LOG/5d" 2>&1 &
D=$!
wait_for_waiter "99150001, 2, " || fail "case 5: the delivery did not wait"
wait $X; wait $S; wait $D
grep -q '"status": "abandoned"' "$LOG/5s" || fail "case 5: settle did not abandon: $(cat "$LOG/5s")"
grep -q '"status": "replay"' "$LOG/5d" && grep -q '"status": "abandoned"' "$LOG/5d" \
  || fail "case 5: the delivery did not replay abandoned: $(cat "$LOG/5d")"
[ "$(P -c "select notes from public.observations where id = 99150001")" = a1 ] || fail "case 5: the late delivery wrote"
pass "5 settle first: the in-flight delivery replays abandoned and writes nothing"

# --- 6. Bucket then child INSERT, against a taxon save ------------------------
# Session R does what sync_observation_reference_use does: take the shared
# rate bucket, then insert a child row whose foreign key takes KEY SHARE on the
# observation (a comment here; the lock sequence is the same). Session S saves
# a taxon change on that observation: it locks the row (NO KEY UPDATE), then
# its UPDATE waits for R's bucket. With FOR UPDATE at step 3 R's KEY SHARE
# would wait for S: a deadlock. Start early in a minute so both use one bucket.
while [ "$(date +%S | sed 's/^0//')" -gt 50 ]; do sleep 1; done
{ echo "BEGIN;"
  echo "SELECT set_config('request.jwt.claims', json_build_object('sub', '$U1', 'role', 'authenticated')::text, true);"
  echo "SELECT set_config('request.jwt.claim.sub', '$U1', true);"
  echo "SELECT private.consume_shared_reference_request();"
  echo "SELECT pg_sleep(2);"
  echo "INSERT INTO public.comments (observation_id, user_id, body) VALUES (99150001, '$U1', 'race');"
  echo "COMMIT;"; } | P >"$LOG/6r" 2>&1 &
R=$!
sleep 0.5
{ as_user "$U1"; save_sql "$U1" 99150001 2 00000000-0000-4000-9000-00000000d161 \
    '{"red_list_category": "LC", "red_list_categories_json": {}}' \
    "'{\"action\": \"set_sporely\", \"genus\": \"Amanita\", \"species\": \"muscaria\", \"common_name\": null, \"sporely_taxon_id\": 991501}'::jsonb"; } \
  | P >"$LOG/6s" 2>&1 &
S=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d161" || fail "case 6: the save did not wait for the bucket"
wait $R || fail "case 6: the child insert failed: $(cat "$LOG/6r")"
wait $S || fail "case 6: the save failed: $(cat "$LOG/6s")"
grep -q '"status": "updated"' "$LOG/6s" || fail "case 6: $(cat "$LOG/6s")"
grep -q 'deadlock' "$LOG/6r" "$LOG/6s" && fail "case 6: deadlock"
[ "$(P -c "select selected_sporely_taxon_id from public.observations where id = 99150001")" = 991501 ] || fail "case 6: taxon"
pass "6 a bucket holder's child INSERT and a taxon save on the same row: no deadlock"

# --- 7. Isolation -------------------------------------------------------------
for level in "REPEATABLE READ" "SERIALIZABLE"; do
  out="$({ echo "BEGIN ISOLATION LEVEL $level;"; as_user "$U1"; save_sql "$U1" 99150001 3 00000000-0000-4000-9000-00000000d171 '{"notes": "iso"}'; echo "COMMIT;"; } | P 2>&1 || true)"
  echo "$out" | grep -q 'requires READ COMMITTED' || fail "case 7 ($level): $out"
  out="$({ echo "BEGIN ISOLATION LEVEL $level;"; as_user "$U1"; echo "SELECT public.settle_save_attempt(99150001, '00000000-0000-4000-9000-00000000d172');"; echo "COMMIT;"; } | P 2>&1 || true)"
  echo "$out" | grep -q 'requires READ COMMITTED' || fail "case 7 settle ($level): $out"
done
[ "$(P -c "select count(*) from private.observation_save_receipts where mutation_id in ('00000000-0000-4000-9000-00000000d171', '00000000-0000-4000-9000-00000000d172')")" = 0 ] \
  || fail "case 7: a receipt was recorded"
pass "7 REPEATABLE READ and SERIALIZABLE callers are refused"

echo "save_observation_concurrency_test: all cases passed"
