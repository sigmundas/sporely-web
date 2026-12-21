-- D6, version half (option B of the desktop sync executor redesign,
-- sporely-py docs/plans/active/2026-12-17-desktop-sync-executor-redesign.md §6):
-- a server-owned content version on observation_images and spore_measurements,
-- the same pattern as D1's observations.row_version (20261214120000 §2).
--
-- Additive only. No grant, policy, RPC or existing trigger changes:
--   * row_version is a new column, written only by its trigger (a supplied
--     value is always overwritten), so released clients (v1.0.1 desktop, web,
--     Android) keep writing child rows exactly as before and move the version
--     as a side effect;
--   * a client that wants a whole-row precondition PATCHes with
--     id=eq.X&user_id=eq.U&row_version=eq.N; zero rows means "not the row I
--     read" (changed, deleted, or not mine). "Version unchanged" on a reread
--     proves that a known content-changing PATCH did not land, within one
--     uninterrupted row history: a value-identical PATCH keeps the version,
--     and a logical reload into tables with this trigger active (it is
--     ENABLE ALWAYS, so a replica-mode INSERT sets 1) restarts every
--     version, so clients rebaseline after a reload.
--
-- Versioned: every column except the unversioned list below. In particular
-- deleted_at (soft delete and restore), the parent (observation_id,
-- image_id), every synced scientific field, metadata_purpose, and for
-- measurements measured_at and the geometry.
-- Not versioned: identity and bookkeeping (id, user_id, created_at,
-- updated_at, desktop_id, sync_key, row_version), media state that has its
-- own preconditions (media_version, canonical_bucket, storage keys, the byte
-- facts the upload writes, purge and retirement columns, measurement media
-- keys). A Worker key write, a media-version bump, a purge or a retirement
-- therefore leaves the content version alone.
--
-- Not deployed by this migration's author. Production rollout is a separate
-- owner-gated operation (after D4a, before the redesigned desktop release).

BEGIN;

-- Each ADD COLUMN takes ACCESS EXCLUSIVE until commit: give up rather than
-- queue image traffic behind a long measurement query; retry the deploy.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this migration as postgres, not %', current_user;
  END IF;
END
$$;

-- =============================================================
-- 1. Columns. Existing rows start at 1 (a constant default: no rewrite).
-- =============================================================

ALTER TABLE public.observation_images
  ADD COLUMN row_version bigint NOT NULL DEFAULT 1;

ALTER TABLE public.spore_measurements
  ADD COLUMN row_version bigint NOT NULL DEFAULT 1;

COMMENT ON COLUMN public.observation_images.row_version IS
  'D6 (version half): server-owned content version. 1 on INSERT; +1 on an '
  'UPDATE that changes any versioned column (every column except those '
  'private.observation_images_row_version() copies from OLD); a supplied '
  'value is always overwritten. Clients compare it for equality only. '
  'Written by zzx_observation_images_row_version (ENABLE ALWAYS).';

COMMENT ON COLUMN public.spore_measurements.row_version IS
  'D6 (version half): server-owned content version. 1 on INSERT; +1 on an '
  'UPDATE that changes any versioned column (every column except those '
  'private.spore_measurements_row_version() copies from OLD); a supplied '
  'value is always overwritten. Clients compare it for equality only. '
  'Written by zzx_spore_measurements_row_version (ENABLE ALWAYS).';

-- =============================================================
-- 2. Version triggers. As in D1: the unversioned columns are copied from
--    OLD, then the whole row is compared natively (SQL NULL and JSON null
--    differ, floats compare as floats). The list is literal so the trigger
--    runs as the writing role without calling another function; pgTAP pins
--    it and the physical column set.
-- =============================================================

CREATE FUNCTION private.observation_images_row_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v public.observation_images%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.row_version := 1;
    RETURN NEW;
  END IF;
  v := NEW;
  v.id := OLD.id;
  v.user_id := OLD.user_id;
  v.created_at := OLD.created_at;
  v.updated_at := OLD.updated_at;
  v.desktop_id := OLD.desktop_id;
  v.sync_key := OLD.sync_key;
  v.row_version := OLD.row_version;
  v.media_version := OLD.media_version;
  v.canonical_bucket := OLD.canonical_bucket;
  v.storage_path := OLD.storage_path;
  v.original_storage_path := OLD.original_storage_path;
  v.storage_exif_safe := OLD.storage_exif_safe;
  v.upload_mode := OLD.upload_mode;
  v.source_width := OLD.source_width;
  v.source_height := OLD.source_height;
  v.stored_width := OLD.stored_width;
  v.stored_height := OLD.stored_height;
  v.stored_bytes := OLD.stored_bytes;
  v.purged_at := OLD.purged_at;
  v.purge_attempted_at := OLD.purge_attempted_at;
  v.purge_error := OLD.purge_error;
  v.purge_accounting_bytes := OLD.purge_accounting_bytes;
  v.purge_claimed_at := OLD.purge_claimed_at;
  v.purge_retirement_id := OLD.purge_retirement_id;
  IF v IS DISTINCT FROM OLD THEN
    NEW.row_version := OLD.row_version + 1;
  ELSE
    NEW.row_version := OLD.row_version;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.spore_measurements_row_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v public.spore_measurements%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.row_version := 1;
    RETURN NEW;
  END IF;
  v := NEW;
  v.id := OLD.id;
  v.user_id := OLD.user_id;
  v.desktop_id := OLD.desktop_id;
  v.sync_key := OLD.sync_key;
  v.row_version := OLD.row_version;
  v.image_key := OLD.image_key;
  v.thumb_key := OLD.thumb_key;
  IF v IS DISTINCT FROM OLD THEN
    NEW.row_version := OLD.row_version + 1;
  ELSE
    NEW.row_version := OLD.row_version;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION private.observation_images_row_version() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.spore_measurements_row_version() FROM PUBLIC, anon, authenticated, service_role;

