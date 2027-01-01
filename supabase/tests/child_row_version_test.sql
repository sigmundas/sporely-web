-- pgTAP coverage for 20261218120000_child_row_version.sql (D6, version half):
-- the content version of observation_images and spore_measurements, and the
-- one-snapshot child inventory (its byte limit: 20261226150000).
--
-- Runs inside one transaction and rolls back; now() is constant throughout.
-- Fake people, example.test addresses.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT no_plan();

INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000d6a01', 'authenticated', 'authenticated', 'd6-owner@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d6a02', 'authenticated', 'authenticated', 'd6-other@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d6a03', 'authenticated', 'authenticated', 'd6-erasing@example.test', '{}', now(), now());
INSERT INTO public.profiles (id, username, display_name, is_banned) VALUES
  ('00000000-0000-4000-8000-0000000d6a01', 'd6_owner', 'D6 Owner', false),
  ('00000000-0000-4000-8000-0000000d6a02', 'd6_other', 'D6 Other', false),
  ('00000000-0000-4000-8000-0000000d6a03', 'd6_erasing', 'D6 Erasing', false);

INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99160001, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'parent a'),
  (99160002, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'parent b'),
  (99160003, '00000000-0000-4000-8000-0000000d6a02', '2026-12-01', 'private', false, 'other parent'),
  (99160004, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'legacy mixed parent'),
  (99160005, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'foreign measurement parent'),
  (99160006, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'large parent'),
  (99160007, '00000000-0000-4000-8000-0000000d6a03', '2026-12-01', 'private', false, 'erasing parent'),
  (99160008, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'parent without photos'),
  (99160009, '00000000-0000-4000-8000-0000000d6a02', '2026-12-01', 'public', false, 'other public parent');

-- Metadata-only microscope photos (no storage key, so no key-ownership work).
INSERT INTO public.observation_images (id, observation_id, user_id, storage_path, image_type, notes, row_version)
  OVERRIDING SYSTEM VALUE VALUES
  (99161001, 99160001, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 'photo a', 99),
  (99161002, 99160001, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 'photo b', NULL),
  (99161003, 99160003, '00000000-0000-4000-8000-0000000d6a02', NULL, 'microscope', 'other photo', NULL),
  (99161004, 99160004, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 'owned photo', NULL),
  -- A legacy child owned by someone else under the owner's parent (written
  -- here by the trusted role, as rows from before the ownership triggers).
  (99161005, 99160004, '00000000-0000-4000-8000-0000000d6a02', NULL, 'microscope', 'foreign photo', NULL),
  (99161006, 99160005, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 'owned photo', NULL),
  (99161007, 99160007, '00000000-0000-4000-8000-0000000d6a03', NULL, 'microscope', 'erasing photo', NULL);
-- 2 001 photos: one above the supported inventory size.
INSERT INTO public.observation_images (observation_id, user_id, storage_path, image_type)
  SELECT 99160006, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope' FROM generate_series(1, 2001);
INSERT INTO public.spore_measurements (id, image_id, user_id, length_um, width_um, row_version)
  OVERRIDING SYSTEM VALUE VALUES
  (99162001, 99161001, '00000000-0000-4000-8000-0000000d6a01', 10.0, 5.0, 42),
  (99162002, 99161002, '00000000-0000-4000-8000-0000000d6a01', 11.0, 6.0, NULL),
  -- Only the measurement is foreign (the legacy mismatch the measurement
  -- ownership policy addresses).
  (99162003, 99161006, '00000000-0000-4000-8000-0000000d6a02', 12.0, 7.0, NULL);

