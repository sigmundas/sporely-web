-- pgTAP coverage for 20261217120000_enforce_observation_save_rpc.sql
-- (sync-integrity D5, deletion item 18). Plan: sporely-py
-- docs/plans/active/2026-12-14-sync-integrity-audit.md §7.2, §9 D5.
--
-- Proves, in one rolled-back transaction:
--   * effective privileges (has_*_privilege, so PUBLIC and membership count):
--     anon holds nothing on public.observations; authenticated holds UPDATE
--     on exactly image_key and thumb_key, plus table SELECT, INSERT, DELETE;
--     service_role keeps table UPDATE;
--   * a direct UPDATE as authenticated (the owner, a web request) is refused
--     with 42501 for every column of every D0 column set (scalar, identity,
--     derived, point, geography, server, outside), except the cover pair,
--     and leaves the row unchanged; anon is refused too;
--   * the cover pair is still updatable by the owner, only on the owner's
--     rows, and does not move row_version; SELECT ... FOR UPDATE works;
--   * INSERT and DELETE as the owner still work;
--   * save_observation still saves scalars, a plain-name identity and a
--     location as the owner; settle_save_attempt still answers;
--   * the old writers (set_observation_identification_v2,
--     set_observation_selected_taxon_v2, set_observation_location) are not
--     executable by anon or authenticated and refuse a call with 42501;
--     service_role keeps what it had; every function that updates
--     observations is a reviewed one (pinned list, and body hashes of the two
--     media cores clients reach through public wrappers);
--   * service_role and definer paths still write: a service_role content
--     UPDATE (admin-ops hide), the child-touch trigger (an image insert by the
--     owner), and the ban cascade (media_version bump);
--   * the desktop write stop lists exactly the released pre-D3 desktops, a
--     listed build is refused with the clear upgrade stop on INSERT, the cover
--     and save_observation, and an unlisted version is not.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SELECT no_plan();

-- ---------------------------------------------------------------------------
-- Fixtures. Fake people, example.test addresses, no coordinates of anyone.
-- ---------------------------------------------------------------------------

INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000d5a01', 'authenticated', 'authenticated', 'd5-owner@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d5a02', 'authenticated', 'authenticated', 'd5-other@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d5a03', 'authenticated', 'authenticated', 'd5-banned@example.test', '{}', now(), now());

INSERT INTO public.profiles (id, username, display_name, is_banned) VALUES
  ('00000000-0000-4000-8000-0000000d5a01', 'd5_owner', 'D5 Owner', false),
  ('00000000-0000-4000-8000-0000000d5a02', 'd5_other', 'D5 Other', false),
  ('00000000-0000-4000-8000-0000000d5a03', 'd5_banned', 'D5 Banned', false);

INSERT INTO public.observations (id, user_id, date, visibility, is_draft, notes) OVERRIDING SYSTEM VALUE VALUES
  (99170001, '00000000-0000-4000-8000-0000000d5a01', '2026-12-01', 'private', false, 'n0'),  -- direct writes
  (99170002, '00000000-0000-4000-8000-0000000d5a01', '2026-12-01', 'private', false, 'n0'),  -- save_observation
  (99170003, '00000000-0000-4000-8000-0000000d5a02', '2026-12-01', 'private', false, 'n0'),  -- another owner
  (99170004, '00000000-0000-4000-8000-0000000d5a01', '2026-12-01', 'private', false, 'n0'),  -- service/definer
  (99170005, '00000000-0000-4000-8000-0000000d5a03', '2026-12-01', 'private', false, 'n0'),  -- ban cascade
  (99170006, '00000000-0000-4000-8000-0000000d5a01', '2026-12-01', 'private', false, 'n0');  -- write stop

-- ---------------------------------------------------------------------------
-- Helpers: one statement as PostgREST would run it ('OK:<rows>' or
-- '<sqlstate>:<hint>').
-- ---------------------------------------------------------------------------

CREATE FUNCTION pg_temp.request(p_user uuid, p_role text, p_headers jsonb)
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

CREATE FUNCTION pg_temp.run(p_user uuid, p_role text, p_sql text,
  p_headers jsonb DEFAULT '{"user-agent": "Mozilla/5.0 test"}')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE n bigint; st text; h text;
BEGIN
  PERFORM pg_temp.request(p_user, p_role, p_headers);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RESET ROLE;
  RETURN 'OK:' || n;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT;
  RETURN st || ':' || COALESCE(h, '');
