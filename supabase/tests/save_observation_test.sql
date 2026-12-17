-- pgTAP coverage for 20261214120000_save_observation_rpc.sql (sync-integrity
-- milestone D1). Contract: sporely-py
-- docs/plans/active/2026-12-14-d0-save-observation-contract.md, revision 4.1.
--
-- Covers the pgTAP obligations of D0 §2 to §6 and §10:
--   §2  the version column and trigger: ordering per event, ENABLE ALWAYS, a
--       supplied version overwritten, content and non-content updates, a
--       replica-mode bump, column coverage;
--   §3  ACLs and effective privileges, uniform not_owner, input checks before
--       any row is read, replay and fingerprint mismatch, conflict, no_change,
--       the 429 statement order with nothing recorded, sporely_save_suppressed,
--       writer-check precedence and equivalence with the triggers, the quota
--       hint, settle_save_attempt;
--   §4  identity actions, refusal, fallback, enrichment_refused, the
--       assessment requirement, species_guess;
--   §5  every location operation and its rejections;
--   §6  receipts, the budget, byte bounds, lifetime, purge and erasure.
-- Two-session races are in save_observation_concurrency_test.sh.
--
-- Runs inside one transaction and rolls back; now() is constant throughout.

BEGIN;


-- D5 (20261217120000_enforce_observation_save_rpc.sql) revokes table UPDATE
-- on public.observations (except the cover pair) and EXECUTE on the old
-- observation writers from client roles. The legacy paths this file pins stay
-- installed, their guards still run for service_role and definer writes, and
-- a D5 rollback restores them, so the file restores the pre-D5 grants inside
-- its own rolled-back transaction. The enforced state is covered by
-- observation_save_enforcement_test.sql.
GRANT UPDATE ON TABLE public.observations TO authenticated;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT no_plan();

-- ---------------------------------------------------------------------------
-- Fixtures. Fake people, example.test addresses, rounded coordinates.
-- ---------------------------------------------------------------------------

INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000d1a01', 'authenticated', 'authenticated', 'd1-owner@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a02', 'authenticated', 'authenticated', 'd1-other@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a03', 'authenticated', 'authenticated', 'd1-banned@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a04', 'authenticated', 'authenticated', 'd1-deleting@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a05', 'authenticated', 'authenticated', 'd1-quota@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a06', 'authenticated', 'authenticated', 'd1-rate@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1a07', 'authenticated', 'authenticated', 'd1-erase@example.test', '{}', now(), now());

INSERT INTO public.profiles (id, username, display_name, is_banned) VALUES
  ('00000000-0000-4000-8000-0000000d1a01', 'd1_owner', 'D1 Owner', false),
  ('00000000-0000-4000-8000-0000000d1a02', 'd1_other', 'D1 Other', false),
  ('00000000-0000-4000-8000-0000000d1a03', 'd1_banned', 'D1 Banned', false),
  ('00000000-0000-4000-8000-0000000d1a04', 'd1_deleting', 'D1 Deleting', false),
  ('00000000-0000-4000-8000-0000000d1a05', 'd1_quota', 'D1 Quota', false),
  ('00000000-0000-4000-8000-0000000d1a06', 'd1_rate', 'D1 Rate', false),
  ('00000000-0000-4000-8000-0000000d1a07', 'd1_erase', 'D1 Erase', false);

-- A taxonomy release with two concepts, and a third concept outside it.
INSERT INTO public.taxonomy_v2_releases (
  release_id, taxonomy_schema_version, export_schema_version, manifest_schema_version,
  exporter_version, scope_predicate_id, source_gz_sha256, source_sqlite_sha256,
  whole_export_sha256, manifest_sha256, generated_at, status, row_counts,
  authoritative_namespace_counts, legacy_source_counts, dangling_parent_count,
  dangling_parent_report, source_manifest
) VALUES (
  'tax-2099.12.14-01', 2, 1, 1, 'test', 'test',
  repeat('a', 64), repeat('b', 64), repeat('c', 64), repeat('d', 64),
  now(), 'active', '{}', '{}', '{}', 0, '{}', '{}');
INSERT INTO public.taxonomy_v2_concepts (sporely_taxon_id, first_seen_release_id) VALUES
  (991401, 'tax-2099.12.14-01'), (991402, 'tax-2099.12.14-01'), (991409, 'tax-2099.12.14-01');
INSERT INTO public.taxonomy_v2_taxa (
  release_id, sporely_taxon_id, genus, specific_epithet, canonical_scientific_name,
  taxon_rank, canonical_source_system, canonical_external_id
) VALUES
  ('tax-2099.12.14-01', 991401, 'Amanita', 'muscaria', 'Amanita muscaria', 'species', 'test', 'a-1'),
  ('tax-2099.12.14-01', 991402, 'Boletus', 'edulis', 'Boletus edulis', 'species', 'test', 'b-1');
-- 991409 is a concept with no taxon in the active release.

INSERT INTO public.public_regions (id, country_code, label) VALUES
  ('d1-no-r1', 'NO', 'Region one'), ('d1-se-r1', 'SE', 'Region two');

INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99140001, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- core flow
  (99140002, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- identity
  (99140003, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- location
  (99140004, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- version trigger
  (99140005, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- limits
  (99140006, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- settle
  (99140007, '00000000-0000-4000-8000-0000000d1a01', '2026-12-01', 'public', false, 'n0'),  -- deleted later
  (99140021, '00000000-0000-4000-8000-0000000d1a02', '2026-12-01', 'public', false, 'n0'),  -- other user
  (99140031, '00000000-0000-4000-8000-0000000d1a03', '2026-12-01', 'public', false, 'n0'),  -- banned
  (99140041, '00000000-0000-4000-8000-0000000d1a04', '2026-12-01', 'public', false, 'n0'),  -- deleting
  (99140061, '00000000-0000-4000-8000-0000000d1a06', '2026-12-01', 'public', false, 'n0'),  -- rate
  (99140071, '00000000-0000-4000-8000-0000000d1a07', '2026-12-01', 'public', false, 'n0');  -- erasure

-- Twenty privacy-slot observations for the quota user, and one more public.
INSERT INTO public.observations (id, user_id, date, visibility, is_draft) OVERRIDING SYSTEM VALUE
SELECT 99140100 + g, '00000000-0000-4000-8000-0000000d1a05', '2026-12-01', 'private', false
  FROM generate_series(1, 20) g;
INSERT INTO public.observations (id, user_id, date, visibility, is_draft) OVERRIDING SYSTEM VALUE VALUES
  (99140151, '00000000-0000-4000-8000-0000000d1a05', '2026-12-01', 'public', false);

UPDATE public.profiles SET is_banned = true WHERE id = '00000000-0000-4000-8000-0000000d1a03';
INSERT INTO private.reference_account_deletions (user_id) VALUES ('00000000-0000-4000-8000-0000000d1a04');
INSERT INTO private.sync_client_write_block (client_version, reason) VALUES ('9.9.9-blocked', 'test');

-- ---------------------------------------------------------------------------
-- Helpers. Each call runs as `authenticated` with the given JWT subject and
-- request headers, as PostgREST would, and returns the answer or the error.
-- ---------------------------------------------------------------------------

CREATE FUNCTION pg_temp.request(p_user uuid, p_headers jsonb, p_role text DEFAULT 'authenticated')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
    CASE WHEN p_user IS NULL THEN json_build_object('role', p_role)::text
         ELSE json_build_object('sub', p_user, 'role', p_role)::text END, true);
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.headers', COALESCE(p_headers::text, ''), true);
  PERFORM set_config('response.status', '', true);
  PERFORM set_config('response.headers', '', true);
END $$;

CREATE FUNCTION pg_temp.save(
  p_user uuid, p_id bigint, p_version bigint, p_mutation uuid, p_changes jsonb,
  p_identity jsonb DEFAULT NULL, p_location jsonb DEFAULT NULL,
  p_headers jsonb DEFAULT '{"user-agent": "Mozilla/5.0 test"}', p_role text DEFAULT 'authenticated')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb; st text; h text; m text;
BEGIN
  PERFORM pg_temp.request(p_user, p_headers, p_role);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  r := public.save_observation(p_id, p_version, p_mutation, p_changes, p_identity, p_location);
  RESET ROLE;
  RETURN r;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT, m = MESSAGE_TEXT;
  RETURN jsonb_build_object('error', st, 'hint', NULLIF(h, ''), 'message', m);
END $$;

CREATE FUNCTION pg_temp.settle(p_user uuid, p_id bigint, p_mutation uuid)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb; st text; h text; m text;
BEGIN
  PERFORM pg_temp.request(p_user, '{"user-agent": "Mozilla/5.0 test"}');
  SET LOCAL ROLE authenticated;
  r := public.settle_save_attempt(p_id, p_mutation);
  RESET ROLE;
  RETURN r;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT, m = MESSAGE_TEXT;
  RETURN jsonb_build_object('error', st, 'hint', NULLIF(h, ''), 'message', m);
END $$;

-- A direct UPDATE as the user, as PostgREST would run it: 'OK:<rows>' or
-- '<sqlstate>:<hint>'.
CREATE FUNCTION pg_temp.dml(p_user uuid, p_headers jsonb, p_sql text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE n bigint; st text; h text;
BEGIN
  PERFORM pg_temp.request(p_user, p_headers);
  SET LOCAL ROLE authenticated;
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RESET ROLE;
  RETURN 'OK:' || n;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT;
  RETURN st || ':' || COALESCE(h, '');
END $$;

-- The writer-check predicates under the same request settings.
CREATE FUNCTION pg_temp.pred(p_user uuid, p_headers jsonb)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE st text; h text;
BEGIN
  PERFORM pg_temp.request(p_user, p_headers);
  PERFORM private.save_observation_writer_check(p_user);
  RETURN 'OK:1';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT;
  RETURN st || ':' || COALESCE(h, '');
END $$;

CREATE FUNCTION pg_temp.ver(p_id bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT row_version FROM public.observations WHERE id = p_id $$;
CREATE FUNCTION pg_temp.receipts(p_user uuid) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM private.observation_save_receipts WHERE user_id = p_user $$;
CREATE FUNCTION pg_temp.admitted(p_user uuid) RETURNS integer LANGUAGE sql AS $$
  SELECT COALESCE((SELECT admitted FROM private.observation_save_budget WHERE user_id = p_user), 0) $$;
CREATE FUNCTION pg_temp.m(p_n int) RETURNS uuid LANGUAGE sql AS $$
  SELECT ('00000000-0000-4000-9000-' || lpad(p_n::text, 12, '0'))::uuid $$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated, anon, service_role;

CREATE TEMP TABLE r (k text PRIMARY KEY, v jsonb);
GRANT ALL ON r TO authenticated, anon, service_role;

-- Owner shorthand.
CREATE FUNCTION pg_temp.a() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-0000000d1a01'::uuid $$;
GRANT EXECUTE ON FUNCTION pg_temp.a() TO authenticated, anon, service_role;

-- ===========================================================================
-- §2. The version column and trigger.
-- ===========================================================================

SELECT col_type_is('public', 'observations', 'row_version', 'bigint', 'row_version is bigint');
SELECT col_not_null('public', 'observations', 'row_version', 'row_version is NOT NULL');
SELECT col_default_is('public', 'observations', 'row_version', '1', 'row_version defaults to 1');

-- tgtype 23 = ROW | BEFORE | INSERT | UPDATE; tgenabled 'A' = ENABLE ALWAYS.
SELECT is((SELECT tgtype::int FROM pg_trigger WHERE tgrelid = 'public.observations'::regclass
            AND tgname = 'zzx_observations_row_version'), 23,
          'zzx_observations_row_version is BEFORE INSERT OR UPDATE FOR EACH ROW');
SELECT is((SELECT tgenabled::text FROM pg_trigger WHERE tgrelid = 'public.observations'::regclass
            AND tgname = 'zzx_observations_row_version'), 'A',
          'zzx_observations_row_version is ENABLE ALWAYS');

-- Per event: the only BEFORE ROW triggers that fire after it are the two
-- non-rewriting guards existing tests require to come last.
SELECT is(
  ARRAY(SELECT tgname::text FROM pg_trigger
         WHERE tgrelid = 'public.observations'::regclass AND NOT tgisinternal
           AND tgtype & 3 = 3 AND tgtype & 4 = 4
           AND (tgname COLLATE "C") > 'zzx_observations_row_version'
         ORDER BY tgname COLLATE "C"),
  ARRAY['zzy_media_key_retirement_guard', 'zzz_sync_identity_guard_obs'],
  'INSERT: only zzy_media_key_retirement_guard and zzz_sync_identity_guard_obs fire after the version trigger');
SELECT is(
  ARRAY(SELECT tgname::text FROM pg_trigger
         WHERE tgrelid = 'public.observations'::regclass AND NOT tgisinternal
           AND tgtype & 3 = 3 AND tgtype & 16 = 16
           AND (tgname COLLATE "C") > 'zzx_observations_row_version'
         ORDER BY tgname COLLATE "C"),
  ARRAY['zzy_media_key_retirement_guard', 'zzz_sync_identity_guard_obs'],
  'UPDATE: only zzy_media_key_retirement_guard and zzz_sync_identity_guard_obs fire after the version trigger');
SELECT ok(
  (SELECT bool_and((t COLLATE "C") < 'zzx_observations_row_version')
     FROM unnest(ARRAY['trg_observations_updated_at', 'trg_observation_media_version_bump_own',
                       'trg_location_provenance_invalidate', 'observation_taxon_shared_reference_rate_row_trg',
                       'w3a_guard_resolved_sporely_taxon_id_trg', 'trg_00_media_guard_server_owned_obs']) t)
  AND (SELECT count(*) = 6 FROM pg_trigger WHERE tgrelid = 'public.observations'::regclass
         AND tgname IN ('trg_observations_updated_at', 'trg_observation_media_version_bump_own',
                        'trg_location_provenance_invalidate', 'observation_taxon_shared_reference_rate_row_trg',
                        'w3a_guard_resolved_sporely_taxon_id_trg', 'trg_00_media_guard_server_owned_obs')),
  'every trigger that rewrites NEW sorts before the version trigger');

-- INSERT: a supplied version is overwritten with 1.
INSERT INTO public.observations (id, user_id, date, row_version) OVERRIDING SYSTEM VALUE
VALUES (99140008, pg_temp.a(), '2026-12-01', 99);
SELECT is(pg_temp.ver(99140008), 1::bigint, 'INSERT sets row_version 1, overwriting a supplied 99');

-- UPDATE: a content change bumps once; a supplied value is overwritten.
UPDATE public.observations SET notes = 'v-a' WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 2::bigint, 'a content change bumps row_version');
UPDATE public.observations SET notes = 'v-b', row_version = 500 WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 3::bigint, 'a supplied row_version with a content change is overwritten by OLD + 1');
UPDATE public.observations SET row_version = 500 WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 3::bigint, 'a supplied row_version without a content change is overwritten by OLD');
UPDATE public.observations SET notes = 'v-b' WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 3::bigint, 'writing the same value does not bump');
UPDATE public.observations SET private_comment = 'p', captured_at = now(), ai_state_json = '{"x": 1}',
       synced_at = now(), updated_at = now() - interval '1 day', desktop_id = 4242
 WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 3::bigint, 'changes to unversioned columns only do not bump');
UPDATE public.observations SET spore_statistics = '{"b": 1, "a": 2}' WHERE id = 99140004;
UPDATE public.observations SET spore_statistics = '{"a": 2, "b": 1}' WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), 4::bigint, 'JSON is compared by value: a reordered object does not bump');

