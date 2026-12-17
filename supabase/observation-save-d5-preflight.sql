-- Read-only preflight and verification for
-- supabase/migrations/20261217120000_enforce_observation_save_rpc.sql
-- (sync-integrity D5). Runbook: docs/plans/active/2026-12-17-d5-enforcement.md.
--
--   psql "$PROD_URL" -v ON_ERROR_STOP=1 -F '|' -f supabase/observation-save-d5-preflight.sql
--
-- Run it BEFORE D5 (capture) and AFTER D5 (verify), and after a rollback. It
-- runs in a READ ONLY transaction and calls no mutating function. It prints:
--
-- 1. One row: matches_pre_d5 | matches_post_d5 | fingerprint |
--    latest_migration | d1_installed | purge_job_active | read_only |
--    write_stop_missing | lines
--    `lines` are the EFFECTIVE privileges (has_*_privilege, so grants through
--    PUBLIC and role membership count) of PUBLIC, anon, authenticated and
--    service_role on public.observations (table, and column UPDATE outside a
--    table-level UPDATE), on the three old observation writers and the three
--    D1 RPCs, plus every column ACL item of the table (an explicit column
--    grant hidden under a table-level grant changes the fingerprint).
--    `write_stop_missing` lists D5's seven desktop versions that the write
--    stop does not list (with any reason); matches_post_d5 requires it empty.
--    The two expected fingerprints
--    are the states the migrations produce locally:
--      matches_pre_d5  = t  at 20261214130000 (D4 applied, D5 not), and after
--                           supabase/rollbacks/20261217120000_rollback.sql;
--      matches_post_d5 = t  after 20261217120000.
--    supabase/tests/observation_save_enforcement_rollback_test.sh checks both
--    on a local stack. If production matches neither, STOP: compare `lines`
--    with the same query on a local stack at that version.
-- 2. The raw ACLs (every grantee, also roles other than the four above):
--    the table, every column ACL with items, and the six functions. Keep this
--    output with the D5 change record: it is the exact pre-D5 state the
--    rollback must restore.
-- 3. Old-client population (counts only, no user ids): users per client and
--    app version seen in the last 30 days (client_activity_daily), and the
--    save_observation receipts of the last 7 days (D4 clients saving).
-- 4. The desktop write-stop rows (private.sync_client_write_block).

BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = '';

