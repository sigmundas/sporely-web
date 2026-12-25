#!/usr/bin/env bash
# The web client's save module (src/save-observation.js, sync-integrity D2)
# through the real @supabase/supabase-js client against the LOCAL test stack:
# updated, replay, conflict, an identity clear, settle and a late delivery,
# invalid input, the offline queue's two-phase creation (src/queue-create.js),
# and a 429 from the save budget. Needs node_modules (npm ci).
# Only on the isolated stack of scripts/test-db-local.sh.
set -euo pipefail

case "${SUPABASE_PROJECT_ID:-}" in
  sporely-web-dbtest|sporely-web-dbtest-*) ;;
  *) echo "FAIL: run through scripts/test-db-local.sh (needs the isolated test stack)" >&2; exit 1 ;;
esac
DB="${SUPABASE_DB_CONTAINER:-}"
[ "$DB" = "supabase_db_${SUPABASE_PROJECT_ID}" ] || { echo "FAIL: SUPABASE_DB_CONTAINER does not match the test stack" >&2; exit 1; }
case "${API_URL:-}" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "FAIL: non-local API_URL" >&2; exit 1 ;; esac
: "${ANON_KEY:?}" "${JWT_SECRET:?}"
cd "$(dirname "$0")/../.."
[ -d node_modules/@supabase/supabase-js ] || { echo "FAIL: node_modules/@supabase/supabase-js missing (npm ci)" >&2; exit 1; }
P() { docker exec -i "$DB" psql -X -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

U=00000000-0000-4000-8000-0000000d2c01
OBS_ID=$(P <<SQL | tail -1
INSERT INTO auth.users(id,aud,role,email,raw_user_meta_data,created_at,updated_at)
VALUES ('$U','authenticated','authenticated','d2-client@example.test','{}',now(),now());
INSERT INTO public.profiles(id,username,display_name,is_banned) VALUES ('$U','d2_client','D2 Client',false)
ON CONFLICT (id) DO NOTHING;
-- A release with one concept, and a concept outside it (for the queue phase 2).
INSERT INTO public.taxonomy_v2_releases (
  release_id, taxonomy_schema_version, export_schema_version, manifest_schema_version,
  exporter_version, scope_predicate_id, source_gz_sha256, source_sqlite_sha256,
  whole_export_sha256, manifest_sha256, generated_at, status, row_counts,
  authoritative_namespace_counts, legacy_source_counts, dangling_parent_count,
  dangling_parent_report, source_manifest
) VALUES (
  'tax-2099.12.15-02', 2, 1, 1, 'test', 'test',
  repeat('a', 64), repeat('b', 64), repeat('c', 64), repeat('d', 64),
  now(), 'active', '{}', '{}', '{}', 0, '{}', '{}');
INSERT INTO public.taxonomy_v2_concepts (sporely_taxon_id, first_seen_release_id) VALUES
  (992501, 'tax-2099.12.15-02'), (992509, 'tax-2099.12.15-02');
INSERT INTO public.taxonomy_v2_taxa (
  release_id, sporely_taxon_id, genus, specific_epithet, canonical_scientific_name,
  taxon_rank, canonical_source_system, canonical_external_id
) VALUES ('tax-2099.12.15-02', 992501, 'Amanita', 'muscaria', 'Amanita muscaria', 'species', 'test', 'a-1');
INSERT INTO public.observations(user_id,date,visibility,is_draft,notes) VALUES ('$U','2026-12-01','private',false,'n0') RETURNING id;
SQL
)
USER_JWT=$(U="$U" JWT_SECRET="$JWT_SECRET" node -e '
const c = require("node:crypto")
const b = o => Buffer.from(JSON.stringify(o)).toString("base64url")
const h = b({ alg: "HS256", typ: "JWT" })
const p = b({ sub: process.env.U, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 })
process.stdout.write(h + "." + p + "." + c.createHmac("sha256", process.env.JWT_SECRET).update(h + "." + p).digest("base64url"))')

FILL_BUDGET_CMD="docker exec -i $DB psql -X -U postgres -v ON_ERROR_STOP=1 -qAt -c \"UPDATE private.observation_save_budget SET admitted = 600, window_start = now() WHERE user_id = '$U'\"" \
API_URL="$API_URL" ANON_KEY="$ANON_KEY" USER_JWT="$USER_JWT" USER_ID="$U" OBS_ID="$OBS_ID" \
  node supabase/tests/save_observation_client_check.mjs