-- Native comparison: SQL NULL and JSON null differ; floats compare as floats
-- even when they print alike.
UPDATE public.observations SET spore_statistics = NULL WHERE id = 99140004;
SELECT pg_temp.ver(99140004) AS before_null \gset
UPDATE public.observations SET spore_statistics = 'null'::jsonb WHERE id = 99140004;
SELECT is(pg_temp.ver(99140004), (:before_null + 1)::bigint, 'SQL NULL to JSON null bumps row_version');
UPDATE public.observations SET auto_threshold = 1 WHERE id = 99140004;
SELECT pg_temp.ver(99140004) AS before_float \gset
SET LOCAL extra_float_digits = 0;
UPDATE public.observations SET auto_threshold = 1.0000000000000002::double precision WHERE id = 99140004;
SET LOCAL extra_float_digits = 1;
SELECT is(pg_temp.ver(99140004), (:before_float + 1)::bigint, 'a float change that prints alike still bumps row_version');

-- Replica mode: only ENABLE ALWAYS triggers fire, and the version still moves.
SET LOCAL session_replication_role = replica;
UPDATE public.observations SET notes = 'v-replica' WHERE id = 99140004;
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.ver(99140004), (:before_float + 2)::bigint, 'a replica-mode UPDATE still bumps row_version');

-- Column coverage (§1): every physical column has exactly one disposition.
SELECT is(
  ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = 'public.observations'::regclass
         AND attnum > 0 AND NOT attisdropped ORDER BY 1),
  ARRAY(SELECT column_name FROM private.observation_column_dispositions() ORDER BY 1),
  'every physical column of public.observations has a disposition, and no other column does');
SELECT is((SELECT count(*) FROM private.observation_column_dispositions()),
          (SELECT count(DISTINCT column_name) FROM private.observation_column_dispositions()),
          'no column has two dispositions');
SELECT is(
  ARRAY(SELECT DISTINCT disposition FROM private.observation_column_dispositions() ORDER BY 1),
  ARRAY['derived', 'geography', 'identity', 'outside', 'point', 'scalar', 'server'],
  'dispositions come from the fixed set');
-- The trigger's literal unversioned list (the columns it copies from OLD)
-- equals the server/outside rows.
SELECT is(
  ARRAY(SELECT m[1] FROM regexp_matches(
          (SELECT prosrc FROM pg_proc WHERE oid = 'private.observations_row_version()'::regprocedure),
          'v\.([a-z_0-9]+) := OLD\.', 'g') m ORDER BY 1),
  ARRAY(SELECT column_name FROM private.observation_column_dispositions()
         WHERE disposition IN ('server', 'outside') ORDER BY 1),
  'the version trigger skips exactly the server-owned and outside columns');
SELECT is(
  ARRAY(SELECT column_name FROM private.observation_column_dispositions() WHERE unit = 'identity' ORDER BY 1),
  ARRAY['common_name', 'genus', 'selected_sporely_taxon_id', 'species', 'species_guess',
        'taxon_identity_external_id', 'taxon_identity_namespace', 'taxon_identity_raw_external_id',
        'taxon_identity_source_system', 'taxon_identity_state'],
  'the identity unit is the nine identity columns and the derived species_guess');

-- ===========================================================================
-- §3. Privileges.
-- ===========================================================================

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE'), f || ': authenticated may execute')
  FROM unnest(ARRAY['public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)',
                    'public.settle_save_attempt(bigint,uuid)',
                    'public.get_active_taxonomy_release()']) f;
SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), f || ': ' || r || ' may not execute')
  FROM unnest(ARRAY['public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)',
                    'public.settle_save_attempt(bigint,uuid)',
                    'public.get_active_taxonomy_release()']) f,
       unnest(ARRAY['anon', 'service_role']) r;
SELECT ok(NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                       WHERE p.oid = f::regprocedure AND a.grantee = 0),
          f || ': PUBLIC has no grant')
  FROM unnest(ARRAY['public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)',
                    'public.settle_save_attempt(bigint,uuid)',
                    'public.get_active_taxonomy_release()']) f;
SELECT ok((SELECT prosecdef AND proowner = 'postgres'::regrole AND proconfig = c
             FROM pg_proc WHERE oid = f::regprocedure),
          f || ': SECURITY DEFINER, owned by postgres, ' || c::text)
  FROM (VALUES
    ('public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)', ARRAY['search_path=""', 'extra_float_digits=1']),
    ('public.settle_save_attempt(bigint,uuid)', ARRAY['search_path=""', 'extra_float_digits=1']),
    ('public.get_active_taxonomy_release()', ARRAY['search_path=""'])) AS x(f, c);

-- Every function this migration adds in private: no API role may run it.
SELECT is(
  ARRAY(SELECT p.oid::regprocedure::text FROM pg_proc p
         WHERE p.pronamespace = 'private'::regnamespace
           AND (p.proname LIKE 'save_observation%' OR p.proname LIKE 'save_writer%'
                OR p.proname IN ('observation_column_dispositions', 'observations_row_version',
                                 'purge_observation_save_receipt_images'))
           AND (has_function_privilege('anon', p.oid, 'EXECUTE')
                OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
                OR has_function_privilege('service_role', p.oid, 'EXECUTE'))),
  ARRAY[]::text[],
  'no private function of D1 is executable by anon, authenticated or service_role');
SELECT is((SELECT count(*)::int FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND (p.proname LIKE 'save_observation%' OR p.proname LIKE 'save_writer%'
                   OR p.proname IN ('observation_column_dispositions', 'observations_row_version',
                                    'purge_observation_save_receipt_images'))),
          28, 'the private D1 functions checked above are all there (28)');

-- The two private tables: RLS on, no policy, no privilege for any API role.
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = t::regclass), t || ' has RLS enabled')
  FROM unnest(ARRAY['private.observation_save_receipts', 'private.observation_save_budget']) t;
SELECT is((SELECT count(*)::int FROM pg_policy WHERE polrelid = t::regclass), 0, t || ' has no policies')
  FROM unnest(ARRAY['private.observation_save_receipts', 'private.observation_save_budget']) t;
SELECT ok(NOT has_table_privilege(r, t, p), t || ': ' || r || ' has no ' || p)
  FROM unnest(ARRAY['private.observation_save_receipts', 'private.observation_save_budget']) t,
       unnest(ARRAY['anon', 'authenticated', 'service_role']) r,
       unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p;

-- No API role may attach a trigger to a table a save writes, directly or
-- through a cascade (a caller-defined trigger there would run as the definer).
SELECT ok(NOT has_table_privilege(r, t, 'TRIGGER'), t || ': ' || r || ' has no TRIGGER')
  FROM unnest(ARRAY['public.observations', 'public.observation_images', 'public.spore_measurement_mosaics']) t,
       unnest(ARRAY['anon', 'authenticated']) r;

-- What runs under the definer on the tables a save writes is the reviewed
-- set: trigger definitions, firing modes, trigger function bodies, owners,
-- SECURITY DEFINER flags and settings, and the tables' owners, RLS flags and
-- TRIGGER grantees (the migration refuses to install otherwise). A later
-- change to any of them updates this value, never the migration's.
SELECT is(private.save_observation_trigger_fingerprint(), '8119b721c6e4f65fa65b91e9f79be40a',
          'the triggers on the tables a save writes are exactly the reviewed set');