END $$;

-- A JSON answer of an RPC, or {"error": sqlstate, "hint": hint}.
CREATE FUNCTION pg_temp.rpc(p_user uuid, p_role text, p_sql text,
  p_headers jsonb DEFAULT '{"user-agent": "Mozilla/5.0 test"}')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb; st text; h text;
BEGIN
  PERFORM pg_temp.request(p_user, p_role, p_headers);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql INTO r;
  RESET ROLE;
  RETURN r;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT;
  RETURN jsonb_build_object('error', st, 'hint', NULLIF(h, ''));
END $$;

CREATE FUNCTION pg_temp.owner() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-0000000d5a01'::uuid $$;
CREATE FUNCTION pg_temp.ver(p_id bigint) RETURNS bigint LANGUAGE sql AS $$
  SELECT row_version FROM public.observations WHERE id = p_id $$;

-- Every column of public.observations with its D0 disposition.
CREATE TEMP TABLE cols AS
SELECT a.attname::text AS col, d.disposition
  FROM pg_attribute a
  LEFT JOIN private.observation_column_dispositions() d ON d.column_name = a.attname::text
 WHERE a.attrelid = 'public.observations'::regclass AND a.attnum > 0 AND NOT a.attisdropped;

SELECT is((SELECT count(*)::int FROM cols WHERE disposition IS NULL), 0,
  'every column of public.observations has a D0 disposition, so the column sets below cover the table');

-- ---------------------------------------------------------------------------
-- 1. Effective privileges.
-- ---------------------------------------------------------------------------

SELECT is((SELECT string_agg(col, ',' ORDER BY col) FROM cols
            WHERE has_column_privilege('authenticated', 'public.observations', col, 'UPDATE')),
          'image_key,thumb_key',
          'authenticated holds UPDATE on exactly the cover pair');
SELECT is((SELECT count(*)::int FROM cols
            WHERE has_column_privilege('anon', 'public.observations', col, 'SELECT, INSERT, UPDATE, REFERENCES')),
          0, 'anon holds no column privilege');
SELECT is((SELECT count(*)::int FROM cols
            WHERE has_column_privilege('public', 'public.observations', col, 'SELECT, INSERT, UPDATE, REFERENCES')),
          0, 'PUBLIC holds no column privilege');
SELECT ok(NOT has_table_privilege('authenticated', 'public.observations', 'UPDATE'),
  'authenticated holds no table-level UPDATE');
SELECT ok(has_table_privilege('authenticated', 'public.observations', 'SELECT')
          AND has_table_privilege('authenticated', 'public.observations', 'INSERT')
          AND has_table_privilege('authenticated', 'public.observations', 'DELETE'),
  'authenticated keeps table SELECT, INSERT and DELETE');
SELECT ok(NOT has_table_privilege('authenticated', 'public.observations', 'TRUNCATE, REFERENCES, TRIGGER'),
  'authenticated holds no TRUNCATE, REFERENCES or TRIGGER');
SELECT ok(NOT has_table_privilege('anon', 'public.observations',
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'anon holds no table privilege');
SELECT ok(has_table_privilege('service_role', 'public.observations', 'UPDATE'),
  'service_role keeps table UPDATE');

-- The raw ACL agrees: no table-level UPDATE item for a client role.
SELECT is((SELECT count(*)::int
             FROM pg_class c, aclexplode(c.relacl) a
            WHERE c.oid = 'public.observations'::regclass
              AND a.privilege_type = 'UPDATE'
              AND (a.grantee = 0 OR a.grantee IN ('anon'::regrole, 'authenticated'::regrole))),
          0, 'relacl has no UPDATE item for PUBLIC, anon or authenticated');

-- The old writers and the D1 RPCs.
SELECT is((SELECT string_agg(f || ' ' || r, ', ' ORDER BY f, r)
             FROM unnest(ARRAY[
                    'public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)',
                    'public.set_observation_selected_taxon_v2(bigint, bigint)',
                    'public.set_observation_location(bigint, double precision, double precision, real, real, text, text)']) f,
                  unnest(ARRAY['public', 'anon', 'authenticated']) r
            WHERE has_function_privilege(r, f, 'EXECUTE')),
          NULL, 'no client role (or PUBLIC) can execute the three old observation writers');
SELECT ok(has_function_privilege('service_role',
            'public.set_observation_identification_v2(bigint, bigint, text, text, text, text, text, boolean, text, text, text)', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.set_observation_selected_taxon_v2(bigint, bigint)', 'EXECUTE')
          AND NOT has_function_privilege('service_role',
            'public.set_observation_location(bigint, double precision, double precision, real, real, text, text)', 'EXECUTE'),
  'service_role keeps exactly what it had on the old writers');
SELECT ok(has_function_privilege('authenticated', 'public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.settle_save_attempt(bigint, uuid)', 'EXECUTE')
          AND has_function_privilege('authenticated', 'public.get_active_taxonomy_release()', 'EXECUTE'),
  'authenticated can execute save_observation, settle_save_attempt and get_active_taxonomy_release');
SELECT ok(NOT has_function_privilege('anon', 'public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.settle_save_attempt(bigint, uuid)', 'EXECUTE'),
  'anon cannot execute the save RPCs');

-- No other function a client role can execute writes observations: every
-- function whose body updates public.observations is either a trigger
-- function (not callable) or out of reach of anon and authenticated.
SELECT is((SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text)
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND p.prosrc ~* 'update\s+(public\.)?observations\M'
              AND p.prorettype <> 'trigger'::regtype
              AND p.oid <> 'public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)'::regprocedure
              AND (has_function_privilege('anon', p.oid, 'EXECUTE')
                   OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))),
          NULL, 'no client-executable function but save_observation updates observations');

