-- Sync integrity D5: enforcement for public.observations (deletion item 18).
--
-- !! DO NOT APPLY until all of these hold (owner-gated production step):
-- !!   1. D4 is verified in production: 20261214120000 and 20261214130000 are
-- !!      applied, the web that saves through save_observation is deployed,
-- !!      and the desktop that saves through it (sporely-py D3) is released;
-- !!   2. queued web/Android captures made before D2 have drained (each
-- !!      completed after the upgrade, a lost response included);
-- !!   3. installed app builds (Android/iOS, which package their own `dist`)
-- !!      and every desktop installation are upgraded, and no installation of
-- !!      a version listed in section 3 below is still running.
-- !! Runbook: docs/plans/active/2026-12-17-d5-enforcement.md.
-- !! Rollback (not a migration): supabase/rollbacks/20261217120000_rollback.sql.
--
-- Plan: sporely-py docs/plans/active/2026-12-14-sync-integrity-audit.md §7.2
-- ("How unconditional legacy writes are closed"), §8 item 18, §9 D5;
-- contract: docs/plans/active/2026-12-14-d0-save-observation-contract.md.
--
-- Scope: public.observations only. Child tables (observation_images,
-- spore_measurements, ...) keep their grants until D6. INSERT and DELETE are
-- unchanged: creation stays a direct INSERT (D0 §10), and version-checked
-- deletion is its own owner-gated design (D0 §9).
--
-- 1. Table UPDATE. `authenticated` held a table-level UPDATE
--    (20260803120000:173), so any owner could PATCH every column without a
--    version check. It is revoked from PUBLIC, anon and authenticated
--    (revoking a table privilege also revokes every column privilege of that
--    kind), and only the cover pair is granted back:
--      GRANT UPDATE (image_key, thumb_key) TO authenticated
--    Both clients still set the cover after an image upload or delete (web
--    images.js, find_detail.js; desktop _set_observation_media_keys). The pair
--    is server-owned in D0 §1.2, not versioned, and guarded by the media-key
--    triggers. Every content column, versioned or not, is then written only
--    by save_observation (a SECURITY DEFINER owned by postgres), by
--    service_role, or by definer triggers. RLS policies are unchanged.
--    Note: SELECT ... FOR UPDATE by `authenticated` still works (it needs
--    UPDATE on at least one column).
-- 2. The old observation writers that bypass save_observation lose EXECUTE
--    for PUBLIC, anon and authenticated. They stay installed (service_role
--    and postgres keep what they had) so this is reversible by a grant:
--      public.set_observation_identification_v2(bigint, bigint, text, text,
--        text, text, text, boolean, text, text, text)   SECURITY DEFINER
--      public.set_observation_selected_taxon_v2(bigint, bigint)  SECURITY DEFINER
--      public.set_observation_location(bigint, double precision,
--        double precision, real, real, text, text)      SECURITY INVOKER
--    No other function executable by a client role writes observations
--    (inventory of pg_proc bodies at 20261214130000: save_observation, these
--    three, and trigger functions that clients cannot call).
-- 3. The desktop write stop (private.sync_client_write_block,
--    20261014120000) lists every released desktop that predates D3, so such
--    a build stops its upload phase with the clear P0001
--    sporely_upgrade_required refusal on the writes that still reach a row
--    trigger (INSERT, DELETE, child rows, the cover). Its content PATCH and
--    old RPC calls fail first with 42501 permission denied (HTTP 403), which
--    those builds (0.9.26 and later) record as a per-row failure, not a
--    sign-in failure. Rows are added only if absent; an operator's existing
--    row is kept. The D3 desktop must ship under a version not listed here.
--    The contract warns that a listed build can still delete media through
--    the worker: hence precondition 3.
-- 4. The effective privileges are verified before COMMIT (has_*_privilege,
--    so grants through PUBLIC or role membership count). The migration
--    refuses to commit unless:
--      * anon holds no privilege on public.observations or any column;
--      * authenticated holds UPDATE on exactly image_key and thumb_key, and
--        SELECT, INSERT, DELETE (table level) but no TRUNCATE, REFERENCES
--        or TRIGGER;
--      * neither anon nor authenticated can EXECUTE the three old writers;
--      * authenticated can EXECUTE save_observation, settle_save_attempt and
--        get_active_taxonomy_release; anon cannot;
--      * service_role keeps table UPDATE (admin-ops, the ban cascade).
--
-- Idempotent: every statement can be run again with the same result.

