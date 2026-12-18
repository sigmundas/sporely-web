-- D1 of the sync-integrity plan: observations.row_version, its version
-- trigger, and the save_observation RPC with receipts.
--
-- Contract: sporely-py docs/plans/active/2026-12-14-d0-save-observation-contract.md
-- (revision 4.1): §1 column sets, §2 version column and trigger, §3 the RPC,
-- §4 identity, §5 location, §6 receipts and budget, §10 creation.
--
-- Additive only. Nothing here changes what an existing client can do:
--   * row_version is a new column, server-owned through the trigger;
--   * save_observation, get_active_taxonomy_release and the private tables and
--     predicates are new;
--   * the privacy-quota check gains the hint sporely_privacy_quota (§3.3);
--     its SQLSTATE, message and logic are unchanged.
-- The existing writer-check triggers (desktop write stop, sync brake, ban
-- check, erasure fence) are untouched: the RPC calls new private predicates
-- that mirror them (§3.5), and its own UPDATE still passes every trigger.
--
-- Not deployed by this migration's author. Production rollout is milestone
-- D4 and needs the owner's approval.

BEGIN;

-- Every object below must be owned by postgres (the definer checks and the
-- install fingerprint assume it).
DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'apply this migration as postgres, not %', current_user;
  END IF;
END
$$;

-- =============================================================
-- 1. Column dispositions (§1). The single list in the database: every
--    physical column of public.observations has exactly one disposition.
--    pgTAP compares it with the physical columns and with the trigger's
--    unversioned list. C1's registry export replaces it as the source later.
-- =============================================================