-- That check sees only the body of the function holding the grant. A public
-- wrapper can reach a private definer core (release_observation_image_bytes
-- calls private.release_observation_image_bytes_core, which clears the cover
-- pair). So every non-trigger function whose body updates observations is
-- pinned by name, and the two cores clients reach through a wrapper by body
-- hash: a new writer, or a changed core, fails here and must be reviewed for
-- what it writes (cover and media columns only, never versioned content).
SELECT is((SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text COLLATE "C")
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND p.prosrc ~* 'update\s+(public\.)?observations\M'
              AND p.prorettype <> 'trigger'::regtype),
          'private.claim_tombstoned_image_purge_core(uuid,bigint,integer), '
          'private.release_observation_image_bytes_core(uuid,bigint,text,text,text), '
          'private.retired_resolution_repair_apply(text), '
          'private.taxon_identity_repair_apply(text), '
          'save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb), '
          'set_observation_identification_v2(bigint,bigint,text,text,text,text,text,boolean,text,text,text), '
          'set_observation_location(bigint,double precision,double precision,real,real,text,text), '
          'set_observation_selected_taxon_v2(bigint,bigint), '
          'taxonomy_v3.link_observations_to_resolution()',
          'the reviewed inventory of functions that update observations');
SELECT is((SELECT string_agg(p.proname || '=' || md5(p.prosrc), ', ' ORDER BY p.proname)
             FROM pg_proc p
            WHERE p.oid IN ('private.claim_tombstoned_image_purge_core(uuid,bigint,integer)'::regprocedure,
                            'private.release_observation_image_bytes_core(uuid,bigint,text,text,text)'::regprocedure)),
          'claim_tombstoned_image_purge_core=e7261235321e2f7233232d6faef27598, '
          'release_observation_image_bytes_core=6a54bf65e51206acc0ccc8e9cf23a9c0',
          'the client-reachable media cores are the reviewed bodies (cover pair only)');