BEGIN;

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this migration as postgres, not %', current_user;
  END IF;
  -- D1 must be installed and granted (20261214130000 grants the RPCs).
  IF to_regprocedure('public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)') IS NULL
     OR to_regprocedure('public.settle_save_attempt(bigint, uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.observations'::regclass
                       AND attname = 'row_version' AND NOT attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                     WHERE tgrelid = 'public.observations'::regclass
                       AND tgname = 'zzx_observations_row_version'
                       AND tgenabled = 'A')
     OR NOT pg_catalog.has_function_privilege('authenticated',
          'public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'D5 requires D1 (20261214120000, 20261214130000) installed and granted';
  END IF;
  IF to_regprocedure('public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)') IS NULL
     OR to_regprocedure('public.set_observation_selected_taxon_v2(bigint, bigint)') IS NULL
     OR to_regprocedure('public.set_observation_location(bigint, double precision, double precision, real, real, text, text)') IS NULL
  THEN
    RAISE EXCEPTION 'D5: an old observation writer signature is missing; review the inventory before applying';
  END IF;
END
$$;

-- Drain in-flight writers first. A PATCH admitted under the old grant (its
-- privilege check is done) may be waiting on a row lock; revoking would not
-- stop it, and it could overwrite a save made after D5 reports success.
-- SHARE ROW EXCLUSIVE waits for every open transaction that holds ROW
-- EXCLUSIVE on the table (all writers), and makes new writers queue behind
-- this transaction; they are planned and checked after COMMIT, under the new
-- grants. Reads are not blocked. A writer that holds its transaction open
-- longer than the timeout aborts the migration with 55P03 (nothing changes;
-- retry).
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.observations IN SHARE ROW EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- 1. Table UPDATE: the cover pair only.
-- ---------------------------------------------------------------------------

REVOKE UPDATE ON TABLE public.observations FROM PUBLIC, anon, authenticated;
GRANT UPDATE (image_key, thumb_key) ON TABLE public.observations TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. The old observation writers.
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.set_observation_identification_v2(
  bigint, bigint, text, text, text, text, text, boolean, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_observation_selected_taxon_v2(bigint, bigint)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_observation_location(
  bigint, double precision, double precision, real, real, text, text)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Released desktops that predate D3: the clear upgrade stop.
-- ---------------------------------------------------------------------------

INSERT INTO private.sync_client_write_block (client_version, reason)
VALUES
  ('0.9.26', 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('0.9.27', 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('0.9.28', 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('0.9.29', 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('0.9.30', 'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('1.0.0',  'D5 (20261217120000): predates save_observation; observation UPDATE is revoked'),
  ('1.0.1',  'D5 (20261217120000): predates save_observation; observation UPDATE is revoked')
ON CONFLICT (client_version) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 4. Effective privileges.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_bad text[] := ARRAY[]::text[];
  r record;
  v_fn text;
BEGIN
  FOR r IN
    SELECT a.attname::text AS col
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.observations'::regclass
       AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    IF pg_catalog.has_column_privilege('anon', 'public.observations', r.col, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      v_bad := v_bad || ('anon holds a privilege on column ' || r.col);
    END IF;
    IF pg_catalog.has_column_privilege('authenticated', 'public.observations', r.col, 'UPDATE')
         <> (r.col IN ('image_key', 'thumb_key')) THEN
      v_bad := v_bad || ('authenticated UPDATE on column ' || r.col || ' is not as intended');
    END IF;
  END LOOP;

  IF pg_catalog.has_table_privilege('anon', 'public.observations',
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
    v_bad := v_bad || 'anon holds a table privilege on public.observations'::text;
  END IF;
  IF pg_catalog.has_table_privilege('authenticated', 'public.observations', 'UPDATE')
     OR pg_catalog.has_table_privilege('authenticated', 'public.observations', 'TRUNCATE, REFERENCES, TRIGGER') THEN
    v_bad := v_bad || 'authenticated holds table UPDATE, TRUNCATE, REFERENCES or TRIGGER'::text;
  END IF;
  IF NOT (pg_catalog.has_table_privilege('authenticated', 'public.observations', 'SELECT')
          AND pg_catalog.has_table_privilege('authenticated', 'public.observations', 'INSERT')
          AND pg_catalog.has_table_privilege('authenticated', 'public.observations', 'DELETE')) THEN
    v_bad := v_bad || 'authenticated lost SELECT, INSERT or DELETE'::text;
  END IF;
  IF NOT pg_catalog.has_table_privilege('service_role', 'public.observations', 'UPDATE') THEN
    v_bad := v_bad || 'service_role lost table UPDATE'::text;
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)',
    'public.set_observation_selected_taxon_v2(bigint, bigint)',
    'public.set_observation_location(bigint, double precision, double precision, real, real, text, text)']
  LOOP
    IF pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      v_bad := v_bad || ('a client role can still execute ' || v_fn);
    END IF;
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY[
    'public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)',
    'public.settle_save_attempt(bigint, uuid)',
    'public.get_active_taxonomy_release()']
  LOOP
    IF NOT pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE') THEN
      v_bad := v_bad || ('unexpected EXECUTE on ' || v_fn);
    END IF;
  END LOOP;

  IF cardinality(v_bad) > 0 THEN
    RAISE EXCEPTION 'D5 effective-privilege check failed: %', array_to_string(v_bad, '; ');
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
