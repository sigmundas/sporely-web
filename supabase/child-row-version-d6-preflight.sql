-- Read-only production preflight for
-- supabase/migrations/20261218120000_child_row_version.sql (D6 option B,
-- child row_version). Run it immediately BEFORE the migration:
--
--   psql "$PROD_URL" -X -v ON_ERROR_STOP=1 -f supabase/child-row-version-d6-preflight.sql
--
-- One row. Expected (runbook docs/deployments/2026-12-20-d6-child-row-version-rollout.md §2):
--   read_only                      on
--   latest_migration               20261214130000
--   d4a_installed                  t   (both D4a versions recorded, observations.row_version,
--                                       save_observation and its grant to authenticated)
--   save_observation_fingerprint   8119b721c6e4f65fa65b91e9f79be40a (the reviewed D4a value)
--   d6_absent                      t   (no child row_version column, no D6 function or trigger)
--   image_triggers                 aaa_sync_client_write_block,trg_000_sync_brake,
--                                  trg_000_writer_not_banned,trg_00_media_guard_server_owned_image,
--                                  trg_01_media_guard_key_ownership,
--                                  trg_05_observation_images_set_updated_at,
--                                  trg_observation_image_media_version_bump,
--                                  trg_observation_images_touch_observation_updated_at,
--                                  trg_zz_media_final_state_guard_image,
--                                  zzy_media_key_retirement_guard,zzz_sync_identity_guard_image
--   measurement_triggers           aaa_sync_client_write_block,trg_000_sync_brake,
--                                  trg_000_writer_not_banned,
--                                  trg_spore_measurements_touch_observation_updated_at,
--                                  zzy_media_key_retirement_guard,zzz_sync_identity_guard_measurement
--   child_read_security_ok         t
--   child_policies_md5             d61093c133e585897a112a71c546b954 (the policies of the migration chain;
--                                  on a mismatch, list pg_policies for the two tables here and on the local
--                                  stack and compare before deciding)
-- Informational: the row estimates of the two tables and the sessions that
-- hold a transaction open longer than 5 s right now (each one would make
-- the migration wait for its lock; at 5 s it gives up and changes nothing).

BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = '';

SELECT
  pg_catalog.current_setting('transaction_read_only') AS read_only,
  (SELECT pg_catalog.max(version) FROM supabase_migrations.schema_migrations) AS latest_migration,
  (    (SELECT pg_catalog.count(*) FROM supabase_migrations.schema_migrations
         WHERE version IN ('20261214120000', '20261214130000')) = 2
   AND EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'observations' AND column_name = 'row_version')
   AND pg_catalog.to_regprocedure('public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)') IS NOT NULL
   AND pg_catalog.has_function_privilege('authenticated',
         'public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)', 'EXECUTE')
  ) AS d4a_installed,
  private.save_observation_trigger_fingerprint() AS save_observation_fingerprint,
  (    NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND column_name = 'row_version'
                      AND table_name IN ('observation_images', 'spore_measurements'))
   AND pg_catalog.to_regprocedure('public.get_observation_child_inventory(bigint)') IS NULL
   AND pg_catalog.to_regprocedure('private.observation_images_row_version()') IS NULL
   AND pg_catalog.to_regprocedure('private.spore_measurements_row_version()') IS NULL
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                    WHERE tgname IN ('zzx_observation_images_row_version', 'zzx_spore_measurements_row_version'))
  ) AS d6_absent,
  (SELECT pg_catalog.string_agg(tgname::pg_catalog.text, ',' ORDER BY tgname::pg_catalog.text COLLATE "C")
     FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.observation_images'::pg_catalog.regclass AND NOT tgisinternal) AS image_triggers,
  (SELECT pg_catalog.string_agg(tgname::pg_catalog.text, ',' ORDER BY tgname::pg_catalog.text COLLATE "C")
     FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.spore_measurements'::pg_catalog.regclass AND NOT tgisinternal) AS measurement_triggers,
  (SELECT c.reltuples::pg_catalog.int8 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.observation_images'::pg_catalog.regclass) AS images_rows_estimate,
  (SELECT c.reltuples::pg_catalog.int8 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.spore_measurements'::pg_catalog.regclass) AS measurements_rows_estimate,
  -- What the inventory RPC (SECURITY DEFINER) relies on to return no more
  -- than the owner can read directly: RLS on, not forced, table SELECT for
  -- authenticated only, and exactly the reviewed policies (all PERMISSIVE;
  -- md5 over name, command, mode, roles and both expressions).
  (    (SELECT pg_catalog.bool_and(c.relrowsecurity AND NOT c.relforcerowsecurity
                                   AND pg_catalog.has_table_privilege('authenticated', c.oid, 'SELECT')
                                   AND NOT pg_catalog.has_table_privilege('anon', c.oid, 'SELECT'))
          FROM pg_catalog.pg_class c
         WHERE c.oid IN ('public.observation_images'::pg_catalog.regclass,
                         'public.spore_measurements'::pg_catalog.regclass))
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
                    WHERE schemaname = 'public' AND tablename IN ('observation_images', 'spore_measurements')
                      AND permissive <> 'PERMISSIVE')
  ) AS child_read_security_ok,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(
            tablename::pg_catalog.text || '|' || policyname::pg_catalog.text || '|' || cmd || '|' || permissive || '|'
            || pg_catalog.array_to_string(roles, '+') || '|' || COALESCE(qual, '') || '|' || COALESCE(with_check, ''),
            E'\n' ORDER BY tablename::pg_catalog.text COLLATE "C", policyname::pg_catalog.text COLLATE "C"))
     FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename IN ('observation_images', 'spore_measurements')) AS child_policies_md5,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a
    WHERE a.pid <> pg_catalog.pg_backend_pid() AND a.xact_start IS NOT NULL
      AND a.xact_start < pg_catalog.now() - interval '5 seconds') AS open_transactions_over_5s,
  -- Sessions other than this one holding any lock on the two tables now:
  -- each would make the migration wait (and give up after 5 s).
  (SELECT pg_catalog.count(DISTINCT l.pid) FROM pg_catalog.pg_locks l
    WHERE l.pid <> pg_catalog.pg_backend_pid() AND l.locktype = 'relation'
      AND l.relation IN ('public.observation_images'::pg_catalog.regclass,
                         'public.spore_measurements'::pg_catalog.regclass)) AS sessions_locking_child_tables;

ROLLBACK;