WITH roles(r) AS (
  VALUES ('public'), ('anon'), ('authenticated'), ('service_role')
), fns(f) AS (
  VALUES ('public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)'),
         ('public.set_observation_selected_taxon_v2(bigint, bigint)'),
         ('public.set_observation_location(bigint, double precision, double precision, real, real, text, text)'),
         ('public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)'),
         ('public.settle_save_attempt(bigint, uuid)'),
         ('public.get_active_taxonomy_release()')
), privs(p) AS (
  VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')
), cols(c) AS (
  SELECT a.attname::pg_catalog.text FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.observations'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
), lines(line) AS (
  SELECT 'table public.observations ' || roles.r || ': ' || COALESCE((
           SELECT pg_catalog.string_agg(privs.p, ',' ORDER BY privs.p)
             FROM privs WHERE pg_catalog.has_table_privilege(roles.r, 'public.observations', privs.p)), '-')
    FROM roles
  UNION ALL
  SELECT 'column UPDATE public.observations ' || roles.r || ': ' || COALESCE((
           SELECT pg_catalog.string_agg(cols.c, ',' ORDER BY cols.c COLLATE "C")
             FROM cols WHERE pg_catalog.has_column_privilege(roles.r, 'public.observations', cols.c, 'UPDATE')), '-')
    FROM roles
   WHERE NOT pg_catalog.has_table_privilege(roles.r, 'public.observations', 'UPDATE')
  UNION ALL
  SELECT 'function ' || fns.f || ' ' || roles.r || ': '
           || CASE WHEN pg_catalog.to_regprocedure(fns.f) IS NULL THEN 'missing'
                   WHEN pg_catalog.has_function_privilege(roles.r, fns.f, 'EXECUTE') THEN 'EXECUTE'
                   ELSE '-' END
    FROM fns, roles
  UNION ALL
  -- Explicit column grants are invisible to has_column_privilege while a
  -- table-level grant exists: list every column ACL item.
  SELECT 'column ACL items public.observations: ' || COALESCE((
           SELECT pg_catalog.string_agg(a.attname || '=' || pg_catalog.array_to_string(a.attacl, ' '), ','
                                        ORDER BY a.attname COLLATE "C")
             FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = 'public.observations'::pg_catalog.regclass AND a.attnum > 0
              AND NOT a.attisdropped AND pg_catalog.cardinality(a.attacl) > 0), '-')
), d5_versions(v) AS (
  VALUES ('0.9.26'), ('0.9.27'), ('0.9.28'), ('0.9.29'), ('0.9.30'), ('1.0.0'), ('1.0.1')
), write_stop AS (
  -- D5's versions not listed at all (whatever the reason of a listed one).
  SELECT COALESCE(pg_catalog.string_agg(v.v, ',' ORDER BY v.v COLLATE "C"), '') AS missing
    FROM d5_versions v
   WHERE NOT EXISTS (SELECT 1 FROM private.sync_client_write_block b WHERE b.client_version = v.v)
)
SELECT pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")) = 'ec2bdb56f0ac819a0e848c6b2f2cb477' AS matches_pre_d5,
       pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")) = '8a3f6f08868cd58f5fd74b3ec8ad74bc'
         AND (SELECT w.missing FROM write_stop w) = '' AS matches_post_d5,
       pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")) AS fingerprint,
       (SELECT pg_catalog.max(m.version) FROM supabase_migrations.schema_migrations m) AS latest_migration,
       (SELECT pg_catalog.count(*) = 2 FROM supabase_migrations.schema_migrations m
         WHERE m.version IN ('20261214120000', '20261214130000'))
         AND pg_catalog.to_regprocedure('public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)') IS NOT NULL
         AS d1_installed,
       (SELECT pg_catalog.bool_and(j.active) FROM cron.job j
         WHERE j.jobname = 'observation-save-receipt-image-purge') AS purge_job_active,
       pg_catalog.current_setting('transaction_read_only') AS read_only,
       (SELECT w.missing FROM write_stop w) AS write_stop_missing,
       pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C") AS lines
  FROM lines x;

-- 2. Raw ACLs (exact; every grantee).
SELECT 'acl table public.observations' AS object,
       COALESCE(pg_catalog.array_to_string(c.relacl, ','), '<default>') AS acl
  FROM pg_catalog.pg_class c WHERE c.oid = 'public.observations'::pg_catalog.regclass
UNION ALL
SELECT 'acl column public.observations.' || a.attname, pg_catalog.array_to_string(a.attacl, ',')
  FROM pg_catalog.pg_attribute a
 WHERE a.attrelid = 'public.observations'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
   AND pg_catalog.cardinality(a.attacl) > 0
UNION ALL
SELECT 'acl function ' || p.oid::pg_catalog.regprocedure::pg_catalog.text
         || ' security_definer=' || p.prosecdef::pg_catalog.text,
       COALESCE(pg_catalog.array_to_string(p.proacl, ','), '<default>')
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('set_observation_identification_v2', 'set_observation_selected_taxon_v2',
                     'set_observation_location', 'save_observation', 'settle_save_attempt',
                     'get_active_taxonomy_release')
ORDER BY 1;

-- 3. Old-client population: users per client and version, last 30 days.
SELECT 'activity' AS kind, d.client, d.app_version,
       pg_catalog.count(DISTINCT d.user_id) AS users,
       pg_catalog.max(d.last_seen_at) AS last_seen_at
  FROM public.client_activity_daily d
 WHERE d.activity_date >= (pg_catalog.now() AT TIME ZONE 'utc')::date - 30
 GROUP BY d.client, d.app_version
 ORDER BY d.client, pg_catalog.max(d.last_seen_at) DESC;

SELECT 'save receipts, last 7 days' AS kind,
       pg_catalog.count(*) AS receipts,
       pg_catalog.count(DISTINCT r.user_id) AS users,
       pg_catalog.max(r.created_at) AS latest
  FROM private.observation_save_receipts r
 WHERE r.created_at > pg_catalog.now() - interval '7 days';

-- 4. The desktop write stop.
SELECT 'write stop' AS kind, b.client_version, b.reason, b.created_at
  FROM private.sync_client_write_block b
 ORDER BY b.client_version;

ROLLBACK;