SELECT ok(NOT has_function_privilege('anon', 'taxonomy_v3.link_observations_to_resolution()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'taxonomy_v3.link_observations_to_resolution()', 'EXECUTE'),
  'the taxonomy_v3 linker is not client-executable');

-- ---------------------------------------------------------------------------
-- 2. Direct UPDATE, per column set.
-- ---------------------------------------------------------------------------

-- Each column assigned its own value, as the owner from a clean web request.
-- id is GENERATED ALWAYS and can only be set to DEFAULT; it is refused too.
CREATE TEMP TABLE direct AS
SELECT col, disposition,
       pg_temp.run(pg_temp.owner(), 'authenticated',
         CASE WHEN col = 'id' THEN 'UPDATE public.observations SET id = DEFAULT WHERE id = 99170001'
              ELSE format('UPDATE public.observations SET %1$I = %1$I WHERE id = 99170001', col) END) AS outcome
  FROM cols;

SELECT is((SELECT string_agg(col || '=' || outcome, ', ' ORDER BY col) FROM direct
            WHERE disposition = d.disposition AND col NOT IN ('image_key', 'thumb_key')
              AND outcome <> '42501:'),
          NULL, format('every %s column: a direct owner UPDATE is refused with 42501', d.disposition))
  FROM (VALUES ('scalar'), ('identity'), ('derived'), ('point'), ('geography'), ('server'), ('outside')) d(disposition);

SELECT is((SELECT count(*)::int FROM direct WHERE disposition = d.disposition), d.n,
          format('the %s set has its %s columns', d.disposition, d.n))
  FROM (VALUES ('scalar', 40), ('identity', 9), ('derived', 1), ('point', 6), ('geography', 2)) d(disposition, n);

SELECT is((SELECT string_agg(col || '=' || outcome, ', ' ORDER BY col) FROM direct
            WHERE col IN ('image_key', 'thumb_key')),
          'image_key=OK:1, thumb_key=OK:1', 'the cover pair stays directly updatable by the owner');

-- A whole-form PATCH, as a pre-D2 web or a pre-D3 desktop sends it.
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET notes = 'legacy', visibility = 'public', genus = 'Amanita', gps_latitude = 60.5 WHERE id = 99170001$$),
          '42501:', 'a legacy whole-form PATCH is refused with 42501');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET notes = 'legacy', image_key = NULL WHERE id = 99170001$$),
          '42501:', 'a content column beside the cover pair is refused as a whole');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET notes = 'legacy' WHERE id = 99170001$$, '{"user-agent": "python-requests/2.32", "x-sporely-sync-identity": "2", "x-sporely-client-version": "1.2.0-unlisted"}'),
          '42501:', 'a content PATCH from an unlisted desktop version is refused with 42501 too');
SELECT is(pg_temp.run(NULL, 'anon', $$UPDATE public.observations SET notes = 'anon' WHERE id = 99170001$$),
          '42501:', 'anon UPDATE is refused');
SELECT is(pg_temp.run(NULL, 'anon', $$UPDATE public.observations SET image_key = NULL WHERE id = 99170001$$),
          '42501:', 'anon cannot update the cover pair');
SELECT is((SELECT notes || ',' || visibility || ',' || COALESCE(genus, '') || ',' || row_version
             FROM public.observations WHERE id = 99170001),
          'n0,private,,1', 'the refused writes changed nothing');

-- The cover pair.
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET image_key = NULL, thumb_key = NULL WHERE id = 99170003$$),
          'OK:0', 'the cover update matches no row of another owner (RLS)');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations
                 SET image_key = '00000000-0000-4000-8000-0000000d5a01/d5/f.webp',
                     thumb_key = '00000000-0000-4000-8000-0000000d5a01/d5/thumb_f.webp'
               WHERE id = 99170001 AND image_key IS NULL AND thumb_key IS NULL$$),
          'OK:1', 'the NULL-conditioned cover fill (web images.js) still runs');
SELECT is((SELECT image_key || ' ' || thumb_key FROM public.observations WHERE id = 99170001),
          '00000000-0000-4000-8000-0000000d5a01/d5/f.webp 00000000-0000-4000-8000-0000000d5a01/d5/thumb_f.webp',
          'and the owner-prefixed cover keys are stored');
SELECT is(pg_temp.ver(99170001), 1::bigint, 'a cover update does not move row_version');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET image_key = NULL, thumb_key = NULL WHERE id = 99170001$$),
          'OK:1', 'the cover can be cleared again (after an image delete, find_detail.js)');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$SELECT 1 FROM public.observations WHERE id = 99170001 FOR UPDATE$$),
          'OK:1', 'SELECT ... FOR UPDATE by the owner still works');

-- INSERT and DELETE are unchanged.
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$INSERT INTO public.observations (user_id, date, visibility, is_draft, sync_key)
              VALUES ('00000000-0000-4000-8000-0000000d5a01', '2026-12-02', 'private', false, 'd5000000-0000-4000-8000-00000000c001')$$),
          'OK:1', 'the owner can still create an observation (direct INSERT, D0 §10)');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$DELETE FROM public.observations WHERE sync_key = 'd5000000-0000-4000-8000-00000000c001'$$),
          'OK:1', 'and still delete it (deletion is its own design)');

-- ---------------------------------------------------------------------------
-- 3. save_observation still works.
-- ---------------------------------------------------------------------------

SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170002, 1, 'd5000000-0000-4000-8000-00000000a001', '{"notes": "saved", "visibility": "friends"}', NULL, NULL)$$) ->> 'status',
          'updated', 'save_observation saves scalar inputs');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170002, 2, 'd5000000-0000-4000-8000-00000000a002',
                '{"red_list_category": null, "red_list_categories_json": null}',
                '{"action": "clear", "genus": "Amanita", "species": "muscaria", "common_name": null}', NULL)$$) ->> 'status',
          'updated', 'save_observation saves a plain-name identity');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170002, 3, 'd5000000-0000-4000-8000-00000000a003', '{}', NULL,
                '{"op": "set_point", "latitude": 60.5, "longitude": 10.5, "altitude": null, "accuracy": null, "source": null, "status": null}')$$) ->> 'status',
          'updated', 'save_observation saves a location (set_observation_location is revoked)');
SELECT is((SELECT notes || ',' || visibility || ',' || genus || ' ' || species || ',' || species_guess || ',' || gps_latitude || ',' || row_version
             FROM public.observations WHERE id = 99170002),
          'saved,friends,Amanita muscaria,Amanita muscaria,60.5,4', 'the three saves landed, each bumping row_version');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170002, 1, 'd5000000-0000-4000-8000-00000000a004', '{"notes": "stale"}', NULL, NULL)$$) ->> 'status',
          'conflict', 'a stale expected version is still a conflict');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.settle_save_attempt(99170002, 'd5000000-0000-4000-8000-00000000a001')$$) ->> 'status',
          'receipt', 'settle_save_attempt still answers');
SELECT is(pg_temp.rpc(NULL, 'anon',
            $$SELECT public.save_observation(99170002, 4, 'd5000000-0000-4000-8000-00000000a005', '{"notes": "anon"}', NULL, NULL)$$) ->> 'error',
          '42501', 'anon cannot call save_observation');

-- ---------------------------------------------------------------------------
-- 4. The old writers refuse a client call.
-- ---------------------------------------------------------------------------

SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT to_jsonb(public.set_observation_location(99170001, 60.5, 10.5, NULL, NULL, NULL, NULL))$$) ->> 'error',
          '42501', 'set_observation_location: refused for authenticated');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT to_jsonb(public.set_observation_selected_taxon_v2(99170001, NULL))$$) ->> 'error',
          '42501', 'set_observation_selected_taxon_v2: refused for authenticated');
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT to_jsonb(public.set_observation_identification_v2(99170001, NULL, 'unresolved', NULL, NULL, NULL, NULL, true, 'Amanita', NULL, NULL))$$) ->> 'error',
          '42501', 'set_observation_identification_v2: refused for authenticated');
SELECT is(pg_temp.rpc(NULL, 'anon',
            $$SELECT to_jsonb(public.set_observation_location(99170001, 60.5, 10.5, NULL, NULL, NULL, NULL))$$) ->> 'error',
          '42501', 'set_observation_location: refused for anon');
SELECT is((SELECT COALESCE(gps_latitude::text, '') || ',' || COALESCE(genus, '') || ',' || row_version FROM public.observations WHERE id = 99170001),
          ',,1', 'the refused calls changed nothing');

-- ---------------------------------------------------------------------------
-- 5. service_role and definer paths.
-- ---------------------------------------------------------------------------

SELECT is(pg_temp.run(NULL, 'service_role',
            $$UPDATE public.observations SET visibility = 'private', spore_data_visibility = 'private', notes = 'hidden' WHERE id = 99170004$$, NULL),
          'OK:1', 'service_role still updates content columns (admin-ops hide)');
SELECT is(pg_temp.ver(99170004), 2::bigint, 'and the version trigger records it');

-- An older updated_at, so the touch is observable (the updated_at trigger is
-- paused for this seed only).
ALTER TABLE public.observations DISABLE TRIGGER trg_observations_updated_at;
UPDATE public.observations SET updated_at = now() - interval '1 day' WHERE id = 99170004;
ALTER TABLE public.observations ENABLE TRIGGER trg_observations_updated_at;
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$INSERT INTO public.observation_images (observation_id, user_id, image_type) VALUES (99170004, '00000000-0000-4000-8000-0000000d5a01', 'microscope')$$),
          'OK:1', 'an image insert by the owner runs the definer child-touch UPDATE of its observation');
SELECT is((SELECT updated_at FROM public.observations WHERE id = 99170004), now(),
          'the child touch advanced the observation''s updated_at');
SELECT is(pg_temp.ver(99170004), 2::bigint, 'the child touch does not move row_version');