CREATE FUNCTION pg_temp.iv(p_id bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT row_version FROM public.observation_images WHERE id = p_id $$;
CREATE FUNCTION pg_temp.mv(p_id bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT row_version FROM public.spore_measurements WHERE id = p_id $$;

-- ---------------------------------------------------------------------------
-- Columns and triggers.
-- ---------------------------------------------------------------------------

SELECT col_type_is('public', 'observation_images', 'row_version', 'bigint', 'image row_version is bigint');
SELECT col_not_null('public', 'observation_images', 'row_version', 'image row_version is NOT NULL');
SELECT col_default_is('public', 'observation_images', 'row_version', '1', 'image row_version defaults to 1');
SELECT col_type_is('public', 'spore_measurements', 'row_version', 'bigint', 'measurement row_version is bigint');
SELECT col_not_null('public', 'spore_measurements', 'row_version', 'measurement row_version is NOT NULL');
SELECT col_default_is('public', 'spore_measurements', 'row_version', '1', 'measurement row_version defaults to 1');

SELECT is((SELECT tgtype::int FROM pg_trigger WHERE tgrelid = 'public.observation_images'::regclass
            AND tgname = 'zzx_observation_images_row_version'), 23,
          'image version trigger is BEFORE INSERT OR UPDATE FOR EACH ROW');
SELECT is((SELECT tgenabled::text FROM pg_trigger WHERE tgrelid = 'public.observation_images'::regclass
            AND tgname = 'zzx_observation_images_row_version'), 'A', 'image version trigger is ENABLE ALWAYS');
SELECT is((SELECT tgtype::int FROM pg_trigger WHERE tgrelid = 'public.spore_measurements'::regclass
            AND tgname = 'zzx_spore_measurements_row_version'), 23,
          'measurement version trigger is BEFORE INSERT OR UPDATE FOR EACH ROW');
SELECT is((SELECT tgenabled::text FROM pg_trigger WHERE tgrelid = 'public.spore_measurements'::regclass
            AND tgname = 'zzx_spore_measurements_row_version'), 'A', 'measurement version trigger is ENABLE ALWAYS');

-- Only the retirement guard and the identity guard fire after the version
-- trigger (BEFORE ROW triggers fire in name order, C collation). tgtype bit
-- 1 = ROW, bit 2 = BEFORE; bit 4 INSERT, bit 16 UPDATE.
SELECT is(
  ARRAY(SELECT tgname::text FROM pg_trigger
         WHERE tgrelid = 'public.observation_images'::regclass AND NOT tgisinternal
           AND (tgtype & 3) = 3 AND (tgtype & 20) <> 0
           AND (tgname COLLATE "C") > 'zzx_observation_images_row_version'
         ORDER BY tgname COLLATE "C"),
  ARRAY['zzy_media_key_retirement_guard', 'zzz_sync_identity_guard_image'],
  'images: only the retirement and identity guards fire after the version trigger');
SELECT is(
  ARRAY(SELECT tgname::text FROM pg_trigger
         WHERE tgrelid = 'public.spore_measurements'::regclass AND NOT tgisinternal
           AND (tgtype & 3) = 3 AND (tgtype & 20) <> 0
           AND (tgname COLLATE "C") > 'zzx_spore_measurements_row_version'
         ORDER BY tgname COLLATE "C"),
  ARRAY['zzy_media_key_retirement_guard', 'zzz_sync_identity_guard_measurement'],
  'measurements: only the retirement and identity guards fire after the version trigger');

-- The physical columns, each with a disposition. A new column fails here
-- until it is classified (versioned, or added to the trigger's OLD list).
SELECT set_eq(
  $$ SELECT column_name::text FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'observation_images' $$,
  ARRAY[
    -- versioned
    'observation_id', 'original_filename', 'sort_order', 'image_type', 'micro_category', 'objective_name',
    'scale_microns_per_pixel', 'resample_scale_factor', 'mount_medium', 'stain', 'sample_type', 'contrast',
    'measure_color', 'notes', 'ai_crop_x1', 'ai_crop_y1', 'ai_crop_x2', 'ai_crop_y2', 'ai_crop_source_w',
    'ai_crop_source_h', 'crop_mode', 'scale_bar_x1', 'scale_bar_y1', 'scale_bar_x2', 'scale_bar_y2',
    'gps_source', 'ai_crop_is_custom', 'deleted_at', 'calibration_uuid', 'sample_source', 'captured_at',
    'metadata_purpose', 'ingest_method',
    -- unversioned (copied from OLD by the trigger)
    'id', 'user_id', 'created_at', 'updated_at', 'desktop_id', 'sync_key', 'row_version', 'media_version',
    'canonical_bucket', 'storage_path', 'original_storage_path', 'storage_exif_safe', 'upload_mode',
    'source_width', 'source_height', 'stored_width', 'stored_height', 'stored_bytes', 'purged_at',
    'purge_attempted_at', 'purge_error', 'purge_accounting_bytes', 'purge_claimed_at', 'purge_retirement_id'],
  'observation_images: every column has a version disposition');
SELECT set_eq(
  $$ SELECT column_name::text FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'spore_measurements' $$,
  ARRAY[
    'image_id', 'length_um', 'width_um', 'measurement_type', 'gallery_rotation', 'p1_x', 'p1_y', 'p2_x',
    'p2_y', 'p3_x', 'p3_y', 'p4_x', 'p4_y', 'notes', 'measured_at',
    'id', 'user_id', 'desktop_id', 'sync_key', 'row_version', 'image_key', 'thumb_key'],
  'spore_measurements: every column has a version disposition');

-- The trigger's literal unversioned lists.
SELECT set_eq(
  $$ SELECT (regexp_matches(prosrc, 'v\.([a-z_0-9]+) := OLD\.', 'g'))[1]
       FROM pg_proc WHERE oid = 'private.observation_images_row_version()'::regprocedure $$,
  ARRAY['id', 'user_id', 'created_at', 'updated_at', 'desktop_id', 'sync_key', 'row_version', 'media_version',
        'canonical_bucket', 'storage_path', 'original_storage_path', 'storage_exif_safe', 'upload_mode',
        'source_width', 'source_height', 'stored_width', 'stored_height', 'stored_bytes', 'purged_at',
        'purge_attempted_at', 'purge_error', 'purge_accounting_bytes', 'purge_claimed_at', 'purge_retirement_id'],
  'the image trigger copies exactly the unversioned columns from OLD');
SELECT set_eq(
  $$ SELECT (regexp_matches(prosrc, 'v\.([a-z_0-9]+) := OLD\.', 'g'))[1]
       FROM pg_proc WHERE oid = 'private.spore_measurements_row_version()'::regprocedure $$,
  ARRAY['id', 'user_id', 'desktop_id', 'sync_key', 'row_version', 'image_key', 'thumb_key'],
  'the measurement trigger copies exactly the unversioned columns from OLD');

SELECT is((SELECT count(*)::int FROM (
            SELECT 1 FROM information_schema.role_routine_grants
             WHERE routine_schema = 'private'
               AND routine_name IN ('observation_images_row_version', 'spore_measurements_row_version')
               AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')) g), 0,
          'no API role can call the version trigger functions');

-- ---------------------------------------------------------------------------
-- Version semantics.
-- ---------------------------------------------------------------------------

SELECT is(pg_temp.iv(99161001), 1::bigint, 'image INSERT sets 1, overwriting a supplied 99');
SELECT is(pg_temp.iv(99161002), 1::bigint, 'image INSERT sets 1, overwriting a supplied NULL');
SELECT is(pg_temp.mv(99162001), 1::bigint, 'measurement INSERT sets 1, overwriting a supplied 42');

UPDATE public.observation_images SET notes = 'photo a v2' WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 2::bigint, 'an image content change bumps the version');
UPDATE public.observation_images SET notes = 'photo a v2' WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 2::bigint, 'a value-identical image UPDATE leaves the version');
UPDATE public.observation_images SET notes = 'photo a v3', row_version = 500 WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 3::bigint, 'a supplied version with a content change is overwritten by OLD + 1');
UPDATE public.observation_images SET row_version = 500 WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 3::bigint, 'a supplied version alone is overwritten by OLD');
UPDATE public.observation_images SET notes = NULL WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 4::bigint, 'clearing a field bumps the version');
UPDATE public.observation_images SET scale_microns_per_pixel = 0.3 WHERE id = 99161001;
UPDATE public.observation_images SET scale_microns_per_pixel = 0.30000000000000004 WHERE id = 99161001;
SELECT is(pg_temp.iv(99161001), 6::bigint, 'a float change that prints alike still bumps the version');