-- The same extra trigger with and without a WHEN predicate: only the
-- predicate differs, and the fingerprint sees it. Its firing mode counts too.
CREATE FUNCTION pg_temp.always_true(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE TRIGGER a_test_predicate BEFORE UPDATE ON public.spore_measurement_mosaics
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
SELECT private.save_observation_trigger_fingerprint() AS fp_plain \gset
DROP TRIGGER a_test_predicate ON public.spore_measurement_mosaics;
CREATE TRIGGER a_test_predicate BEFORE UPDATE ON public.spore_measurement_mosaics
  FOR EACH ROW WHEN (pg_temp.always_true(NEW.id)) EXECUTE FUNCTION public.set_updated_at();
SELECT isnt(private.save_observation_trigger_fingerprint(), :'fp_plain',
            'adding only a WHEN predicate to a trigger changes the fingerprint');
DROP TRIGGER a_test_predicate ON public.spore_measurement_mosaics;
ALTER TABLE public.observations DISABLE TRIGGER trg_observation_media_version_cascade;
SELECT isnt(private.save_observation_trigger_fingerprint(), '8119b721c6e4f65fa65b91e9f79be40a',
            'disabling a trigger changes the fingerprint');
ALTER TABLE public.observations ENABLE TRIGGER trg_observation_media_version_cascade;
-- The trigger functions' bodies and security properties count, and so does
-- the tables' security. Each change is undone before the next.
CREATE TEMP TABLE fp_change (k text PRIMARY KEY, fp text);
DO $$
DECLARE
  v_fn regprocedure;
  v_def text;
  v_secdef boolean;
BEGIN
  SELECT p.oid::regprocedure, pg_get_functiondef(p.oid), p.prosecdef INTO v_fn, v_def, v_secdef
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = 'public.observations'::regclass AND t.tgname = 'trg_observation_media_version_cascade';
  EXECUTE regexp_replace(v_def, '\$function\$\s*$', E'-- a reviewed body changed\n$function$');
  INSERT INTO fp_change VALUES ('body', private.save_observation_trigger_fingerprint());
  EXECUTE v_def;
  EXECUTE format('ALTER FUNCTION %s %s', v_fn, CASE WHEN v_secdef THEN 'SECURITY INVOKER' ELSE 'SECURITY DEFINER' END);
  INSERT INTO fp_change VALUES ('security_definer', private.save_observation_trigger_fingerprint());
  EXECUTE v_def;
  EXECUTE format('ALTER FUNCTION %s SET search_path = public', v_fn);
  INSERT INTO fp_change VALUES ('search_path', private.save_observation_trigger_fingerprint());
  EXECUTE v_def;
  GRANT TRIGGER ON public.observations TO authenticated;
  INSERT INTO fp_change VALUES ('trigger_grant', private.save_observation_trigger_fingerprint());
  REVOKE TRIGGER ON public.observations FROM authenticated;
  ALTER TABLE private.observation_save_budget DISABLE ROW LEVEL SECURITY;
  INSERT INTO fp_change VALUES ('rls', private.save_observation_trigger_fingerprint());
  ALTER TABLE private.observation_save_budget ENABLE ROW LEVEL SECURITY;
  INSERT INTO fp_change VALUES ('restored', private.save_observation_trigger_fingerprint());
END $$;
SELECT isnt((SELECT fp FROM fp_change WHERE k = c), '8119b721c6e4f65fa65b91e9f79be40a',
            'the fingerprint sees a change of: ' || c)
  FROM unnest(ARRAY['body', 'security_definer', 'search_path', 'trigger_grant', 'rls']) c;
SELECT is((SELECT fp FROM fp_change WHERE k = 'restored'), '8119b721c6e4f65fa65b91e9f79be40a',
          'and is the reviewed value again once each change is undone');

-- Calls the ACL refuses before the function runs.
SELECT is(pg_temp.save(NULL, 99140001, 1, pg_temp.m(1), '{}', p_role => 'anon') ->> 'error', '42501',
          'an anonymous call is refused by the ACL');
SELECT is(pg_temp.save(NULL, 99140001, 1, pg_temp.m(1), '{}', p_role => 'service_role') ->> 'error', '42501',
          'service_role cannot call save_observation');

-- ===========================================================================
-- §3. Ownership, input checks, the core answers.
-- ===========================================================================

INSERT INTO r VALUES ('no_sub', pg_temp.save(NULL, 99140001, 1, pg_temp.m(2), '{"notes": "x"}'));
INSERT INTO r VALUES ('other', pg_temp.save(pg_temp.a(), 99140021, 1, pg_temp.m(3), '{"notes": "x"}'));
INSERT INTO r VALUES ('missing', pg_temp.save(pg_temp.a(), 99149999, 1, pg_temp.m(4), '{"notes": "x"}'));
SELECT is((SELECT v - 'message' FROM r WHERE k = 'no_sub'), '{"error": "42501", "hint": "not_owner"}',
          'no signed-in user: 42501 / not_owner');
SELECT is((SELECT v FROM r WHERE k = 'other'), (SELECT v FROM r WHERE k = 'missing'),
          'another user''s row and a missing row get the same answer, message included');
SELECT is((SELECT v - 'message' FROM r WHERE k = 'other'), '{"error": "42501", "hint": "not_owner"}',
          'another user''s row: 42501 / not_owner');
SELECT is((SELECT notes FROM public.observations WHERE id = 99140021), 'n0', 'the other user''s row is untouched');

-- Step 2 runs before any row is read: invalid input on another user's row.
SELECT is(pg_temp.save(pg_temp.a(), 99140021, 1, pg_temp.m(5), '{"genus": "X"}') ->> 'hint', 'invalid_input',
          'input checks run before the owner lock (another user''s row answers invalid_input)');

-- p_changes checks.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(10), c) ->> 'hint', 'invalid_input', 'p_changes rejected: ' || c::text)
  FROM unnest(ARRAY[
    '[]', '"notes"', '{"genus": "X"}', '{"species_guess": "X y"}', '{"gps_latitude": 60.1}',
    '{"country_code": "NO"}', '{"row_version": 7}', '{"private_comment": "x"}', '{"user_id": null}',
    '{"selected_sporely_taxon_id": 991401}', '{"location_source": "manual"}', '{"unknown_col": 1}',
    '{"notes": 5}', '{"uncertain": "true"}', '{"determination_method": 1.5}', '{"artsdata_id": "12"}',
    '{"date": null}', '{"date": "not a date"}', '{"visibility": null}', '{"is_draft": null}',
    '{"ai_selected_service": "x"}', '{"red_list_category": "LC"}',
    '{"ai_selected_at": "not a time", "ai_selected_service": "s", "ai_selected_taxon_id": "1", "ai_selected_scientific_name": "n", "ai_selected_probability": 0.5}'
  ]::jsonb[]) c;
SELECT is(pg_temp.save(pg_temp.a(), 99140001, NULL, pg_temp.m(11), '{}') ->> 'hint', 'invalid_input', 'a NULL expected version is invalid_input');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, NULL, '{}') ->> 'hint', 'invalid_input', 'a NULL mutation id is invalid_input');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(12), NULL) ->> 'hint', 'invalid_input', 'a NULL p_changes is invalid_input');
SELECT is(pg_temp.receipts(pg_temp.a()), 0::bigint, 'rejected input records nothing');
SELECT is(pg_temp.admitted(pg_temp.a()), 0, 'rejected input charges nothing');

-- updated.
INSERT INTO r VALUES ('u1', pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}'));
SELECT is((SELECT v ->> 'status' FROM r WHERE k = 'u1'), 'updated', 'a content change answers updated');
SELECT is((SELECT v #>> '{row,notes}' FROM r WHERE k = 'u1'), 'n1', 'updated carries the written row');
SELECT is((SELECT (v #>> '{row,row_version}')::bigint FROM r WHERE k = 'u1'), 2::bigint, 'updated row carries row_version 2');
SELECT is(pg_temp.ver(99140001), 2::bigint, 'the stored row_version is 2');
SELECT is((SELECT v ->> 'identity_outcome' FROM r WHERE k = 'u1'), 'none', 'no identity operation: identity_outcome none');
SELECT is((SELECT v ->> 'release_id' FROM r WHERE k = 'u1'), 'tax-2099.12.14-01', 'updated reports the active release');
SELECT ok((SELECT v -> 'row' ? 'private_comment' FROM r WHERE k = 'u1'), 'the row is the complete row');
SELECT is((SELECT original_status || '/' || acknowledged_row_version || '/' || (acknowledged_image ->> 'notes')
             FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(20)),
          'updated/2/n1', 'the receipt records updated, the version and the image');
SELECT ok((SELECT NOT (acknowledged_image ?| ARRAY['private_comment', 'updated_at', 'row_version', 'user_id', 'id', 'ai_state_json'])
             AND acknowledged_image ? 'gps_latitude' AND acknowledged_image ? 'genus'
             FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(20)),
          'the image holds the versioned columns only');
SELECT is(pg_temp.admitted(pg_temp.a()), 1, 'a receipt charges the budget once');

-- replay: same id, same payload.
INSERT INTO r VALUES ('rp', pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}'));
SELECT is((SELECT v ->> 'status' FROM r WHERE k = 'rp'), 'replay', 'the same id and payload answer replay');
SELECT is((SELECT v #>> '{original,status}' FROM r WHERE k = 'rp'), 'updated', 'the replay carries the original status');
SELECT is((SELECT v #>> '{original,acknowledged_image,notes}' FROM r WHERE k = 'rp'), 'n1', 'the replay carries the acknowledged image');
SELECT is((SELECT (v #>> '{original,acknowledged_row_version}')::bigint FROM r WHERE k = 'rp'), 2::bigint, 'and the acknowledged version');
SELECT is(pg_temp.ver(99140001), 2::bigint, 'a replay writes nothing');
SELECT is(pg_temp.admitted(pg_temp.a()), 1, 'a replay is free');
-- JSON null and an omitted operation are the same request.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}', 'null', 'null') ->> 'status',
          'replay', 'JSON null operations fingerprint like omitted ones');
-- fingerprint mismatch.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n2"}') - 'message',
          '{"error": "22023", "hint": "mutation_id_reused"}', 'the same id with another payload: mutation_id_reused');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 2, pg_temp.m(20), '{"notes": "n1", "uncertain": true}') ->> 'hint',
          'mutation_id_reused', 'the same id with another expected version: mutation_id_reused');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}') ->> 'hint',
          'mutation_id_reused', 'the same id on another observation: mutation_id_reused');

-- conflict.
INSERT INTO r VALUES ('cf', pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(21), '{"notes": "stale"}'));
SELECT is((SELECT v ->> 'status' FROM r WHERE k = 'cf'), 'conflict', 'a stale expected version answers conflict');
SELECT is((SELECT (v #>> '{row,row_version}')::bigint FROM r WHERE k = 'cf'), 2::bigint, 'conflict carries the current row');
SELECT is((SELECT notes FROM public.observations WHERE id = 99140001), 'n1', 'conflict writes nothing');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(21)), 'conflict records no receipt');
SELECT is(pg_temp.admitted(pg_temp.a()), 1, 'conflict charges nothing');

-- no_change.
INSERT INTO r VALUES ('nc', pg_temp.save(pg_temp.a(), 99140001, 2, pg_temp.m(22), '{"notes": "n1"}'));
SELECT is((SELECT v ->> 'status' FROM r WHERE k = 'nc'), 'no_change', 'values already present answer no_change');
SELECT is((SELECT (v #>> '{row,row_version}')::bigint FROM r WHERE k = 'nc'), 2::bigint, 'no_change carries the row; the version did not move');
SELECT is((SELECT original_status || '/' || COALESCE(acknowledged_image::text, 'no image')
             FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(22)),
          'no_change/no image', 'no_change records a receipt without content');
SELECT is(pg_temp.admitted(pg_temp.a()), 2, 'no_change charges the budget');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 2, pg_temp.m(23), '{}') ->> 'status', 'no_change', 'an empty save is no_change');

-- Fingerprints compare values, not spellings; key presence still counts.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 2, pg_temp.m(140), '{"auto_threshold": 1, "date": "2026-12-02"}') ->> 'status', 'updated', 'a save with numbers and a date');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 2, pg_temp.m(140), '{"auto_threshold": 1.0, "date": "2026-12-02"}') ->> 'status', 'replay',
          'the same request with 1.0 for 1 replays');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 3, pg_temp.m(141), '{"determination_method": 2.0}') ->> 'status', 'updated',
          'an integral 2.0 is accepted for an integer column');
SELECT is((SELECT determination_method FROM public.observations WHERE id = 99140001), 2, 'and stored as 2');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 4, pg_temp.m(142), '{}', NULL,
  '{"op": "set_point", "latitude": 60.5, "longitude": 10.5, "altitude": null, "accuracy": null, "source": null, "status": null}') ->> 'status',
  'updated', 'a set_point without country_code');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 4, pg_temp.m(142), '{}', NULL,
  '{"op": "set_point", "latitude": 60.5, "longitude": 10.5, "altitude": null, "accuracy": null, "source": null, "status": null, "country_code": null}') ->> 'hint',
  'mutation_id_reused', 'an explicit null country_code is a different request from an omitted one');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 5, pg_temp.m(143), '{}', NULL,
  '{"op": "set_point", "latitude": 60.5, "longitude": 10.5, "altitude": null, "accuracy": 20000000, "source": null, "status": null}') ->> 'status',
  'updated', 'a large accuracy that fits real is accepted');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 6, pg_temp.m(144), '{}', NULL,
  '{"op": "set_point", "latitude": 60.5, "longitude": 10.5, "altitude": null, "accuracy": 1e-100, "source": null, "status": null}') ->> 'hint',
  'invalid_input', 'an accuracy that underflows real is invalid_input');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 6, pg_temp.m(145), '{"spore_statistics": {"n": 1}}') ->> 'status', 'updated', 'spore_statistics set');
UPDATE public.observations SET spore_statistics = 'null'::jsonb WHERE id = 99140001;
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 8, pg_temp.m(146), '{"spore_statistics": null}') ->> 'status', 'updated',
          'the RPC sees JSON null to SQL NULL as a change, not no_change');
-- Absolute temporal wire forms: the same date replays under another
-- DateStyle; relative words and an instant without an offset are refused.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(150), '{"date": "2026-12-05"}') ->> 'status', 'updated', 'a date');
SET LOCAL DateStyle = 'SQL, DMY';
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001) - 1, pg_temp.m(150), '{"date": "2026-12-05"}') ->> 'status', 'replay',
          'the same date replays under another DateStyle');
SET LOCAL DateStyle = 'ISO, MDY';
-- A day skipped in the session's time zone: two dates never share a request.
SET LOCAL TimeZone = 'Pacific/Apia';
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(155), '{"date": "2011-12-30"}') ->> 'status', 'updated', 'a date skipped in Apia');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001) - 1, pg_temp.m(155), '{"date": "2011-12-31"}') ->> 'hint', 'mutation_id_reused',
          'the next day is a different request, not a replay');
