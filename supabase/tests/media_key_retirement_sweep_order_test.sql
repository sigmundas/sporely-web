-- Regression coverage for 20261209120000_retired_key_sweep_unswept_first.sql
-- (sweep queue order fix in
-- docs/plans/active/2026-10-20-media-key-retirement-and-cloud-copy-delete.md).
--
-- Proves, in one rolled-back transaction:
--   * unswept records (last_swept_at IS NULL) are handed out before swept
--     ones, even when the swept ones were attempted longer ago;
--   * the claim returns its rows in that queue order, not in id order;
--   * a large claim (limit >= queue size) cut short after a few records, as
--     admin-ops' time budget does, still reaches the starved tail: repeated
--     runs sweep every record (the 2026-12-09 production defect, where runs
--     with limit 50 stopped at retirement 35-37 every time);
--   * unswept records that are handed out but never recorded still rotate
--     inside their group and never yield to swept ones;
--   * swept records are still handed out once the unswept ones are taken
--     (repeat sweeps stay), oldest sweep first, so a full repeat sweep cut
--     short by the time budget on every run still reaches every record;
--   * the function keeps SECURITY DEFINER, search_path = '', lock_timeout
--     and no grants on the core.
--
--   supabase db reset --local
--   docker exec -i <db container> psql -U postgres -v ON_ERROR_STOP=1 -q < supabase/tests/media_key_retirement_sweep_order_test.sql
--
-- Synthetic owner id and keys only; registry rows are inserted directly as
-- the table owner (the registry has no FK to auth.users).

BEGIN;

CREATE TEMP TABLE fx (k text PRIMARY KEY, v bigint) ON COMMIT DROP;