UPDATE public.observation_images SET deleted_at = now() WHERE id = 99161002;
SELECT is(pg_temp.iv(99161002), 2::bigint, 'a soft delete bumps the version');
UPDATE public.observation_images SET deleted_at = NULL WHERE id = 99161002;
SELECT is(pg_temp.iv(99161002), 3::bigint, 'a restore bumps the version');

-- Unversioned media and bookkeeping columns.
UPDATE public.observation_images
   SET purge_error = 'x', purge_attempted_at = now(), stored_bytes = 1234, storage_exif_safe = true,
       upload_mode = 'reduced', stored_width = 10, stored_height = 10, source_width = 20, source_height = 20,
       updated_at = now() - interval '1 day'
 WHERE id = 99161002;
SELECT is(pg_temp.iv(99161002), 3::bigint, 'purge, byte-fact and updated_at writes leave the version');

-- Replica mode: only ENABLE ALWAYS triggers fire; the version still moves.
SET LOCAL session_replication_role = replica;
UPDATE public.observation_images SET notes = 'replica edit' WHERE id = 99161002;
UPDATE public.spore_measurements SET notes = 'replica edit' WHERE id = 99162002;
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.iv(99161002), 4::bigint, 'a replica-mode image UPDATE still bumps the version');
SELECT is(pg_temp.mv(99162002), 2::bigint, 'a replica-mode measurement UPDATE still bumps the version');