SET LOCAL TimeZone = 'UTC';
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001) - 1, pg_temp.m(155), '{"date": "2011-12-30"}') ->> 'status', 'replay',
          'the identical request replays in another time zone');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(151), c) ->> 'hint', 'invalid_input', 'temporal input refused: ' || c::text)
  FROM unnest(ARRAY['{"date": "today"}', '{"date": "12/05/2026"}', '{"date": "2026-12-05 10:00"}',
    '{"ai_selected_service": "s", "ai_selected_taxon_id": "1", "ai_selected_scientific_name": "n", "ai_selected_probability": 0.5, "ai_selected_at": "now"}',
    '{"ai_selected_service": "s", "ai_selected_taxon_id": "1", "ai_selected_scientific_name": "n", "ai_selected_probability": 0.5, "ai_selected_at": "2026-12-14T10:00:00"}'
  ]::jsonb[]) c;

-- Round-trip floats: under extra_float_digits = 0 the answer still carries
-- the exact stored point, so annotating it does not report point_moved. The
-- latitude is 0.1 + 0.2 in float8, which prints as 0.3 at the lower setting.
INSERT INTO r VALUES ('flin', jsonb_build_object('lat', (0.1::float8 + 0.2::float8)));
SET LOCAL extra_float_digits = 0;
INSERT INTO r VALUES ('fl', pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(152), '{}', NULL,
  jsonb_build_object('op', 'set_point', 'latitude', (SELECT v -> 'lat' FROM r WHERE k = 'flin'), 'longitude', 10.5,
                     'altitude', NULL, 'accuracy', NULL, 'source', 'manual', 'status', 'acquired')));
SELECT is((SELECT v #> '{row,gps_latitude}' FROM r WHERE k = 'fl'), (SELECT v -> 'lat' FROM r WHERE k = 'flin'),
          'the answer carries the exact latitude, not its 15-digit print');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(153), '{}', NULL,
  jsonb_build_object('op', 'annotate_point', 'at', jsonb_build_object('latitude', (SELECT v #> '{row,gps_latitude}' FROM r WHERE k = 'fl'),
                                                                     'longitude', (SELECT v #> '{row,gps_longitude}' FROM r WHERE k = 'fl')),
                     'country_code', 'NO')) ->> 'status',
  'updated', 'annotating the returned point is not point_moved');
SET LOCAL extra_float_digits = 1;

SELECT pg_temp.ver(99140001) AS v_core \gset

-- A replay after a later edit carries the current row and the original image.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, :v_core, pg_temp.m(24), '{"notes": "n3"}') ->> 'status', 'updated', 'a later edit');
INSERT INTO r VALUES ('rp2', pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}'));
SELECT is((SELECT (v #>> '{row,notes}') || '/' || (v #>> '{original,acknowledged_image,notes}') FROM r WHERE k = 'rp2'),
          'n3/n1', 'a replay shows the current row beside the original image');

-- The AI selection group and the assessment pair.
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(25),
  '{"ai_selected_service": "s", "ai_selected_taxon_id": "1", "ai_selected_scientific_name": "Amanita muscaria", "ai_selected_probability": 0.5, "ai_selected_at": "2026-12-14T10:00:00Z"}') ->> 'status',
  'updated', 'the complete AI selection is accepted');
SELECT is((SELECT genus FROM public.observations WHERE id = 99140001), NULL, 'an AI suggestion is never promoted into a name');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(26),
  '{"red_list_category": "LC", "red_list_categories_json": {"NO": "LC"}}') ->> 'status',
  'updated', 'the complete assessment is accepted without an identity operation');

-- sporely_save_suppressed: a trigger that skips the row, not the rate guard.
CREATE FUNCTION pg_temp.skip_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
CREATE TRIGGER a_test_skip BEFORE UPDATE ON public.observations
  FOR EACH ROW WHEN (NEW.notes = 'skip me') EXECUTE FUNCTION pg_temp.skip_row();
SELECT is(pg_temp.save(pg_temp.a(), 99140001, pg_temp.ver(99140001), pg_temp.m(27), '{"notes": "skip me"}') - 'message',
          '{"error": "P0001", "hint": "sporely_save_suppressed"}', 'a row skipped by another trigger: sporely_save_suppressed');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(27)),
          'a suppressed save records nothing');
DROP TRIGGER a_test_skip ON public.observations;

-- ===========================================================================
-- §3.5. Writer checks: precedence and equivalence with the triggers.
-- ===========================================================================

