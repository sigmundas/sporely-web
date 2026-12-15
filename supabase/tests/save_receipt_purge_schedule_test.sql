-- 20261214130000: the scheduled receipt-image purge and its monitoring.
-- Runs inside BEGIN ... ROLLBACK (scripts/test-db-local.sh).

SELECT no_plan();

-- ---------------------------------------------------------------------------
-- The job.
-- ---------------------------------------------------------------------------

SELECT is((SELECT count(*)::int FROM cron.job WHERE jobname = 'observation-save-receipt-image-purge'), 1,
          'one cron job purges receipt images');
SELECT is((SELECT schedule || ' / ' || command || ' / ' || active::text FROM cron.job
            WHERE jobname = 'observation-save-receipt-image-purge'),
          '41 * * * * / SELECT private.purge_observation_save_receipt_images(500, 20) / true',
          'hourly, bounded (500 x 20), active');

-- ---------------------------------------------------------------------------
-- Privileges: nothing new is reachable by an API role; the moved core is not
-- either, so the public wrapper (and its gate) is the only way in.
-- ---------------------------------------------------------------------------

SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), r || ' cannot execute ' || f)
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'public']) r,
       unnest(ARRAY['private.observation_save_receipt_purge_status(timestamptz)',
                    'private.observation_save_receipt_purge_warnings(jsonb,timestamptz)',
                    'private.admin_sync_health_core(text)',
                    'private.purge_observation_save_receipt_images(integer,integer)']) f;
SELECT is((SELECT string_agg(f, ',' ORDER BY f) FROM unnest(ARRAY['public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb)',
             'public.settle_save_attempt(bigint,uuid)', 'public.get_active_taxonomy_release()']) f
            WHERE has_function_privilege('authenticated', f, 'EXECUTE')
              AND NOT has_function_privilege('anon', f, 'EXECUTE')
              AND NOT has_function_privilege('service_role', f, 'EXECUTE')), 
          'public.get_active_taxonomy_release(),public.save_observation(bigint,bigint,uuid,jsonb,jsonb,jsonb),public.settle_save_attempt(bigint,uuid)',
          'the three D1 RPCs are executable by authenticated only, granted by this migration');
SELECT is((SELECT prosecdef::text || ' ' || proconfig::text || ' ' || provolatile::text || ' ' || proowner::regrole::text
             FROM pg_proc WHERE oid = 'public.admin_sync_health(text)'::regprocedure),
          'true {"search_path=\"\""} s postgres', 'the wrapper keeps the definer, search_path, STABLE and owner');
SELECT is((SELECT proowner::regrole::text || ' ' || prosecdef::text FROM pg_proc
            WHERE oid = 'private.observation_save_receipt_purge_status(timestamptz)'::regprocedure),
          'postgres true', 'the status reader runs as postgres (cron tables)');

-- ---------------------------------------------------------------------------
-- Warning rules (pure).
-- ---------------------------------------------------------------------------

CREATE FUNCTION pg_temp.wkeys(p jsonb) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(string_agg((e ->> 'key') || ':' || (e ->> 'severity'), ',' ORDER BY e ->> 'key'), '')
    FROM jsonb_array_elements(private.observation_save_receipt_purge_warnings(p, '2026-12-15 12:00+00')) e
$$;

SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true, "last_finished_run": null,
                          "last_succeeded_at": null, "oldest_image_at": null, "overdue_images": 0}'),
          '', 'scheduled, no run yet, no image: no warning');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true, "last_finished_run": null,
                          "last_succeeded_at": null, "oldest_image_at": "2026-12-15 10:00+00", "overdue_images": 0}'),
          '', 'no run yet, an image two hours old: no warning (first run due)');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true, "last_finished_run": null,
                          "last_succeeded_at": null, "oldest_image_at": "2026-12-15 08:00+00", "overdue_images": 0}'),
          'save_receipt_purge_stalled:watch', 'no finished run ever, an image over three hours old: watch');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true,
                          "last_finished_run": {"status": "succeeded", "start_time": "2026-12-15 11:41+00"},
                          "last_succeeded_at": "2026-12-15 11:41+00", "overdue_images": 0}'),
          '', 'a recent success: no warning');
SELECT is(pg_temp.wkeys('{"job_count": 0, "job_active": false, "job_configured": false, "overdue_images": 0}'),
          'save_receipt_purge_not_scheduled:warning', 'no job: warning');
SELECT is(pg_temp.wkeys('{"job_count": 2, "job_active": true, "job_configured": true, "overdue_images": 0}'),
          'save_receipt_purge_not_scheduled:warning', 'two jobs: warning');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": false, "job_configured": true, "overdue_images": 0}'),
          'save_receipt_purge_not_scheduled:warning', 'an inactive job: warning');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": false, "overdue_images": 0}'),
          'save_receipt_purge_not_scheduled:warning', 'a job whose schedule or command drifted: warning');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true,
                          "last_finished_run": {"status": "failed", "start_time": null, "message": "boom"},
                          "last_succeeded_at": "2026-12-15 06:41+00", "overdue_images": 0}'),
          'save_receipt_purge_failed:warning', 'the last run failed (no start time): warning, not also stalled');
SELECT ok((SELECT e ->> 'message' LIKE '%boom%'
             FROM jsonb_array_elements(private.observation_save_receipt_purge_warnings(
               '{"job_count": 1, "job_active": true, "job_configured": true,
                 "last_finished_run": {"status": "failed", "message": "boom"}}',
               '2026-12-15 12:00+00')) e),
          'the failure warning carries the run''s message');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true,
                          "last_finished_run": {"status": "succeeded", "start_time": "2026-12-15 08:41+00"},
                          "last_succeeded_at": "2026-12-15 08:41+00", "overdue_images": 0}'),
          'save_receipt_purge_stalled:watch', 'no finished run for over three hours: watch');