UPDATE public.spore_measurements SET length_um = 10.5 WHERE id = 99162001;
SELECT is(pg_temp.mv(99162001), 2::bigint, 'a measurement geometry change bumps the version');
UPDATE public.spore_measurements SET length_um = 10.5 WHERE id = 99162001;
SELECT is(pg_temp.mv(99162001), 2::bigint, 'a value-identical measurement UPDATE leaves the version');
UPDATE public.spore_measurements SET measured_at = now() - interval '1 hour' WHERE id = 99162001;
SELECT is(pg_temp.mv(99162001), 3::bigint, 'a measured_at change bumps the version');

-- A measurement moved to another photo of the same owner bumps its version.
UPDATE public.spore_measurements SET image_id = 99161002 WHERE id = 99162001;
SELECT is(pg_temp.mv(99162001), 4::bigint, 'moving a measurement to another photo bumps the version');
UPDATE public.spore_measurements SET image_id = 99161001 WHERE id = 99162001;

-- Worker and retirement style media writes leave the content version.
UPDATE public.observation_images SET canonical_bucket = 'private' WHERE id = 99161002;
SELECT is(pg_temp.iv(99161002), 4::bigint, 'a canonical_bucket move (and its media_version bump) leaves the version');
UPDATE public.spore_measurements SET image_key = '00000000-0000-4000-8000-0000000d6a01/m/k.webp',
                                     thumb_key = '00000000-0000-4000-8000-0000000d6a01/m/k_thumb.webp'
 WHERE id = 99162002;
SELECT is(pg_temp.mv(99162002), 2::bigint, 'a measurement media-key write leaves the version');
-- A replica-mode INSERT (a logical reload) starts at 1.
SET LOCAL session_replication_role = replica;
INSERT INTO public.observation_images (id, observation_id, user_id, storage_path, image_type, row_version)
  OVERRIDING SYSTEM VALUE VALUES (99161090, 99160002, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 77);
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.iv(99161090), 1::bigint, 'a replica-mode INSERT starts at version 1');

