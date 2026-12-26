-- A byte limit on get_observation_child_inventory (20261218120000, D6).
--
-- The function answers one JSONB value of whole rows. It was limited in rows
-- (2 000 photos, 20 000 measurements) but not in size: the text columns
-- (notes and others) have no length limit, and PostgREST's row cap does not
-- apply to a scalar, so a signed-in user with very large rows of their own
-- could make one backend build a very large value, repeatedly.
--
-- Now a set whose rows are more than 16 MiB (16 777 216 bytes) as JSON text,
-- the observation's own row included, is refused the way an observation with
-- too many rows already is: "complete": false, "reason": "too_large", no
-- child rows. Clients need no change. Largest real observation on 2026-12-26:
-- 52 photos, 303 measurements, 0.23 MB.
--
-- The size is measured on the rendered rows, one row at a time, because
-- stored sizes are compressed (a long repeated note is stored in a fraction
-- of its size). It is measured in the same statement, so in the same
-- snapshot, after the row limits and before any array is built, and stops at
-- the row that passes the limit. The cost is rendering the rows twice.
--
-- Nothing else changes: same signature, owner, settings, rows and grants.
-- CREATE OR REPLACE takes no table lock and rewrites no data.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this migration as postgres, not %', current_user;
  END IF;
  -- A missing function would be created here, with EXECUTE for PUBLIC.
  IF pg_catalog.to_regprocedure('public.get_observation_child_inventory(bigint)') IS NULL THEN
    RAISE EXCEPTION 'get_observation_child_inventory is missing: 20261218120000 comes first';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.get_observation_child_inventory(p_observation_id bigint)
RETURNS pg_catalog.jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
SET extra_float_digits = 1
AS $$
  WITH parent AS (
    SELECT o.*
      FROM public.observations AS o
     WHERE o.id = p_observation_id
       AND o.user_id = (SELECT auth.uid())
       AND NOT private.save_writer_account_deleting(o.user_id)
  ), kids AS (
    SELECT i.id, i.user_id
      FROM public.observation_images AS i, parent
     WHERE i.observation_id = parent.id
  ), meas AS (
    SELECT m.id, m.user_id
      FROM public.spore_measurements AS m
      JOIN kids ON kids.id = m.image_id
  ), verdict AS (
    SELECT CASE
             WHEN EXISTS (SELECT 1 FROM kids, parent WHERE kids.user_id IS DISTINCT FROM parent.user_id)
               OR EXISTS (SELECT 1 FROM meas, parent WHERE meas.user_id IS DISTINCT FROM parent.user_id)
             THEN 'foreign_child'
             WHEN (SELECT pg_catalog.count(*) FROM kids) > 2000
               OR (SELECT pg_catalog.count(*) FROM meas) > 20000
             THEN 'too_large'
             -- A running total, so the read stops at the row that passes the limit.
             WHEN EXISTS (
               SELECT 1
                 FROM (SELECT pg_catalog.sum(r.bytes) OVER (ROWS UNBOUNDED PRECEDING) AS total
                         FROM (SELECT pg_catalog.octet_length(pg_catalog.to_jsonb(parent)::pg_catalog.text) AS bytes
                                 FROM parent
                               UNION ALL
                               SELECT pg_catalog.octet_length(pg_catalog.to_jsonb(i)::pg_catalog.text)
                                 FROM public.observation_images AS i JOIN kids ON kids.id = i.id
                               UNION ALL
                               SELECT pg_catalog.octet_length(pg_catalog.to_jsonb(m)::pg_catalog.text)
                                 FROM public.spore_measurements AS m JOIN meas ON meas.id = m.id) AS r) AS s
                WHERE s.total > 16777216)
             THEN 'too_large'
           END AS reason
  )
  SELECT CASE
    WHEN verdict.reason IS NOT NULL
    THEN pg_catalog.jsonb_build_object(
      'observation', pg_catalog.to_jsonb(parent), 'complete', false, 'reason', verdict.reason)
    ELSE pg_catalog.jsonb_build_object(
      'observation', pg_catalog.to_jsonb(parent),
      'complete', true,
      'images', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.id)
          FROM public.observation_images AS i
         WHERE i.observation_id = parent.id), pg_catalog.jsonb_build_array()),
      'measurements', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(m) ORDER BY m.id)
          FROM public.spore_measurements AS m
          JOIN public.observation_images AS i ON i.id = m.image_id
         WHERE i.observation_id = parent.id), pg_catalog.jsonb_build_array()))
  END
  FROM parent, verdict
$$;

COMMENT ON FUNCTION public.get_observation_child_inventory(bigint) IS
  'D6 (version half): the caller''s observation row and every photo and '
  'measurement row of it (tombstones included), read in one snapshot. NULL '
  'when the observation is not the caller''s or the account is being erased; '
  '{"complete": false, "reason": ...} and no child rows for a foreign-owned '
  'child or an oversized observation (more than 2 000 photos, 20 000 '
  'measurements or 16 MiB of rows). Read-only.';

COMMIT;