SELECT is(pg_temp.wkeys('{"job_count": 1, "job_active": true, "job_configured": true,
                          "last_succeeded_at": "2026-12-15 11:41+00", "overdue_images": 3,
                          "oldest_overdue_at": "2026-11-10 00:00+00"}'),
          'save_receipt_images_overdue:warning', 'images kept past 30 days: warning');

-- ---------------------------------------------------------------------------
-- The status reader on real rows.
-- ---------------------------------------------------------------------------

INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000d1c01', 'authenticated', 'authenticated', 'purge-owner@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1c02', 'authenticated', 'authenticated', 'purge-admin@example.test', '{}', now(), now()),
  ('00000000-0000-4000-8000-0000000d1c03', 'authenticated', 'authenticated', 'purge-plain@example.test', '{}', now(), now());
INSERT INTO public.profiles (id, username, display_name, is_banned, is_admin) VALUES
  ('00000000-0000-4000-8000-0000000d1c01', 'purge_owner', 'Purge Owner', false, false),
  ('00000000-0000-4000-8000-0000000d1c02', 'purge_admin', 'Purge Admin', false, true),
  ('00000000-0000-4000-8000-0000000d1c03', 'purge_plain', 'Purge Plain', false, false)
ON CONFLICT (id) DO UPDATE SET is_admin = EXCLUDED.is_admin;
INSERT INTO public.observations (id, user_id, date, visibility, is_draft) OVERRIDING SYSTEM VALUE VALUES
  (99141001, '00000000-0000-4000-8000-0000000d1c01', '2026-12-01', 'private', false);

INSERT INTO private.observation_save_receipts (user_id, mutation_id, observation_id, fingerprint, original_status,
  identity_outcome, acknowledged_row_version, acknowledged_image, image_bytes, created_at)
SELECT '00000000-0000-4000-8000-0000000d1c01', gen_random_uuid(), 99141001, sha256(convert_to(g::text, 'UTF8')),
       'updated', 'none', 1, '{"x": 1}', 8, now() - a
  FROM (VALUES (1, interval '10 days'), (2, interval '721 hours'), (3, interval '724 hours'), (4, interval '800 hours')) AS v(g, a);

SELECT is((private.observation_save_receipt_purge_status() ->> 'overdue_images')::int, 2,
          'two images are past 30 days plus the grace (the 721-hour one is not yet)');
SELECT is((private.observation_save_receipt_purge_status() ->> 'oldest_overdue_at')::timestamptz,
          (SELECT min(created_at) FROM private.observation_save_receipts WHERE observation_id = 99141001),
          'with the oldest');
SELECT is((SELECT (j ->> 'job_count')::int || '/' || (j ->> 'job_active') || '/' || (j ->> 'job_configured')
             FROM (SELECT private.observation_save_receipt_purge_status() AS j) x),
          '1/true/true', 'the status sees the one job, active and as reviewed');

-- The wrapper: the core's gate runs first; an admin gets the block and the
-- overdue warning beside the core's own payload.
CREATE FUNCTION pg_temp.as_user(p uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
  SELECT set_config('request.jwt.claim.sub', p::text, true);
$$;

SELECT pg_temp.as_user('00000000-0000-4000-8000-0000000d1c03');
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT public.admin_sync_health()', 'P0001', 'admin_sync_health requires an admin profile',
                 'a non-admin is refused by the core''s gate');
RESET ROLE;

SELECT pg_temp.as_user('00000000-0000-4000-8000-0000000d1c02');
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE h AS SELECT public.admin_sync_health() AS j;
RESET ROLE;
SELECT is((SELECT (j #>> '{save_receipts,overdue_images}')::int FROM h), 2, 'an admin gets the purge status');
SELECT ok((SELECT j ? 'sync_key' AND j ? 'taxonomy' AND (j ->> 'schema_version')::int = 1 FROM h),
          'beside the core''s payload');
SELECT is((SELECT count(*)::int FROM h, jsonb_array_elements(j -> 'warnings') e
            WHERE e ->> 'key' = 'save_receipt_images_overdue' AND e ->> 'severity' = 'warning'), 1,
          'and the overdue warning in the one warnings list');

-- If the purge status cannot be read, the core's report still arrives, with
-- a warning of its own.
ALTER FUNCTION private.observation_save_receipt_purge_status(timestamptz) RENAME TO purge_status_away;
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE h2 AS SELECT public.admin_sync_health() AS j;
RESET ROLE;
ALTER FUNCTION private.purge_status_away(timestamptz) RENAME TO observation_save_receipt_purge_status;
SELECT ok((SELECT j ? 'sync_key' AND (j #>> '{save_receipts,unavailable}')::boolean FROM h2),
          'an unreadable purge status keeps the core report');
SELECT is((SELECT string_agg(e ->> 'key', ',') FROM h2, jsonb_array_elements(j -> 'warnings') e
            WHERE e ->> 'key' LIKE 'save_receipt%'), 'save_receipt_purge_status_unavailable',
          'and says the status is unavailable');

-- The scheduled call clears them (bounded) and the warning goes away.
SELECT ok(private.purge_observation_save_receipt_images(500, 20) >= 3, 'the scheduled call clears the expired images');
SELECT is((private.observation_save_receipt_purge_status() ->> 'overdue_images')::int, 0, 'nothing is overdue afterwards');

SELECT * FROM finish();