-- Supplied versions from an authenticated client are overwritten too.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000d6a01","role":"authenticated"}', true);
INSERT INTO public.observation_images (observation_id, user_id, storage_path, image_type, notes, row_version)
  VALUES (99160002, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', 'client insert', 55);
SELECT is((SELECT row_version FROM public.observation_images WHERE notes = 'client insert'), 1::bigint,
          'an authenticated INSERT with a supplied version starts at 1');
UPDATE public.observation_images SET notes = 'client patch', row_version = 9 WHERE notes = 'client insert';
SELECT is((SELECT row_version FROM public.observation_images WHERE notes = 'client patch'), 2::bigint,
          'an authenticated PATCH with a supplied version gets OLD + 1');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- The version-conditional PATCH the desktop sends, as the owner through RLS.
-- ---------------------------------------------------------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000d6a01","role":"authenticated"}', true);

PREPARE cond_patch(text, bigint, bigint) AS
  WITH u AS (
    UPDATE public.observation_images SET notes = $1
     WHERE id = $2 AND user_id = '00000000-0000-4000-8000-0000000d6a01' AND row_version = $3
       AND deleted_at IS NULL
    RETURNING row_version)
  SELECT count(*)::int FROM u;

SELECT is((SELECT row_version FROM public.observation_images WHERE id = 99161001), 6::bigint,
          'the owner reads the version');
SELECT results_eq($$ EXECUTE cond_patch('cas ok', 99161001, 6) $$, ARRAY[1],
                  'a PATCH at the read version updates one row');
SELECT is((SELECT row_version FROM public.observation_images WHERE id = 99161001), 7::bigint,
          'and returns version + 1');
SELECT results_eq($$ EXECUTE cond_patch('cas stale', 99161001, 6) $$, ARRAY[0],
                  'a PATCH at a stale version updates nothing');
SELECT is((SELECT notes FROM public.observation_images WHERE id = 99161001), 'cas ok',
          'the stale PATCH left the row as it was');

RESET ROLE;
UPDATE public.observation_images SET deleted_at = now() WHERE id = 99161002;
SELECT row_version AS tomb_version FROM public.observation_images WHERE id = 99161002 \gset
SET LOCAL ROLE authenticated;
SELECT results_eq($$ EXECUTE cond_patch('on tombstone', 99161002, $$ || :'tomb_version' || $$) $$, ARRAY[0],
                  'a PATCH of a soft-deleted photo updates nothing');
SELECT results_eq($$ EXECUTE cond_patch('not mine', 99161003, 1) $$, ARRAY[0],
                  'another owner''s photo is not visible to the PATCH (RLS)');
SELECT results_eq($$ WITH u AS (UPDATE public.observation_images SET notes = 'mine now' WHERE id = 99161003
                                RETURNING 1) SELECT count(*)::int FROM u $$, ARRAY[0],
                  'filtering by id alone, another owner''s photo is still not visible (RLS)');

-- ---------------------------------------------------------------------------
-- The one-snapshot inventory.
-- ---------------------------------------------------------------------------

SELECT is(public.get_observation_child_inventory(99160003), NULL,
          'another owner''s observation returns NULL, not an empty inventory');
SELECT is(public.get_observation_child_inventory(99169999), NULL,
          'a missing observation returns NULL');
-- The erasure fence: an account being deleted reads no inventory.
RESET ROLE;
INSERT INTO private.reference_account_deletions (user_id) VALUES ('00000000-0000-4000-8000-0000000d6a03');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000d6a03","role":"authenticated"}', true);
SELECT is(public.get_observation_child_inventory(99160007), NULL, 'an account being erased reads NULL');
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000d6a01","role":"authenticated"}', true);
SELECT is(jsonb_array_length(public.get_observation_child_inventory(99160001) -> 'images'), 2,
          'both photos, the tombstone included');
SELECT is(jsonb_array_length(public.get_observation_child_inventory(99160001) -> 'measurements'), 2,
          'every measurement of those photos');
SELECT is((public.get_observation_child_inventory(99160001) -> 'images' -> 0 ->> 'row_version')::bigint, 7::bigint,
          'photo rows carry their content version');
SELECT is((public.get_observation_child_inventory(99160001) -> 'observation' ->> 'notes'), 'parent a',
          'the whole parent row is in the same snapshot');
SELECT ok((public.get_observation_child_inventory(99160001) -> 'observation' ? 'row_version'),
          'the parent carries its version');
SELECT is((public.get_observation_child_inventory(99160001) ->> 'complete')::boolean, true,
          'an inventory of the owner''s rows only is complete');
SELECT is((public.get_observation_child_inventory(99160004) ->> 'complete')::boolean, false,
          'a photo owned by someone else makes the inventory incomplete');
SELECT is(public.get_observation_child_inventory(99160004) ->> 'reason', 'foreign_child', 'reason: foreign_child');
SELECT ok(NOT (public.get_observation_child_inventory(99160004) ? 'images')
          AND NOT (public.get_observation_child_inventory(99160004) ? 'measurements'),
          'an incomplete inventory carries no child rows at all');
SELECT is((public.get_observation_child_inventory(99160005) ->> 'complete')::boolean, false,
          'a measurement owned by someone else (photos all owned) makes it incomplete too');
SELECT ok(NOT (public.get_observation_child_inventory(99160005) ? 'images')
          AND NOT (public.get_observation_child_inventory(99160005) ? 'measurements'),
          'and it carries no child rows');
SELECT is(public.get_observation_child_inventory(99160006) ->> 'reason', 'too_large',
          'more than 2 000 photos: incomplete, too_large, no rows');
SELECT ok(NOT (public.get_observation_child_inventory(99160006) ? 'images'), 'no rows for an oversized inventory');
-- The byte limit (20261226150000): 16 MiB of rows as JSON text. The notes are
-- repeated text, so their stored (compressed) size is far below the limit.
RESET ROLE;
INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99160010, '00000000-0000-4000-8000-0000000d6a01', '2026-12-01', 'private', false, 'parent with long notes');
INSERT INTO public.observation_images (id, observation_id, user_id, storage_path, image_type, notes)
  OVERRIDING SYSTEM VALUE VALUES
  (99161010, 99160010, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', repeat('x', 6000000)),
  (99161011, 99160010, '00000000-0000-4000-8000-0000000d6a01', NULL, 'microscope', repeat('x', 6000000));
INSERT INTO public.spore_measurements (image_id, user_id, length_um, notes) VALUES
  (99161010, '00000000-0000-4000-8000-0000000d6a01', 10, repeat('x', 4000000));
SELECT ok((SELECT sum(pg_column_size(notes)) FROM public.observation_images WHERE observation_id = 99160010) < 1000000,
          'the stored notes are compressed: their stored size says nothing');
SET LOCAL ROLE authenticated;
SELECT is((public.get_observation_child_inventory(99160010) ->> 'complete')::boolean, true,
          'about 16 000 000 bytes of rows, under the limit: complete');
RESET ROLE;
UPDATE public.spore_measurements SET notes = repeat('x', 5000000) WHERE image_id = 99161010;
SET LOCAL ROLE authenticated;
SELECT is(public.get_observation_child_inventory(99160010) ->> 'reason', 'too_large',
          'a longer measurement note passes the limit: too_large');
SELECT ok(NOT (public.get_observation_child_inventory(99160010) ? 'images')
          AND NOT (public.get_observation_child_inventory(99160010) ? 'measurements')
          AND public.get_observation_child_inventory(99160010) -> 'observation' ->> 'notes' = 'parent with long notes',
          'the refusal carries the observation and no child rows');
RESET ROLE;
DELETE FROM public.spore_measurements WHERE image_id = 99161010;
UPDATE public.observation_images SET notes = repeat('x', 11000000) WHERE id = 99161011;
SET LOCAL ROLE authenticated;
SELECT is(public.get_observation_child_inventory(99160010) ->> 'reason', 'too_large', 'photo rows count too');
RESET ROLE;
UPDATE public.observation_images SET notes = 'short' WHERE id = 99161011;
UPDATE public.observations SET notes = repeat('x', 11000000) WHERE id = 99160010;
SET LOCAL ROLE authenticated;
SELECT is(public.get_observation_child_inventory(99160010) ->> 'reason', 'too_large', 'and so does the observation row');
-- Exact floats whatever the caller's setting.
RESET ROLE;
UPDATE public.observation_images SET scale_microns_per_pixel = 0.30000000000000004 WHERE id = 99161001;
SET LOCAL ROLE authenticated;
SET LOCAL extra_float_digits = 0;
SELECT is((public.get_observation_child_inventory(99160001) -> 'images' -> 0 ->> 'scale_microns_per_pixel'),
          '0.30000000000000004', 'floats are rendered exactly with the caller at extra_float_digits = 0');
SET LOCAL extra_float_digits = 1;
SELECT is(jsonb_array_length(public.get_observation_child_inventory(99160008) -> 'images'), 0,
          'an owned observation without photos returns an empty list');

RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$ SELECT public.get_observation_child_inventory(99160001) $$, '42501',
                 NULL, 'anon cannot call the inventory');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT throws_ok($$ SELECT public.get_observation_child_inventory(99160001) $$, '42501',
                 NULL, 'service_role cannot call the inventory');