-- zzx_ sorts (C collation) after every BEFORE row trigger that rewrites NEW
-- (trg_00_media_guard_server_owned_image, trg_01_media_guard_key_ownership,
-- trg_05_observation_images_set_updated_at,
-- trg_observation_image_media_version_bump, aaa_*/trg_000_* writer checks)
-- and before zzy_media_key_retirement_guard and zzz_sync_identity_guard_*,
-- which existing tests require to come last. The AFTER triggers (the parent
-- touch, trg_zz_media_final_state_guard_image) are unaffected.
CREATE TRIGGER zzx_observation_images_row_version
  BEFORE INSERT OR UPDATE ON public.observation_images
  FOR EACH ROW EXECUTE FUNCTION private.observation_images_row_version();

CREATE TRIGGER zzx_spore_measurements_row_version
  BEFORE INSERT OR UPDATE ON public.spore_measurements
  FOR EACH ROW EXECUTE FUNCTION private.spore_measurements_row_version();

-- Fires in replica mode too, so a replication or repair session cannot
-- change content without moving the version.
ALTER TABLE public.observation_images ENABLE ALWAYS TRIGGER zzx_observation_images_row_version;
ALTER TABLE public.spore_measurements ENABLE ALWAYS TRIGGER zzx_spore_measurements_row_version;

-- =============================================================
-- 3. The complete child inventory of one observation, as one snapshot.
--
-- Several PostgREST GETs are several READ COMMITTED snapshots, so a reader
-- that pages photos and then batches measurements by photo can assemble an
-- inventory that never existed (a measurement moved between two batches is
-- missed by both). Bracketing the reads with the parent's updated_at does not
-- close this: the child-touch triggers write transaction-start now(), which
-- two transactions can share, and they are not ENABLE ALWAYS.
--
-- This function is one SQL statement, so it reads one snapshot: the whole
-- parent row, every photo row of the parent (tombstones included) and every
-- measurement of those photos, with their content versions; one scalar
-- JSONB value, so no row cap applies. It is read-only.
--
-- Completeness. RLS would silently hide a child owned by another user
-- (legacy rows predate the ownership triggers of 20260925160000), so an
-- invoker function could return a partial inventory that looks complete.
-- The function therefore runs as its owner, admits only the caller's own
-- parent (auth.uid()), returns only the caller's rows, and refuses to
-- return a set it cannot vouch for: {"observation": ..., "complete": false,
-- "reason": ...} with no child arrays when a child belongs to someone else
-- ("foreign_child"; nothing of the other user's rows is returned) or when
-- the observation exceeds the supported size ("too_large": more than 2 000
-- photo rows or 20 000 measurement rows, counted in the same snapshot before
-- any array is built). It returns NULL when the parent is missing or not
-- the caller's, or while the caller's account is being erased (the erasure
-- fence of 20261126120000, as D1's save_writer_account_deleting reads it):
-- a parent is never read as an empty inventory. Floats are rendered exactly
-- (extra_float_digits = 1, as D1), whatever the caller's setting.
-- Exposure (owner review 2026-12-18): it returns exactly what the caller
-- can SELECT directly (table-level SELECT, owner-only read policies, no
-- RESTRICTIVE policy; the pgTAP parity block fails if that changes), never
-- to a non-owner whatever the observation's audience. The foreign_child
-- refusal discloses one bit: some child of the caller's own observation is
-- not the caller's (no id, kind, count or value of it).
-- Consumers: the desktop's identical-copy acknowledgement, review
-- refinement, and jobs that need a complete input set; they treat
-- "complete": false as no coherent read and leave the work pending.
-- =============================================================

CREATE FUNCTION public.get_observation_child_inventory(p_observation_id bigint)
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

ALTER FUNCTION public.get_observation_child_inventory(bigint) OWNER TO postgres;

COMMENT ON FUNCTION public.get_observation_child_inventory(bigint) IS
  'D6 (version half): the caller''s observation row and every photo and '
  'measurement row of it (tombstones included), read in one snapshot. NULL '
  'when the observation is not the caller''s or the account is being erased; '
  '{"complete": false, "reason": ...} and no child rows for a foreign-owned '
  'child or an oversized observation. Read-only.';

REVOKE ALL ON FUNCTION public.get_observation_child_inventory(bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_observation_child_inventory(bigint) TO authenticated;

COMMIT;
