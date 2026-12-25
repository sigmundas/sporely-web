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
#   8  image cleanup with a candidate locked by another session: the save
#      completes while the lock is held, skips that row without replacing it
#  10  the first budget inserter rolls back: the waiter's windows start at its
#      own charge, not before its wait
#   9  a caller's temporary types named like built-ins (pg_temp.jsonb, text,
#      date, ...) are not picked up by D1's own code (search_path '' still
#      searches pg_temp first for types, so every D1 body qualifies its types)
#
# No step relies on timing. A lock holder waits at a barrier (a row in
# race_barrier); the script starts the contender only after it has seen the
# holder reach the barrier, and releases it only after it has seen the
# contender waiting.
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
# One run per database at a time: a second run must not clean up the first's
# fixtures. Taken before the preflight; released on exit.
RUN_LOCK="${TMPDIR:-/tmp}/save_observation_race-${DB}.lock"
mkdir "$RUN_LOCK" 2>/dev/null || { echo "FAIL: another run holds $RUN_LOCK" >&2; exit 1; }
U1=00000000-0000-4000-8000-0000000d1b01
U2=00000000-0000-4000-8000-0000000d1b02
U3=00000000-0000-4000-8000-0000000d1b03

trap 'rm -rf "$LOG"; rmdir "$RUN_LOCK" 2>/dev/null || true' EXIT
[ "$(P -c "select count(*) from public.taxonomy_v2_releases where release_id = 'tax-2099.12.15-01'")" = 0 ] \
  || fail "fixtures exist; run against a freshly reset local database"

[ "$(P -c "select count(*) from auth.users where id in ('$U1', '$U2')")" = 0 ] \
  || fail "fixture users exist; run against a freshly reset local database"
[ "$(P -c "select to_regclass('public.race_barrier') is null")" = t ] || fail "race_barrier exists"

# Removes only what this run created: its two users (their observations,
# receipts and budgets cascade), their rate buckets, its release, and the
# barrier table.
CREATED=0
cleanup() {
  [ "$CREATED" = 1 ] && P >/dev/null 2>&1 <<SQL || true
DELETE FROM public.comments WHERE user_id IN ('$U1', '$U2', '$U3');
DELETE FROM public.observations WHERE user_id IN ('$U1', '$U2', '$U3');
DELETE FROM public.profiles WHERE id IN ('$U1', '$U2', '$U3');
DELETE FROM auth.users WHERE id IN ('$U1', '$U2', '$U3');
DELETE FROM private.shared_reference_rate_buckets
 WHERE actor_hash IN (encode(extensions.digest(convert_to('user:$U1', 'UTF8'), 'sha256'), 'hex'),
                      encode(extensions.digest(convert_to('user:$U2', 'UTF8'), 'sha256'), 'hex'));
DELETE FROM public.taxonomy_v2_taxa WHERE release_id = 'tax-2099.12.15-01';
DELETE FROM public.taxonomy_v2_concepts WHERE first_seen_release_id = 'tax-2099.12.15-01';
DELETE FROM public.taxonomy_v2_releases WHERE release_id = 'tax-2099.12.15-01';
DROP TABLE IF EXISTS public.race_barrier;
SQL
  rm -rf "$LOG"
  rmdir "$RUN_LOCK" 2>/dev/null || true
}
trap cleanup EXIT
# Claim the fixtures in one statement, all or nothing: if any of the users
# exists (another run, or a leftover), the INSERT fails and rolls back, and
# this run leaves without cleaning up anything.
P -c "INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('$U1', 'authenticated', 'authenticated', 'd1-race-a@example.test', '{}', now(), now()),
  ('$U2', 'authenticated', 'authenticated', 'd1-race-b@example.test', '{}', now(), now()),
  ('$U3', 'authenticated', 'authenticated', 'd1-race-c@example.test', '{}', now(), now())" >/dev/null 2>&1 \
  || fail "could not claim the fixture users; another run is using this database, or a run left them behind"
CREATED=1