RESET ROLE;

SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_observation_child_inventory(bigint)'::regprocedure),
          true, 'the inventory runs as its owner (it must see foreign children to refuse them)');
SELECT is((SELECT proowner::regrole::text FROM pg_proc
            WHERE oid = 'public.get_observation_child_inventory(bigint)'::regprocedure), 'postgres', 'owned by postgres');
SELECT is((SELECT proconfig FROM pg_proc WHERE oid = 'public.get_observation_child_inventory(bigint)'::regprocedure),
          ARRAY['search_path=""', 'extra_float_digits=1'], 'with an empty search_path and exact floats');
SELECT is((SELECT provolatile::text FROM pg_proc
            WHERE oid = 'public.get_observation_child_inventory(bigint)'::regprocedure), 's', 'and STABLE');

-- ---------------------------------------------------------------------------
-- Exposure parity (owner review, 2026-12-18). The inventory runs as its owner
-- and returns whole rows (to_jsonb), so it is safe only while it returns
-- exactly what the caller could already SELECT from the three tables
-- directly: every column, the owner's rows only, tombstones included. These
-- assertions fail if a later migration narrows the owner's direct read (a
-- column-level grant in place of the table grant, a RESTRICTIVE policy, or a
-- SELECT policy other than the owner policy); the inventory must then be
-- reviewed and narrowed in the same migration.
-- ---------------------------------------------------------------------------

