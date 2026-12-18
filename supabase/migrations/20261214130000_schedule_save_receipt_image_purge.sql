-- D1 follow-up (owner decision 6, 2026-12-15): the receipt-image purge is
-- scheduled and its failures are visible. Required before production, so the
-- three D1 RPCs are granted to authenticated only at the end of this
-- migration: if it fails, 20261214120000 stays installed but no client can
-- save, and no receipt is written without its scheduled cleanup.
--
-- 1. pg_cron runs private.purge_observation_save_receipt_images(500, 20)
--    every hour, as postgres in this database. One call clears at most
--    10 000 images (bounded batches, oldest first, SKIP LOCKED); a backlog is
--    cleared over several runs. The job is (re)activated here: cron.schedule
--    keeps an existing job's active flag.
-- 2. private.observation_save_receipt_purge_status() reads that job (by name,
--    owner and database), its configuration, its last finished run, and the
--    receipt images kept past their 30 days plus a three-hour grace. Read only.
-- 3. private.observation_save_receipt_purge_warnings() turns that status into
--    admin warnings. Pure, so its rules are tested without pg_cron.
-- 4. public.admin_sync_health(text) (the admin app's "Sync health" section)
--    gains a save_receipts block and those warnings. The existing function is
--    moved unchanged to private.admin_sync_health_core(text), and the public
--    wrapper calls it first, so its admin gate runs before any read here. A
--    failure to read the purge status (pg_cron missing, privilege lost) does
--    not hide the core's report: it becomes a warning of its own. The admin
--    app shows every warning it gets; it needs no change.
--
-- Receipt counts, receipt storage and growth monitoring are on the admin
-- backlog (owner decision 5), not here. Backups keep a cleared image for as
-- long as the backup itself is kept; see
-- docs/plans/active/2026-12-15-d1-follow-ups.md §3, which also gives the
-- rollback order (unschedule the job before dropping its function).

BEGIN;

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this migration as postgres, not %', current_user;
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;

SELECT cron.alter_job(
  cron.schedule(
    'observation-save-receipt-image-purge',
    '41 * * * *',
    'SELECT private.purge_observation_save_receipt_images(500, 20)'),
  active := true);

CREATE FUNCTION private.observation_save_receipt_purge_status(p_now pg_catalog.timestamptz DEFAULT pg_catalog.now())
RETURNS pg_catalog.jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH job AS (
    SELECT j.jobid, j.active, j.schedule, j.command
      FROM cron.job j
     WHERE j.jobname = 'observation-save-receipt-image-purge'
       AND j.username = 'postgres'
       AND j.database = pg_catalog.current_database()
  ),
  finished AS (
    SELECT d.runid, d.status, d.start_time, d.end_time, d.return_message
      FROM cron.job_run_details d
      JOIN job ON job.jobid = d.jobid
     WHERE d.status = ANY (ARRAY['succeeded', 'failed']::pg_catalog.text[])
  ),
  overdue AS (
    SELECT pg_catalog.count(*) AS n, pg_catalog.min(r.created_at) AS oldest
      FROM private.observation_save_receipts r
     WHERE r.acknowledged_image IS NOT NULL
       AND r.created_at < p_now - pg_catalog.make_interval(hours => 723)
  )
  SELECT pg_catalog.jsonb_build_object(
    'job_name', 'observation-save-receipt-image-purge',
    'job_count', (SELECT pg_catalog.count(*) FROM job),
    'job_active', COALESCE((SELECT pg_catalog.bool_and(job.active) FROM job), false),
    'job_configured', COALESCE((SELECT pg_catalog.bool_and(
                         job.schedule = '41 * * * *'
                         AND job.command = 'SELECT private.purge_observation_save_receipt_images(500, 20)')
                       FROM job), false),
    'last_finished_run', (
      SELECT pg_catalog.jsonb_build_object(
               'status', f.status,
               'start_time', f.start_time,
               'end_time', f.end_time,
               'message', pg_catalog.left(f.return_message, 200))
        FROM finished f
       ORDER BY f.runid DESC
       LIMIT 1),
    'last_succeeded_at', (SELECT pg_catalog.max(COALESCE(f.end_time, f.start_time)) FROM finished f
                           WHERE f.status = 'succeeded'),
    'oldest_image_at', (SELECT pg_catalog.min(r.created_at) FROM private.observation_save_receipts r
                         WHERE r.acknowledged_image IS NOT NULL),
    'overdue_images', (SELECT o.n FROM overdue o),
    'oldest_overdue_at', (SELECT o.oldest FROM overdue o)
  );
$$;

CREATE FUNCTION private.observation_save_receipt_purge_warnings(p_status pg_catalog.jsonb, p_now pg_catalog.timestamptz)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_warnings pg_catalog.jsonb := pg_catalog.jsonb_build_array();
  v_last_ok pg_catalog.timestamptz := (p_status ->> 'last_succeeded_at')::pg_catalog.timestamptz;
  v_oldest_image pg_catalog.timestamptz := (p_status ->> 'oldest_image_at')::pg_catalog.timestamptz;
  v_failed pg_catalog.bool := COALESCE(p_status #>> '{last_finished_run,status}', '')
                              = 'failed';
  v_stall pg_catalog.timestamptz := p_now - pg_catalog.make_interval(hours => 3);
BEGIN
  IF COALESCE((p_status ->> 'job_count')::pg_catalog.int8, 0) <> 1
     OR NOT COALESCE((p_status ->> 'job_active')::pg_catalog.bool, false)
     OR NOT COALESCE((p_status ->> 'job_configured')::pg_catalog.bool, false) THEN
    v_warnings := v_warnings || pg_catalog.jsonb_build_object(
      'key', 'save_receipt_purge_not_scheduled', 'severity', 'warning',
      'message', 'The hourly receipt-image purge (cron job observation-save-receipt-image-purge, owner postgres) '
                 'is missing, duplicated, inactive or not configured as reviewed.');
  END IF;

  IF v_failed THEN
    v_warnings := v_warnings || pg_catalog.jsonb_build_object(
      'key', 'save_receipt_purge_failed', 'severity', 'warning',
      'message', pg_catalog.format('The last receipt-image purge (started %s) failed: %s',
        COALESCE(p_status #>> '{last_finished_run,start_time}', 'unknown'),
        COALESCE(p_status #>> '{last_finished_run,message}', 'no message')));
  END IF;

  IF COALESCE((p_status ->> 'overdue_images')::pg_catalog.int8, 0) > 0 THEN
    v_warnings := v_warnings || pg_catalog.jsonb_build_object(
      'key', 'save_receipt_images_overdue', 'severity', 'warning',
      'message', pg_catalog.format('%s save receipt image(s) are kept past 30 days (oldest from %s); the purge is not keeping up.',
        p_status ->> 'overdue_images', p_status ->> 'oldest_overdue_at'));
  END IF;

  -- Stalled: no finished success for three hours, or none recorded at all
  -- while an image has existed for three hours (a hung first run, a launcher
  -- that never starts, cleared history). A failure has its own warning.
  IF NOT v_failed
     AND ((v_last_ok IS NOT NULL AND v_last_ok < v_stall)
          OR (v_last_ok IS NULL AND v_oldest_image < v_stall)) THEN
    v_warnings := v_warnings || pg_catalog.jsonb_build_object(
      'key', 'save_receipt_purge_stalled', 'severity', 'watch',
      'message', CASE WHEN v_last_ok IS NULL
                   THEN 'No finished receipt-image purge is recorded, and receipt images have existed for over three hours.'
                   ELSE pg_catalog.format('The receipt-image purge has not finished a run since %s.', v_last_ok) END);
  END IF;

  RETURN v_warnings;
END
$$;

REVOKE ALL ON FUNCTION private.observation_save_receipt_purge_status(pg_catalog.timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.observation_save_receipt_purge_warnings(pg_catalog.jsonb, pg_catalog.timestamptz) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION private.observation_save_receipt_purge_status(pg_catalog.timestamptz) IS
  'D1 follow-up: the receipt-image purge job (name, owner postgres, this '
  'database), its configuration, its last finished run and the images kept '
  'past 30 days plus three hours. Read only; for admin_sync_health.';
COMMENT ON FUNCTION private.observation_save_receipt_purge_warnings(pg_catalog.jsonb, pg_catalog.timestamptz) IS
  'D1 follow-up: admin warnings for a purge status: job missing or not as '
  'reviewed, last run failed, images overdue (warning); no finished run for '
  'three hours while there is work (watch).';

-- The existing admin_sync_health, unchanged, under a private name.
ALTER FUNCTION public.admin_sync_health(text) SET SCHEMA private;
ALTER FUNCTION private.admin_sync_health(text) RENAME TO admin_sync_health_core;
REVOKE ALL ON FUNCTION private.admin_sync_health_core(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.admin_sync_health(
  p_min_desktop_version pg_catalog.text DEFAULT '0.9.26'
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_core pg_catalog.jsonb;
  v_status pg_catalog.jsonb;
  v_extra pg_catalog.jsonb;
BEGIN
  -- The core gates (authenticated admin) before any read; its errors pass
  -- through unchanged.
  v_core := private.admin_sync_health_core(p_min_desktop_version);
  BEGIN
    v_status := private.observation_save_receipt_purge_status(pg_catalog.now());
    v_extra := private.observation_save_receipt_purge_warnings(v_status, pg_catalog.now());
  EXCEPTION WHEN undefined_table OR undefined_function OR invalid_schema_name OR insufficient_privilege THEN
    v_status := pg_catalog.jsonb_build_object('unavailable', true, 'error', SQLSTATE);
    v_extra := pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', 'save_receipt_purge_status_unavailable', 'severity', 'warning',
      'message', pg_catalog.format('The receipt-image purge status could not be read (SQLSTATE %s).', SQLSTATE)));
  END;
  RETURN v_core || pg_catalog.jsonb_build_object(
    'save_receipts', v_status,
    'warnings', COALESCE(v_core -> 'warnings', pg_catalog.jsonb_build_array())
                || v_extra);
END
$$;

ALTER FUNCTION public.admin_sync_health(pg_catalog.text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_sync_health(pg_catalog.text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_sync_health(pg_catalog.text) TO authenticated;

COMMENT ON FUNCTION public.admin_sync_health(pg_catalog.text) IS
  'Admin-only sync health: private.admin_sync_health_core (20261020120000) '
  'plus the save-receipt image purge status and its warnings (20261214130000).';

-- The D1 RPCs become callable now that their cleanup is scheduled.
GRANT EXECUTE ON FUNCTION public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.settle_save_attempt(bigint, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_taxonomy_release() TO authenticated;

COMMIT;
