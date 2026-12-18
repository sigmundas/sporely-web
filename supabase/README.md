# Supabase Database

This folder is the authoritative home for the Sporely Supabase schema.

## Rules

- `migrations/` is authoritative. Every real Supabase change belongs here.
- `schema.sql` is a generated snapshot of the live schema, not the source of truth.
- If you change the schema in the Supabase dashboard or SQL editor, follow it with a migration or a `supabase db diff` update.
- Do not try to keep Postgres DDL identical to the desktop SQLite schema; the two databases intentionally diverge where the runtimes differ.

## Running the database tests locally

One command runs every database test in `tests/` against an isolated local
Supabase stack in Docker:

```sh
npm run test:db                    # full suite: *.sql, then *.sh (about 10 min)
npm run test:db -- --sql-only      # only the *.sql files, on one reset
npm run test:db -- supabase/tests/sync_key_identity_test.sql   # selected files
```

`scripts/test-db-local.sh` starts its own stack (project id
`sporely-web-dbtest`, ports 55320-55330, override with
`SPORELY_DBTEST_PROJECT_ID` / `SPORELY_DBTEST_PORT_BASE`), so it neither
collides with nor resets a dev stack from `supabase start`. It runs
`supabase db reset --local` (the full migration chain), runs each `*.sql`
file with psql (`ON_ERROR_STOP`; a file without its own top-level `BEGIN` runs
inside `BEGIN ... ROLLBACK`; pgTAP files must print a plan and report every
planned test ok), runs each `*.sh` file after its own fresh reset, stops the
stack if it started it (`--keep-running` leaves it up), and exits non-zero on
any failure. A Postgres backend crash fails the file it happened in, even a
known failure. It never links, pushes to or reads a hosted project: the
project id must start with `sporely-web-dbtest`, selected files must be in
`supabase/tests/`, only one run per stack holds the lock, inherited variables
that could redirect a connection (`SUPABASE_SERVICES_HOSTNAME`,
`SUPABASE_*_URL`, `DATABASE_URL`, `PG*`) are cleared, a TCP `DOCKER_HOST` is
refused, and the REST tests only get the test stack's own API URL. It needs
Docker and the Supabase CLI.

Local-only adjustments the script makes on its test stack:

- `supautils.hint_roles = ''`. On the local `supabase/postgres` 17.6.1.x
  images, supautils' permission-denied hint crashes the backend (signal 11)
  when `anon`, `authenticated` or `service_role` is refused EXECUTE on a
  function, which fails every test that checks a refused call. The refusal
  (42501) is unchanged; only the hint text is dropped. No test checks it.
- `pgtap` is installed before the SQL files run, as `supabase test db` does.

Known failures are listed in `KNOWN_FAILURES` at the top of the script, each
with the signature of its failure and the reason. An entry matches by file name
and by failure: the file must fail, its log must contain the signature, and
every failing pgTAP result must match it. A known-failing file that fails in
any other way is an ordinary `FAIL`, so a new regression in that file is not
hidden behind the known one. Matching files are reported as `XFAIL`, and the
run fails if one starts passing so the entry gets removed. A file stops at its
first failed check, so a known failure should be its file's last check (the
checks after it do not run). Today:

- `public_observation_point_prep_test.sql`: migration `20260721120000`
  re-created `get_public_observation` without the `Not_set` filter that
  `20260716140000` added for per-point `contrastMethod`, `mountReagent` and
  `stainReagent`, so the RPC returns `"Not_set"` for those keys. That check
  is the file's last, so its other checks still run.
- `reference_client_capability_rollback_test.sh`,
  `reference_client_devices_clear_stale_test.sh` and
  `shared_reference_backfill_migration_test.sh`: written while their stage
  was the newest migration; later migrations (`20261002150000`,
  `20261026180718`, `20261125210000`) changed the state they compare against.
  They need rewriting, or retiring, to run at today's head; until then the
  checks after their known failure do not run.

The `*.test.ts` files here are Deno tests of edge-function code and
`tests/js/*.test.js` are Node tests (`npm test`, CI); neither needs the
database.

## AI identification tables

- `public.observation_identifications` stores cached AI service result sets for a given observation and user.
- `public.observation_identifications_community_view` exposes read-only cached AI result rows for observations the viewer can see.
- `public.observations.ai_selected_*` stores the single suggestion the user selected from a result set.
- `observation_identifications` is defined in the baseline `migrations/20260521120000_baseline_live_public_schema.sql`; later AI-related changes include `migrations/20260521150000_add_observation_identification_ai_metadata.sql`, `migrations/20260613200000_add_observation_identifications_community_view.sql`, `migrations/20260812160000_sanitize_identifications_community_view.sql` and `migrations/20260922140000_atomic_observation_identification.sql`.

## Account entitlement / privacy enforcement

- `public.profiles` contains both user-editable profile fields and server-owned entitlement/quota state.
- Normal clients can read `public.profiles` only for their own user id. Public
  identity lookups use the read-only `public.public_profiles` projection,
  which contains only `id`, `username`, `display_name`, `avatar_url`, and
  `bio`.
- Server-owned fields include `cloud_plan`, `is_pro`, `full_res_storage_enabled`, `storage_quota_bytes`, `storage_used_bytes`, `billing_status`, `billing_provider`, `billing_customer_id`, `billing_payment_id`, `billing_checkout_session_id`, `billing_updated_at`, `total_storage_bytes`, `image_count`, `is_admin`, and `is_banned`.
- Normal authenticated writes cannot change those server-owned fields; the `trg_profiles_protect_privileged_fields` trigger preserves them.
- Free accounts can keep at most 20 cloud observations that are private or fuzzed (`visibility != 'public' OR location_precision = 'fuzzed'`); the enforcement trigger takes a per-user lock so concurrent inserts cannot race past the cap.
- The R2 upload worker updates storage tallies through the service-role RPC `apply_profile_storage_delta`, which is not callable by normal authenticated users.

## Edge Functions

- `delete-account`
  - Authenticated self-service account deletion endpoint
  - Verifies the caller with the request JWT, then uses the service role to clean up media, observations, profile state, and the underlying auth user
- `create-pro-checkout`
  - Authenticated Stripe Checkout session creator for the one-time Sporely Pro purchase
  - Requires `STRIPE_SECRET_KEY` and `STRIPE_PRO_PRICE_ID`
- `stripe-webhook`
  - Public Stripe webhook endpoint
  - Verifies the Stripe signature, marks paid checkout sessions as Pro, and revokes Pro on matching refunds

## Notes

- The `schema.sql` snapshot should be regenerated from the current Supabase state when migrations change.
- Keep ad hoc dashboard SQL out of source control unless it becomes a tracked migration.
- The Phase 1 Free/Pro integrity migration lives in `migrations/20260530121500_free_pro_entitlement_integrity.sql`.