SELECT ok(has_table_privilege('authenticated', 'public.observations', 'SELECT')
          AND has_table_privilege('authenticated', 'public.observation_images', 'SELECT')
          AND has_table_privilege('authenticated', 'public.spore_measurements', 'SELECT'),
          'authenticated holds table-level SELECT on all three tables (every column, so whole rows add nothing)');
SELECT is((SELECT count(*)::int FROM pg_policies
            WHERE schemaname = 'public'
              AND tablename IN ('observations', 'observation_images', 'spore_measurements')
              AND permissive = 'RESTRICTIVE'), 0,
          'no RESTRICTIVE policy narrows the owner''s read of the three tables');
SELECT set_eq($$ SELECT tablename::text || ':' || policyname::text || ':' || roles::text || ':' || qual
                   FROM pg_policies
                  WHERE schemaname = 'public'
                    AND tablename IN ('observations', 'observation_images', 'spore_measurements')
                    AND cmd IN ('SELECT', 'ALL') $$,
              ARRAY['observations:phase7_observations_read:{authenticated}:(auth.uid() = user_id)',
                    'observation_images:phase7_observation_images_read:{authenticated}:(auth.uid() = user_id)',
                    'spore_measurements:spore_measurements_owner_read:{authenticated}:(user_id = auth.uid())'],
              'the only read policies are the unconditional owner reads the inventory mirrors');
-- The inventory carries no more than a direct read: compare its parent and
-- child keys with the tables' columns, then the whole payload with the
-- caller's own direct reads (a purged tombstone included).
SELECT set_config('request.jwt.claims', '', true);  -- (the server's purge, not the owner's)
UPDATE public.observation_images SET purged_at = now() WHERE id = 99161002;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000d6a01","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.get_observation_child_inventory(99160009), NULL,
          'another owner''s public observation returns NULL too (audience never admits a non-owner)');
SET LOCAL extra_float_digits = 1;
SELECT is(public.get_observation_child_inventory(99160001) -> 'observation',
          (SELECT to_jsonb(o) FROM public.observations AS o WHERE o.id = 99160001),
          'the parent equals the caller''s direct read of it');
SELECT is(public.get_observation_child_inventory(99160001) -> 'images',
          (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.observation_images AS i
            WHERE i.observation_id = 99160001),
          'the photos equal the caller''s direct read (the purged tombstone included)');
SELECT is(public.get_observation_child_inventory(99160001) -> 'measurements',
          (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM public.spore_measurements AS m
             JOIN public.observation_images AS i ON i.id = m.image_id WHERE i.observation_id = 99160001),
          'the measurements equal the caller''s direct read');
SELECT set_eq($$ SELECT jsonb_object_keys(public.get_observation_child_inventory(99160001) -> 'observation') $$,
              $$ SELECT column_name::text FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'observations' $$,
              'the parent object has exactly the columns of observations');
SELECT set_eq($$ SELECT jsonb_object_keys(public.get_observation_child_inventory(99160001) -> 'images' -> 0) $$,
              $$ SELECT column_name::text FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'observation_images' $$,
              'a photo object has exactly the columns of observation_images');
SELECT set_eq($$ SELECT jsonb_object_keys(public.get_observation_child_inventory(99160001) -> 'measurements' -> 0) $$,
              $$ SELECT column_name::text FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'spore_measurements' $$,
              'a measurement object has exactly the columns of spore_measurements');
-- Every row the inventory returns is one the caller reads directly.
SELECT is((SELECT count(*)::int
             FROM jsonb_array_elements(public.get_observation_child_inventory(99160001) -> 'images') AS e
            WHERE NOT EXISTS (SELECT 1 FROM public.observation_images AS i WHERE i.id = (e ->> 'id')::bigint)),
          0, 'every photo returned is directly readable by the caller (tombstones included)');
SELECT is((SELECT count(*)::int
             FROM jsonb_array_elements(public.get_observation_child_inventory(99160001) -> 'measurements') AS e
            WHERE NOT EXISTS (SELECT 1 FROM public.spore_measurements AS m WHERE m.id = (e ->> 'id')::bigint)),
          0, 'every measurement returned is directly readable by the caller');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