CREATE FUNCTION private.observation_column_dispositions()
RETURNS TABLE (column_name text, disposition text, unit text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT d.column_name, d.disposition, d.unit
  FROM (VALUES
    -- Scalar inputs (p_changes), one unit per column.
    ('date', 'scalar', 'date'),
    ('uncertain', 'scalar', 'uncertain'),
    ('unspontaneous', 'scalar', 'unspontaneous'),
    ('determination_method', 'scalar', 'determination_method'),
    ('interesting_comment', 'scalar', 'interesting_comment'),
    ('location', 'scalar', 'location'),
    ('location_public', 'scalar', 'location_public'),
    ('location_precision', 'scalar', 'location_precision'),
    ('is_draft', 'scalar', 'is_draft'),
    ('visibility', 'scalar', 'visibility'),
    ('habitat', 'scalar', 'habitat'),
    ('habitat_nin2_path', 'scalar', 'habitat_nin2_path'),
    ('habitat_substrate_path', 'scalar', 'habitat_substrate_path'),
    ('habitat_host_genus', 'scalar', 'habitat_host_genus'),
    ('habitat_host_species', 'scalar', 'habitat_host_species'),
    ('habitat_host_common_name', 'scalar', 'habitat_host_common_name'),
    ('habitat_nin2_note', 'scalar', 'habitat_nin2_note'),
    ('habitat_substrate_note', 'scalar', 'habitat_substrate_note'),
    ('habitat_grows_on_note', 'scalar', 'habitat_grows_on_note'),
    ('notes', 'scalar', 'notes'),
    ('open_comment', 'scalar', 'open_comment'),
    ('publish_target', 'scalar', 'publish_target'),
    ('artsdata_id', 'scalar', 'artsdata_id'),
    ('artportalen_id', 'scalar', 'artportalen_id'),
    ('inaturalist_id', 'scalar', 'inaturalist_id'),
    ('mushroomobserver_id', 'scalar', 'mushroomobserver_id'),
    ('auto_threshold', 'scalar', 'auto_threshold'),
    ('source_type', 'scalar', 'source_type'),
    ('citation', 'scalar', 'citation'),
    ('data_provider', 'scalar', 'data_provider'),
    ('author', 'scalar', 'author'),
    ('spore_data_visibility', 'scalar', 'spore_data_visibility'),
    ('spore_statistics', 'scalar', 'spore_statistics'),
    -- Scalar inputs, grouped: all members or none.
    ('ai_selected_service', 'scalar', 'ai_selection'),
    ('ai_selected_taxon_id', 'scalar', 'ai_selection'),
    ('ai_selected_scientific_name', 'scalar', 'ai_selection'),
    ('ai_selected_probability', 'scalar', 'ai_selection'),
    ('ai_selected_at', 'scalar', 'ai_selection'),
    ('red_list_category', 'scalar', 'assessment'),
    ('red_list_categories_json', 'scalar', 'assessment'),
    -- The identity operation (p_identity).
    ('genus', 'identity', 'identity'),
    ('species', 'identity', 'identity'),
    ('common_name', 'identity', 'identity'),
    ('selected_sporely_taxon_id', 'identity', 'identity'),
    ('taxon_identity_state', 'identity', 'identity'),
    ('taxon_identity_source_system', 'identity', 'identity'),
    ('taxon_identity_namespace', 'identity', 'identity'),
    ('taxon_identity_external_id', 'identity', 'identity'),
    ('taxon_identity_raw_external_id', 'identity', 'identity'),
    -- Derived by the server from the identity operation (§1.4).
    ('species_guess', 'derived', 'identity'),
    -- The location operations (p_location).
    ('gps_latitude', 'point', 'point'),
    ('gps_longitude', 'point', 'point'),
    ('gps_altitude', 'point', 'point'),
    ('gps_accuracy', 'point', 'point'),
    ('location_source', 'point', 'point'),
    ('location_status', 'point', 'point'),
    ('country_code', 'geography', 'geography'),
    ('region_id', 'geography', 'geography'),
    -- Not versioned, not inputs (§1.2).
    ('id', 'server', NULL),
    ('user_id', 'server', NULL),
    ('created_at', 'server', NULL),
    ('updated_at', 'server', NULL),
    ('media_version', 'server', NULL),
    ('image_key', 'server', NULL),
    ('thumb_key', 'server', NULL),
    ('sync_key', 'server', NULL),
    ('desktop_id', 'server', NULL),
    ('resolved_sporely_taxon_id', 'server', NULL),
    ('row_version', 'server', NULL),
    ('captured_at', 'outside', NULL),
    ('private_comment', 'outside', NULL),
    ('ai_state_json', 'outside', NULL),
    ('synced_at', 'outside', NULL)
  ) AS d(column_name, disposition, unit)
$$;

COMMENT ON FUNCTION private.observation_column_dispositions() IS
  'D1 (§1): the write owner of every physical column of public.observations. '
  'scalar = p_changes input; identity/derived = the identity operation; '
  'point/geography = the location operations; server/outside = not versioned, '
  'never an input. pgTAP checks coverage and the version trigger against it.';

-- =============================================================
-- 2. Version column and trigger (§2).
-- =============================================================

ALTER TABLE public.observations
  ADD COLUMN row_version bigint NOT NULL DEFAULT 1;

COMMENT ON COLUMN public.observations.row_version IS
  'D1 (§2): server-owned content version. 1 on INSERT; +1 on an UPDATE that '
  'changes any versioned column (private.observation_column_dispositions: '
  'not server/outside); a supplied value is always overwritten. Clients compare '
  'it for equality only. Written by zzx_observations_row_version (ENABLE ALWAYS).';

-- The comparison is native, column by column (a row comparison), so SQL NULL
-- and JSON null differ and floats compare as floats. The unversioned columns
-- are copied from OLD first, so only versioned columns can differ. The list
-- is literal so the trigger, which runs as the writing role, needs no other
-- function; pgTAP asserts it equals the server/outside rows of
-- observation_column_dispositions().
CREATE FUNCTION private.observations_row_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v public.observations%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.row_version := 1;
    RETURN NEW;
  END IF;
  v := NEW;
  v.id := OLD.id;
  v.user_id := OLD.user_id;
  v.created_at := OLD.created_at;
  v.updated_at := OLD.updated_at;
  v.media_version := OLD.media_version;
  v.image_key := OLD.image_key;
  v.thumb_key := OLD.thumb_key;
  v.sync_key := OLD.sync_key;
  v.desktop_id := OLD.desktop_id;
  v.resolved_sporely_taxon_id := OLD.resolved_sporely_taxon_id;
  v.row_version := OLD.row_version;
  v.captured_at := OLD.captured_at;
  v.private_comment := OLD.private_comment;
  v.ai_state_json := OLD.ai_state_json;
  v.synced_at := OLD.synced_at;
  IF v IS DISTINCT FROM OLD THEN
    NEW.row_version := OLD.row_version + 1;
  ELSE
    NEW.row_version := OLD.row_version;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION private.observations_row_version() FROM PUBLIC, anon, authenticated, service_role;

-- zzx_ sorts after every BEFORE row trigger that rewrites NEW
-- (trg_observations_updated_at, trg_observation_media_version_bump_own,
-- trg_location_provenance_invalidate, the taxon rate row guard, w3a_*) and
-- before zzy_media_key_retirement_guard and zzz_sync_identity_guard_obs,
-- which existing tests require to come last.
CREATE TRIGGER zzx_observations_row_version
  BEFORE INSERT OR UPDATE ON public.observations
  FOR EACH ROW EXECUTE FUNCTION private.observations_row_version();

-- Fires in replica mode too, so a replication or repair session cannot
-- change content without moving the version.
ALTER TABLE public.observations ENABLE ALWAYS TRIGGER zzx_observations_row_version;

-- =============================================================
-- 3. Receipts and the save budget (§6). Private, RLS on with no policies,
--    no grant to any API role.
-- =============================================================

CREATE TABLE private.observation_save_receipts (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  mutation_id uuid NOT NULL,
  observation_id bigint NOT NULL REFERENCES public.observations(id) ON DELETE CASCADE,
  fingerprint bytea CHECK (pg_catalog.octet_length(fingerprint) = 32),
  original_status text NOT NULL CHECK (original_status IN ('updated', 'no_change', 'refused', 'abandoned')),
  original_reason text,
  identity_outcome text NOT NULL CHECK (identity_outcome IN
    ('none', 'applied', 'preserved_unresolved', 'enrichment_refused', 'refused')),
  release_id text,
  acknowledged_row_version bigint NOT NULL,
  acknowledged_image jsonb,
  image_bytes integer NOT NULL DEFAULT 0 CHECK (image_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (user_id, mutation_id),
  CHECK (acknowledged_image IS NULL OR original_status = 'updated'),
  CHECK ((fingerprint IS NULL) = (original_status = 'abandoned')),
  CHECK ((acknowledged_image IS NULL) = (image_bytes = 0))
);

CREATE INDEX observation_save_receipts_observation_id_idx
  ON private.observation_save_receipts (observation_id);
-- The image cleanups only look at receipts that still hold an image.
CREATE INDEX observation_save_receipts_user_image_idx
  ON private.observation_save_receipts (user_id, created_at) WHERE acknowledged_image IS NOT NULL;
CREATE INDEX observation_save_receipts_image_idx
  ON private.observation_save_receipts (created_at) WHERE acknowledged_image IS NOT NULL;

ALTER TABLE private.observation_save_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.observation_save_receipts FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE private.observation_save_receipts IS
  'D1 (§6): one minimal receipt per (owner, mutation id) of save_observation, '
  'or an abandoned marker from settle_save_attempt. Lives as long as its '
  'observation (cascade; also with the profile). acknowledged_image holds the '
  'versioned columns as written, for updated only, within the byte bounds; it '
  'is served for 30 days and cleared in bounded batches after that. '
  'Owner-only; no API role has any privilege.';

CREATE TABLE private.observation_save_budget (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  window_start timestamptz NOT NULL,
  admitted integer NOT NULL CHECK (admitted >= 0),
  image_window_start timestamptz NOT NULL,
  image_bytes bigint NOT NULL CHECK (image_bytes >= 0)
);

ALTER TABLE private.observation_save_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.observation_save_budget FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE private.observation_save_budget IS
  'D1 (§6): per-owner receipt budget. admitted counts receipts in the hourly '
  'window (limit 600); image_bytes counts stored receipt images in the 30-day '
  'image window (limit 8 MiB). Checked under the row lock before any write, '
  'charged only with a receipt insert. Cascades with the profile. Owner-only.';

-- Bounded: one call clears at most p_batch_size * p_max_batches images, in
-- batches that lock only their own rows (SKIP LOCKED), oldest first. It stops
-- early when a batch comes back short: no unlocked expired image is left. The
-- next run continues a larger backlog. One call is one transaction: its locks
-- last until it ends, and a failure undoes the whole call (the next run
-- redoes it). 20261214130000
-- schedules it hourly and reports its failures and any overdue image.
CREATE FUNCTION private.purge_observation_save_receipt_images(
  p_batch_size integer DEFAULT 500,
  p_max_batches integer DEFAULT 20
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cleared integer := 0;
  v_batch integer;
  -- One cutoff, taken at invocation, usable as an index range.
  v_cutoff pg_catalog.timestamptz := pg_catalog.clock_timestamp() - interval '720 hours';
BEGIN
  IF p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 10000
     OR p_max_batches IS NULL OR p_max_batches NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'purge_observation_save_receipt_images: batch size 1..10000 and batch count 1..1000'
      USING ERRCODE = '22023';
  END IF;
  FOR i IN 1 .. p_max_batches LOOP
    -- The ordered scan itself skips locked rows, so a row a concurrent save
    -- is clearing never shortens a batch while unlocked expired rows remain
    -- (unlike the inline cleanup, whose scan is capped before locking).
    UPDATE private.observation_save_receipts r
       SET acknowledged_image = NULL, image_bytes = 0
     WHERE r.ctid = ANY (ARRAY(
       SELECT c.ctid FROM private.observation_save_receipts c
        WHERE c.acknowledged_image IS NOT NULL
          AND c.created_at < v_cutoff
        ORDER BY c.created_at
        LIMIT p_batch_size
        FOR UPDATE SKIP LOCKED));
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_cleared := v_cleared + v_batch;
    EXIT WHEN v_batch < p_batch_size;
  END LOOP;
  RETURN v_cleared;
END
$$;

REVOKE ALL ON FUNCTION private.purge_observation_save_receipt_images(integer, integer) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION private.purge_observation_save_receipt_images(integer, integer) IS
  'D1 (§6): clears receipt images older than 30 days (the receipt itself '
  'stays with its observation), at most p_batch_size * p_max_batches per call, '
  'oldest first, in batches that skip locked rows. Scheduled hourly by '
  '20261214130000. Every receipt insert also clears up to 200 expired images.';

-- =============================================================
-- 4. Writer-check predicates (§3.5). Each mirrors the latest definition of
--    a trigger that stays untouched; pgTAP asserts they agree.
-- =============================================================

-- The desktop write stop (20261014120000).
CREATE FUNCTION private.save_writer_client_blocked()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  headers pg_catalog.jsonb := NULLIF(pg_catalog.current_setting('request.headers', true), '')::pg_catalog.jsonb;
BEGIN
  RETURN COALESCE(
    headers ? 'x-sporely-sync-identity'
    AND EXISTS (SELECT 1 FROM private.sync_client_write_block b
                 WHERE b.client_version = headers ->> 'x-sporely-client-version'),
    false);
END
$$;

-- The sync brake as redefined by 20261126120000 §11 (identity 2 or 3).
CREATE FUNCTION private.save_writer_braked()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_headers pg_catalog.jsonb := NULLIF(pg_catalog.current_setting('request.headers', true), '')::pg_catalog.jsonb;
  v_claims  pg_catalog.jsonb := NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb;
BEGIN
  IF v_headers IS NULL THEN
    RETURN false;
  END IF;
  IF COALESCE(v_claims ->> 'role', '') NOT IN ('authenticated', 'anon') THEN
    RETURN false;
  END IF;
  IF COALESCE(v_headers ->> 'x-sporely-sync-identity', '') IN ('2', '3') THEN
    RETURN false;
  END IF;
  RETURN pg_catalog.lower(COALESCE(v_headers ->> 'user-agent', '')) LIKE 'python-requests/%';
END
$$;

-- The ban check (20261125233000): banned, or no profile row.
CREATE FUNCTION private.save_writer_suspended(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.profiles p
                      WHERE p.id = p_user AND p.is_banned IS NOT TRUE)
$$;

-- The erasure fence (20261126120000): the account-deletion marker, read
-- without a lock as the fence trigger reads it. Contract §3.5: no 7301 key
-- here, which would close a deadlock cycle with the reference sync (§3.7).
CREATE FUNCTION private.save_writer_account_deleting(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM private.reference_account_deletions d WHERE d.user_id = p_user)
$$;

-- Raises the first refusal, in the order the triggers fire for direct DML,
-- with the triggers' SQLSTATE, hint and message.
CREATE FUNCTION private.save_observation_writer_check(p_user uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF private.save_writer_client_blocked() THEN
    RAISE EXCEPTION 'This version of Sporely Desktop is blocked from uploading. Install the latest version from sporely.no. Nothing was changed in the cloud.'
      USING ERRCODE = 'P0001', HINT = 'sporely_upgrade_required';
  END IF;
  IF private.save_writer_braked() THEN
    RAISE EXCEPTION 'Sporely Desktop must be updated before it can upload to Sporely Cloud. Install the latest version from sporely.no. Nothing was changed in the cloud.'
      USING ERRCODE = 'P0001', HINT = 'sporely_upgrade_required';
  END IF;
  IF private.save_writer_suspended(p_user) THEN
    RAISE EXCEPTION 'This account is suspended. Nothing was changed.'
      USING ERRCODE = 'insufficient_privilege', HINT = 'sporely_account_suspended';
  END IF;
  IF private.save_writer_account_deleting(p_user) THEN
    RAISE EXCEPTION 'This account is being deleted. Nothing was changed in the cloud.'
      USING ERRCODE = 'P0001', HINT = 'sporely_account_deleting';
  END IF;
END
$$;

REVOKE ALL ON FUNCTION private.save_writer_client_blocked() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_writer_braked() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_writer_suspended(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_writer_account_deleting(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_writer_check(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================
-- 5. Input validation (§3.1 step 2, §4.1, §5). Pure functions of the
--    inputs; each returns NULL when valid, else a short reason.
-- =============================================================

-- Whether one JSON value fits a column type, named by pg_type.typname (not
-- format_type, whose output changes when a temporary type shadows a
-- built-in). JSON null is SQL NULL.
CREATE FUNCTION private.save_observation_value_ok(p_type text, p_not_null boolean, p_value jsonb)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_kind pg_catalog.text := pg_catalog.jsonb_typeof(p_value);
  v_num numeric;
BEGIN
  IF v_kind IS NULL OR v_kind = 'null' THEN
    RETURN NOT p_not_null;
  END IF;
  CASE p_type
    WHEN 'text' THEN
      RETURN v_kind = 'string';
    WHEN 'bool' THEN
      RETURN v_kind = 'boolean';
    WHEN 'jsonb' THEN
      RETURN true;
    WHEN 'int4', 'int8', 'float8', 'float4', 'numeric' THEN
      IF v_kind <> 'number' THEN
        RETURN false;
      END IF;
      v_num := (p_value #>> '{}')::numeric;
      BEGIN
        CASE p_type
          WHEN 'int4' THEN
            RETURN v_num = pg_catalog.trunc(v_num) AND v_num::integer IS NOT NULL;
          WHEN 'int8' THEN
            RETURN v_num = pg_catalog.trunc(v_num) AND v_num::bigint IS NOT NULL;
          WHEN 'float8' THEN
            RETURN v_num::double precision IS NOT NULL
               AND (v_num = 0 OR v_num::double precision <> 0);
          WHEN 'float4' THEN
            RETURN v_num::real IS NOT NULL AND (v_num = 0 OR v_num::real <> 0);
          ELSE
            RETURN true;
        END CASE;
      EXCEPTION WHEN data_exception THEN
        RETURN false;
      END;
    WHEN 'date', 'timestamptz' THEN
      -- Absolute wire forms only, so a retransmission means the same value
      -- whatever the session's DateStyle or TimeZone: a date is YYYY-MM-DD; an
      -- instant is ISO 8601 with an explicit offset. Relative words such as
      -- 'today' or 'now' are refused.
      IF v_kind <> 'string' THEN
        RETURN false;
      END IF;
      IF p_type = 'date' AND (p_value #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RETURN false;
      END IF;
      IF p_type = 'timestamptz' AND (p_value #>> '{}')
         !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN
        RETURN false;
      END IF;
      BEGIN
        IF p_type = 'date' THEN
          PERFORM (p_value #>> '{}')::pg_catalog.date;
        ELSE
          PERFORM (p_value #>> '{}')::pg_catalog.timestamptz;
        END IF;
        RETURN true;
      EXCEPTION WHEN data_exception THEN
        RETURN false;
      END;
    ELSE
      RETURN false;
  END CASE;
END
$$;

-- p_changes: a JSON object of scalar inputs with values of their column
-- types, NOT NULL columns non-null, and complete groups.
CREATE FUNCTION private.save_observation_changes_error(p_changes jsonb)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_key pg_catalog.text;
  v_type pg_catalog.text;
  v_not_null boolean;
  v_ai int;
  v_assessment int;
BEGIN
  IF p_changes IS NULL OR pg_catalog.jsonb_typeof(p_changes) <> 'object' THEN
    RETURN 'p_changes must be a JSON object';
  END IF;
  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_changes) LOOP
    IF NOT EXISTS (SELECT 1 FROM private.observation_column_dispositions() d
                    WHERE d.column_name = v_key AND d.disposition = 'scalar') THEN
      RETURN pg_catalog.format('%s is not a scalar input', v_key);
    END IF;
    SELECT (SELECT t.typname::pg_catalog.text FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid), a.attnotnull
      INTO v_type, v_not_null
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.observations'::pg_catalog.regclass
       AND a.attname = v_key AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_type IS NULL OR NOT private.save_observation_value_ok(v_type, v_not_null, p_changes -> v_key) THEN
      RETURN pg_catalog.format('%s has a value of the wrong type', v_key);
    END IF;
  END LOOP;
  SELECT pg_catalog.count(*) INTO v_ai FROM pg_catalog.jsonb_object_keys(p_changes) k
   WHERE k IN ('ai_selected_service', 'ai_selected_taxon_id', 'ai_selected_scientific_name',
               'ai_selected_probability', 'ai_selected_at');
  IF v_ai NOT IN (0, 5) THEN
    RETURN 'the AI selection needs all five ai_selected_* columns or none';
  END IF;
  SELECT pg_catalog.count(*) INTO v_assessment FROM pg_catalog.jsonb_object_keys(p_changes) k
   WHERE k IN ('red_list_category', 'red_list_categories_json');
  IF v_assessment NOT IN (0, 2) THEN
    RETURN 'the assessment needs red_list_category and red_list_categories_json together';
  END IF;
  RETURN NULL;
END
$$;

-- p_changes with integral numbers written as integers for integer and bigint
-- columns, so jsonb_populate_record accepts 1.0 for an integer column.
-- Called only after save_observation_changes_error accepted p_changes.
CREATE FUNCTION private.save_observation_changes_typed(p_changes jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(pg_catalog.jsonb_object_agg(e.key,
           CASE WHEN pg_catalog.jsonb_typeof(e.value) = 'number'
                     AND (SELECT t.typname::pg_catalog.text FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid) IN ('int4', 'int8')
                THEN pg_catalog.to_jsonb(pg_catalog.trim_scale((e.value #>> '{}')::numeric))
                ELSE e.value END), '{}'::pg_catalog.jsonb)
    FROM pg_catalog.jsonb_each(p_changes) e
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = 'public.observations'::pg_catalog.regclass
     AND a.attname = e.key AND a.attnum > 0 AND NOT a.attisdropped
$$;

-- A canonical form for the fingerprint: every JSON number without trailing
-- zeros, recursively. Key presence and JSON null are kept, so an omitted key
-- and an explicit null still differ.
CREATE FUNCTION private.save_observation_canon(p jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE pg_catalog.jsonb_typeof(p)
    WHEN 'number' THEN pg_catalog.to_jsonb(pg_catalog.trim_scale((p #>> '{}')::numeric))
    WHEN 'object' THEN COALESCE((SELECT pg_catalog.jsonb_object_agg(e.key, private.save_observation_canon(e.value))
                                   FROM pg_catalog.jsonb_each(p) e), '{}'::pg_catalog.jsonb)
    WHEN 'array' THEN COALESCE((SELECT pg_catalog.jsonb_agg(private.save_observation_canon(x.value) ORDER BY x.n)
                                  FROM pg_catalog.jsonb_array_elements(p) WITH ORDINALITY AS x(value, n)), '[]'::pg_catalog.jsonb)
    ELSE p
  END
$$;

-- p_changes in canonical form for the fingerprint: numbers as above; a date
-- is already one fixed YYYY-MM-DD string (validation), and kept as sent,
-- since formatting a date goes through the session time zone; an instant
-- by its epoch (any spelling of the same instant is the same).
CREATE FUNCTION private.save_observation_changes_canon(p_changes jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(pg_catalog.jsonb_object_agg(e.key,
           CASE WHEN pg_catalog.jsonb_typeof(e.value) = 'string'
                     AND (SELECT t.typname::pg_catalog.text FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid) = 'date'
                  THEN e.value
                WHEN pg_catalog.jsonb_typeof(e.value) = 'string'
                     AND (SELECT t.typname::pg_catalog.text FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid) = 'timestamptz'
                  THEN pg_catalog.to_jsonb(EXTRACT(epoch FROM (e.value #>> '{}')::pg_catalog.timestamptz))
                ELSE private.save_observation_canon(e.value) END), '{}'::pg_catalog.jsonb)
    FROM pg_catalog.jsonb_each(p_changes) e
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = 'public.observations'::pg_catalog.regclass
     AND a.attname = e.key AND a.attnum > 0 AND NOT a.attisdropped
$$;

-- Whether one column differs between two rows, compared natively.
CREATE FUNCTION private.save_observation_column_changed(p_new public.observations, p_old public.observations, p_column pg_catalog.text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_changed boolean;
BEGIN
  -- p_column is always an allow-listed column name (save_observation).
  EXECUTE pg_catalog.format('SELECT ($1).%I IS DISTINCT FROM ($2).%I', p_column, p_column)
    INTO v_changed USING p_new, p_old;
  RETURN v_changed;
END
$$;

-- Whether a JSON value is a non-blank string.
CREATE FUNCTION private.save_observation_nonblank(p_value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  -- At least one non-whitespace character; whitespace is the set Python's
  -- str.strip() removes (tabs, newlines, no-break and other Unicode spaces),
  -- as the desktop reads these values. The value itself is stored as sent.
  SELECT pg_catalog.jsonb_typeof(p_value) = 'string'
     AND (p_value #>> '{}') ~ '[^[:space:]\u0085   -     　\x1c-\x1f]'
$$;

-- p_identity (§4.1 input shape). NULL means no operation.
CREATE FUNCTION private.save_observation_identity_error(p_identity jsonb)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_action pg_catalog.text;
  v_provider pg_catalog.jsonb;
  v_id pg_catalog.jsonb;
BEGIN
  IF p_identity IS NULL THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.jsonb_typeof(p_identity) <> 'object' THEN
    RETURN 'p_identity must be a JSON object';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(p_identity) k
              WHERE k NOT IN ('action', 'genus', 'species', 'common_name',
                              'sporely_taxon_id', 'provider', 'fallback')) THEN
    RETURN 'p_identity has an unknown key';
  END IF;
  IF NOT (p_identity ? 'action' AND p_identity ? 'genus' AND p_identity ? 'species'
          AND p_identity ? 'common_name') THEN
    RETURN 'p_identity needs action, genus, species and common_name';
  END IF;
  IF pg_catalog.jsonb_typeof(p_identity -> 'action') <> 'string' THEN
    RETURN 'action must be a string';
  END IF;
  v_action := p_identity ->> 'action';
  IF v_action NOT IN ('set_sporely', 'set_external_unresolved', 'clear') THEN
    RETURN 'unknown action';
  END IF;
  IF pg_catalog.jsonb_typeof(p_identity -> 'genus') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_identity -> 'species') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_identity -> 'common_name') NOT IN ('string', 'null') THEN
    RETURN 'genus, species and common_name must be strings or null';
  END IF;

  IF v_action = 'set_sporely' THEN
    v_id := p_identity -> 'sporely_taxon_id';
    IF v_id IS NULL OR pg_catalog.jsonb_typeof(v_id) <> 'number'
       OR NOT private.save_observation_value_ok('int8', true, v_id)
       OR (v_id #>> '{}')::numeric <= 0 THEN
      RETURN 'set_sporely needs a positive integer sporely_taxon_id';
    END IF;
  ELSIF p_identity ? 'sporely_taxon_id' THEN
    RETURN 'sporely_taxon_id is only allowed with set_sporely';
  END IF;

  IF p_identity ? 'provider' THEN
    IF v_action = 'clear' THEN
      RETURN 'clear takes no provider';
    END IF;
    v_provider := p_identity -> 'provider';
    IF pg_catalog.jsonb_typeof(v_provider) <> 'object'
       OR (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.jsonb_object_keys(v_provider) k)
          IS DISTINCT FROM ARRAY['external_id', 'namespace', 'raw_external_id', 'source_system']
       OR NOT private.save_observation_nonblank(v_provider -> 'source_system')
       OR NOT private.save_observation_nonblank(v_provider -> 'namespace')
       OR NOT private.save_observation_nonblank(v_provider -> 'external_id')
       OR pg_catalog.jsonb_typeof(v_provider -> 'raw_external_id') NOT IN ('string', 'null') THEN
      RETURN 'provider needs non-blank source_system, namespace and external_id, and raw_external_id';
    END IF;
  ELSIF v_action = 'set_external_unresolved' THEN
    RETURN 'set_external_unresolved needs a provider';
  END IF;

  IF p_identity ? 'fallback' THEN
    IF v_action <> 'set_sporely' OR NOT p_identity ? 'provider'
       OR p_identity -> 'fallback' IS DISTINCT FROM '"external_unresolved"'::pg_catalog.jsonb THEN
      RETURN 'fallback must be "external_unresolved", with set_sporely and a provider';
    END IF;
  END IF;
  RETURN NULL;
END
$$;

-- Whether a JSON value is null, or a number that converts to p_type and
-- lies within [lo, hi] when given.
CREATE FUNCTION private.save_observation_number_ok(p_value jsonb, p_type pg_catalog.text, p_lo numeric, p_hi numeric)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE pg_catalog.jsonb_typeof(p_value)
    WHEN 'null' THEN true
    WHEN 'number' THEN private.save_observation_value_ok(p_type, false, p_value)
                   AND (p_lo IS NULL OR (p_value #>> '{}')::numeric >= p_lo)
                   AND (p_hi IS NULL OR (p_value #>> '{}')::numeric <= p_hi)
    ELSE false
  END
$$;

-- p_location (§5). NULL means no operation.
CREATE FUNCTION private.save_observation_location_error(p_location jsonb)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_op pg_catalog.text;
  v_has_point boolean;
  v_source pg_catalog.text;
  v_status pg_catalog.text;
  v_at pg_catalog.jsonb;
  v_pair pg_catalog.jsonb;
BEGIN
  IF p_location IS NULL THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.jsonb_typeof(p_location) <> 'object'
     OR pg_catalog.jsonb_typeof(p_location -> 'op') IS DISTINCT FROM 'string' THEN
    RETURN 'p_location must be an object with an op';
  END IF;
  v_op := p_location ->> 'op';

  IF p_location ? 'country_code'
     AND NOT (pg_catalog.jsonb_typeof(p_location -> 'country_code') = 'null'
              OR (pg_catalog.jsonb_typeof(p_location -> 'country_code') = 'string'
                  AND (p_location ->> 'country_code') ~ '^[A-Z]{2}$')) THEN
    RETURN 'country_code must be two upper-case letters or null';
  END IF;

  IF v_op = 'set_point' THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(p_location) k
                WHERE k NOT IN ('op', 'latitude', 'longitude', 'altitude', 'accuracy',
                                'source', 'status', 'country_code'))
       OR NOT (p_location ? 'latitude' AND p_location ? 'longitude' AND p_location ? 'altitude'
               AND p_location ? 'accuracy' AND p_location ? 'source' AND p_location ? 'status') THEN
      RETURN 'set_point needs exactly latitude, longitude, altitude, accuracy, source, status and an optional country_code';
    END IF;
    IF NOT private.save_observation_number_ok(p_location -> 'latitude', 'float8', -90, 90)
       OR NOT private.save_observation_number_ok(p_location -> 'longitude', 'float8', -180, 180)
       OR NOT private.save_observation_number_ok(p_location -> 'altitude', 'float4', NULL, NULL)
       OR NOT private.save_observation_number_ok(p_location -> 'accuracy', 'float4', 0, NULL) THEN
      RETURN 'set_point coordinates must be numbers in range, or null';
    END IF;
    IF (pg_catalog.jsonb_typeof(p_location -> 'latitude') = 'null')
       <> (pg_catalog.jsonb_typeof(p_location -> 'longitude') = 'null') THEN
      RETURN 'latitude and longitude must both be set or both be null';
    END IF;
    v_has_point := pg_catalog.jsonb_typeof(p_location -> 'latitude') = 'number';
    IF NOT v_has_point AND (pg_catalog.jsonb_typeof(p_location -> 'altitude') <> 'null'
                            OR pg_catalog.jsonb_typeof(p_location -> 'accuracy') <> 'null') THEN
      RETURN 'altitude and accuracy are only allowed beside a point';
    END IF;
    IF pg_catalog.jsonb_typeof(p_location -> 'source') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(p_location -> 'status') NOT IN ('string', 'null') THEN
      RETURN 'source and status must be strings or null';
    END IF;
    v_source := p_location ->> 'source';
    v_status := p_location ->> 'status';
    IF (v_source IS NULL) <> (v_status IS NULL) THEN
      RETURN 'source and status must both be set or both be null';
    END IF;
    IF v_source IS NOT NULL AND NOT (
         (v_has_point AND v_source IN ('device_gps', 'image_exif', 'manual', 'unknown')
          AND v_status = 'acquired')
      OR (NOT v_has_point AND v_source IN ('none', 'unknown')
          AND v_status IN ('disabled', 'denied', 'timeout', 'skipped', 'unavailable', 'unknown'))) THEN
      RETURN 'invalid location/provenance combination';
    END IF;
    RETURN NULL;
  END IF;

  IF v_op = 'annotate_point' THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(p_location) k
                WHERE k NOT IN ('op', 'at', 'pair', 'country_code'))
       OR NOT p_location ? 'at'
       OR NOT (p_location ? 'pair' OR p_location ? 'country_code') THEN
      RETURN 'annotate_point needs at and at least one of pair and country_code';
    END IF;
    v_at := p_location -> 'at';
    IF pg_catalog.jsonb_typeof(v_at) <> 'object'
       OR (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.jsonb_object_keys(v_at) k)
          IS DISTINCT FROM ARRAY['latitude', 'longitude']
       OR pg_catalog.jsonb_typeof(v_at -> 'latitude') <> 'number'
       OR pg_catalog.jsonb_typeof(v_at -> 'longitude') <> 'number'
       OR NOT private.save_observation_number_ok(v_at -> 'latitude', 'float8', -90, 90)
       OR NOT private.save_observation_number_ok(v_at -> 'longitude', 'float8', -180, 180) THEN
      RETURN 'at needs a latitude and a longitude in range';
    END IF;
    IF p_location ? 'pair' THEN
      v_pair := p_location -> 'pair';
      IF pg_catalog.jsonb_typeof(v_pair) <> 'object'
         OR (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.jsonb_object_keys(v_pair) k)
            IS DISTINCT FROM ARRAY['source', 'status']
         OR pg_catalog.jsonb_typeof(v_pair -> 'source') <> 'string'
         OR pg_catalog.jsonb_typeof(v_pair -> 'status') <> 'string'
         OR NOT ((v_pair ->> 'source') IN ('device_gps', 'image_exif', 'manual', 'unknown')
                 AND (v_pair ->> 'status') = 'acquired') THEN
        RETURN 'pair must be an acquired source and status';
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  RETURN 'unknown location op';
END
$$;

REVOKE ALL ON FUNCTION private.save_observation_value_ok(text, boolean, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_changes_error(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_nonblank(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_changes_typed(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_canon(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_changes_canon(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_column_changed(public.observations, public.observations, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_identity_error(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_number_ok(jsonb, text, numeric, numeric) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_location_error(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.observation_column_dispositions() FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================
-- 6. The privacy-quota hint (§3.3). 20260626110000's body verbatim, with
--    HINT = 'sporely_privacy_quota' added to the refusal.
-- =============================================================

CREATE OR REPLACE FUNCTION public.enforce_non_public_observation_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  current_count integer;
BEGIN
  IF coalesce(NEW.is_draft, false) THEN
    RETURN NEW;
  END IF;

  IF coalesce(NEW.visibility, 'public') = 'public'
     AND coalesce(NEW.location_precision, 'exact') = 'exact' THEN
    RETURN NEW;
  END IF;

  IF public.profile_has_pro_access(NEW.user_id) THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text, 0));

  SELECT count(*)::integer
  INTO current_count
  FROM public.observations o
  WHERE o.user_id = NEW.user_id
    AND NOT coalesce(o.is_draft, false)
    AND (
      coalesce(o.visibility, 'public') <> 'public'
      OR coalesce(o.location_precision, 'exact') IN ('fuzzed', 'region', 'hidden')
    )
    AND (TG_OP = 'INSERT' OR o.id <> NEW.id);

  IF current_count >= 20 THEN
    RAISE EXCEPTION
      'Free Sporely accounts can keep up to 20 privacy slot observations. Publish or use exact public location to continue.'
      USING ERRCODE = 'check_violation', HINT = 'sporely_privacy_quota';
  END IF;

  RETURN NEW;
END
$$;

-- =============================================================
-- 7. The active taxonomy release, read-only (§4.2).
-- =============================================================

CREATE FUNCTION public.get_active_taxonomy_release()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'release_id',
    (SELECT r.release_id FROM public.taxonomy_v2_releases r WHERE r.status = 'active'))
$$;

ALTER FUNCTION public.get_active_taxonomy_release() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_active_taxonomy_release() FROM PUBLIC, anon, authenticated, service_role;
-- EXECUTE for authenticated: granted by 20261214130000.

COMMENT ON FUNCTION public.get_active_taxonomy_release() IS
  'D1 (§4.2): {release_id} of the active taxonomy-v2 release, or null. Lets a '
  'client learn of a new release without writing.';

-- =============================================================
-- 8. Shared steps of save_observation and settle_save_attempt (§3.1).
-- =============================================================

-- On entry: READ COMMITTED, then step 1 (authenticate). Returns the caller.
CREATE FUNCTION private.save_observation_caller()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid pg_catalog.uuid := auth.uid();
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'save_observation requires READ COMMITTED isolation (got %). Nothing was changed in the cloud.',
      pg_catalog.current_setting('transaction_isolation')
      USING ERRCODE = 'P0001', HINT = 'sporely_requires_read_committed';
  END IF;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Observation not available.' USING ERRCODE = '42501', HINT = 'not_owner';
  END IF;
  -- An earlier statement of the same transaction may have left an HTTP
  -- status (a 429) behind; this call's answer decides its own.
  IF COALESCE(pg_catalog.current_setting('response.status', true), '') <> '' THEN
    PERFORM pg_catalog.set_config('response.status', '200', true);
  END IF;
  IF COALESCE(pg_catalog.current_setting('response.headers', true), '') <> '' THEN
    PERFORM pg_catalog.set_config('response.headers', '[]', true);
  END IF;
  RETURN v_uid;
END
$$;

-- Steps 3 to 5: lock the caller's own row (a missing row and another user's
-- row get the same answer), serialise the mutation id on one bigint key,
-- then the writer checks. The caller then reads the row it has locked (no
-- function returns a whole observations row: sync_key_identity_test). NO KEY
-- UPDATE is the lock
-- the UPDATE takes anyway; unlike FOR UPDATE it lets a child INSERT's
-- foreign-key check (KEY SHARE) through, so a reference-use insert that
-- holds the rate bucket cannot deadlock with a taxon save (§3.7).
CREATE FUNCTION private.save_observation_lock(p_user uuid, p_observation_id bigint, p_mutation_id uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.observations o
   WHERE o.id = p_observation_id AND o.user_id = p_user
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Observation not available.' USING ERRCODE = '42501', HINT = 'not_owner';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user::pg_catalog.text || ':' || p_mutation_id::pg_catalog.text, 7741));
  PERFORM private.save_observation_writer_check(p_user);
END
$$;

-- Step 6's read: the receipt for (owner, id). Receipts live as long as their
-- observation (§6). A new statement, so it sees a winner that committed
-- while this call waited for the mutation lock.
CREATE FUNCTION private.save_observation_receipt(p_user uuid, p_mutation_id uuid)
RETURNS private.observation_save_receipts
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.* FROM private.observation_save_receipts r
   WHERE r.user_id = p_user AND r.mutation_id = p_mutation_id
$$;

-- The original answer a receipt records, as the replay envelope carries it.
CREATE FUNCTION private.save_observation_original(p_receipt private.observation_save_receipts, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v pg_catalog.jsonb := pg_catalog.jsonb_build_object(
    'status', p_receipt.original_status,
    'reason', p_receipt.original_reason,
    'identity_outcome', p_receipt.identity_outcome,
    'release_id', p_receipt.release_id,
    'acknowledged_row_version', p_receipt.acknowledged_row_version);
BEGIN
  -- Present only when it was stored and is at most 30 days old (§3.6 rule 3,
  -- §6 image expiry).
  IF p_receipt.acknowledged_image IS NOT NULL
     AND p_receipt.created_at >= p_now - interval '720 hours' THEN
    v := v || pg_catalog.jsonb_build_object('acknowledged_image', p_receipt.acknowledged_image);
  END IF;
  RETURN v;
END
$$;

-- Step 7: create the budget row empty if missing, then lock it. A concurrent
-- first INSERT makes this one wait for it to commit, so there is always a
-- row to lock. Returns the locked row; charges nothing.
CREATE FUNCTION private.save_observation_budget_lock(p_user uuid, p_now timestamptz)
RETURNS private.observation_save_budget
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_budget private.observation_save_budget%ROWTYPE;
BEGIN
  INSERT INTO private.observation_save_budget (user_id, window_start, admitted, image_window_start, image_bytes)
  VALUES (p_user, p_now, 0, p_now, 0)
  ON CONFLICT (user_id) DO NOTHING;
  SELECT * INTO STRICT v_budget FROM private.observation_save_budget b
   WHERE b.user_id = p_user FOR UPDATE;
  RETURN v_budget;
END
$$;

-- Seconds until one more receipt fits, or 0 when it fits now.
CREATE FUNCTION private.save_observation_budget_wait(p_budget private.observation_save_budget, p_now timestamptz)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_budget.window_start <= p_now - interval '1 hour' THEN 0
    WHEN p_budget.admitted < 600 THEN 0
    ELSE GREATEST(1, pg_catalog.ceil(EXTRACT(epoch FROM
      (p_budget.window_start + interval '1 hour' - p_now)))::integer)
  END
$$;

-- The rate_limited answer: HTTP 429 with Retry-After. The shape of
-- private.shared_reference_rate_limited_result (20260830193144), written
-- here with qualified types, because that helper casts to an unqualified
-- text and would run as this definer.
CREATE FUNCTION private.save_observation_rate_limited(p_retry_after integer, p_reason pg_catalog.text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_catalog.set_config('response.status', '429', true);
  PERFORM pg_catalog.set_config('response.headers',
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'Retry-After', p_retry_after::pg_catalog.text))::pg_catalog.text, true);
  RETURN pg_catalog.jsonb_build_object(
    'status', 'rate_limited', 'retry_after_seconds', p_retry_after, 'reason', p_reason);
END
$$;

-- Records a receipt and charges the budget, in one place. The caller holds
-- the budget row lock (p_budget is that row). First clears expired images
-- in bounded batches: at most 100 of the caller's oldest, at most 100 of
-- anyone's oldest, skipping (not replacing) rows another session has locked.
CREATE FUNCTION private.save_observation_record_receipt(
  p_user uuid,
  p_mutation_id uuid,
  p_observation_id bigint,
  p_fingerprint bytea,
  p_status text,
  p_reason text,
  p_identity_outcome text,
  p_release_id text,
  p_row_version bigint,
  p_image jsonb,
  p_budget private.observation_save_budget,
  p_now timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bytes integer := CASE WHEN p_image IS NULL THEN 0 ELSE pg_catalog.octet_length(p_image::pg_catalog.text) END;
  -- A row never charged (admitted 0, no image bytes) starts its windows at
  -- this decision time, not at the time it was inserted before a lock wait.
  v_window_fresh boolean := p_budget.admitted = 0 OR p_budget.window_start <= p_now - interval '1 hour';
  v_image_window_fresh boolean := p_budget.image_bytes = 0 OR p_budget.image_window_start <= p_now - interval '720 hours';
BEGIN
  -- Candidates are capped from the partial index before any row lock, so a
  -- concurrent purge holding locked rows cannot make this scan further.
  UPDATE private.observation_save_receipts r
     SET acknowledged_image = NULL, image_bytes = 0
   WHERE r.ctid = ANY (ARRAY(
     SELECT x.ctid FROM private.observation_save_receipts x
      WHERE x.ctid = ANY (ARRAY(
              SELECT c.ctid FROM private.observation_save_receipts c
               WHERE c.user_id = p_user AND c.acknowledged_image IS NOT NULL
                 AND c.created_at < p_now - interval '720 hours'
               ORDER BY c.created_at
               LIMIT 100))
        AND x.acknowledged_image IS NOT NULL
      FOR UPDATE SKIP LOCKED));
  UPDATE private.observation_save_receipts r
     SET acknowledged_image = NULL, image_bytes = 0
   WHERE r.ctid = ANY (ARRAY(
     SELECT x.ctid FROM private.observation_save_receipts x
      WHERE x.ctid = ANY (ARRAY(
              SELECT c.ctid FROM private.observation_save_receipts c
               WHERE c.acknowledged_image IS NOT NULL
                 AND c.created_at < p_now - interval '720 hours'
               ORDER BY c.created_at
               LIMIT 100))
        AND x.acknowledged_image IS NOT NULL
      FOR UPDATE SKIP LOCKED));
  INSERT INTO private.observation_save_receipts (
    user_id, mutation_id, observation_id, fingerprint, original_status, original_reason,
    identity_outcome, release_id, acknowledged_row_version, acknowledged_image, image_bytes, created_at)
  VALUES (
    p_user, p_mutation_id, p_observation_id, p_fingerprint, p_status, p_reason,
    p_identity_outcome, p_release_id, p_row_version, p_image, v_bytes, p_now);
  UPDATE private.observation_save_budget b
     SET window_start = CASE WHEN v_window_fresh THEN p_now ELSE b.window_start END,
         admitted = CASE WHEN v_window_fresh THEN 1 ELSE b.admitted + 1 END,
         image_window_start = CASE WHEN v_image_window_fresh THEN p_now ELSE b.image_window_start END,
         image_bytes = CASE WHEN v_image_window_fresh THEN v_bytes ELSE b.image_bytes + v_bytes END
   WHERE b.user_id = p_user;
END
$$;

REVOKE ALL ON FUNCTION private.save_observation_caller() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_lock(uuid, bigint, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_receipt(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_original(private.observation_save_receipts, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_budget_lock(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_budget_wait(private.observation_save_budget, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_rate_limited(integer, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_record_receipt(
  uuid, uuid, bigint, bytea, text, text, text, text, bigint, jsonb, private.observation_save_budget, timestamptz
) FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================
-- 9. save_observation (§3).
-- =============================================================

CREATE FUNCTION public.save_observation(
  p_observation_id bigint,
  p_expected_row_version bigint,
  p_mutation_id uuid,
  p_changes jsonb,
  p_identity jsonb DEFAULT NULL,
  p_location jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET extra_float_digits = 1
AS $$
DECLARE
  c_image_max constant integer := 65536;
  c_owner_image_max constant bigint := 8388608;
  v_uid pg_catalog.uuid;
  -- Omitted and JSON null both mean "no operation".
  v_identity pg_catalog.jsonb := CASE WHEN pg_catalog.jsonb_typeof(p_identity) = 'null' THEN NULL ELSE p_identity END;
  v_location pg_catalog.jsonb := CASE WHEN pg_catalog.jsonb_typeof(p_location) = 'null' THEN NULL ELSE p_location END;
  v_error pg_catalog.text;
  v_row public.observations%ROWTYPE;
  v_new public.observations%ROWTYPE;
  v_final public.observations%ROWTYPE;
  v_fingerprint pg_catalog.bytea;
  v_receipt private.observation_save_receipts%ROWTYPE;
  v_budget private.observation_save_budget%ROWTYPE;
  v_retry integer;
  v_patch pg_catalog.jsonb;
  v_action pg_catalog.text;
  v_req pg_catalog.jsonb;
  v_cur pg_catalog.jsonb;
  v_outcome pg_catalog.text := 'none';
  v_release pg_catalog.text;
  v_in_release boolean;
  v_op pg_catalog.text;
  v_pair_source pg_catalog.text;
  v_pair_status pg_catalog.text;
  v_set_pair boolean := false;
  v_changed pg_catalog.text[];
  v_count bigint;
  v_image pg_catalog.jsonb;
  v_image_bytes integer;
  v_now pg_catalog.timestamptz;
BEGIN
  -- Isolation and step 1.
  v_uid := private.save_observation_caller();

  -- 2. Type-check every input before reading any row.
  IF p_observation_id IS NULL OR p_expected_row_version IS NULL OR p_mutation_id IS NULL THEN
    RAISE EXCEPTION 'Invalid save: p_observation_id, p_expected_row_version and p_mutation_id are required.'
      USING ERRCODE = '22023', HINT = 'invalid_input';
  END IF;
  v_error := COALESCE(private.save_observation_changes_error(p_changes),
                      private.save_observation_location_error(v_location));
  IF v_error IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid save: %.', v_error USING ERRCODE = '22023', HINT = 'invalid_input';
  END IF;
  v_error := private.save_observation_identity_error(v_identity);
  IF v_error IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid identity: %.', v_error USING ERRCODE = '22023', HINT = 'invalid_identity';
  END IF;

  -- 3 to 5. Owner row lock, mutation lock, writer checks.
  PERFORM private.save_observation_lock(v_uid, p_observation_id, p_mutation_id);
  SELECT * INTO STRICT v_row FROM public.observations o WHERE o.id = p_observation_id;
  -- One decision time, taken after the locks were granted (§6): image
  -- serving, budget admission and the charge all use it.
  v_now := pg_catalog.clock_timestamp();

  -- 6. Replay.
  v_fingerprint := pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array('save_observation', p_observation_id, p_expected_row_version,
                                 private.save_observation_changes_canon(p_changes),
                                 private.save_observation_canon(v_identity),
                                 private.save_observation_canon(v_location))::pg_catalog.text, 'UTF8'));
  v_receipt := private.save_observation_receipt(v_uid, p_mutation_id);
  IF v_receipt.user_id IS NOT NULL THEN
    IF v_receipt.original_status <> 'abandoned' AND v_receipt.fingerprint <> v_fingerprint THEN
      RAISE EXCEPTION 'This mutation id was already used for a different save. Nothing was changed in the cloud.'
        USING ERRCODE = '22023', HINT = 'mutation_id_reused';
    END IF;
    IF v_receipt.observation_id <> p_observation_id THEN
      -- An abandoned id settled for another observation: never write here.
      RAISE EXCEPTION 'This mutation id was already used for a different save. Nothing was changed in the cloud.'
        USING ERRCODE = '22023', HINT = 'mutation_id_reused';
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'status', 'replay',
      'original', private.save_observation_original(v_receipt, v_now),
      'row', pg_catalog.to_jsonb(v_row));
  END IF;

  -- 7. Budget check under the row lock; nothing is charged here.
  v_budget := private.save_observation_budget_lock(v_uid, v_now);
  -- The budget row may have been waited for: decide and charge at the time
  -- its lock was granted.
  v_now := pg_catalog.clock_timestamp();
  v_retry := private.save_observation_budget_wait(v_budget, v_now);
  IF v_retry > 0 THEN
    RETURN private.save_observation_rate_limited(v_retry, 'save_budget');
  END IF;

  -- 8. Version check.
  IF v_row.row_version <> p_expected_row_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'conflict', 'row', pg_catalog.to_jsonb(v_row));
  END IF;

  -- The sync-identity guard (20261013210000) refuses every UPDATE of a row
  -- that carries both a sync_key and a desktop_id, unless the caller is a
  -- trusted role. Inside this definer the UPDATE runs as postgres, so mirror
  -- the caller-facing rule here, before anything is written or recorded.
  IF v_row.sync_key IS NOT NULL AND v_row.desktop_id IS NOT NULL THEN
    RAISE EXCEPTION 'A record with a Sporely sync key cannot also carry a desktop link. Nothing was changed in the cloud.'
      USING ERRCODE = 'P0001', HINT = 'sporely_sync_identity_refused';
  END IF;

  -- 9.1 The assessment requirement (§4.4), decided on the request.
  IF v_identity IS NOT NULL THEN
    v_action := v_identity ->> 'action';
    -- jsonb_build_object turns a SQL NULL into JSON null, so both units
    -- compare on JSON values.
    v_req := pg_catalog.jsonb_build_object(
      'genus', v_identity -> 'genus',
      'species', v_identity -> 'species',
      'common_name', v_identity -> 'common_name',
      'selected_sporely_taxon_id', CASE WHEN v_action = 'set_sporely'
        THEN pg_catalog.to_jsonb((v_identity ->> 'sporely_taxon_id')::numeric::bigint) ELSE 'null'::pg_catalog.jsonb END,
      'taxon_identity_state', CASE v_action WHEN 'set_sporely' THEN '"sporely_v2"'::pg_catalog.jsonb
                                            WHEN 'set_external_unresolved' THEN '"external_unresolved"'::pg_catalog.jsonb
                                            ELSE 'null'::pg_catalog.jsonb END,
      'taxon_identity_source_system', COALESCE(v_identity #> '{provider,source_system}', 'null'::pg_catalog.jsonb),
      'taxon_identity_namespace', COALESCE(v_identity #> '{provider,namespace}', 'null'::pg_catalog.jsonb),
      'taxon_identity_external_id', COALESCE(v_identity #> '{provider,external_id}', 'null'::pg_catalog.jsonb),
      'taxon_identity_raw_external_id', COALESCE(v_identity #> '{provider,raw_external_id}', 'null'::pg_catalog.jsonb));
    v_cur := pg_catalog.jsonb_build_object(
      'genus', v_row.genus,
      'species', v_row.species,
      'common_name', v_row.common_name,
      'selected_sporely_taxon_id', v_row.selected_sporely_taxon_id,
      'taxon_identity_state', v_row.taxon_identity_state,
      'taxon_identity_source_system', v_row.taxon_identity_source_system,
      'taxon_identity_namespace', v_row.taxon_identity_namespace,
      'taxon_identity_external_id', v_row.taxon_identity_external_id,
      'taxon_identity_raw_external_id', v_row.taxon_identity_raw_external_id);
    IF v_req <> v_cur AND NOT (p_changes ? 'red_list_category' AND p_changes ? 'red_list_categories_json') THEN
      RAISE EXCEPTION 'Invalid save: a taxon replacement must carry the assessment.'
        USING ERRCODE = '22023', HINT = 'invalid_input';
    END IF;
  END IF;

  -- 9.2 The point binding of annotate_point (§5.2).
  v_op := v_location ->> 'op';
  IF v_op = 'annotate_point'
     AND (v_row.gps_latitude, v_row.gps_longitude)
         IS DISTINCT FROM ((v_location #>> '{at,latitude}')::double precision,
                           (v_location #>> '{at,longitude}')::double precision) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'conflict', 'reason', 'point_moved', 'row', pg_catalog.to_jsonb(v_row));
  END IF;

  -- 9.3 The release decision: one read decides membership and is reported.
  SELECT r.release_id,
         COALESCE(v_action = 'set_sporely' AND EXISTS (
           SELECT 1 FROM public.taxonomy_v2_taxa t
            WHERE t.release_id = r.release_id
              AND t.sporely_taxon_id = (v_identity ->> 'sporely_taxon_id')::numeric::bigint), false)
    INTO v_release, v_in_release
    FROM (SELECT 1) AS one
    LEFT JOIN public.taxonomy_v2_releases r ON r.status = 'active';

  v_patch := private.save_observation_changes_typed(p_changes);

  IF v_identity IS NOT NULL THEN
    IF v_action = 'set_sporely' AND NOT v_in_release THEN
      IF v_row.selected_sporely_taxon_id = (v_identity ->> 'sporely_taxon_id')::numeric::bigint THEN
        -- §4.2 case 1: the row already holds the concept. Never fall back.
        v_outcome := 'enrichment_refused';
        v_req := v_cur;
      ELSIF v_identity ? 'provider' AND v_identity ->> 'fallback' = 'external_unresolved' THEN
        -- §4.2 case 2.
        v_outcome := 'preserved_unresolved';
        v_req := v_req || pg_catalog.jsonb_build_object(
          'selected_sporely_taxon_id', 'null'::pg_catalog.jsonb,
          'taxon_identity_state', '"external_unresolved"'::pg_catalog.jsonb);
      ELSE
        -- §4.2 case 3: refused, nothing written; the receipt is charged.
        PERFORM private.save_observation_record_receipt(
          v_uid, p_mutation_id, p_observation_id, v_fingerprint, 'refused', 'not_in_release',
          'refused', v_release, v_row.row_version, NULL, v_budget, v_now);
        RETURN pg_catalog.jsonb_build_object(
          'status', 'refused', 'reason', 'not_in_release',
          'identity_outcome', 'refused', 'release_id', v_release);
      END IF;
    ELSE
      v_outcome := 'applied';
    END IF;

    -- §1.4: species_guess follows the name only when the unit changes.
    IF v_req <> v_cur THEN
      v_patch := v_patch || v_req || pg_catalog.jsonb_build_object(
        'species_guess',
        CASE WHEN COALESCE(v_req ->> 'genus', '') !~ '[^[:space:]\u0085   -     　\x1c-\x1f]'
               OR COALESCE(v_req ->> 'species', '') !~ '[^[:space:]\u0085   -     　\x1c-\x1f]' THEN 'null'::pg_catalog.jsonb
             ELSE pg_catalog.to_jsonb(
                    pg_catalog.regexp_replace(v_req ->> 'genus', '^[[:space:]\u0085   -     　\x1c-\x1f]+|[[:space:]\u0085   -     　\x1c-\x1f]+$', '', 'g') || ' ' ||
                    pg_catalog.regexp_replace(v_req ->> 'species', '^[[:space:]\u0085   -     　\x1c-\x1f]+|[[:space:]\u0085   -     　\x1c-\x1f]+$', '', 'g'))
        END);
    END IF;
  END IF;

  -- §5: the location operation's final values.
  IF v_op = 'set_point' THEN
    v_pair_source := v_location ->> 'source';
    v_pair_status := v_location ->> 'status';
    v_set_pair := true;
    v_patch := v_patch || pg_catalog.jsonb_build_object(
      'gps_latitude', v_location -> 'latitude',
      'gps_longitude', v_location -> 'longitude',
      'gps_altitude', v_location -> 'altitude',
      'gps_accuracy', v_location -> 'accuracy',
      'location_source', v_location -> 'source',
      'location_status', v_location -> 'status');
    IF (v_row.gps_latitude, v_row.gps_longitude)
       IS DISTINCT FROM ((v_location ->> 'latitude')::double precision, (v_location ->> 'longitude')::double precision) THEN
      -- A horizontal move: country as supplied (or NULL), region NULL.
      v_patch := v_patch || pg_catalog.jsonb_build_object(
        'country_code', COALESCE(v_location -> 'country_code', 'null'::pg_catalog.jsonb),
        'region_id', 'null'::pg_catalog.jsonb);
    ELSIF v_location ? 'country_code' THEN
      -- Same point: the region survives unless the country changes.
      v_patch := v_patch || pg_catalog.jsonb_build_object('country_code', v_location -> 'country_code');
      IF v_row.country_code IS DISTINCT FROM (v_location ->> 'country_code') THEN
        v_patch := v_patch || pg_catalog.jsonb_build_object('region_id', 'null'::pg_catalog.jsonb);
      END IF;
    END IF;
  ELSIF v_op = 'annotate_point' THEN
    IF v_location ? 'pair' THEN
      v_pair_source := v_location #>> '{pair,source}';
      v_pair_status := v_location #>> '{pair,status}';
      v_set_pair := true;
      v_patch := v_patch || pg_catalog.jsonb_build_object(
        'location_source', v_location #> '{pair,source}',
        'location_status', v_location #> '{pair,status}');
    END IF;
    IF v_location ? 'country_code' THEN
      v_patch := v_patch || pg_catalog.jsonb_build_object('country_code', v_location -> 'country_code');
      IF v_row.country_code IS DISTINCT FROM (v_location ->> 'country_code') THEN
        v_patch := v_patch || pg_catalog.jsonb_build_object('region_id', 'null'::pg_catalog.jsonb);
      END IF;
    END IF;
  END IF;

  -- 10. Change set: the patched record against the locked row. The keys of
  --     v_patch are scalar inputs (checked in step 2) or the fixed identity
  --     and location columns above, never caller-chosen names.
  v_new := pg_catalog.jsonb_populate_record(v_row, v_patch);
  SELECT pg_catalog.array_agg(k ORDER BY k) INTO v_changed
    FROM pg_catalog.jsonb_object_keys(v_patch) k
   WHERE private.save_observation_column_changed(v_new, v_row, k);

  IF v_changed IS NULL THEN
    PERFORM private.save_observation_record_receipt(
      v_uid, p_mutation_id, p_observation_id, v_fingerprint, 'no_change', NULL,
      v_outcome, v_release, v_row.row_version, NULL, v_budget, v_now);
    RETURN pg_catalog.jsonb_build_object(
      'status', 'no_change', 'row', pg_catalog.to_jsonb(v_row),
      'identity_outcome', v_outcome, 'release_id', v_release);
  END IF;

  -- 11.1 The first UPDATE names exactly the changed columns, bound values
  --      only. The taxon rate guard's verdict is read from its own setting.
  PERFORM pg_catalog.set_config('sporely.reference_rate_limited', '', true);
  -- Marks this UPDATE for the image cascade, which then refuses what an
  -- authenticated cascade would (§3.5, section 12 below). Cleared after.
  PERFORM pg_catalog.set_config('sporely.save_observation_user',
    v_uid::pg_catalog.text || ':' || p_observation_id::pg_catalog.text || ':' || pg_catalog.txid_current()::pg_catalog.text, true);
  EXECUTE pg_catalog.format(
    'UPDATE public.observations o SET %s FROM (SELECT ($1).*) n WHERE o.id = $2 AND o.user_id = $3',
    (SELECT pg_catalog.string_agg(pg_catalog.format('%I = n.%I', c, c), ', ') FROM pg_catalog.unnest(v_changed) c))
    USING v_new, p_observation_id, v_uid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('sporely.save_observation_user', '', true);
  IF v_count = 0 THEN
    IF pg_catalog.current_setting('sporely.reference_rate_limited', true) = '1' THEN
      -- The guard set HTTP 429 and Retry-After. Only its bucket count was
      -- written; no receipt, no charge.
      v_retry := GREATEST(1, COALESCE(
        (NULLIF(pg_catalog.current_setting('response.headers', true), '')::pg_catalog.jsonb -> 0 ->> 'Retry-After')::integer, 60));
      RETURN private.save_observation_rate_limited(v_retry, 'taxon_rate');
    END IF;
    RAISE EXCEPTION 'The save was suppressed. Nothing was changed in the cloud.'
      USING ERRCODE = 'P0001', HINT = 'sporely_save_suppressed';
  END IF;

  -- 11.2 Pair reattachment, only when the pair the row holds now is not the
  --      pair the operation set (the invalidation trigger nulled it).
  IF v_set_pair THEN
    SELECT * INTO v_final FROM public.observations o WHERE o.id = p_observation_id;
    IF (v_final.location_source, v_final.location_status)
       IS DISTINCT FROM (v_pair_source, v_pair_status) THEN
      UPDATE public.observations o
         SET location_source = v_pair_source, location_status = v_pair_status
       WHERE o.id = p_observation_id AND o.user_id = v_uid;
    END IF;
  END IF;

  -- 11.3 Record the receipt and charge the budget.
  SELECT * INTO v_final FROM public.observations o WHERE o.id = p_observation_id;
  v_image := pg_catalog.to_jsonb(v_final)
    OPERATOR(pg_catalog.-) (SELECT pg_catalog.array_agg(d.column_name)
                              FROM private.observation_column_dispositions() d
                             WHERE d.disposition IN ('server', 'outside'));
  v_image_bytes := pg_catalog.octet_length(v_image::pg_catalog.text);
  IF v_image_bytes > c_image_max
     OR (CASE WHEN v_budget.image_window_start <= v_now - interval '720 hours'
              THEN 0 ELSE v_budget.image_bytes END) + v_image_bytes > c_owner_image_max THEN
    v_image := NULL;
  END IF;
  PERFORM private.save_observation_record_receipt(
    v_uid, p_mutation_id, p_observation_id, v_fingerprint, 'updated', NULL,
    v_outcome, v_release, v_final.row_version, v_image, v_budget, v_now);
  RETURN pg_catalog.jsonb_build_object(
    'status', 'updated', 'row', pg_catalog.to_jsonb(v_final),
    'identity_outcome', v_outcome, 'release_id', v_release);
END
$$;

ALTER FUNCTION public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
-- EXECUTE for authenticated is granted at the end of 20261214130000, once
-- the receipt-image purge is scheduled (owner decision 6): if that migration
-- fails, no client can save.

COMMENT ON FUNCTION public.save_observation(bigint, bigint, uuid, jsonb, jsonb, jsonb) IS
  'D1: version-checked, idempotent observation save (D0 contract revision 4.1, '
  '§3). Owner-only with a uniform not_owner; one receipt per (owner, mutation '
  'id); answers updated, no_change, refused, conflict, rate_limited or replay.';

-- =============================================================
-- 10. settle_save_attempt (§3.6): end an attempt for good without its
--     payload. Returns the existing receipt, or records an abandoned one so
--     that a late delivery of the id writes nothing.
-- =============================================================

CREATE FUNCTION public.settle_save_attempt(p_observation_id bigint, p_mutation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET extra_float_digits = 1
AS $$
DECLARE
  v_uid pg_catalog.uuid;
  v_row public.observations%ROWTYPE;
  v_receipt private.observation_save_receipts%ROWTYPE;
  v_budget private.observation_save_budget%ROWTYPE;
  v_retry integer;
  v_now pg_catalog.timestamptz;
BEGIN
  v_uid := private.save_observation_caller();
  IF p_observation_id IS NULL OR p_mutation_id IS NULL THEN
    RAISE EXCEPTION 'Invalid settle: p_observation_id and p_mutation_id are required.'
      USING ERRCODE = '22023', HINT = 'invalid_input';
  END IF;
  PERFORM private.save_observation_lock(v_uid, p_observation_id, p_mutation_id);
  SELECT * INTO STRICT v_row FROM public.observations o WHERE o.id = p_observation_id;
  -- One decision time, taken after the locks were granted (§6): image
  -- serving, budget admission and the charge all use it.
  v_now := pg_catalog.clock_timestamp();

  v_receipt := private.save_observation_receipt(v_uid, p_mutation_id);
  IF v_receipt.user_id IS NOT NULL THEN
    IF v_receipt.observation_id <> p_observation_id THEN
      RAISE EXCEPTION 'This mutation id belongs to a different save. Nothing was changed in the cloud.'
        USING ERRCODE = '22023', HINT = 'mutation_id_reused';
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'status', 'receipt',
      'original', private.save_observation_original(v_receipt, v_now),
      'row', pg_catalog.to_jsonb(v_row));
  END IF;

  v_budget := private.save_observation_budget_lock(v_uid, v_now);
  -- The budget row may have been waited for: decide and charge at the time
  -- its lock was granted.
  v_now := pg_catalog.clock_timestamp();
  v_retry := private.save_observation_budget_wait(v_budget, v_now);
  IF v_retry > 0 THEN
    RETURN private.save_observation_rate_limited(v_retry, 'save_budget');
  END IF;
  PERFORM private.save_observation_record_receipt(
    v_uid, p_mutation_id, p_observation_id, NULL, 'abandoned', NULL,
    'none', NULL, v_row.row_version, NULL, v_budget, v_now);
  RETURN pg_catalog.jsonb_build_object('status', 'abandoned', 'row', pg_catalog.to_jsonb(v_row));
END
$$;

ALTER FUNCTION public.settle_save_attempt(bigint, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.settle_save_attempt(bigint, uuid) FROM PUBLIC, anon, authenticated, service_role;
-- EXECUTE for authenticated: granted by 20261214130000.

COMMENT ON FUNCTION public.settle_save_attempt(bigint, uuid) IS
  'D1 (§3.6): ends a save attempt whose outcome is unknown. Returns the existing '
  'receipt (status receipt), or records an abandoned receipt so that a late '
  'delivery of the same mutation id writes nothing (status abandoned).';

-- =============================================================
-- 11. admin_database_health: classify the two new private tables as the
--     owners' observation data. 20261126120000 §12's body verbatim, plus one
--     rule.
-- =============================================================

CREATE OR REPLACE FUNCTION private.admin_database_health_classify(p_schema text, p_table text, p_has_release_id boolean DEFAULT false)
 RETURNS TABLE(category text, component text)
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog'
AS $$
  SELECT x[1], x[2]
  FROM (
    SELECT CASE
      -- 1. One row per observation; grows with observations, not releases.
      WHEN p_schema = 'taxonomy_v3' AND p_table IN ('identification_snapshot', 'resolution_link')
        THEN ARRAY['user_data', 'observations']

      -- 2. Taxonomy, matched by pattern.
      WHEN p_schema ~ '^taxonomy_v[0-9]+$'
        THEN ARRAY['taxonomy_reference', p_schema]
      WHEN p_schema = 'public' AND p_table ~ '^taxonomy_' AND p_has_release_id
           AND p_table !~ '_(releases|import_runs)$'
        THEN ARRAY['taxonomy_reference', 'taxonomy_release_payload']
      WHEN p_schema = 'public' AND p_table ~ '^taxonomy_'
        THEN ARRAY['taxonomy_reference', 'taxonomy_registry']
      WHEN p_schema = 'public' AND (p_table ~ '^taxa(_|$)' OR p_table ~ '^taxon_')
        THEN ARRAY['taxonomy_reference', 'legacy_taxonomy']
      WHEN p_schema = 'private' AND p_table ~ '^(taxon_identity_repair|retired_resolution_repair)_'
        THEN ARRAY['taxonomy_reference', 'taxonomy_maintenance']

      -- 3. Other reference datasets, platform and operations.
      WHEN p_schema = 'public' AND p_table IN ('spatial_ref_sys', 'public_regions')
        THEN ARRAY['taxonomy_reference', 'other_reference']
      WHEN p_schema IN ('pg_catalog', 'information_schema')
        THEN ARRAY['system_other', 'postgres_catalog']
      WHEN p_schema ~ '^pg_(toast_)?temp_'
        THEN ARRAY['system_other', 'temporary']
      WHEN p_schema IN (
        'auth', 'storage', 'realtime', '_realtime', 'vault', 'cron', 'net',
        'supabase_migrations', 'supabase_functions', 'extensions', 'graphql',
        'graphql_public', 'pgsodium', 'pgsodium_masks', 'pgbouncer', '_analytics',
        'pgmq', 'supabase_admin'
      )
        THEN ARRAY['system_other', 'supabase_platform']
      WHEN p_schema = 'public' AND p_table IN (
        'admin_action_log', 'client_activity_daily',
        'media_object_deletion_accounting', '_media_worker_config'
      )
        THEN ARRAY['system_other', 'app_operations']
      WHEN p_schema = 'private' AND p_table = 'sync_client_write_block'
        THEN ARRAY['system_other', 'app_operations']
      WHEN p_schema = 'private' AND p_table IN ('media_key_retirements', 'retired_media_key_roots')
        THEN ARRAY['system_other', 'app_operations']

      -- 4. User data, by explicit allowlist.
      WHEN p_schema = 'public' AND p_table IN (
        'observations', 'observation_images', 'observation_identifications',
        'observation_shares', 'observation_spore_summaries',
        'observation_reference_uses', 'spore_measurements', 'spore_annotations',
        'spore_measurement_mosaics', 'spore_measurement_mosaic_tiles'
      )
        THEN ARRAY['user_data', 'observations']
      WHEN p_schema = 'private' AND p_table IN ('observation_save_receipts', 'observation_save_budget')
        THEN ARRAY['user_data', 'observations']
      WHEN p_schema = 'public' AND p_table IN (
        'profiles', 'calibrations', 'comments', 'comment_moderation', 'follows',
        'friendships', 'user_blocks', 'reports'
      )
        THEN ARRAY['user_data', 'accounts_social']
      WHEN (p_schema = 'public' AND p_table IN (
             'reference_values', 'reference_works', 'reference_measurement_sets',
             'reference_taxon_treatments', 'reference_curated_forks',
             'reference_client_devices'
           ))
        OR (p_schema = 'private' AND p_table ~ '^(curated_reference|reference|shared_reference)_')
        THEN ARRAY['user_data', 'reference_library']

      -- 5. Never silently folded into user data.
      ELSE ARRAY['unclassified', 'unclassified']
    END AS x
  ) c;
$$;

-- =============================================================
-- 12. The two media-version cascades, inside a save: scope the child UPDATE
--     to the observation's owner. An authenticated PATCH already reaches only the
--     owner's children (RLS); save_observation runs as its definer, so
--     without the scope a visibility change would reach a foreign-owned
--     legacy child, whose ownership guard then refuses the save and names
--     the other owner. Inside a save (the setting
--     sporely.save_observation_user), the image cascade also refuses what an
--     authenticated cascade's guard and policy refuse. Outside a save both
--     cascades are 20260804120000's, unchanged (a trusted ownership transfer
--     still bumps the previous owner's children).
-- =============================================================

CREATE OR REPLACE FUNCTION public._media_bump_child_images_on_obs()
  RETURNS TRIGGER LANGUAGE plpgsql SET search_path='public,pg_catalog'
AS $$
DECLARE
  v_dual bigint;
  v_unchecked bigint;
BEGIN
  IF (TG_OP = 'UPDATE')
     AND NEW.visibility IS NOT DISTINCT FROM OLD.visibility
     AND NEW.is_draft   IS NOT DISTINCT FROM OLD.is_draft
     AND NEW.user_id    IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text, 42));
  -- The save branch needs the marker the RPC sets for this very UPDATE
  -- (owner, observation and transaction) and an unchanged owner (a save
  -- never changes user_id), so an ownership transfer, or another statement
  -- with a stale or hand-set marker, takes the ordinary cascade.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR COALESCE(pg_catalog.current_setting('sporely.save_observation_user', true), '')
        <> NEW.user_id::pg_catalog.text || ':' || NEW.id::pg_catalog.text || ':' || pg_catalog.txid_current()::pg_catalog.text THEN
    -- Every other writer: 20260804120000's cascade, unchanged.
    UPDATE public.observation_images
       SET media_version = media_version + 1
     WHERE observation_id = NEW.id;
  ELSE
    -- Inside save_observation, which runs as its definer: reach only the
    -- owner's children (an authenticated PATCH reaches only those, by RLS),
    -- and refuse what an authenticated cascade's image sync-identity guard
    -- (rule 2) and image policy WITH CHECK would refuse, on exactly the rows
    -- this UPDATE changed. An error rolls the whole save back. (With several
    -- failing children the direct path's answer depends on its scan order;
    -- here the guard's refusal is reported first.) The setting can be set by
    -- any session, but only ever narrows this cascade.
    WITH bumped AS (
      UPDATE public.observation_images
         SET media_version = media_version + 1
       WHERE observation_id = NEW.id
         AND user_id = NEW.user_id
      RETURNING sync_key, desktop_id, storage_path, image_type
    )
    SELECT pg_catalog.count(*) FILTER (WHERE sync_key IS NOT NULL AND desktop_id IS NOT NULL),
           pg_catalog.count(*) FILTER (WHERE NOT COALESCE(
             storage_path LIKE NEW.user_id::pg_catalog.text || '/%'
             OR (storage_path IS NULL AND image_type = 'microscope'), false))
      INTO v_dual, v_unchecked
      FROM bumped;
    IF v_dual > 0 THEN
      RAISE EXCEPTION 'A record with a Sporely sync key cannot also carry a desktop link. Nothing was changed in the cloud.'
        USING ERRCODE = 'P0001', HINT = 'sporely_sync_identity_refused';
    END IF;
    IF v_unchecked > 0 THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "observation_images"'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public._media_bump_mosaics_on_obs()
  RETURNS TRIGGER LANGUAGE plpgsql SET search_path='public,pg_catalog'
AS $$
BEGIN
  IF (TG_OP = 'UPDATE')
     AND NEW.visibility            IS NOT DISTINCT FROM OLD.visibility
     AND NEW.is_draft              IS NOT DISTINCT FROM OLD.is_draft
     AND NEW.spore_data_visibility IS NOT DISTINCT FROM OLD.spore_data_visibility
     AND NEW.user_id               IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NULL;
  END IF;
  -- Inside save_observation: only the owner's mosaics (as RLS gives an
  -- authenticated PATCH). Every other writer: unchanged.
  UPDATE public.spore_measurement_mosaics
     SET media_version = media_version + 1
   WHERE observation_id = NEW.id
     AND (NEW.user_id IS DISTINCT FROM OLD.user_id
          OR COALESCE(pg_catalog.current_setting('sporely.save_observation_user', true), '')
             <> NEW.user_id::pg_catalog.text || ':' || NEW.id::pg_catalog.text || ':' || pg_catalog.txid_current()::pg_catalog.text
          OR user_id = NEW.user_id);
  RETURN NULL;
END $$;

-- =============================================================
-- 13. No caller-defined trigger on a table the save writes. anon and
--     authenticated held TRIGGER on spore_measurement_mosaics, which the
--     mosaic cascade updates as the definer inside a save: a trigger a
--     direct SQL session attached there would run as postgres. No client
--     creates triggers. (observations, observation_images and the private
--     tables grant no TRIGGER to them; pgTAP asserts it.)
-- =============================================================

LOCK TABLE public.spore_measurement_mosaics IN SHARE ROW EXCLUSIVE MODE;
REVOKE TRIGGER ON TABLE public.spore_measurement_mosaics FROM anon, authenticated;

-- A trigger attached earlier would survive the revoke, and a trigger runs
-- its WHEN predicate too. Refuse to install the RPC unless what runs under
-- the definer on the tables the save writes is exactly what was reviewed:
--   * each trigger's complete definition (events, timing, WHEN predicate,
--     function, arguments) and firing mode (enabled, ALWAYS);
--   * its function's body (md5 of prosrc), language, owner, SECURITY DEFINER
--     flag and settings (search_path);
--   * each table's owner, its row-level security flags and the roles that
--     hold TRIGGER on it.
-- Functions a trigger function calls are not covered; they are reviewed with
-- the trigger function that calls them.
-- The fingerprint is the md5 of those lines (byte order). This migration's
-- expected value never changes, so fresh installs keep working: it is the
-- state the migrations before this one produce. A later migration that changes
-- one of these triggers, trigger functions or tables does not edit this file:
-- it asserts its own new value if it needs the gate, and it updates
-- save_observation_test.sql, which checks the current schema. That failing
-- test is the prompt to review the change under the definer.
CREATE FUNCTION private.save_observation_trigger_fingerprint_lines()
RETURNS SETOF pg_catalog.text
LANGUAGE sql
STABLE
SET search_path = ''
SET quote_all_identifiers = off
AS $$
  WITH rel(oid) AS (
    VALUES ('public.observations'::pg_catalog.regclass), ('public.observation_images'::pg_catalog.regclass),
           ('public.spore_measurement_mosaics'::pg_catalog.regclass),
           ('private.observation_save_receipts'::pg_catalog.regclass),
           ('private.observation_save_budget'::pg_catalog.regclass)
  )
  SELECT t.tgrelid::pg_catalog.regclass::pg_catalog.text || ' trigger ' || pg_catalog.pg_get_triggerdef(t.oid)
           || ' enabled=' || t.tgenabled::pg_catalog.text
           || ' function=' || p.oid::pg_catalog.regprocedure::pg_catalog.text
           || ' owner=' || p.proowner::pg_catalog.regrole::pg_catalog.text
           || ' language=' || l.lanname::pg_catalog.text
           || ' security_definer=' || p.prosecdef::pg_catalog.text
           || ' config=' || COALESCE(pg_catalog.array_to_string(p.proconfig, ','), '')
           || ' body_md5=' || pg_catalog.md5(p.prosrc)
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
$$;

CREATE FUNCTION private.save_observation_trigger_fingerprint()
RETURNS pg_catalog.text
LANGUAGE sql
STABLE
SET search_path = ''
SET quote_all_identifiers = off
AS $$
  SELECT pg_catalog.md5(pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C"))
    FROM private.save_observation_trigger_fingerprint_lines() AS x(line)
$$;

REVOKE ALL ON FUNCTION private.save_observation_trigger_fingerprint_lines() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.save_observation_trigger_fingerprint() FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  v_actual pg_catalog.text := private.save_observation_trigger_fingerprint();
  v_list pg_catalog.text;
  v_effective pg_catalog.text;
BEGIN
  -- The fingerprint lists direct grantees. An API role could still reach
  -- TRIGGER through role membership or PUBLIC: check the effective privilege.
  SELECT pg_catalog.string_agg(r.rolname || ' on ' || t.tab, ', ' ORDER BY r.rolname, t.tab)
    INTO v_effective
    FROM (VALUES ('anon'), ('authenticated')) AS r(rolname),
         (VALUES ('public.observations'), ('public.observation_images'), ('public.spore_measurement_mosaics'),
                 ('private.observation_save_receipts'), ('private.observation_save_budget')) AS t(tab)
   WHERE pg_catalog.has_table_privilege(r.rolname, t.tab, 'TRIGGER');
  IF v_effective IS NOT NULL THEN
    RAISE EXCEPTION 'save_observation not installed: an API role holds TRIGGER (directly, through PUBLIC or by membership): %', v_effective;
  END IF;
  IF v_actual IS DISTINCT FROM '8119b721c6e4f65fa65b91e9f79be40a' THEN
    SELECT pg_catalog.string_agg(x.line, E'\n' ORDER BY x.line COLLATE "C")
      INTO v_list
      FROM private.save_observation_trigger_fingerprint_lines() AS x(line);
    RAISE EXCEPTION 'save_observation not installed: the triggers, trigger functions or table security on the tables it writes are not the reviewed set (fingerprint %).', v_actual
      USING DETAIL = v_list;
  END IF;
END
$$;

COMMIT;