CREATE FUNCTION pg_temp.eq(p_actual anyelement, p_expected anyelement, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'FAIL %: got %, expected %', p_label, p_actual, p_expected;
  END IF;
END $$;

CREATE FUNCTION pg_temp.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-0000006b0b01'::uuid $$;
CREATE FUNCTION pg_temp.id(p text) RETURNS bigint LANGUAGE sql AS $$ SELECT v FROM fx WHERE k = p $$;
CREATE FUNCTION pg_temp.ids(VARIADIC p text[]) RETURNS bigint[] LANGUAGE sql AS $$
  SELECT array_agg(pg_temp.id(x) ORDER BY o) FROM unnest(p) WITH ORDINALITY AS t(x, o)
$$;
-- Labels of the test's records among the given ids, in the given order.
CREATE FUNCTION pg_temp.labels(p_ids bigint[]) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(string_agg(f.k, ',' ORDER BY o), '')
    FROM unnest(p_ids) WITH ORDINALITY AS t(id, o) JOIN fx f ON f.v = t.id
$$;
-- The claim's retirement ids, in the order it returns them.
CREATE FUNCTION pg_temp.claim(p_limit integer) RETURNS bigint[] LANGUAGE plpgsql AS $$
DECLARE
  v bigint[] := '{}';
  r record;
BEGIN
  FOR r IN SELECT * FROM public.claim_retired_key_sweep(p_limit) LOOP
    v := v || r.retirement_id;
  END LOOP;
  RETURN v;
END $$;

-- add(label, swept_minutes_ago (NULL = unswept), attempted_minutes_ago (NULL = never))
CREATE FUNCTION pg_temp.add(p_label text, p_swept int, p_attempted int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO private.media_key_retirements (user_id, image_id, reason, operation_id, delete_keys, last_swept_at, last_attempted_at)
  VALUES (pg_temp.uid(), -1, 'release', gen_random_uuid(),
          ARRAY[pg_temp.uid()::text || '/so/' || p_label || '.webp', pg_temp.uid()::text || '/so/thumb_' || p_label || '.webp'],
          now() - make_interval(mins => p_swept), now() - make_interval(mins => p_attempted))
  RETURNING id INTO v_id;
  INSERT INTO fx VALUES (p_label, v_id);
END $$;

-- Set the queue fields of a test record, as an earlier claim/record would.
CREATE FUNCTION pg_temp.set(p_label text, p_swept int, p_attempted int) RETURNS void LANGUAGE sql AS $$
  UPDATE private.media_key_retirements
     SET last_swept_at = now() - make_interval(mins => p_swept),
         last_attempted_at = now() - make_interval(mins => p_attempted)
   WHERE id = pg_temp.id(p_label)
$$;

-- Any records already in the database go to the very back of the queue
-- (swept, attempted at +infinity), so they never interleave with the test's.
UPDATE private.media_key_retirements
   SET last_swept_at = coalesce(last_swept_at, now()), last_attempted_at = 'infinity'
 WHERE user_id <> pg_temp.uid();

-- ---------------------------------------------------------------
-- 1. Function properties are unchanged.
-- ---------------------------------------------------------------
DO $$
DECLARE
  p record;
BEGIN
  SELECT prosecdef, proconfig, proacl, pg_get_userbyid(proowner) AS owner INTO p
    FROM pg_proc WHERE oid = 'private.claim_retired_key_sweep_core(integer)'::regprocedure;
  PERFORM pg_temp.eq(p.prosecdef, true, 'core is SECURITY DEFINER');
  PERFORM pg_temp.eq(p.proconfig, ARRAY['search_path=""', 'lock_timeout=5s'], 'core search_path and lock_timeout');
  PERFORM pg_temp.eq(p.owner, 'postgres', 'core owner');
  PERFORM pg_temp.eq((SELECT count(*) FROM aclexplode(p.proacl) a WHERE a.grantee <> 'postgres'::regrole), 0::bigint, 'core has no grants beyond its owner');
  PERFORM pg_temp.eq(
    (SELECT string_agg(r.rolname, ',' ORDER BY r.rolname)
       FROM pg_proc f, aclexplode(f.proacl) a JOIN pg_roles r ON r.oid = a.grantee
      WHERE f.oid = 'public.claim_retired_key_sweep(integer)'::regprocedure AND a.privilege_type = 'EXECUTE'),
    'postgres,service_role', 'wrapper EXECUTE grantees');
END $$;

-- ---------------------------------------------------------------
-- 2. Unswept first, even when the swept records were attempted earlier,
--    and the rows come back in queue order.
-- ---------------------------------------------------------------
-- s1..s5: swept two days ago, last attempted a day ago (oldest attempts).
-- u1: never attempted. u2, u3: attempted a minute ago, never recorded (the
-- shape of production's fresh 'release' records 43-46 after the first run).
SELECT pg_temp.add('s1', 2880, 1440), pg_temp.add('s2', 2880, 1439), pg_temp.add('s3', 2880, 1438),
       pg_temp.add('s4', 2880, 1437), pg_temp.add('s5', 2880, 1436),
       pg_temp.add('u1', NULL, NULL), pg_temp.add('u2', NULL, 2), pg_temp.add('u3', NULL, 1);

DO $$
DECLARE
  v bigint[];
BEGIN
  v := pg_temp.claim(3);
  -- The old order (last_attempted_at NULLS FIRST, id) gave u1,s1,s2.
  PERFORM pg_temp.eq(pg_temp.labels(v), 'u1,u2,u3', 'limit 3 hands out exactly the unswept records, in queue order');
  PERFORM pg_temp.eq(cardinality(v), 3, 'limit 3 hands out 3 records');
END $$;

-- Restore the queue fields and claim more than the queue holds: the unswept
-- records lead, then the swept ones by oldest attempt; not id order.
SELECT pg_temp.set('u2', NULL, 2), pg_temp.set('u3', NULL, 1);
UPDATE private.media_key_retirements SET last_attempted_at = NULL WHERE id = pg_temp.id('u1');
DO $$
BEGIN
  PERFORM pg_temp.eq(pg_temp.labels(pg_temp.claim(500)), 'u1,u2,u3,s1,s2,s3,s4,s5', 'limit 500 returns unswept first, then swept by oldest attempt');
END $$;

-- ---------------------------------------------------------------
-- 3. The starved tail is reached. Each "run" claims with a limit larger
--    than the queue (as the owner's limit-50 runs did), processes only the
--    first 3 rows it was handed (admin-ops' time budget), and records them.
-- ---------------------------------------------------------------
UPDATE private.media_key_retirements SET last_swept_at = NULL, last_attempted_at = NULL WHERE user_id = pg_temp.uid();
DO $$
DECLARE
  v bigint[];
  v_run int;
  v_unswept bigint[];
  v_take int;
BEGIN
  FOR v_run IN 1..3 LOOP
    v_unswept := ARRAY(SELECT id FROM private.media_key_retirements WHERE user_id = pg_temp.uid() AND last_swept_at IS NULL);
    v := pg_temp.claim(500);
    -- Only the test's records (the pre-existing ones sort last anyway).
    v := ARRAY(SELECT x FROM unnest(v) WITH ORDINALITY AS t(x, o) WHERE x IN (SELECT fx.v FROM fx) ORDER BY o);
    PERFORM pg_temp.eq(cardinality(v), 8, format('run %s hands out every record', v_run));
    -- The first rows handed out are records not swept before this run.
    v_take := LEAST(3, cardinality(v_unswept));
    PERFORM pg_temp.eq(v[1:v_take] <@ v_unswept, true, format('run %s starts with unswept records (got %s)', v_run, pg_temp.labels(v[1:3])));
    IF v_run = 1 THEN
      PERFORM pg_temp.eq(pg_temp.labels(v[1:3]), 's1,s2,s3', 'run 1: never-attempted records in id order');
    END IF;
    PERFORM public.record_retired_key_sweep(v[1:3]);
  END LOOP;
  -- With the old order every run after the first processed swept records
  -- again and the last ones were never reached.
  PERFORM pg_temp.eq((SELECT count(*) FROM private.media_key_retirements WHERE user_id = pg_temp.uid() AND last_swept_at IS NULL), 0::bigint, 'three runs sweep all eight records');
END $$;

-- ---------------------------------------------------------------
-- 4. Unswept records that keep failing (handed out, never recorded) rotate
--    inside their group and still come before every swept record; swept
--    records follow once the unswept ones are taken (repeat sweeps stay).
-- ---------------------------------------------------------------
SELECT pg_temp.set('s1', 60, 1440), pg_temp.set('s2', 60, 1439), pg_temp.set('s3', 60, 1438),
       pg_temp.set('s4', 60, 1437), pg_temp.set('s5', 60, 1436),
       pg_temp.set('u1', NULL, 30), pg_temp.set('u2', NULL, 20), pg_temp.set('u3', NULL, 10);
DO $$
DECLARE
  v_first bigint[];
  v_second bigint[];
  v_third bigint[];
BEGIN
  v_first := pg_temp.claim(2);
  PERFORM pg_temp.eq(pg_temp.labels(v_first), 'u1,u2', 'first failing batch');
  v_second := pg_temp.claim(2);
  -- u3 waited longest; then whichever of u1/u2 the first claim stamped
  -- first. Never a swept record while an unswept one exists.
  PERFORM pg_temp.eq(v_second[1], pg_temp.id('u3'), 'unhanded unswept record leads the next batch');
  PERFORM pg_temp.eq(v_second[2] = ANY (pg_temp.ids('u1', 'u2')), true, 'failing unswept records rotate within their group');
  -- Four records handed out per claim: the three unswept, then the swept
  -- record attempted longest ago.
  v_third := pg_temp.claim(4);
  PERFORM pg_temp.eq(v_third[1:3] @> pg_temp.ids('u1', 'u2', 'u3') AND v_third[1:3] <@ pg_temp.ids('u1', 'u2', 'u3'), true, 'all unswept first');
  PERFORM pg_temp.eq(v_third[4], pg_temp.id('s1'), 'then the swept record attempted longest ago');
END $$;

-- ---------------------------------------------------------------
-- 5. Only swept records left: a repeat sweep hands them all out.
-- ---------------------------------------------------------------
UPDATE private.media_key_retirements SET last_swept_at = now() WHERE user_id = pg_temp.uid();
DO $$
BEGIN
  PERFORM pg_temp.eq(
    (SELECT count(*) FROM unnest(pg_temp.claim(500)) x WHERE x IN (SELECT fx.v FROM fx)),
    8::bigint, 'repeat sweep hands out every swept record');
END $$;

-- ---------------------------------------------------------------
-- 6. A full repeat sweep (every record already swept, e.g. after a Worker
--    rollback) cut short after 3 records per run still reaches every record:
--    recording moves a record behind the ones not yet re-swept. Ordering the
--    swept group by last_attempted_at alone handed the same records out
--    first on every run, since each claim restamps all it hands out.
-- ---------------------------------------------------------------
UPDATE private.media_key_retirements
   SET last_swept_at = now() - interval '1 day', last_attempted_at = now() - interval '1 day'
 WHERE user_id = pg_temp.uid();
DO $$
DECLARE
  v bigint[];
  v_run int;
  v_seen bigint[] := '{}';
BEGIN
  FOR v_run IN 1..3 LOOP
    v := pg_temp.claim(500);
    v := ARRAY(SELECT x FROM unnest(v) WITH ORDINALITY AS t(x, o) WHERE x IN (SELECT fx.v FROM fx) ORDER BY o);
    PERFORM pg_temp.eq(v[1:3] && v_seen, cardinality(v_seen) > 5, format('run %s starts with records not re-swept yet (got %s)', v_run, pg_temp.labels(v[1:3])));
    PERFORM public.record_retired_key_sweep(v[1:3]);
    v_seen := v_seen || v[1:3];
  END LOOP;
  PERFORM pg_temp.eq((SELECT count(*) FROM private.media_key_retirements
                       WHERE user_id = pg_temp.uid() AND last_swept_at < now() - interval '1 hour'), 0::bigint,
                     'three truncated repeat runs re-sweep all eight records');
END $$;

ROLLBACK;

\echo 'media_key_retirement_sweep_order_test: ok'