P >/dev/null <<SQL
INSERT INTO public.profiles (id, username, is_banned) VALUES
  ('$U1', 'd1_race_a', false), ('$U2', 'd1_race_b', false), ('$U3', 'd1_race_c', false);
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
CREATE TABLE public.race_barrier (name text PRIMARY KEY);
GRANT SELECT ON public.race_barrier TO authenticated;
INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99150001, '$U1', '2026-12-01', 'public', false, 'n0'),
  (99150002, '$U1', '2026-12-01', 'public', false, 'n0'),
  (99150011, '$U2', '2026-12-01', 'public', false, 'n0'),
  (99150012, '$U2', '2026-12-01', 'public', false, 'n0'),
  (99150021, '$U3', '2026-12-01', 'public', false, 'n0'),
  (99150022, '$U3', '2026-12-01', 'public', false, 'n0');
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

# hold <name>: SQL that keeps the current transaction open until the barrier
# <name> is released (at most 60 s, then the run fails).
hold() {
  echo "DO \$\$ BEGIN FOR i IN 1..600 LOOP EXIT WHEN EXISTS (SELECT 1 FROM public.race_barrier WHERE name = '$1'); PERFORM pg_sleep(0.1); END LOOP; IF NOT EXISTS (SELECT 1 FROM public.race_barrier WHERE name = '$1') THEN RAISE EXCEPTION 'barrier $1 never released'; END IF; END \$\$;"
}
release() { P -c "INSERT INTO public.race_barrier VALUES ('$1')" >/dev/null; }
# wait_for_holder <name> <pid>: waits until the session that will wait at
# barrier <name> has reached it (so it holds its locks), failing if that
# session exits first or does not get there within 20 s.
wait_for_holder() {
  local name="$1" pid="$2" i n
  for i in $(seq 1 200); do
    kill -0 "$pid" 2>/dev/null || fail "holder $name exited early: $(cat "$LOG"/* 2>/dev/null | tail -5)"
    n="$(P -c "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%barrier $name never%' AND pid <> pg_backend_pid()")" \
      || fail "wait_for_holder: probe failed"
    [ "$n" != 0 ] && return 0
    sleep 0.1
  done
  fail "holder $name never reached its barrier"
}

M1=00000000-0000-4000-9000-00000000d101
M2=00000000-0000-4000-9000-00000000d102
M5=00000000-0000-4000-9000-00000000d105

BAR=case1
# --- 1. One mutation id on two observations at once -------------------------
{ as_user "$U1"; echo "BEGIN;"; save_sql "$U1" 99150001 1 "$M1" '{"notes": "a1"}'; hold "$BAR"; echo "COMMIT;"; } \
  | P >"$LOG/1a" 2>&1 &
A=$!
wait_for_holder "$BAR" $A
{ as_user "$U1"; save_sql "$U1" 99150002 1 "$M1" '{"notes": "b1"}'; } | P >"$LOG/1b" 2>&1 &
B=$!
wait_for_waiter "99150002, 1, " || fail "case 1: B did not wait on the mutation lock"
release "$BAR"
wait $A; wait $B || true
grep -q '"status": "updated"' "$LOG/1a" || fail "case 1: A did not update: $(cat "$LOG/1a")"
grep -q 'mutation_id_reused' "$LOG/1b" || fail "case 1: B was not refused as mutation_id_reused: $(cat "$LOG/1b")"
[ "$(P -c "select notes from public.observations where id = 99150002")" = n0 ] || fail "case 1: B wrote"
pass "1 one mutation id on two observations: the second waits, then mutation_id_reused"

BAR=case2
# --- 2. The same delivery twice at once --------------------------------------
{ as_user "$U1"; echo "BEGIN;"; save_sql "$U1" 99150002 1 "$M2" '{"notes": "a2"}'; hold "$BAR"; echo "COMMIT;"; } \
  | P >"$LOG/2a" 2>&1 &
A=$!
wait_for_holder "$BAR" $A
{ as_user "$U1"; save_sql "$U1" 99150002 1 "$M2" '{"notes": "a2"}'; } | P >"$LOG/2b" 2>&1 &
B=$!
wait_for_waiter "$M2" || fail "case 2: B did not wait on the row lock"
release "$BAR"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/2a" || fail "case 2: A did not update: $(cat "$LOG/2a")"
grep -q '"status": "replay"' "$LOG/2b" || fail "case 2: B did not replay: $(cat "$LOG/2b")"
[ "$(P -c "select row_version from public.observations where id = 99150002")" = 2 ] || fail "case 2: version moved twice"
[ "$(P -c "select count(*) from private.observation_save_receipts where mutation_id = '$M2'")" = 1 ] || fail "case 2: receipts"
pass "2 the same delivery twice at once: one write, the second replays"