SELECT is(pg_temp.run(NULL, 'service_role',
            $$UPDATE public.profiles SET is_banned = true WHERE id = '00000000-0000-4000-8000-0000000d5a03'$$, NULL),
          'OK:1', 'a ban by service_role runs the cascade over the banned owner''s observations');
SELECT is((SELECT media_version || ',' || row_version FROM public.observations WHERE id = 99170005),
          '2,1', 'the ban cascade bumped media_version and not row_version');

-- ---------------------------------------------------------------------------
-- 6. The desktop write stop: released desktops that predate D3.
-- ---------------------------------------------------------------------------

SELECT is((SELECT string_agg(v, ',' ORDER BY v) FROM unnest(ARRAY['0.9.26', '0.9.27', '0.9.28', '0.9.29', '0.9.30', '1.0.0', '1.0.1']) v
            WHERE NOT EXISTS (SELECT 1 FROM private.sync_client_write_block b WHERE b.client_version = v)),
          NULL, 'the write stop lists every released desktop that predates D3 (with any reason)');
SELECT is((SELECT count(*)::int FROM private.sync_client_write_block
            WHERE reason LIKE 'D5 (20261217120000):%'
              AND client_version NOT IN ('0.9.26', '0.9.27', '0.9.28', '0.9.29', '0.9.30', '1.0.0', '1.0.1')),
          0, 'and D5 listed nothing else');

CREATE TEMP TABLE desk(version text, headers jsonb);
INSERT INTO desk VALUES
  ('1.0.1', '{"user-agent": "python-requests/2.32", "x-sporely-sync-identity": "2", "x-sporely-client-version": "1.0.1"}'),
  ('0.9.26', '{"user-agent": "python-requests/2.32", "x-sporely-sync-identity": "2", "x-sporely-client-version": "0.9.26"}'),
  ('1.2.0', '{"user-agent": "python-requests/2.32", "x-sporely-sync-identity": "2", "x-sporely-client-version": "1.2.0-unlisted"}');

SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$INSERT INTO public.observations (user_id, date, visibility, is_draft, sync_key)
              VALUES ('00000000-0000-4000-8000-0000000d5a01', '2026-12-02', 'private', false, 'd5000000-0000-4000-8000-00000000c002')$$,
            headers),
          'P0001:sporely_upgrade_required', format('desktop %s: a create is refused with the upgrade stop', version))
  FROM desk WHERE version IN ('1.0.1', '0.9.26');
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET image_key = NULL, thumb_key = NULL WHERE id = 99170006$$, headers),
          'P0001:sporely_upgrade_required', 'desktop 1.0.1: a cover update is refused with the upgrade stop')
  FROM desk WHERE version = '1.0.1';
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$DELETE FROM public.observations WHERE id = 99170006$$, headers),
          'P0001:sporely_upgrade_required', 'desktop 1.0.1: a delete is refused with the upgrade stop')
  FROM desk WHERE version = '1.0.1';
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$UPDATE public.observations SET notes = 'old desktop' WHERE id = 99170006$$, headers),
          '42501:', 'desktop 1.0.1: a content PATCH fails on the privilege first (42501, not a sign-in word)')
  FROM desk WHERE version = '1.0.1';
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170006, 1, 'd5000000-0000-4000-8000-00000000a010', '{"notes": "listed"}', NULL, NULL)$$,
            headers) ->> 'hint',
          'sporely_upgrade_required', 'desktop 1.0.1: save_observation is refused with the upgrade stop')
  FROM desk WHERE version = '1.0.1';
SELECT is(pg_temp.run(pg_temp.owner(), 'authenticated',
            $$INSERT INTO public.observations (user_id, date, visibility, is_draft, sync_key)
              VALUES ('00000000-0000-4000-8000-0000000d5a01', '2026-12-02', 'private', false, 'd5000000-0000-4000-8000-00000000c003')$$,
            headers),
          'OK:1', 'an unlisted desktop version still creates')
  FROM desk WHERE version = '1.2.0';
SELECT is(pg_temp.rpc(pg_temp.owner(), 'authenticated',
            $$SELECT public.save_observation(99170006, 1, 'd5000000-0000-4000-8000-00000000a011', '{"notes": "unlisted"}', NULL, NULL)$$,
            headers) ->> 'status',
          'updated', 'and still saves through save_observation')
  FROM desk WHERE version = '1.2.0';

SELECT * FROM finish();
ROLLBACK;
