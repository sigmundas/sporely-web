-- Read-only production post-apply check for
-- supabase/migrations/20261218120000_child_row_version.sql (D6 option B).
-- Run it right AFTER the migration (and after any restore or trigger repair):
--
--   psql "$PROD_URL" -X -v ON_ERROR_STOP=1 -f supabase/child-row-version-d6-postcheck.sql
--
-- One row. Expected (runbook docs/deployments/2026-12-20-d6-child-row-version-rollout.md §3.3):
--   read_only                      on
--   latest_migration               20261218120000
--   columns_ok                     t   (both bigint NOT NULL DEFAULT 1)
--   rows_not_at_1                  0 0 right after the push (a client write since then moves a row: fine)
--   triggers_always                t   (each version trigger on its table and function, BEFORE INSERT OR
--                                       UPDATE FOR EACH ROW, ENABLE ALWAYS)
--   image_before_tail              zzx_observation_images_row_version,zzy_media_key_retirement_guard,
--                                  zzz_sync_identity_guard_image
--   measurement_before_tail        zzx_spore_measurements_row_version,zzy_media_key_retirement_guard,
--                                  zzz_sync_identity_guard_measurement
--   inventory_grants_ok            t   (EXECUTE: authenticated yes; anon, service_role, PUBLIC no;
--                                       SECURITY DEFINER, owner postgres)
--   trigger_functions_private      t   (no API role may EXECUTE the two trigger functions)
--   save_observation_fingerprint   066774961b630e2f89bdd6ba1c7ea823 (D4a value + the reviewed D6 trigger)
--   inventory_without_user_is_null t   (no auth.uid(): NULL for an existing observation)
-- get_observation_child_inventory is a read-only STABLE function.

BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = '';

SELECT
  pg_catalog.current_setting('transaction_read_only') AS read_only,
  (SELECT pg_catalog.max(version) FROM supabase_migrations.schema_migrations) AS latest_migration,
  ((SELECT pg_catalog.count(*) FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'row_version'
       AND table_name IN ('observation_images', 'spore_measurements')
       AND data_type = 'bigint' AND is_nullable = 'NO' AND column_default = '1') = 2) AS columns_ok,
  (SELECT pg_catalog.count(*) FROM public.observation_images WHERE row_version <> 1)::pg_catalog.text || ' ' ||
  (SELECT pg_catalog.count(*) FROM public.spore_measurements WHERE row_version <> 1)::pg_catalog.text AS rows_not_at_1,
  -- Each trigger on its own table, calling its own function, BEFORE INSERT OR
  -- UPDATE FOR EACH ROW (tgtype 23: ROW 1 + BEFORE 2 + INSERT 4 + UPDATE 16),
  -- no column list, no WHEN, ENABLE ALWAYS.
  ((SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
     WHERE ((t.tgname = 'zzx_observation_images_row_version'
             AND t.tgrelid = 'public.observation_images'::pg_catalog.regclass
             AND t.tgfoid = 'private.observation_images_row_version()'::pg_catalog.regprocedure)
         OR (t.tgname = 'zzx_spore_measurements_row_version'
             AND t.tgrelid = 'public.spore_measurements'::pg_catalog.regclass
             AND t.tgfoid = 'private.spore_measurements_row_version()'::pg_catalog.regprocedure))
       AND t.tgtype = 23 AND t.tgenabled = 'A' AND t.tgqual IS NULL AND t.tgattr::pg_catalog.text = ''
   ) = 2) AS triggers_always,
  (SELECT pg_catalog.string_agg(n, ',' ORDER BY n COLLATE "C") FROM (
     SELECT tgname::pg_catalog.text AS n FROM pg_catalog.pg_trigger
      WHERE tgrelid = 'public.observation_images'::pg_catalog.regclass AND NOT tgisinternal
        AND (tgtype & 2) = 2
      ORDER BY tgname::pg_catalog.text COLLATE "C" DESC LIMIT 3) t) AS image_before_tail,
  (SELECT pg_catalog.string_agg(n, ',' ORDER BY n COLLATE "C") FROM (
     SELECT tgname::pg_catalog.text AS n FROM pg_catalog.pg_trigger
      WHERE tgrelid = 'public.spore_measurements'::pg_catalog.regclass AND NOT tgisinternal
        AND (tgtype & 2) = 2
      ORDER BY tgname::pg_catalog.text COLLATE "C" DESC LIMIT 3) t) AS measurement_before_tail,
  (    pg_catalog.has_function_privilege('authenticated', 'public.get_observation_child_inventory(bigint)', 'EXECUTE')
   AND NOT pg_catalog.has_function_privilege('anon', 'public.get_observation_child_inventory(bigint)', 'EXECUTE')
   AND NOT pg_catalog.has_function_privilege('service_role', 'public.get_observation_child_inventory(bigint)', 'EXECUTE')
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
                    WHERE p.oid = 'public.get_observation_child_inventory(bigint)'::pg_catalog.regprocedure
                      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
   AND (SELECT p.prosecdef AND p.proowner = 'postgres'::pg_catalog.regrole FROM pg_catalog.pg_proc p
         WHERE p.oid = 'public.get_observation_child_inventory(bigint)'::pg_catalog.regprocedure)
  ) AS inventory_grants_ok,
  (NOT EXISTS (
     SELECT 1 FROM (VALUES ('anon'), ('authenticated'), ('service_role')) r(role),
                   (VALUES ('private.observation_images_row_version()'),
                           ('private.spore_measurements_row_version()')) f(fn)
      WHERE pg_catalog.has_function_privilege(r.role, f.fn, 'EXECUTE'))) AS trigger_functions_private,
  private.save_observation_trigger_fingerprint() AS save_observation_fingerprint,
  -- Without a signed-in user the RPC answers NULL even for an existing
  -- observation (only the boolean is shown, no row data).
  ((SELECT auth.uid()) IS NULL
   AND EXISTS (SELECT 1 FROM public.observations)
   AND public.get_observation_child_inventory((SELECT pg_catalog.min(id) FROM public.observations)) IS NULL
  ) AS inventory_without_user_is_null;

ROLLBACK;