BAR=case3
# --- 3. Budget atomicity from an absent budget row ---------------------------
[ "$(P -c "select count(*) from private.observation_save_budget where user_id = '$U2'")" = 0 ] || fail "case 3: budget row exists"
{ as_user "$U2"; echo "BEGIN;"; save_sql "$U2" 99150011 1 00000000-0000-4000-9000-00000000d131 '{"notes": "a3"}'; hold "$BAR"; echo "COMMIT;"; } \
  | P >"$LOG/3a" 2>&1 &
A=$!
wait_for_holder "$BAR" $A
{ as_user "$U2"; save_sql "$U2" 99150012 1 00000000-0000-4000-9000-00000000d132 '{"notes": "b3"}'; } | P >"$LOG/3b" 2>&1 &
B=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d132" || fail "case 3: B did not wait for A's budget row"
release "$BAR"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/3a" && grep -q '"status": "updated"' "$LOG/3b" || fail "case 3: $(cat "$LOG/3a" "$LOG/3b")"
[ "$(P -c "select admitted from private.observation_save_budget where user_id = '$U2'")" = 2 ] || fail "case 3: admitted is not 2"
pass "3 two first saves: the second waits for the first's budget row; the count is exact"

BAR=case4
# --- 4. Budget atomicity at the limit ----------------------------------------
P -c "UPDATE private.observation_save_budget SET admitted = 599, window_start = now() WHERE user_id = '$U2'" >/dev/null
{ as_user "$U2"; echo "BEGIN;"; save_sql "$U2" 99150011 2 00000000-0000-4000-9000-00000000d141 '{"notes": "a4"}'; hold "$BAR"; echo "COMMIT;"; } \
  | P >"$LOG/4a" 2>&1 &
A=$!
wait_for_holder "$BAR" $A
{ as_user "$U2"; save_sql "$U2" 99150012 2 00000000-0000-4000-9000-00000000d142 '{"notes": "b4"}'; } | P >"$LOG/4b" 2>&1 &
B=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d142" || fail "case 4: B did not wait on the budget row"
release "$BAR"
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/4a" || fail "case 4: A did not update: $(cat "$LOG/4a")"
grep -q '"status": "rate_limited"' "$LOG/4b" || fail "case 4: B was not rate_limited: $(cat "$LOG/4b")"
[ "$(P -c "select admitted from private.observation_save_budget where user_id = '$U2'")" = 600 ] || fail "case 4: admitted is not 600"
[ "$(P -c "select notes from public.observations where id = 99150012")" = b3 ] || fail "case 4: B wrote"
pass "4 at the limit: the second save waits, then is rate_limited; the count stops at 600"

# --- 5. Settle against an in-flight delivery ---------------------------------
# X holds the row; settle queues on the row first, then the delivery.
{ echo "BEGIN; SELECT 1 FROM public.observations WHERE id = 99150001 FOR NO KEY UPDATE;"; hold case5; echo "COMMIT;"; } \
  | P >"$LOG/5x" 2>&1 &
