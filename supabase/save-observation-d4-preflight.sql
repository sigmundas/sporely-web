-- Read-only production preflight for
-- supabase/migrations/20261214120000_save_observation_rpc.sql (sync-integrity
-- D1; production rollout D4). Run it BEFORE the migration:
--
--   psql "$PROD_URL" -v ON_ERROR_STOP=1 -f supabase/save-observation-d4-preflight.sql
--
-- The migration refuses to install unless what runs under its definer on the
-- tables a save writes is exactly the reviewed set. This query computes the
-- same lines as private.save_observation_trigger_fingerprint_lines() for the
-- state BEFORE the migration (the two private receipt tables do not exist
-- yet), so a mismatch is found before deployment, not during it (one row; its
-- last column holds the lines):
--   * each trigger's complete definition and firing mode;
--   * its function's body (md5), language, owner, SECURITY DEFINER flag and
--     settings;
--   * each table's owner, RLS flags and TRIGGER grantees.
--
-- Expected: matches_reviewed_pre_d1 = t, latest_migration = 20261209120000,
-- read_only = on, and effective_trigger_holders = "anon on
-- public.spore_measurement_mosaics, authenticated on
-- public.spore_measurement_mosaics" (the grants D1 revokes; the migration
-- refuses to install if any API role still holds TRIGGER after its revoke,
-- directly, through PUBLIC or by membership).
-- The reviewed value is the state the migrations up to 20261209120000
-- produce; supabase/tests/save_observation_preflight_test.sh checks it on a
-- local stack reset to that version. If it does not match, compare the lines
-- with the same query on that local stack; do not change the
-- migration's own expected value.
--
-- It also shows the supautils version and hint_roles: supautils 3.2.0 and
-- 3.2.1 crash a backend when an API role is refused EXECUTE with
-- hint_roles set (fixed in 3.2.2; see docs/plans/active/2026-12-15-d1-follow-ups.md).
-- save_observation is refused to anon and service_role, so a hosted project
-- with the bug must be fixed before D4.

BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = '';
SET LOCAL quote_all_identifiers = off;

WITH rel(oid) AS (
    SELECT c FROM (VALUES (pg_catalog.to_regclass('public.observations')),
                          (pg_catalog.to_regclass('public.observation_images')),
                          (pg_catalog.to_regclass('public.spore_measurement_mosaics')),
                          (pg_catalog.to_regclass('private.observation_save_receipts')),
                          (pg_catalog.to_regclass('private.observation_save_budget'))) v(c)
     WHERE c IS NOT NULL
), preflight_lines(line) AS (
  SELECT t.tgrelid::pg_catalog.regclass::pg_catalog.text || ' trigger ' || pg_catalog.pg_get_triggerdef(t.oid)
           || ' enabled=' || t.tgenabled::pg_catalog.text
           || ' function=' || p.oid::pg_catalog.regprocedure::pg_catalog.text
           || ' owner=' || p.proowner::pg_catalog.regrole::pg_catalog.text
           || ' language=' || l.lanname::pg_catalog.text
           || ' security_definer=' || p.prosecdef::pg_catalog.text
           || ' config=' || COALESCE(pg_catalog.array_to_string(p.proconfig, ','), '')
           || ' body_md5=' || pg_catalog.md5(p.prosrc) AS line
    FROM pg_catalog.pg_trigger t
    JOIN rel ON rel.oid = t.tgrelid
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
   WHERE NOT t.tgisinternal
  UNION ALL
  SELECT c.oid::pg_catalog.regclass::pg_catalog.text || ' table'
           || ' owner=' || c.relowner::pg_catalog.regrole::pg_catalog.text
           || ' rls=' || c.relrowsecurity::pg_catalog.text
           || ' force_rls=' || c.relforcerowsecurity::pg_catalog.text
           || ' trigger_grantees=' || COALESCE((
                SELECT pg_catalog.string_agg(g.name, ',' ORDER BY g.name COLLATE "C")
                  FROM (SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                                             ELSE a.grantee::pg_catalog.regrole::pg_catalog.text END AS name
                          FROM pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
                         WHERE a.privilege_type = 'TRIGGER') g), '')
    FROM pg_catalog.pg_class c
    JOIN rel ON rel.oid = c.oid
)
SELECT pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")) = '584dfe6ae127e7a5206e4c81e300ded3'
         AS matches_reviewed_pre_d1,
       pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")) AS fingerprint,
       (SELECT pg_catalog.max(m.version) FROM supabase_migrations.schema_migrations m) AS latest_migration,
       pg_catalog.current_setting('supautils.version', true) AS supautils_version,
       pg_catalog.current_setting('supautils.hint_roles', true) AS supautils_hint_roles,
       pg_catalog.current_setting('server_version') AS server_version,
       pg_catalog.current_setting('transaction_read_only') AS read_only,
       (SELECT pg_catalog.string_agg(r.rolname || ' on ' || t.tab, ', ' ORDER BY r.rolname, t.tab)
          FROM (VALUES ('anon'), ('authenticated')) AS r(rolname),
               (VALUES ('public.observations'), ('public.observation_images'),
                       ('public.spore_measurement_mosaics')) AS t(tab)
         WHERE pg_catalog.has_table_privilege(r.rolname, t.tab, 'TRIGGER')) AS effective_trigger_holders,
       pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C") AS lines
  FROM preflight_lines x;

ROLLBACK;
