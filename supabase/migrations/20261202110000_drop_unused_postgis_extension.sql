-- Drop the unused PostGIS extension from the public schema.
--
-- Why:
--   * PostGIS was enabled in production from the dashboard, into `public`. No
--     migration installs it, so local and CI databases never had it.
--   * Nothing uses it: no column has a geometry or geography type, and no
--     function, view, policy, default, index or cron job calls it (checked
--     read-only in production on 2026-12-02). Locations are plain
--     double precision columns.
--   * Its objects sit in the schema the API exposes and are owned by
--     supabase_admin, so postgres cannot change their grants or row level
--     security (see 20260825211235). The Supabase security advisor flags
--     them: rls_disabled_in_public on spatial_ref_sys, extension_in_public,
--     and the SECURITY DEFINER st_estimatedextent functions. Removing the
--     extension is the fix that is in our hands.
--
-- Removed with the extension: public.spatial_ref_sys, the views
-- public.geometry_columns and public.geography_columns, and every PostGIS
-- type and function.
--
-- Safety:
--   * No CASCADE. If anything outside the extension depends on it, the DROP
--     fails and the migration changes nothing.
--   * IF EXISTS: a no-op on databases that never had PostGIS, and on a second
--     run after a push that dropped the extension but failed to record the
--     migration version.
--   * lock_timeout: the DROP needs an exclusive lock on each PostGIS
--     relation. If another session holds one (a running dump, for example),
--     the migration fails after 5 seconds with nothing changed, instead of
--     waiting. Push it again later.
--   * public.spatial_ref_sys held exactly the stock PostGIS 3.3.7 rows on
--     2026-12-02 (same row count and content hash as a fresh install), so no
--     custom SRID is lost.
--   * The name 'spatial_ref_sys' in private.admin_database_health_classify
--     and in sporely-admin is a classification list; a missing table is fine.
--
-- To bring PostGIS back later, install it outside the exposed schema:
--   CREATE EXTENSION postgis WITH SCHEMA extensions;

BEGIN;

SET LOCAL lock_timeout = '5s';

DROP EXTENSION IF EXISTS postgis;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'postgis') THEN
    RAISE EXCEPTION 'postgis is still installed';
  END IF;
  IF pg_catalog.to_regclass('public.spatial_ref_sys') IS NOT NULL THEN
    RAISE EXCEPTION 'public.spatial_ref_sys still exists';
  END IF;
END
$$;

COMMIT;