X=$!
wait_for_holder case5 $X
{ as_user "$U1"; echo "SELECT public.settle_save_attempt(99150001, '$M5');"; } | P >"$LOG/5s" 2>&1 &
S=$!
wait_for_waiter "settle_save_attempt(99150001" || fail "case 5: settle did not wait"
{ as_user "$U1"; save_sql "$U1" 99150001 2 "$M5" '{"notes": "late"}'; } | P >"$LOG/5d" 2>&1 &
D=$!
wait_for_waiter "99150001, 2, " || fail "case 5: the delivery did not wait"
release case5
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
# R holds this minute's and the next minute's bucket rows, so the save waits
# on R whichever minute its limiter call lands in.
{ echo "BEGIN;"
  echo "SELECT set_config('request.jwt.claims', json_build_object('sub', '$U1', 'role', 'authenticated')::text, true);"
  echo "SELECT set_config('request.jwt.claim.sub', '$U1', true);"
  echo "SELECT private.consume_shared_reference_request();"
  echo "INSERT INTO private.shared_reference_rate_buckets (actor_hash, window_started_at, request_count) SELECT encode(extensions.digest(convert_to('user:$U1', 'UTF8'), 'sha256'), 'hex'), w, 1 FROM (SELECT date_trunc('minute', clock_timestamp()) AS m) t, unnest(ARRAY[t.m, t.m + interval '1 minute']) w ON CONFLICT (actor_hash, window_started_at) DO UPDATE SET request_count = private.shared_reference_rate_buckets.request_count;"
  hold case6
  echo "INSERT INTO public.comments (observation_id, user_id, body) VALUES (99150001, '$U1', 'race');"
  echo "COMMIT;"; } | P >"$LOG/6r" 2>&1 &
R=$!
wait_for_holder case6 $R
{ as_user "$U1"; save_sql "$U1" 99150001 2 00000000-0000-4000-9000-00000000d161 \
    '{"red_list_category": "LC", "red_list_categories_json": {}}' \
    "'{\"action\": \"set_sporely\", \"genus\": \"Amanita\", \"species\": \"muscaria\", \"common_name\": null, \"sporely_taxon_id\": 991501}'::jsonb"; } \
  | P >"$LOG/6s" 2>&1 &
S=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d161" || fail "case 6: the save did not wait for the bucket"
release case6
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

# --- 8. Image cleanup skips a row another session holds -----------------------
# The other owner has 101 expired images; the oldest is locked by X. The
# caller has none. The global pass takes the 100 oldest as candidates, skips
# the locked one and does not replace it: 99 clear, and the 101st (newest)
# keeps its image too. The save must not wait for X.
P >/dev/null <<SQL
INSERT INTO private.observation_save_receipts (user_id, mutation_id, observation_id, fingerprint, original_status,
  identity_outcome, acknowledged_row_version, acknowledged_image, image_bytes, created_at)
SELECT '$U2', ('00000000-0000-4000-9000-0000000e' || lpad(g::text, 4, '0'))::uuid, 99150012,
       sha256(convert_to(g::text, 'UTF8')), 'updated', 'none', 1, '{"x": 1}', 8, now() - interval '40 days' - (102 - g) * interval '1 second'
  FROM generate_series(1, 101) g;
SQL
{ echo "BEGIN; SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = '00000000-0000-4000-9000-0000000e0001' FOR UPDATE;"; hold case8; echo "COMMIT;"; } \
  | P >"$LOG/8x" 2>&1 &
X=$!
wait_for_holder case8 $X
{ as_user "$U1"; save_sql "$U1" 99150002 2 00000000-0000-4000-9000-00000000d181 '{"notes": "cleanup"}'; } | P >"$LOG/8s" 2>&1 &
S=$!
for i in $(seq 1 100); do kill -0 $S 2>/dev/null || break; sleep 0.1; done
kill -0 $S 2>/dev/null && fail "case 8: the save waited for the locked candidate"
wait $S
grep -q '"status": "updated"' "$LOG/8s" || fail "case 8: $(cat "$LOG/8s")"
[ "$(P -c "select string_agg(right(mutation_id::text, 4), ',' order by mutation_id) from private.observation_save_receipts where user_id = '$U2' and acknowledged_image is not null and created_at < now() - interval '30 days'")" = "0001,0101" ] \
  || fail "case 8: expected exactly the locked oldest and the newest to keep their images"
release case8
wait $X
pass "8 image cleanup skips a locked candidate without replacing it, and does not wait"

# --- 10. The first budget inserter rolls back --------------------------------
# A's save on one observation creates U3's budget row and holds; B's save on
# another observation waits on that row; A rolls back. B's charge must start the windows at B's decision time, not at the
# time B first tried to insert, before its wait.
{ as_user "$U3"; echo "BEGIN;"; save_sql "$U3" 99150021 1 00000000-0000-4000-9000-00000000d1a1 '{"notes": "a10"}'; hold case10; echo "ROLLBACK;"; } \
  | P >"$LOG/10a" 2>&1 &