CREATE TEMP TABLE wc (label text, who uuid, obs bigint, headers jsonb, expected text);
INSERT INTO wc VALUES
  ('clean web request', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "Mozilla/5.0"}', 'OK:1'),
  ('banned', '00000000-0000-4000-8000-0000000d1a03', 99140031, '{"user-agent": "Mozilla/5.0"}', '42501:sporely_account_suspended'),
  ('account being deleted', '00000000-0000-4000-8000-0000000d1a04', 99140041, '{"user-agent": "Mozilla/5.0"}', 'P0001:sporely_account_deleting'),
  ('brake: python-requests, no identity', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31"}', 'P0001:sporely_upgrade_required'),
  ('brake: identity 1 is not enough', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "1"}', 'P0001:sporely_upgrade_required'),
  ('brake: identity 2 passes', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "2"}', 'OK:1'),
  ('brake: identity 3 passes', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "3"}', 'OK:1'),
  ('write stop: blocked version', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "3", "x-sporely-client-version": "9.9.9-blocked"}', 'P0001:sporely_upgrade_required'),
  ('write stop: unlisted version', '00000000-0000-4000-8000-0000000d1a01', 99140004, '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "3", "x-sporely-client-version": "9.9.8"}', 'OK:1'),
  ('banned and braked: upgrade first', '00000000-0000-4000-8000-0000000d1a03', 99140031, '{"user-agent": "python-requests/2.31"}', 'P0001:sporely_upgrade_required'),
  ('banned and blocked: upgrade first', '00000000-0000-4000-8000-0000000d1a03', 99140031, '{"x-sporely-sync-identity": "3", "x-sporely-client-version": "9.9.9-blocked"}', 'P0001:sporely_upgrade_required'),
  ('deleting and braked: upgrade first', '00000000-0000-4000-8000-0000000d1a04', 99140041, '{"user-agent": "python-requests/2.31"}', 'P0001:sporely_upgrade_required');

SELECT is(pg_temp.dml(w.who, w.headers, format('UPDATE public.observations SET notes = COALESCE(notes, '''') || ''+'' WHERE id = %s', w.obs)),
          w.expected, 'direct UPDATE: ' || w.label)
  FROM wc w;
SELECT is(pg_temp.pred(w.who, w.headers), w.expected, 'predicate agrees with the trigger: ' || w.label)
  FROM wc w;

-- Banned and deleting at once: suspended comes first, for both paths.
SELECT pg_temp.request(NULL, NULL);
UPDATE public.profiles SET is_banned = true WHERE id = '00000000-0000-4000-8000-0000000d1a04';
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a04', '{"user-agent": "Mozilla/5.0"}',
            'UPDATE public.observations SET notes = notes || ''+'' WHERE id = 99140041'),
          '42501:sporely_account_suspended', 'direct UPDATE: banned and deleting gives suspended');
SELECT is(pg_temp.pred('00000000-0000-4000-8000-0000000d1a04', '{"user-agent": "Mozilla/5.0"}'),
          '42501:sporely_account_suspended', 'predicate: banned and deleting gives suspended');
SELECT pg_temp.request(NULL, NULL);
UPDATE public.profiles SET is_banned = false WHERE id = '00000000-0000-4000-8000-0000000d1a04';

-- A user with no profile row (only the predicate can see one: observations
-- need a profile).
INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000d1a08', 'authenticated', 'authenticated', 'd1-noprofile@example.test', '{}', now(), now());
SELECT is(pg_temp.pred('00000000-0000-4000-8000-0000000d1a08', '{"user-agent": "Mozilla/5.0"}'),
          '42501:sporely_account_suspended', 'predicate: no profile row is suspended');
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a08', '{"user-agent": "Mozilla/5.0"}',
            'UPDATE public.observations SET notes = notes || ''+'' WHERE id = 99140041'),
          'OK:0', 'direct UPDATE without a profile reaches no row (RLS), so the trigger never fires');

-- The documented exception: a banned caller's no-op passes the trigger, the
-- predicate refuses it.
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a03', '{"user-agent": "Mozilla/5.0"}',
            'UPDATE public.observations SET notes = notes WHERE id = 99140031'),
          'OK:1', 'exception: the ban trigger lets a banned caller''s no-op UPDATE pass');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a03', 99140031, 1, pg_temp.m(30), '{}') - 'message',
          '{"error": "42501", "hint": "sporely_account_suspended"}', 'exception: the RPC refuses a banned caller even for a no-op');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a04', 99140041, 1, pg_temp.m(31), '{"notes": "x"}') - 'message',
          '{"error": "P0001", "hint": "sporely_account_deleting"}', 'the RPC refuses an account being deleted');
SELECT is(pg_temp.save(pg_temp.a(), 99140004, pg_temp.ver(99140004), pg_temp.m(32), '{"notes": "x"}', NULL, NULL,
                       '{"user-agent": "python-requests/2.31"}') - 'message',
          '{"error": "P0001", "hint": "sporely_upgrade_required"}', 'the RPC applies the sync brake');
SELECT is(pg_temp.save(pg_temp.a(), 99140004, pg_temp.ver(99140004), pg_temp.m(33), '{"notes": "x"}', NULL, NULL,
                       '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "3", "x-sporely-client-version": "9.9.9-blocked"}') ->> 'hint',
          'sporely_upgrade_required', 'the RPC applies the desktop write stop');
SELECT is(pg_temp.save(pg_temp.a(), 99140004, pg_temp.ver(99140004), pg_temp.m(34), '{"notes": "x"}', NULL, NULL,
                       '{"user-agent": "python-requests/2.31", "x-sporely-sync-identity": "3"}') ->> 'status',
          'updated', 'a sync-key desktop (identity 3) may save');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id IN (pg_temp.m(30), pg_temp.m(31), pg_temp.m(32), pg_temp.m(33))),
          'writer refusals record nothing');

-- The sync-identity guard's rule 2, mirrored: a row with both keys.
SELECT pg_temp.request(NULL, NULL);
INSERT INTO public.observations (id, user_id, date, sync_key, desktop_id) OVERRIDING SYSTEM VALUE
VALUES (99140009, pg_temp.a(), '2026-12-01', 'd1000000-0000-4000-8000-00000000a001', 77);
SELECT is(pg_temp.dml(pg_temp.a(), '{"user-agent": "Mozilla/5.0"}', 'UPDATE public.observations SET notes = ''x'' WHERE id = 99140009'),
          'P0001:sporely_sync_identity_refused', 'direct UPDATE of a row with sync_key and desktop_id is refused');
SELECT pg_temp.admitted(pg_temp.a()) AS before_dual \gset
SELECT is(pg_temp.save(pg_temp.a(), 99140009, 1, pg_temp.m(36), '{"notes": "x"}') - 'message',
          '{"error": "P0001", "hint": "sporely_sync_identity_refused"}', 'the RPC gives the same answer');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(36)), 'nothing recorded');
SELECT is(pg_temp.admitted(pg_temp.a()), :before_dual, 'nothing charged');

-- A legacy child owned by someone else: a visibility save neither fails nor
-- touches it, as an authenticated PATCH would not (RLS).
SELECT pg_temp.request(NULL, NULL);
INSERT INTO public.observation_images (observation_id, user_id, image_type) VALUES
  (99140004, '00000000-0000-4000-8000-0000000d1a02', 'microscope'),
  (99140004, '00000000-0000-4000-8000-0000000d1a01', 'microscope');
SELECT is(pg_temp.save(pg_temp.a(), 99140004, pg_temp.ver(99140004), pg_temp.m(37), '{"visibility": "friends"}') ->> 'status',
          'updated', 'a visibility save beside a foreign-owned child succeeds');
SELECT is((SELECT string_agg(media_version::text, ',' ORDER BY user_id) FROM public.observation_images WHERE observation_id = 99140004),
          '2,1', 'the owner''s child is bumped, the foreign child is not');
SELECT is(pg_temp.save(pg_temp.a(), 99140004, pg_temp.ver(99140004), pg_temp.m(38), '{"visibility": "public"}') ->> 'status',
          'updated', 'and back');

-- The owner's own children: where the cascade would be refused for an
-- authenticated PATCH, the RPC refuses the same way, before writing.
SELECT pg_temp.request(NULL, NULL);
INSERT INTO public.observations (id, user_id, date, visibility, is_draft) OVERRIDING SYSTEM VALUE VALUES
  (99140010, pg_temp.a(), '2026-12-01', 'public', false),
  (99140011, pg_temp.a(), '2026-12-01', 'public', false);
INSERT INTO public.observation_images (observation_id, user_id, image_type, sync_key, desktop_id) VALUES
  (99140010, pg_temp.a(), 'microscope', 'd1000000-0000-4000-8000-00000000b001', 501);
INSERT INTO public.observation_images (observation_id, user_id, image_type, storage_path) VALUES
  (99140011, pg_temp.a(), 'field', '');
SELECT is(pg_temp.dml(pg_temp.a(), '{"user-agent": "Mozilla/5.0"}', 'UPDATE public.observations SET visibility = ''friends'' WHERE id = 99140010'),
          'P0001:sporely_sync_identity_refused', 'direct visibility PATCH with a dual-key child image is refused by the image guard');
SELECT is(pg_temp.save(pg_temp.a(), 99140010, 1, pg_temp.m(147), '{"visibility": "friends"}') - 'message',
          '{"error": "P0001", "hint": "sporely_sync_identity_refused"}', 'the RPC refuses it the same way');
SELECT is(pg_temp.dml(pg_temp.a(), '{"user-agent": "Mozilla/5.0"}', 'UPDATE public.observations SET visibility = ''friends'' WHERE id = 99140011'),
          '42501:', 'direct visibility PATCH with a legacy blank-path child fails the image policy');
SELECT is(pg_temp.save(pg_temp.a(), 99140011, 1, pg_temp.m(148), '{"visibility": "friends"}') ->> 'error',
          '42501', 'the RPC refuses it the same way');
SELECT is(pg_temp.save(pg_temp.a(), 99140011, 1, pg_temp.m(149), '{"notes": "no cascade"}') ->> 'status',
          'updated', 'a save that does not touch visibility is not affected');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id IN (pg_temp.m(147), pg_temp.m(148))),
          'the refused saves recorded nothing');
SELECT is((SELECT visibility FROM public.observations WHERE id = 99140011), 'public', 'and the parent kept its visibility');
-- The parent's own triggers come first, as for a direct PATCH: at the quota
-- with a blank-path child, both answer with the quota.
SELECT pg_temp.request(NULL, NULL);
INSERT INTO public.observation_images (observation_id, user_id, image_type, storage_path) VALUES
  (99140151, '00000000-0000-4000-8000-0000000d1a05', 'field', '');
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a05', '{"user-agent": "Mozilla/5.0"}',
            'UPDATE public.observations SET visibility = ''friends'' WHERE id = 99140151'),
          '23514:sporely_privacy_quota', 'direct PATCH at the quota with a blank-path child: the quota first');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a05', 99140151, 1, pg_temp.m(154), '{"visibility": "friends"}') ->> 'hint',
          'sporely_privacy_quota', 'the RPC answers the quota first too');
SELECT is(current_setting('sporely.save_observation_user', true), '', 'the cascade marker does not outlive a save');
-- Outside a save the cascades are unchanged: a trusted ownership transfer
-- still bumps the previous owner's child image.
SELECT pg_temp.request(NULL, NULL);
INSERT INTO public.observations (id, user_id, date, visibility, is_draft) OVERRIDING SYSTEM VALUE VALUES
  (99140012, pg_temp.a(), '2026-12-01', 'public', false);
INSERT INTO public.observation_images (observation_id, user_id, image_type) VALUES (99140012, pg_temp.a(), 'microscope');
UPDATE public.observations SET user_id = '00000000-0000-4000-8000-0000000d1a02' WHERE id = 99140012;
SELECT is((SELECT media_version FROM public.observation_images WHERE observation_id = 99140012), 2::bigint,
          'outside a save, a trusted ownership transfer bumps the previous owner''s child as before');
-- Even with the save marker set by hand, a transfer takes the ordinary
-- cascade, for images and mosaics.
INSERT INTO public.spore_measurement_mosaics (observation_id, user_id, storage_key, width_px, height_px, tile_size_px)
VALUES (99140012, '00000000-0000-4000-8000-0000000d1a02', '00000000-0000-4000-8000-0000000d1a02/mosaic-d1.png', 10, 10, 10);
INSERT INTO public.observation_images (observation_id, user_id, image_type) VALUES
  (99140012, '00000000-0000-4000-8000-0000000d1a02', 'microscope');
-- The full marker a save would set for the new owner, this observation and
-- this transaction: still the ordinary cascade, because the owner changes.
SELECT set_config('sporely.save_observation_user',
  '00000000-0000-4000-8000-0000000d1a01:99140012:' || txid_current()::text, true);
UPDATE public.observations SET user_id = pg_temp.a() WHERE id = 99140012;
SELECT set_config('sporely.save_observation_user', '', true);
SELECT is((SELECT string_agg(media_version::text, ',' ORDER BY user_id) FROM public.observation_images WHERE observation_id = 99140012),
          '3,2', 'a pre-set marker does not narrow an ownership transfer: both owners'' images are bumped');
SELECT is((SELECT media_version FROM public.spore_measurement_mosaics WHERE observation_id = 99140012), 2::bigint,
          'and the previous owner''s mosaic is bumped too');
-- A stale marker naming only the owner does not narrow a trusted visibility
-- change. (A trusted SQL caller that deliberately forges the exact marker
-- for its own UPDATE only narrows its own cascade.)
SELECT set_config('sporely.save_observation_user', '00000000-0000-4000-8000-0000000d1a01', true);
UPDATE public.observations SET visibility = 'friends' WHERE id = 99140012;
SELECT set_config('sporely.save_observation_user', '', true);
SELECT is((SELECT string_agg(media_version::text, ',' ORDER BY user_id) FROM public.observation_images WHERE observation_id = 99140012),
          '4,3', 'a trusted visibility change with a hand-set marker still bumps the foreign child');
-- Every trigger on a table a save writes runs a function owned by a trusted
-- role (the migration refuses to install otherwise).
SELECT is(
  ARRAY(SELECT t.tgrelid::regclass || '.' || t.tgname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE t.tgrelid IN ('public.observations'::regclass, 'public.observation_images'::regclass,
                             'public.spore_measurement_mosaics'::regclass)
           AND NOT t.tgisinternal AND p.proowner::regrole::text NOT IN ('postgres', 'supabase_admin')),
  ARRAY[]::text[], 'no trigger on a table the save writes runs an untrusted function');

-- Precedence cases that distinguish the RPC from direct DML.
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a08', '{"user-agent": "Mozilla/5.0"}',
            'INSERT INTO public.observations (user_id, date) VALUES (''00000000-0000-4000-8000-0000000d1a08'', ''2026-12-01'')'),
          '42501:sporely_account_suspended', 'a profile-less caller''s own INSERT reaches the ban trigger: suspended');
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a05', '{"user-agent": "python-requests/2.31"}',
            'UPDATE public.observations SET visibility = ''friends'' WHERE id = 99140151'),
          '23514:sporely_privacy_quota', 'exception: direct DML from a braked client at quota answers the quota first');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a05', 99140151, 1, pg_temp.m(39), '{"visibility": "private"}', NULL, NULL,
                       '{"user-agent": "python-requests/2.31"}') ->> 'hint',
          'sporely_upgrade_required', 'the RPC answers a braked client at quota with the upgrade refusal');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a02', 99140021, 1, pg_temp.m(120), '{"notes": "before ban"}') ->> 'status', 'updated', 'a save before a ban');
SELECT pg_temp.request(NULL, NULL);
UPDATE public.profiles SET is_banned = true WHERE id = '00000000-0000-4000-8000-0000000d1a02';
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a02', 99140021, 1, pg_temp.m(120), '{"notes": "before ban"}') ->> 'hint',
          'sporely_account_suspended', 'after a ban, even a replay is refused (writer checks come before replay)');
SELECT is(pg_temp.receipts('00000000-0000-4000-8000-0000000d1a02'), 1::bigint, 'and the receipt count is unchanged');
SELECT pg_temp.request(NULL, NULL);
UPDATE public.profiles SET is_banned = false WHERE id = '00000000-0000-4000-8000-0000000d1a02';

-- The privacy quota answers with its hint, through the RPC and directly.
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a05', 99140151, 1, pg_temp.m(35), '{"visibility": "private"}') - 'message',
          '{"error": "23514", "hint": "sporely_privacy_quota"}', 'the 21st privacy slot: 23514 / sporely_privacy_quota');
SELECT is(pg_temp.dml('00000000-0000-4000-8000-0000000d1a05', '{"user-agent": "Mozilla/5.0"}',
            'UPDATE public.observations SET visibility = ''friends'' WHERE id = 99140151'),
          '23514:sporely_privacy_quota', 'a direct UPDATE gets the same hint');

-- ===========================================================================
-- §4. Identity.
-- ===========================================================================

SELECT is((SELECT public.get_active_taxonomy_release()), '{"release_id": "tax-2099.12.14-01"}',
          'get_active_taxonomy_release returns the active release');

-- Malformed identity: invalid_identity.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(40), '{}', i) ->> 'hint', 'invalid_identity', 'identity rejected: ' || i::text)
  FROM unnest(ARRAY[
    '[]', '{"genus": "A", "species": "b", "common_name": null}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": -1}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 1.5}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "sporely_taxon_id": 991401}',
    '{"action": "set_sporely", "genus": 1, "species": "b", "common_name": null, "sporely_taxon_id": 991401}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 991401, "extra": 1}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 991401, "fallback": "external_unresolved"}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 991401, "provider": {"source_system": "x", "namespace": "n", "external_id": " ", "raw_external_id": null}}',
    '{"action": "set_sporely", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 991401, "provider": {"source_system": "x", "namespace": "n", "external_id": "1"}}',
    '{"action": "set_external_unresolved", "genus": "A", "species": "b", "common_name": null}',
    '{"action": "set_external_unresolved", "genus": "A", "species": "b", "common_name": null, "provider": {"source_system": "x", "namespace": "n", "external_id": "\t", "raw_external_id": null}}',
    '{"action": "set_external_unresolved", "genus": "A", "species": "b", "common_name": null, "sporely_taxon_id": 991401, "provider": {"source_system": "x", "namespace": "n", "external_id": "1", "raw_external_id": null}}',
    '{"action": "clear", "genus": null, "species": null, "common_name": null, "provider": {"source_system": "x", "namespace": "n", "external_id": "1", "raw_external_id": null}}',
    '{"action": "promote", "genus": null, "species": null, "common_name": null}'
  ]::jsonb[]) i;

-- A replacement without the assessment.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(41), '{}',
  '{"action": "set_sporely", "genus": "Amanita", "species": "muscaria", "common_name": null, "sporely_taxon_id": 991401}') - 'message',
  '{"error": "22023", "hint": "invalid_input"}', 'a taxon replacement without the assessment: invalid_input');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(42), '{}',
  '{"action": "set_sporely", "genus": "X", "species": "y", "common_name": null, "sporely_taxon_id": 991409}') ->> 'hint',
  'invalid_input', 'the requirement is decided on the request, even when the release would refuse it');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(43), '{}',
  '{"action": "clear", "genus": "Amanita", "species": null, "common_name": null}') ->> 'hint',
  'invalid_input', 'a name-only change is a replacement too');

-- set_sporely in the release: applied.
INSERT INTO r VALUES ('i1', pg_temp.save(pg_temp.a(), 99140002, 1, pg_temp.m(44),
  '{"red_list_category": "LC", "red_list_categories_json": {"NO": "LC"}}',
  '{"action": "set_sporely", "genus": "Amanita", "species": "muscaria", "common_name": "fly agaric", "sporely_taxon_id": 991401,
    "provider": {"source_system": "artsdatabanken", "namespace": "taxon", "external_id": "101", "raw_external_id": "urn:101"}}'));
SELECT is((SELECT v ->> 'status' || '/' || (v ->> 'identity_outcome') || '/' || (v ->> 'release_id') FROM r WHERE k = 'i1'),
          'updated/applied/tax-2099.12.14-01', 'set_sporely in the release is applied, with the release reported');
SELECT is((SELECT ROW(selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, taxon_identity_namespace,
                      taxon_identity_external_id, taxon_identity_raw_external_id, genus, species, common_name, species_guess,
                      red_list_category)::text
             FROM public.observations WHERE id = 99140002),
          '(991401,sporely_v2,artsdatabanken,taxon,101,urn:101,Amanita,muscaria,"fly agaric","Amanita muscaria",LC)',
          'the whole identity unit, the derived species_guess and the assessment are written');

-- The same concept with a changed tuple, concept in the release: applied.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(45),
  '{"red_list_category": "LC", "red_list_categories_json": {"NO": "LC"}}',
  '{"action": "set_sporely", "genus": "Amanita", "species": "muscaria", "common_name": "fly agaric", "sporely_taxon_id": 991401}') ->> 'identity_outcome',
  'applied', 'same concept, changed tuple, concept in the release: applied');
SELECT is((SELECT taxon_identity_source_system FROM public.observations WHERE id = 99140002), NULL,
          'an omitted provider writes the tuple as NULL');

-- A no-op identity needs no assessment and changes nothing.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(46), '{}',
  '{"action": "set_sporely", "genus": "Amanita", "species": "muscaria", "common_name": "fly agaric", "sporely_taxon_id": 991401}') - 'row',
  '{"status": "no_change", "release_id": "tax-2099.12.14-01", "identity_outcome": "applied"}', 'an identity the row already holds: no_change');

-- Out of the release, no fallback: refused, nothing written, receipt charged.
SELECT pg_temp.admitted(pg_temp.a()) AS before_refusal \gset
INSERT INTO r VALUES ('i2', pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(47),
  '{"notes": "with refusal", "red_list_category": "VU", "red_list_categories_json": {"NO": "VU"}}',
  '{"action": "set_sporely", "genus": "Xerula", "species": "radicata", "common_name": null, "sporely_taxon_id": 991409,
    "provider": {"source_system": "gbif", "namespace": "taxon", "external_id": "55", "raw_external_id": null}}'));
SELECT is((SELECT v FROM r WHERE k = 'i2'),
          '{"status": "refused", "reason": "not_in_release", "release_id": "tax-2099.12.14-01", "identity_outcome": "refused"}',
          'out of the release without fallback: refused with the release');
SELECT is((SELECT notes || '/' || red_list_category || '/' || selected_sporely_taxon_id FROM public.observations WHERE id = 99140002),
          'n0/LC/991401', 'a refusal writes nothing, not even the other changes');
SELECT is((SELECT original_status || '/' || original_reason || '/' || identity_outcome || '/' || release_id
             FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(47)),
          'refused/not_in_release/refused/tax-2099.12.14-01', 'the refusal is recorded');
SELECT is(pg_temp.admitted(pg_temp.a()), :before_refusal + 1, 'the refusal is charged');

-- With the fallback: preserved_unresolved.
INSERT INTO r VALUES ('i3', pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(48),
  '{"red_list_category": "VU", "red_list_categories_json": {"NO": "VU"}}',
  '{"action": "set_sporely", "genus": "Xerula", "species": "radicata", "common_name": null, "sporely_taxon_id": 991409,
    "provider": {"source_system": "gbif", "namespace": "taxon", "external_id": "55", "raw_external_id": null},
    "fallback": "external_unresolved"}'));
SELECT is((SELECT v ->> 'status' || '/' || (v ->> 'identity_outcome') FROM r WHERE k = 'i3'),
          'updated/preserved_unresolved', 'with the fallback: preserved_unresolved');
SELECT is((SELECT ROW(selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, taxon_identity_external_id,
                      genus, species, species_guess, red_list_category)::text
             FROM public.observations WHERE id = 99140002),
          '(,external_unresolved,gbif,55,Xerula,radicata,"Xerula radicata",VU)',
          'the fallback writes the external tuple and the name, no concept, and the assessment');

-- The row holds an out-of-release concept; the request names it again with a
-- new name and tuple: enrichment_refused, never a fallback.
UPDATE public.observations SET selected_sporely_taxon_id = 991409, taxon_identity_state = 'sporely_v2',
       taxon_identity_source_system = NULL, taxon_identity_namespace = NULL, taxon_identity_external_id = NULL,
       taxon_identity_raw_external_id = NULL, genus = 'Xerula', species = 'radicata', species_guess = 'Xerula radicata'
 WHERE id = 99140002;
INSERT INTO r VALUES ('i4', pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(49),
  '{"notes": "enriched", "red_list_category": "NT", "red_list_categories_json": {"NO": "NT"}}',
  '{"action": "set_sporely", "genus": "Hymenopellis", "species": "radicata", "common_name": null, "sporely_taxon_id": 991409,
    "provider": {"source_system": "gbif", "namespace": "taxon", "external_id": "55", "raw_external_id": null},
    "fallback": "external_unresolved"}'));
SELECT is((SELECT v ->> 'status' || '/' || (v ->> 'identity_outcome') FROM r WHERE k = 'i4'),
          'updated/enrichment_refused', 'the held concept with a new name and tuple: enrichment_refused');
SELECT is((SELECT ROW(selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, genus, species_guess, notes, red_list_category)::text
             FROM public.observations WHERE id = 99140002),
          '(991409,sporely_v2,,Xerula,"Xerula radicata",enriched,NT)',
          'the identity unit and species_guess are kept; the rest of the save and the assessment apply');

-- set_external_unresolved and clear.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(50),
  '{"red_list_category": null, "red_list_categories_json": null}',
  '{"action": "set_external_unresolved", "genus": "Xerula", "species": "radicata", "common_name": null,
    "provider": {"source_system": "gbif", "namespace": "taxon", "external_id": "56", "raw_external_id": "raw-56"}}') ->> 'identity_outcome',
  'applied', 'set_external_unresolved is applied');
SELECT is((SELECT ROW(selected_sporely_taxon_id, taxon_identity_state, taxon_identity_external_id, taxon_identity_raw_external_id, red_list_category)::text
             FROM public.observations WHERE id = 99140002),
          '(,external_unresolved,56,raw-56,)', 'the tuple is stored exactly as sent; the assessment is cleared explicitly');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(51),
  '{"red_list_category": null, "red_list_categories_json": null}',
  '{"action": "clear", "genus": "Xerula", "species": null, "common_name": null}') ->> 'status',
  'updated', 'clear with a genus only');
SELECT is((SELECT ROW(selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, genus, species, species_guess)::text
             FROM public.observations WHERE id = 99140002),
          '(,,,Xerula,,)', 'clear empties concept, state and tuple; species_guess is NULL without a species');

-- Whitespace-only name parts give no species_guess.
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(156),
  '{"red_list_category": null, "red_list_categories_json": null}',
  '{"action": "clear", "genus": "\t", "species": "edulis", "common_name": null}') ->> 'status', 'updated', 'clear with a tab-only genus');
SELECT is((SELECT species_guess FROM public.observations WHERE id = 99140002), NULL, 'gives a NULL species_guess');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(157),
  '{"red_list_category": null, "red_list_categories_json": null}',
  jsonb_build_object('action', 'clear', 'genus', chr(160), 'species', 'edulis', 'common_name', NULL)) ->> 'status', 'updated',
  'clear with a no-break-space genus');
SELECT is((SELECT species_guess FROM public.observations WHERE id = 99140002), NULL, 'gives a NULL species_guess too');
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(158), '{}',
  jsonb_build_object('action', 'set_external_unresolved', 'genus', 'A', 'species', 'b', 'common_name', NULL,
    'provider', jsonb_build_object('source_system', 'x', 'namespace', 'n', 'external_id', chr(160), 'raw_external_id', NULL))) ->> 'hint',
  'invalid_identity', 'a no-break-space external_id is blank');

-- A legacy guess-only row keeps its guess when no identity operation runs.
UPDATE public.observations SET species_guess = 'Legacy guess' WHERE id = 99140002;
SELECT is(pg_temp.save(pg_temp.a(), 99140002, pg_temp.ver(99140002), pg_temp.m(52), '{"notes": "legacy"}') ->> 'status', 'updated', 'a scalar save');
SELECT is((SELECT species_guess FROM public.observations WHERE id = 99140002), 'Legacy guess',
          'without an identity operation species_guess is untouched');

-- ===========================================================================
-- §5. Location.
-- ===========================================================================

UPDATE public.observations SET gps_latitude = 60.1, gps_longitude = 10.1, gps_altitude = NULL, gps_accuracy = NULL,
       country_code = 'NO', region_id = 'd1-no-r1' WHERE id = 99140003;
UPDATE public.observations SET location_source = 'manual', location_status = 'acquired' WHERE id = 99140003;

-- Rejections at step 2.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, 1, pg_temp.m(60), '{}', NULL, l) ->> 'hint', 'invalid_input', 'location rejected: ' || l::text)
  FROM unnest(ARRAY[
    '[]', '{"latitude": 1}', '{"op": "move"}',
    '{"op": "set_point", "latitude": 91, "longitude": 10, "altitude": null, "accuracy": null, "source": null, "status": null}',
    '{"op": "set_point", "latitude": 60, "longitude": 181, "altitude": null, "accuracy": null, "source": null, "status": null}',
    '{"op": "set_point", "latitude": 60, "longitude": null, "altitude": null, "accuracy": null, "source": null, "status": null}',
    '{"op": "set_point", "latitude": null, "longitude": null, "altitude": 100, "accuracy": null, "source": null, "status": null}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": -1, "source": null, "status": null}',
    '{"op": "set_point", "latitude": "60", "longitude": 10, "altitude": null, "accuracy": null, "source": null, "status": null}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": null, "source": "manual", "status": null}',
    '{"op": "set_point", "latitude": null, "longitude": null, "altitude": null, "accuracy": null, "source": "manual", "status": "acquired"}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": null, "source": "none", "status": "skipped"}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": null, "source": "manual", "status": "acquired", "country_code": "no"}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": null, "source": "manual"}',
    '{"op": "set_point", "latitude": 60, "longitude": 10, "altitude": null, "accuracy": null, "source": null, "status": null, "region_id": "x"}',
    '{"op": "annotate_point", "at": {"latitude": 60.1, "longitude": 10.1}}',
    '{"op": "annotate_point", "at": {"latitude": 60.1}, "country_code": "NO"}',
    '{"op": "annotate_point", "at": {"latitude": null, "longitude": null}, "country_code": "NO"}',
    '{"op": "annotate_point", "at": {"latitude": 60.1, "longitude": 10.1}, "pair": {"source": "none", "status": "skipped"}}',
    '{"op": "annotate_point", "at": {"latitude": 60.1, "longitude": 10.1}, "pair": {"source": "manual"}}'
  ]::jsonb[]) l;

-- Count the physical UPDATEs each save makes on this row.
CREATE TEMP TABLE upd (n int);
INSERT INTO upd VALUES (0);
GRANT ALL ON upd TO authenticated, anon, service_role;
CREATE FUNCTION pg_temp.count_upd() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE upd SET n = n + 1; RETURN NULL; END $$;
GRANT EXECUTE ON FUNCTION pg_temp.count_upd() TO authenticated, anon, service_role;
CREATE TRIGGER a_test_count_upd AFTER UPDATE ON public.observations
  FOR EACH ROW WHEN (NEW.id = 99140003) EXECUTE FUNCTION pg_temp.count_upd();

-- An attributed horizontal move with a country.
INSERT INTO r VALUES ('l1', pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(61), '{}', NULL,
  '{"op": "set_point", "latitude": 60.2, "longitude": 10.2, "altitude": null, "accuracy": null, "source": "device_gps", "status": "acquired", "country_code": "NO"}'));
SELECT is((SELECT ROW(gps_latitude, gps_longitude, location_source, location_status, country_code, region_id)::text
             FROM public.observations WHERE id = 99140003),
          '(60.2,10.2,device_gps,acquired,NO,)', 'an attributed move: the pair survives the invalidation, the region is cleared');
SELECT is((SELECT (v #>> '{row,row_version}')::bigint FROM r WHERE k = 'l1'), pg_temp.ver(99140003),
          'one committed version: the answer carries the final version after both UPDATEs');
SELECT is((SELECT acknowledged_row_version FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(61)), pg_temp.ver(99140003),
          'the receipt acknowledges the final version');
SELECT is((SELECT v #>> '{row,location_source}' FROM r WHERE k = 'l1'), 'device_gps', 'the answer carries the reattached pair');
SELECT is((SELECT n FROM upd), 2, 'an attributed move makes two UPDATEs: the move, then the reattachment');

-- A move of unknown origin, without a country.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(62), '{}', NULL,
  '{"op": "set_point", "latitude": 60.3, "longitude": 10.3, "altitude": null, "accuracy": null, "source": null, "status": null}') ->> 'status',
  'updated', 'a move of unknown origin');
SELECT is((SELECT ROW(gps_latitude, location_source, location_status, country_code, region_id)::text
             FROM public.observations WHERE id = 99140003),
          '(60.3,,,,)', 'unknown origin: pair NULL, country and region NULL');

-- An altitude-only update keeps geography and the pair.
UPDATE public.observations SET country_code = 'NO', region_id = 'd1-no-r1' WHERE id = 99140003;
UPDATE public.observations SET location_source = 'manual', location_status = 'acquired' WHERE id = 99140003;
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(63), '{}', NULL,
  '{"op": "set_point", "latitude": 60.3, "longitude": 10.3, "altitude": 250, "accuracy": 5, "source": "manual", "status": "acquired"}') ->> 'status',
  'updated', 'an altitude and accuracy update');
SELECT is((SELECT ROW(gps_altitude, gps_accuracy, location_source, country_code, region_id)::text
             FROM public.observations WHERE id = 99140003),
          '(250,5,manual,NO,d1-no-r1)', 'altitude-only: geography kept, the pair reattached');

-- Altitude with a country correction: same country keeps the region, another clears it.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(64), '{}', NULL,
  '{"op": "set_point", "latitude": 60.3, "longitude": 10.3, "altitude": 260, "accuracy": 5, "source": "manual", "status": "acquired", "country_code": "NO"}') ->> 'status',
  'updated', 'altitude with the same country');
SELECT is((SELECT country_code || '/' || region_id FROM public.observations WHERE id = 99140003), 'NO/d1-no-r1',
          'altitude with the same country keeps the region');
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(65), '{}', NULL,
  '{"op": "set_point", "latitude": 60.3, "longitude": 10.3, "altitude": 270, "accuracy": 5, "source": "manual", "status": "acquired", "country_code": "SE"}') ->> 'status',
  'updated', 'altitude with another country');
SELECT is((SELECT ROW(gps_altitude, country_code, region_id)::text FROM public.observations WHERE id = 99140003), '(270,SE,)',
          'altitude with another country: the country is corrected and the region cleared, in one call');

-- A pair-only change at the same point: the reattachment UPDATE is skipped.
SELECT pg_temp.ver(99140003) AS before_pair \gset
UPDATE upd SET n = 0;
SELECT is(pg_temp.save(pg_temp.a(), 99140003, :before_pair, pg_temp.m(66), '{}', NULL,
  '{"op": "set_point", "latitude": 60.3, "longitude": 10.3, "altitude": 270, "accuracy": 5, "source": "image_exif", "status": "acquired"}') ->> 'status',
  'updated', 'a pair-only set_point');
SELECT is(pg_temp.ver(99140003), (:before_pair + 1)::bigint, 'a pair-only change bumps once');
SELECT is((SELECT n FROM upd), 1, 'the pair survived the first UPDATE, so there was no second one');
DROP TRIGGER a_test_count_upd ON public.observations;

-- annotate_point: pair, country, both; then refused after a move.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(67), '{}', NULL,
  '{"op": "annotate_point", "at": {"latitude": 60.3, "longitude": 10.3}, "pair": {"source": "manual", "status": "acquired"}}') ->> 'status',
  'updated', 'annotate_point with a pair');
SELECT is((SELECT ROW(gps_altitude, location_source, country_code)::text FROM public.observations WHERE id = 99140003), '(270,manual,SE)',
          'annotate_point keeps the coordinates, altitude and geography');
UPDATE public.observations SET region_id = 'd1-se-r1' WHERE id = 99140003;
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(68), '{}', NULL,
  '{"op": "annotate_point", "at": {"latitude": 60.3, "longitude": 10.3}, "country_code": "SE"}') ->> 'status',
  'no_change', 'annotate_point with the country it already has: no_change, region kept');
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(69), '{}', NULL,
  '{"op": "annotate_point", "at": {"latitude": 60.3, "longitude": 10.3}, "pair": {"source": "device_gps", "status": "acquired"}, "country_code": "NO"}') ->> 'status',
  'updated', 'annotate_point with a pair and a country');
SELECT is((SELECT ROW(location_source, country_code, region_id)::text FROM public.observations WHERE id = 99140003), '(device_gps,NO,)',
          'both are written; the changed country clears the region');
SELECT pg_temp.admitted(pg_temp.a()) AS before_moved \gset
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(70), '{"notes": "with moved"}', NULL,
  '{"op": "annotate_point", "at": {"latitude": 60.1, "longitude": 10.1}, "country_code": "SE"}') - 'row',
  '{"status": "conflict", "reason": "point_moved"}', 'annotate_point for another point: conflict / point_moved');
SELECT is((SELECT notes || '/' || country_code FROM public.observations WHERE id = 99140003), 'n0/NO', 'point_moved writes nothing');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(70)), 'point_moved records no receipt');
SELECT is(pg_temp.admitted(pg_temp.a()), :before_moved, 'point_moved charges nothing');

-- Step 9's order: the point binding comes before the release decision.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(71),
  '{"red_list_category": "LC", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Xerula", "species": "radicata", "common_name": null, "sporely_taxon_id": 991409}',
  '{"op": "annotate_point", "at": {"latitude": 60.1, "longitude": 10.1}, "country_code": "SE"}') ->> 'reason',
  'point_moved', 'an out-of-release identity with a point bound elsewhere: point_moved, not refused');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(71)),
          'and no refusal receipt');

-- Full clears.
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(72), '{}', NULL,
  '{"op": "set_point", "latitude": null, "longitude": null, "altitude": null, "accuracy": null, "source": "none", "status": "skipped"}') ->> 'status',
  'updated', 'a full clear with (none, skipped)');
SELECT is((SELECT ROW(gps_latitude, gps_longitude, gps_altitude, gps_accuracy, location_source, location_status, country_code, region_id)::text
             FROM public.observations WHERE id = 99140003),
          '(,,,,none,skipped,,)', 'all four values NULL, the pair as supplied, geography cleared');
UPDATE public.observations SET gps_latitude = 60.1, gps_longitude = 10.1 WHERE id = 99140003;
SELECT is(pg_temp.save(pg_temp.a(), 99140003, pg_temp.ver(99140003), pg_temp.m(73), '{}', NULL,
  '{"op": "set_point", "latitude": null, "longitude": null, "altitude": null, "accuracy": null, "source": null, "status": null}') ->> 'status',
  'updated', 'a full clear with a NULL pair');
SELECT is((SELECT ROW(gps_latitude, location_source, location_status)::text FROM public.observations WHERE id = 99140003),
          '(,,)', 'a NULL pair stays NULL');

-- ===========================================================================
-- §3.1 step 11. The taxon rate guard's 429: nothing recorded.
-- ===========================================================================

UPDATE private.shared_reference_production_policy SET authenticated_requests_per_minute = 1;
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a06', 99140061, 1, pg_temp.m(80),
  '{"red_list_category": "LC", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Amanita", "species": "muscaria", "common_name": null, "sporely_taxon_id": 991401}') ->> 'status',
  'updated', 'the first taxon change within the limit');
-- Seed this actor's bucket for this minute and the next, so the second call is
-- over the limit even if it lands in a new minute.
INSERT INTO private.shared_reference_rate_buckets (actor_hash, window_started_at, request_count)
SELECT encode(extensions.digest(convert_to('user:00000000-0000-4000-8000-0000000d1a06', 'UTF8'), 'sha256'), 'hex'), w, 1
  FROM (SELECT date_trunc('minute', clock_timestamp()) AS m) t,
       unnest(ARRAY[t.m, t.m + interval '1 minute']) w
ON CONFLICT (actor_hash, window_started_at) DO UPDATE SET request_count = GREATEST(private.shared_reference_rate_buckets.request_count, 1);
INSERT INTO r VALUES ('rl', pg_temp.save('00000000-0000-4000-8000-0000000d1a06', 99140061, 2, pg_temp.m(81),
  '{"notes": "rate", "red_list_category": "LC", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Boletus", "species": "edulis", "common_name": null, "sporely_taxon_id": 991402}',
  '{"op": "set_point", "latitude": 60.1, "longitude": 10.1, "altitude": null, "accuracy": null, "source": "manual", "status": "acquired"}'));
SELECT is((SELECT v ->> 'status' || '/' || (v ->> 'reason') FROM r WHERE k = 'rl'), 'rate_limited/taxon_rate',
          'the second taxon change: rate_limited by the taxon guard');
SELECT ok((SELECT (v ->> 'retry_after_seconds')::int BETWEEN 1 AND 60 FROM r WHERE k = 'rl'), 'with retry_after_seconds');
SELECT is(current_setting('response.status', true), '429', 'HTTP 429');
SELECT ok(current_setting('response.headers', true)::jsonb -> 0 ? 'Retry-After', 'with a Retry-After header');
SELECT is((SELECT ROW(row_version, selected_sporely_taxon_id, notes, gps_latitude)::text FROM public.observations WHERE id = 99140061),
          '(2,991401,n0,)', 'nothing of the save was written: not the taxon, the notes or the point');
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(81)), 'no receipt');
SELECT is(pg_temp.admitted('00000000-0000-4000-8000-0000000d1a06'), 1, 'the budget is not charged');
-- The next call in the same transaction, without resetting the response
-- settings first: an admitted save does not keep the earlier 429.
SET LOCAL ROLE authenticated;
SELECT is(public.save_observation(99140061, 2, pg_temp.m(82), '{"notes": "after 429"}') ->> 'status', 'updated',
          'an admitted save after a 429 in the same transaction');
RESET ROLE;
SELECT is(current_setting('response.status', true), '200', 'its HTTP status is 200, not the earlier 429');
SELECT is(current_setting('response.headers', true), '[]', 'and the earlier Retry-After is gone');
UPDATE private.shared_reference_production_policy SET authenticated_requests_per_minute = 60;

-- ===========================================================================
-- §6. Budget, byte bounds, lifetime, purge.
-- ===========================================================================

-- A full window.
UPDATE private.observation_save_budget SET admitted = 600, window_start = now() WHERE user_id = pg_temp.a();
INSERT INTO r VALUES ('b1', pg_temp.save(pg_temp.a(), 99140005, 1, pg_temp.m(90), '{"notes": "over"}'));
SELECT is((SELECT v ->> 'status' || '/' || (v ->> 'reason') FROM r WHERE k = 'b1'), 'rate_limited/save_budget', 'a full budget: rate_limited');
SELECT ok((SELECT (v ->> 'retry_after_seconds')::int BETWEEN 1 AND 3600 FROM r WHERE k = 'b1'), 'Retry-After is the rest of the hour');
SELECT is(current_setting('response.status', true), '429', 'HTTP 429 for the budget');
SELECT is((SELECT notes FROM public.observations WHERE id = 99140005), 'n0', 'a budget refusal writes nothing');
SELECT is(pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}') ->> 'status', 'replay',
          'a replay is answered even with a full budget');
SELECT is(pg_temp.settle(pg_temp.a(), 99140005, pg_temp.m(91)) ->> 'reason', 'save_budget', 'settle is charged against the same budget');
-- The window rolls over.
UPDATE private.observation_save_budget SET window_start = now() - interval '61 minutes' WHERE user_id = pg_temp.a();
SELECT is(pg_temp.save(pg_temp.a(), 99140005, 1, pg_temp.m(92), '{"notes": "b2"}') ->> 'status', 'updated', 'a new window admits again');
SELECT is(pg_temp.admitted(pg_temp.a()), 1, 'the new window starts at one');

-- Byte bounds.
SELECT is(pg_temp.save(pg_temp.a(), 99140005, 2, pg_temp.m(93), jsonb_build_object('notes', repeat('x', 70000))) ->> 'status',
          'updated', 'a save with a 70 kB note');
SELECT is((SELECT COALESCE(acknowledged_image::text, 'none') || '/' || image_bytes FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(93)),
          'none/0', 'an image above 64 KiB is not stored');
SELECT ok(NOT (pg_temp.save(pg_temp.a(), 99140005, 2, pg_temp.m(93), jsonb_build_object('notes', repeat('x', 70000))) -> 'original' ? 'acknowledged_image'),
          'its replay has no acknowledged_image');
UPDATE private.observation_save_budget SET image_bytes = 8388608 - 10 WHERE user_id = pg_temp.a();
SELECT is(pg_temp.save(pg_temp.a(), 99140005, 3, pg_temp.m(94), '{"notes": "b3"}') ->> 'status', 'updated', 'a save near the owner bound');
SELECT is((SELECT image_bytes FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(94)), 0,
          'over the owner''s 8 MiB the image is not stored');
UPDATE private.observation_save_budget SET image_window_start = now() - interval '31 days' WHERE user_id = pg_temp.a();
SELECT is(pg_temp.save(pg_temp.a(), 99140005, 4, pg_temp.m(95), '{"notes": "b4"}') ->> 'status', 'updated', 'a save in a new image window');
SELECT ok((SELECT image_bytes > 0 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(95)), 'the image is stored again');
SELECT is((SELECT b.image_bytes FROM private.observation_save_budget b WHERE b.user_id = pg_temp.a()),
          (SELECT r2.image_bytes::bigint FROM private.observation_save_receipts r2 WHERE r2.mutation_id = pg_temp.m(95)),
          'the new image window counts from this image');

-- Lifetime: receipts live as long as their observation; only the image
-- expires. An image older than 30 days is never served, and receipt inserts
-- clear expired images in bounded batches.
UPDATE private.observation_save_receipts SET created_at = now() - interval '45 days' WHERE mutation_id = pg_temp.m(20);
INSERT INTO r VALUES ('old', pg_temp.save(pg_temp.a(), 99140001, 1, pg_temp.m(20), '{"notes": "n1", "uncertain": true}'));
SELECT is((SELECT v #>> '{original,status}' FROM r WHERE k = 'old'), 'updated', 'a 45-day-old receipt still answers its replay');
SELECT ok(NOT ((SELECT v FROM r WHERE k = 'old') -> 'original' ? 'acknowledged_image'), 'but without the expired image');
SELECT is(pg_temp.settle(pg_temp.a(), 99140001, pg_temp.m(20)) #>> '{original,status}', 'updated',
          'settle of a 45-day-old save still finds its receipt, never abandoned');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a02', 99140021, pg_temp.ver(99140021), pg_temp.m(96), '{"notes": "b"}') ->> 'status', 'updated', 'another owner saves');
UPDATE private.observation_save_receipts SET created_at = now() - interval '40 days' WHERE mutation_id = pg_temp.m(96);
SELECT is(pg_temp.save(pg_temp.a(), 99140005, 5, pg_temp.m(97), '{"notes": "b5"}') ->> 'status', 'updated', 'a save by the owner');
SELECT is((SELECT COALESCE(acknowledged_image::text, 'none') || '/' || image_bytes FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(20)),
          'none/0', 'a receipt insert clears the caller''s expired image');
SELECT is((SELECT COALESCE(acknowledged_image::text, 'none') || '/' || original_status FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(96)),
          'none/updated', 'and another owner''s expired image, keeping the receipt');
-- Bounded batches: 150 expired images for each of two owners.
INSERT INTO private.observation_save_receipts (user_id, mutation_id, observation_id, fingerprint, original_status,
  identity_outcome, acknowledged_row_version, acknowledged_image, image_bytes, created_at)
SELECT o.uid, gen_random_uuid(), o.obs, sha256(convert_to(g::text, 'UTF8')), 'updated', 'none', 1, '{"x": 1}', 8, now() - o.age - g * interval '1 second'
  FROM generate_series(1, 150) g,
       (VALUES (pg_temp.a(), 99140005::bigint, interval '40 days'),
               ('00000000-0000-4000-8000-0000000d1a02'::uuid, 99140021::bigint, interval '60 days')) AS o(uid, obs, age);
SELECT is(pg_temp.save(pg_temp.a(), 99140005, pg_temp.ver(99140005), pg_temp.m(98), '{"notes": "b6"}') ->> 'status', 'updated', 'a save with 300 expired images waiting');
SELECT is((SELECT count(*)::int FROM private.observation_save_receipts WHERE user_id = pg_temp.a() AND acknowledged_image IS NOT NULL
             AND created_at < now() - interval '30 days'), 50, 'the owner pass cleared exactly 100 of the caller''s');
SELECT is((SELECT count(*)::int FROM private.observation_save_receipts WHERE user_id = '00000000-0000-4000-8000-0000000d1a02'
             AND acknowledged_image IS NOT NULL AND created_at < now() - interval '30 days'), 50,
          'the global pass cleared exactly the 100 oldest of anyone''s');
UPDATE private.observation_save_receipts SET created_at = now() - interval '31 days' WHERE mutation_id = pg_temp.m(97);
-- The scheduled purge is bounded: at most batch size * batch count per call,
-- oldest first.
SELECT throws_ok('SELECT private.purge_observation_save_receipt_images(0, 1)', '22023', NULL, 'the purge refuses a batch size of 0');
SELECT throws_ok('SELECT private.purge_observation_save_receipt_images(10001, 1)', '22023', NULL, 'and a batch size above 10000');
SELECT throws_ok('SELECT private.purge_observation_save_receipt_images(1, 1001)', '22023', NULL, 'and more than 1000 batches');
SELECT is(private.purge_observation_save_receipt_images(40, 1), 40, 'one batch of 40 clears exactly 40');
SELECT is((SELECT count(*)::int FROM private.observation_save_receipts WHERE user_id = '00000000-0000-4000-8000-0000000d1a02'
             AND acknowledged_image IS NOT NULL AND created_at < now() - interval '30 days'), 10,
          'the oldest first (the other owner''s 60-day-old images)');
SELECT is(private.purge_observation_save_receipt_images(30, 2), 60, 'two batches of 30 clear exactly 60');
SELECT is(private.purge_observation_save_receipt_images(), 1, 'purge_observation_save_receipt_images clears the rest');
SELECT is(private.purge_observation_save_receipt_images(), 0, 'and then finds nothing');
SELECT ok(EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(97) AND acknowledged_image IS NULL),
          'the receipt itself stays');

-- ===========================================================================
-- §3.6. settle_save_attempt.
-- ===========================================================================

INSERT INTO r VALUES ('s1', pg_temp.settle(pg_temp.a(), 99140006, pg_temp.m(100)));
SELECT is((SELECT v ->> 'status' FROM r WHERE k = 's1'), 'abandoned', 'settle of an unknown id: abandoned');
SELECT is((SELECT (v #>> '{row,row_version}')::bigint FROM r WHERE k = 's1'), 1::bigint, 'with the current row');
SELECT is((SELECT original_status || '/' || COALESCE(encode(fingerprint, 'hex'), 'none') FROM private.observation_save_receipts WHERE mutation_id = pg_temp.m(100)),
          'abandoned/none', 'an abandoned receipt, without a fingerprint');
SELECT is(pg_temp.save(pg_temp.a(), 99140006, 1, pg_temp.m(100), '{"notes": "late"}') - 'row',
          '{"status": "replay", "original": {"reason": null, "status": "abandoned", "release_id": null, "identity_outcome": "none", "acknowledged_row_version": 1}}',
          'a late delivery of a settled id is a replay of abandoned');
SELECT is((SELECT notes FROM public.observations WHERE id = 99140006), 'n0', 'and writes nothing');
SELECT is(pg_temp.settle(pg_temp.a(), 99140006, pg_temp.m(100)) #>> '{original,status}', 'abandoned',
          'a repeated settle returns the abandoned receipt');
SELECT is(pg_temp.save(pg_temp.a(), 99140007, 1, pg_temp.m(100), '{"notes": "elsewhere"}') ->> 'hint', 'mutation_id_reused',
          'a settled id cannot be used on another observation');
SELECT is(pg_temp.save(pg_temp.a(), 99140006, 1, pg_temp.m(101), '{"notes": "s"}') ->> 'status', 'updated', 'a save');
SELECT is(pg_temp.settle(pg_temp.a(), 99140006, pg_temp.m(101)) - 'row' #- '{original,acknowledged_image}',
          '{"status": "receipt", "original": {"reason": null, "status": "updated", "release_id": "tax-2099.12.14-01", "identity_outcome": "none", "acknowledged_row_version": 2}}',
          'settle returns an existing receipt');
SELECT is(pg_temp.settle(pg_temp.a(), 99140002, pg_temp.m(47)) #>> '{original,status}', 'refused',
          'settle recovers a lost refusal');
SELECT is(pg_temp.settle(pg_temp.a(), 99140002, pg_temp.m(47)) #>> '{original,release_id}', 'tax-2099.12.14-01',
          'with its release');
SELECT is(pg_temp.settle(pg_temp.a(), 99140021, pg_temp.m(102)) ->> 'hint', 'not_owner', 'settle on another user''s row: not_owner');
SELECT is(pg_temp.settle(pg_temp.a(), 99140002, pg_temp.m(101)) ->> 'hint', 'mutation_id_reused',
          'settle of an updated id against another of the owner''s observations: mutation_id_reused');
SELECT is(pg_temp.settle(pg_temp.a(), 99140002, pg_temp.m(100)) ->> 'hint', 'mutation_id_reused',
          'settle of an abandoned id against another observation: mutation_id_reused');
SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a02', 99140021, pg_temp.ver(99140021), pg_temp.m(101), '{"notes": "other owner"}') ->> 'status',
          'updated', 'the same UUID is a different id for another owner');
SELECT is(pg_temp.settle('00000000-0000-4000-8000-0000000d1a03', 99140031, pg_temp.m(103)) ->> 'hint', 'sporely_account_suspended',
          'settle applies the writer checks');

-- ===========================================================================
-- §10. Creation: an authenticated INSERT returns version 1; phase 2 runs
-- against version 1; any other write in between makes it conflict.
-- ===========================================================================

SET LOCAL ROLE authenticated;
SELECT pg_temp.request(pg_temp.a(), '{"user-agent": "Mozilla/5.0"}');
WITH o AS (
  INSERT INTO public.observations (user_id, date, sync_key, notes, row_version)
  VALUES (auth.uid(), '2026-12-03', 'd1000000-0000-4000-8000-00000000c001', 'created', 9)
  RETURNING id, row_version)
INSERT INTO r SELECT 'c1', to_jsonb(o) FROM o;
WITH o AS (
  INSERT INTO public.observations (user_id, date, sync_key, notes)
  VALUES (auth.uid(), '2026-12-03', 'd1000000-0000-4000-8000-00000000c002', 'created')
  RETURNING id, row_version)
INSERT INTO r SELECT 'c2', to_jsonb(o) FROM o;
WITH o AS (
  INSERT INTO public.observations (user_id, date, sync_key, notes, region_id)
  VALUES (auth.uid(), '2026-12-03', 'd1000000-0000-4000-8000-00000000c003', 'created', 'd1-no-r1')
  RETURNING id, row_version)
INSERT INTO r SELECT 'c3', to_jsonb(o) FROM o;
RESET ROLE;
SELECT is((SELECT (v ->> 'row_version')::int FROM r WHERE k = 'c1'), 1, 'an authenticated INSERT returns row_version 1, whatever it supplied');
SELECT is(pg_temp.save(pg_temp.a(), (SELECT (v ->> 'id')::bigint FROM r WHERE k = 'c1'), 1, pg_temp.m(130),
  '{"red_list_category": "LC", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Boletus", "species": "edulis", "common_name": null, "sporely_taxon_id": 991402}') ->> 'status',
  'updated', 'phase 2 against version 1 applies');
SELECT is(pg_temp.save(pg_temp.a(), (SELECT (v ->> 'id')::bigint FROM r WHERE k = 'c2'), 1, pg_temp.m(131),
  '{"red_list_category": "VU", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Xerula", "species": "radicata", "common_name": null, "sporely_taxon_id": 991409}') ->> 'status',
  'refused', 'a refused phase 2');
SELECT is((SELECT ROW(row_version, genus, selected_sporely_taxon_id, red_list_category, species_guess)::text FROM public.observations
            WHERE id = (SELECT (v ->> 'id')::bigint FROM r WHERE k = 'c2')),
          '(1,,,,)', 'leaves identity, assessment and species_guess empty at version 1');
UPDATE public.public_regions SET id = 'd1-no-r1b' WHERE id = 'd1-no-r1';
SELECT is(pg_temp.ver((SELECT (v ->> 'id')::bigint FROM r WHERE k = 'c3')), 2::bigint,
          'a region id cascade moves the version');
SELECT is(pg_temp.save(pg_temp.a(), (SELECT (v ->> 'id')::bigint FROM r WHERE k = 'c3'), 1, pg_temp.m(132),
  '{"red_list_category": "LC", "red_list_categories_json": {}}',
  '{"action": "set_sporely", "genus": "Boletus", "species": "edulis", "common_name": null, "sporely_taxon_id": 991402}') ->> 'status',
  'conflict', 'so the frozen version-1 phase 2 conflicts');

-- ===========================================================================
-- §6. Erasure.
-- ===========================================================================

SELECT is(pg_temp.save(pg_temp.a(), 99140007, 1, pg_temp.m(110), '{"notes": "to delete"}') ->> 'status', 'updated', 'a receipt for a row about to go');
DELETE FROM public.observations WHERE id = 99140007;
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE observation_id = 99140007),
          'receipts cascade with the observation');
SELECT is(pg_temp.settle(pg_temp.a(), 99140007, pg_temp.m(110)) ->> 'hint', 'not_owner', 'settle of a deleted row: not_owner');

SELECT is(pg_temp.save('00000000-0000-4000-8000-0000000d1a07', 99140071, 1, pg_temp.m(111), '{"notes": "e"}') ->> 'status', 'updated', 'the erasure user saves');
SELECT ok(EXISTS (SELECT 1 FROM private.observation_save_budget WHERE user_id = '00000000-0000-4000-8000-0000000d1a07'), 'they have a budget row');
DELETE FROM public.profiles WHERE id = '00000000-0000-4000-8000-0000000d1a07';
SELECT ok(NOT EXISTS (SELECT 1 FROM private.observation_save_receipts WHERE user_id = '00000000-0000-4000-8000-0000000d1a07')
          AND NOT EXISTS (SELECT 1 FROM private.observation_save_budget WHERE user_id = '00000000-0000-4000-8000-0000000d1a07'),
          'deleting the profile (the erasure plan''s delete_profile stage) removes receipts and budget');

SELECT * FROM finish();
ROLLBACK;
