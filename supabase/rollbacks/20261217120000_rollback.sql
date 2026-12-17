-- Rollback of supabase/migrations/20261217120000_enforce_observation_save_rpc.sql
-- (sync-integrity D5). NOT a migration: kept outside supabase/migrations so it
-- never runs by accident. Runbook: docs/plans/active/2026-12-17-d5-enforcement.md.
-- Tested by supabase/tests/observation_save_enforcement_rollback_test.sh.
--
-- Restores the pre-D5 grants as the migrations before D5 produce them
-- (20260803120000:173 table grant; the old writers' grants from their own
-- migrations), checked against a local stack at 20261214130000:
--   public.observations relacl
--     {postgres=arwdDxtm/postgres,service_role=arwdDxtm/postgres,authenticated=arwd/postgres}
--     and no column ACL;
--   set_observation_identification_v2  {postgres=X,service_role=X,authenticated=X}
--   set_observation_selected_taxon_v2  {postgres=X,authenticated=X,service_role=X}
--   set_observation_location           {postgres=X,authenticated=X}
-- and removes only the write-stop rows D5 added (its seven versions with its
-- exact reason); a row an operator added is kept, also for one of those
-- versions.
--
-- BEFORE using it in production, compare the pre-D5 capture of
-- supabase/observation-save-d5-preflight.sql (section 2, raw ACLs) with the
-- list above. If production differed before D5, adapt this file to restore
-- the captured state, and test it locally first.
--
-- Afterwards supabase/observation-save-d5-preflight.sql reports
-- matches_pre_d5 = t. Running it twice gives the same result.
--
-- How it is applied in production (also in an emergency): as a compensating
-- migration, never as ad hoc SQL, so production history and a fresh reset
-- agree. Copy this file unchanged to
-- supabase/migrations/<new UTC timestamp>_rollback_observation_save_enforcement.sql,
-- run supabase/tests/observation_save_enforcement_rollback_test.sh, commit, and
-- deploy it through the deploy tree with the owner's approval. Never edit or
-- delete 20261217120000 once applied.

BEGIN;

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this rollback as postgres, not %', current_user;
  END IF;
END
$$;

-- 1. Table UPDATE for authenticated again; the column grant goes.
REVOKE UPDATE (image_key, thumb_key) ON TABLE public.observations FROM authenticated;
GRANT UPDATE ON TABLE public.observations TO authenticated;

-- 2. The old writers, in their pre-D5 ACL order.
GRANT EXECUTE ON FUNCTION public.set_observation_identification_v2(
  bigint, bigint, text, text, text, text, text, boolean, text, text, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.set_observation_selected_taxon_v2(bigint, bigint) FROM service_role;
GRANT EXECUTE ON FUNCTION public.set_observation_selected_taxon_v2(bigint, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_observation_selected_taxon_v2(bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_observation_location(
  bigint, double precision, double precision, real, real, text, text) TO authenticated;

-- 3. The write-stop rows D5 added: its seven versions with its exact reason.
--    An operator's row (another reason, or another version) is kept.
DELETE FROM private.sync_client_write_block
 WHERE client_version IN ('0.9.26', '0.9.27', '0.9.28', '0.9.29', '0.9.30', '1.0.0', '1.0.1')
   AND reason = 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked';

-- 4. Check the restored effective privileges.
DO $$
BEGIN
  IF NOT pg_catalog.has_table_privilege('authenticated', 'public.observations', 'UPDATE')
     OR NOT pg_catalog.has_function_privilege('authenticated',
          'public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('authenticated', 'public.set_observation_selected_taxon_v2(bigint, bigint)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('authenticated',
          'public.set_observation_location(bigint, double precision, double precision, real, real, text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'public.set_observation_selected_taxon_v2(bigint, bigint)', 'EXECUTE')
     -- No column UPDATE item of authenticated survives (D5's cover grant).
     -- Other column ACL items, if production had any, are not D5's.
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a, pg_catalog.aclexplode(a.attacl) x
                 WHERE a.attrelid = 'public.observations'::pg_catalog.regclass
                   AND x.grantee = 'authenticated'::pg_catalog.regrole
                   AND x.privilege_type = 'UPDATE')
  THEN
    RAISE EXCEPTION 'D5 rollback: the restored privileges are not the pre-D5 state';
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
