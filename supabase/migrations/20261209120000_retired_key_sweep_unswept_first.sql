-- Retired-key sweep: claim unswept records first, and return them in queue
-- order.
--
-- Plan: docs/plans/active/2026-10-20-media-key-retirement-and-cloud-copy-delete.md
-- ("Sweep queue order fix (2026-12-09)"). Deploying this migration needs
-- explicit user approval.
--
-- Defect (20261126120000, seen in production on 2026-12-09):
-- private.claim_retired_key_sweep_core picked records by
-- last_attempted_at NULLS FIRST, id and returned them ORDER BY id. Every
-- claim stamps last_attempted_at on every handed-out record, so after one
-- run nothing is NULL any more and already-swept records compete equally
-- with unswept ones. With p_limit at least the queue size, a claim hands out
-- every record, in id order; admin-ops processes them in that order (after
-- interrupted purges), re-deletes the already-swept low ids, and its 90 s
-- time budget runs out at the same place on every run. Two runs with limit
-- 50 stopped at retirements 35 and 37; 38-46 were never reached.
--
-- Fix, and the only changes:
-- 1. Selection order, as the plan specifies (last_swept_at NULLS FIRST):
--    records with last_swept_at IS NULL first, then the already-swept ones
--    oldest sweep first (repeat sweeps stay: the plan makes the sweep
--    repeatable, a full sweep re-deletes every record's keys after any period
--    in which the Worker's retired-key rejection might have been off). Ties
--    keep the old order, last_attempted_at NULLS FIRST, then id, so an
--    unswept record that keeps failing still rotates to the back of its
--    group. Recording a record moves it to the back of the swept group, so a
--    repeat sweep cut short by the time budget also makes progress: ordering
--    swept records by last_attempted_at alone would hand the same ones out
--    first on every run, since every claim restamps all it hands out.
-- 2. Output order: the rows come back in that queue order (was id order), so
--    a caller cut short by a time budget has done the unswept records first.
--
-- Everything else is copied verbatim from 20261126120000: the limit clamp,
-- the last_attempted_at rotation, the single sorted root-lock acquisition
-- (§L.5), the owner-reference re-check and its purge exemption, the
-- key_outside_owner_prefix check, image_exists / image_purged_at, the return
-- columns, SECURITY DEFINER, search_path = '' and lock_timeout = '5s'.
-- CREATE OR REPLACE keeps the owner and the grants (none on the core; the
-- public.claim_retired_key_sweep wrapper is unchanged and stays
-- service_role-only).
--
-- No index change: media_key_retirements_sweep_order_idx no longer matches
-- the ORDER BY, but the registry is small (about 46 rows on 2026-12-09) and a
-- sort of it is negligible.
--
-- Rollback: a new compensating migration with CREATE OR REPLACE FUNCTION and
-- the 20261126120000 body of this function, deployed through the guarded
-- path. It has no data effect either way; only the order in which records
-- are handed out changes.

BEGIN;

CREATE OR REPLACE FUNCTION private.claim_retired_key_sweep_core(p_limit integer)
RETURNS TABLE (
  retirement_id bigint,
  user_id uuid,
  image_id bigint,
  reason text,
  delete_keys text[],
  status text,
  blocking_references jsonb,
  image_exists boolean,
  image_purged_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 500);
  v_ids bigint[];
  v_rec record;
  v_roots text[];
  v_refs jsonb;
BEGIN
  PERFORM private.media_key_require_read_committed();

  -- Unswept records first, then the already-swept ones for a repeat sweep,
  -- oldest sweep first. Ties: never-attempted first, then least recently
  -- attempted, then id. v_ids keeps this order.
  v_ids := ARRAY(
    SELECT r.id FROM private.media_key_retirements r
     ORDER BY r.last_swept_at NULLS FIRST, r.last_attempted_at NULLS FIRST, r.id
     LIMIT v_limit
  );
  -- Every handed-out record moves behind the records with the same
  -- last_swept_at (for unswept ones: to the back of the unswept group),
  -- whether or not the caller finishes it, so failing records cannot starve
  -- newer ones.
  UPDATE private.media_key_retirements r SET last_attempted_at = pg_catalog.clock_timestamp() WHERE r.id = ANY (v_ids);
  -- One sorted acquisition over every batch root (§L.5), never per record.
  PERFORM private.lock_media_key_roots(ARRAY(
    SELECT private.media_key_root(k)
      FROM private.media_key_retirements r, pg_catalog.unnest(r.delete_keys) AS k
     WHERE r.id = ANY (v_ids)
  ));

  -- Return the records in queue order (the order of v_ids, chosen before the
  -- rotation above), so a caller that runs out of time has done the unswept
  -- records first. The loop takes no locks; the order is free.
  FOR v_rec IN
    SELECT r.* FROM pg_catalog.unnest(v_ids) WITH ORDINALITY AS q(id, ord)
      JOIN private.media_key_retirements r ON r.id = q.id
     ORDER BY q.ord
  LOOP
    v_roots := ARRAY(SELECT DISTINCT private.media_key_root(k) FROM pg_catalog.unnest(v_rec.delete_keys) AS k);
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
             'table', ref.tbl, 'id', ref.row_id, 'column', ref.col))
      INTO v_refs
      FROM private.media_key_owner_references(v_roots, v_rec.user_id) ref
     WHERE NOT (v_rec.reason = 'purge'
                AND ref.tbl = 'observation_images'
                AND ref.row_id = v_rec.image_id
                AND ref.is_deleted
                AND ref.is_purge_claimed);
    retirement_id := v_rec.id;
    user_id := v_rec.user_id;
    image_id := v_rec.image_id;
    reason := v_rec.reason;
    delete_keys := v_rec.delete_keys;
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_rec.delete_keys) AS k
                WHERE NOT private.media_key_is_valid(k)
                   OR NOT pg_catalog.starts_with(private.media_key_normalize(k), v_rec.user_id::text || '/')) THEN
      v_refs := coalesce(v_refs, '[]'::jsonb) || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object('reason', 'key_outside_owner_prefix'));
    END IF;
    status := CASE WHEN v_refs IS NULL THEN 'ok' ELSE 'guard_failed' END;
    blocking_references := v_refs;
    -- The image row can be gone (account deletion, observation hard delete)
    -- or already purged: the caller then deletes the keys but skips finalize.
    SELECT true, i.purged_at INTO image_exists, image_purged_at
      FROM public.observation_images i WHERE i.id = v_rec.image_id;
    image_exists := coalesce(image_exists, false);
    RETURN NEXT;
    image_exists := NULL;
    image_purged_at := NULL;
  END LOOP;
END
$$;

COMMENT ON FUNCTION private.claim_retired_key_sweep_core(integer) IS
  'Retired-key sweep claim (20261126120000; order fixed in 20261209120000). Hands out up to p_limit records ordered by last_swept_at NULLS FIRST (unswept first, then oldest sweep first), then last_attempted_at NULLS FIRST, id. Stamps last_attempted_at on each, locks their roots, re-checks references, and returns them in that queue order.';

COMMIT;