A=$!
wait_for_holder case10 $A
{ as_user "$U3"; save_sql "$U3" 99150022 1 00000000-0000-4000-9000-00000000d1a2 '{"notes": "b10"}'; } | P >"$LOG/10b" 2>&1 &
B=$!
wait_for_waiter "00000000-0000-4000-9000-00000000d1a2" || fail "case 10: B did not wait for A's budget row"
sleep 0.2
T_RELEASE="$(P -c "SELECT clock_timestamp()")"
release case10
wait $A; wait $B
grep -q '"status": "updated"' "$LOG/10b" || fail "case 10: $(cat "$LOG/10b")"
[ "$(P -c "select b.window_start = r.created_at and b.image_window_start = r.created_at and b.admitted = 1
                    and r.created_at >= '$T_RELEASE'::timestamptz
             from private.observation_save_budget b join private.observation_save_receipts r on r.user_id = b.user_id
            where b.user_id = '$U3' and r.mutation_id = '00000000-0000-4000-9000-00000000d1a2'")" = t ] \
  || fail "case 10: the windows did not start at the first charge"
pass "10 after a rolled-back first inserter, the windows start at the first charge"

# --- 9. Temporary types named like built-ins are not used --------------------
# Only D1's own code: a stale-version save runs every step up to the version
# check (validation, owner lock, mutation lock, writer checks, replay lookup,
# fingerprint, budget) and fires no observation trigger. Existing triggers and
# Supabase's auth.uid() still cast to unqualified jsonb and uuid; that wider
# exposure is recorded for the owner, not tested here.
out="$({ echo "BEGIN;"
  as_user "$U1"
  # After the prologue, which itself casts to text.
  for t in jsonb text date timestamptz regclass bytea; do
    echo "CREATE DOMAIN pg_temp.$t AS pg_catalog.$t CHECK (false);"
  done
  echo "SELECT public.save_observation(99150002, 1, '00000000-0000-4000-9000-00000000d191', '{\"notes\": \"shadowed\", \"date\": \"2026-12-04\", \"ai_selected_service\": \"s\", \"ai_selected_taxon_id\": \"1\", \"ai_selected_scientific_name\": \"n\", \"ai_selected_probability\": 0.5, \"ai_selected_at\": \"2026-12-14T10:00:00Z\"}'::pg_catalog.jsonb, NULL::pg_catalog.jsonb, '{\"op\": \"annotate_point\", \"at\": {\"latitude\": 60.1, \"longitude\": 10.1}, \"country_code\": \"NO\"}'::pg_catalog.jsonb);"
  echo "SELECT public.settle_save_attempt(99150002, '00000000-0000-4000-9000-00000000d192');"
  echo "SELECT public.get_active_taxonomy_release();"
  echo "ROLLBACK;"; } | P 2>&1 || true)"
echo "$out" | grep -q '"status": "conflict"' || fail "case 9: save_observation picked up a temporary type: $out"
echo "$out" | grep -q '"status": "abandoned"' || fail "case 9: settle_save_attempt picked up a temporary type: $out"
echo "$out" | grep -q 'tax-2099.12.15-01' || fail "case 9: get_active_taxonomy_release: $out"
out="$({ echo "BEGIN;"
  echo "UPDATE private.observation_save_budget SET admitted = 600, window_start = now() WHERE user_id = '$U1';"
  as_user "$U1"
  for t in jsonb text date timestamptz regclass bytea; do
    echo "CREATE DOMAIN pg_temp.$t AS pg_catalog.$t CHECK (false);"
  done
  echo "SELECT public.save_observation(99150002, 3, '00000000-0000-4000-9000-00000000d193', '{\"notes\": \"over\"}'::pg_catalog.jsonb);"
  echo "ROLLBACK;"; } | P 2>&1 || true)"
echo "$out" | grep -q '"status": "rate_limited"' || fail "case 9: the budget refusal picked up a temporary type: $out"
pass "9 D1's own code ignores temporary types named like built-ins, the budget refusal included"

echo "save_observation_concurrency_test: all cases passed"
