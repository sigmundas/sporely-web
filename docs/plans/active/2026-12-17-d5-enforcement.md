# D5: enforcement of `save_observation` for observations (2026-12-17)

Sync-integrity package D5 (sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §7.2 "How unconditional
legacy writes are closed", §8 deletion item 18, §9 D5). **Prepared, not
applied.** Applying it is a production permission change: owner-gated, after
D4 is verified, with its own approval.

Scope: `public.observations` only. Child tables keep their grants until D6.
INSERT and DELETE are unchanged (creation stays a direct INSERT, D0 §10;
deletion is its own design, D0 §9).

## Files

| File | Role |
|---|---|
| `supabase/migrations/20261217120000_enforce_observation_save_rpc.sql` | the change; refuses to commit unless its effective-privilege check passes |
| `supabase/observation-save-d5-preflight.sql` | read-only capture (before) and verification (after) |
| `supabase/rollbacks/20261217120000_rollback.sql` | restores the pre-D5 grants; not a migration |
| `supabase/tests/observation_save_enforcement_test.sql` | pgTAP: the enforced state |
| `supabase/tests/observation_save_enforcement_rollback_test.sh` | preflight, idempotency, rollback, and that the pgTAP file fails without D5 |

## What changes

| | Before D5 (migrations up to `20261214130000`) | After D5 |
|---|---|---|
| `observations`, `authenticated` | table `SELECT, INSERT, UPDATE, DELETE` | table `SELECT, INSERT, DELETE`; `UPDATE (image_key, thumb_key)` |
| `observations`, `anon`, `PUBLIC` | nothing | nothing (UPDATE revoked again, idempotently) |
| `observations`, `service_role` | all | all (unchanged) |
| `set_observation_identification_v2(bigint, bigint, text ×5, boolean, text ×3)` (definer) | `authenticated`, `service_role` | `service_role` |
| `set_observation_selected_taxon_v2(bigint, bigint)` (definer) | `authenticated`, `service_role` | `service_role` |
| `set_observation_location(bigint, double precision ×2, real ×2, text ×2)` (invoker) | `authenticated` | nobody but `postgres` |
| `private.sync_client_write_block` | empty, or operator rows | plus `0.9.26`, `0.9.27`, `0.9.28`, `0.9.29`, `0.9.30`, `1.0.0`, `1.0.1` (reason `D5 (20261217120000): …`) |

What clients then see:
- Web/Android at D2 or later, desktop at D3 or later: nothing changes. Their
  only direct observation UPDATE is the cover pair.
- A pre-D2 web/Android build or a pre-D3 desktop: a content PATCH and the
  three old RPCs fail with `42501` (PostgREST HTTP 403, "permission denied").
  Desktops 0.9.26 and later classify a 403 without an auth word as a per-row
  failure, not a sign-in failure. A listed desktop's create, delete, cover
  and child writes, and its `save_observation` call, stop with the
  `P0001`/`sporely_upgrade_required` refusal, which shows the upgrade banner.
- Desktops before 0.9.26 are already stopped by the sync brake, but a content
  PATCH now fails with 403 before the brake; v0.8.13 and v0.9.1 treat a 403 as
  a sign-in failure (accepted: owner decision below).

## Preconditions (all, before asking for approval)

1. **D4 verified in production**: `20261214120000` and `20261214130000`
   applied; the D2 web deployed; the D3 desktop released and installed; D4's
   smoke tests passed; the receipt purge job active.
2. **The D3 desktop's version is not in the list above** (main and the D3
   branch both carry `1.1.0` today; see owner decision 2).
3. **No old client exists, positively confirmed per installation.** "Closed"
   is not enough: a listed desktop that is reopened later with a pending
   deletion deletes the media through the worker first, and only then is its
   row deletion refused (live rows pointing at missing files; a grant
   rollback cannot bring the bytes back). For each installation, record that
   it was upgraded (it reported the new version) or permanently removed
   (uninstalled, or its local database deleted or signed out). The owner is
   the only desktop user, so this is the owner's own list of computers and
   test profiles. If any installation cannot be confirmed, either enforce the
   same version list in the media worker first, or drop section 3 (the
   write-stop rows) from the migration (owner decision 3).
   From the preflight's activity section (last 30 days, counts only):
   - `desktop_app`: no version below the D3 release seen since the D3
     install.
   - `android_app`, `ios_app`, `web_browser`, `web_pwa`: every user seen is on
     a build that reports a version **above the last pre-D2 release**. Today
     the released web (`v0.7.19`) and the D2 branch both report `0.7.19`
     (`package.json`), so the activity table cannot tell them apart: D4 must
     ship the D2 web and the app builds with a new version, and this check
     uses that version as the minimum per platform. Installed apps package
     their own `dist`, so the web deploy alone does not upgrade them; a stale
     PWA cache is an old client until it reloads.
4. **Queued captures drained, on the device that owns the queue.** Pre-D2
   offline queues used the identity RPCs and direct PATCHes. Each device that
   queued captures before upgrading has opened the upgraded app online and
   its queue shows empty (including a capture whose answer was lost). The
   server cannot see a device's queue.
5. **No old RPC call in the last 7 days, and no unexplained observation
   PATCH.** In the Supabase Logs Explorer (API logs): no
   `POST /rest/v1/rpc/set_observation_identification_v2`,
   `…/set_observation_selected_taxon_v2` or `…/set_observation_location`.
   The logs show method and path, not the PATCH body, so a
   `PATCH /rest/v1/observations` cannot be classified as a cover update by
   the log alone: each one in the window must come from a client already
   confirmed current (user agent / `x-client-info`, desktop
   `x-sporely-client-version`), otherwise treat it as an old client
   (precondition 3 not met).
6. **The pre-D5 capture matches.** Run the preflight read-only (below):
   `matches_pre_d5 = t`, `d1_installed = t`, `purge_job_active = t`,
   `latest_migration` is the last D4 migration. Save its full output
   (section 2 is the exact state the rollback restores).
7. **A fresh backup** (Dashboard → Database → Backups, or a logical dump of
   the schema's privileges: `pg_dump --schema-only` is enough for a grant
   change) taken just before.
8. Migration history: `supabase migration list` shows nothing pending but
   `20261217120000` (the documented deferred version excepted). If anything
   landed after `20261217120000` was written, re-time this unapplied file so
   it sorts last before deploying (allowed: it was never applied).

## Apply

Through the repository's deploy path only (AGENTS.md "Supabase migration
safety"): while `supabase/deploy-exceptions.json` lists a deferred migration,

```
node scripts/supabase-deploy-tree.mjs prepare --allow 20261217120000 --ref <committed ref>
node <deploy tree>/scripts/supabase-deploy-tree.mjs check --tree <deploy tree>
# in the deploy tree, after check passed and with the owner's approval:
supabase db push --linked
node <deploy tree>/scripts/supabase-deploy-tree.mjs post-verify --tree <deploy tree>
```

The migration checks D1 is installed and granted, then takes
`SHARE ROW EXCLUSIVE` on `observations` (`lock_timeout` 10 s). That waits
for every in-flight writer, so a legacy PATCH admitted under the old grant
finishes before the revoke instead of overwriting a later save; writers
arriving meanwhile queue and are checked under the new grants. Reads are not
blocked. If a writer holds its transaction longer than 10 s the migration
aborts with `55P03` and changes nothing: retry. It then applies the revokes,
the cover grant and the write-stop rows, and verifies the effective
privileges before `COMMIT`; any surprise aborts the whole transaction.
Residual: an old definer RPC (identification) whose EXECUTE check passed
just before the lock may still complete its UPDATE right after; precondition
5 makes that window empty in practice.

## Verify (read-only)

```
psql "$PROD_URL" -v ON_ERROR_STOP=1 -F '|' -f supabase/observation-save-d5-preflight.sql
```

Expected: `matches_post_d5 = t` (this includes `write_stop_missing` empty:
all seven versions listed, with D5's reason or an operator's),
`latest_migration = 20261217120000`, the table ACL item
`authenticated=ard/postgres`, column ACLs on `image_key` and `thumb_key` only
(`authenticated=w/postgres`), and the three old writers without
`authenticated`.

Also re-run `supabase/ingestion-location-provenance-probe.sql` with
`expect=applied` if it is part of the routine checks: since D5 it expects
`authenticated` NOT to execute `set_observation_location`.

## Smoke tests (owner's own account, real clients)

1. Web (current deploy): edit notes and visibility of an observation; set a
   name; move the point. Each saves (no error toast) and the row's
   `row_version` increases.
2. Web: add a photo to an observation without a cover, and delete the cover
   photo of another: the cover updates (the cover-pair grant).
3. Web: create an observation online and one offline, then go online: both
   arrive, with their names (creation phase 2 through `save_observation`).
4. Desktop (D3 release): edit a field, sync; create an observation with a
   name, sync; the web shows both.
5. Android app (current build): one edit and one capture.
6. Postgres logs: no `terminated by signal` after the first refused calls
   (supautils, D1 follow-ups §4); API logs: no unexpected 403 bursts from
   current clients.

## Rollback

`supabase/rollbacks/20261217120000_rollback.sql` restores the pre-D5 grants
(table UPDATE for `authenticated`, the old writers' EXECUTE in their pre-D5
ACL order) and removes only D5's own write-stop rows (its seven versions with
its exact reason; operator rows stay). It is idempotent and checks its result
before `COMMIT`. Compare its header with the pre-D5 capture first (a
`matches_pre_d5 = t` capture means no explicit column grants and the reviewed
effective privileges); adapt and test it locally if production differed.

It is applied only as a compensating migration through the deploy tree, also
in an emergency, never as ad hoc SQL: otherwise production history still
records D5 as applied while its grants are gone, and a fresh reset would
differ from production. Prepare it before D5 is applied: copy the file to
`supabase/migrations/<timestamp>_rollback_observation_save_enforcement.sql` on
a branch, run the rollback test against it, and keep that branch ready (not
merged). Rolling back is a production write: owner approval first.
Afterwards the preflight reports `matches_pre_d5 = t`.

Rollback restores the legacy bypass: unconditional PATCHes can again
overwrite version-checked saves (they still bump `row_version`, so D2/D3
clients detect them).

## Stop conditions

Stop and ask the owner, changing nothing (or rolling back), when:
- any precondition above fails, or the preflight matches neither state;
- the migration aborts (its message names the failed check);
- after apply, any current-client smoke test fails with `42501`/403, or a
  current client writes nothing where it used to (a writer missed by the
  inventory): roll back first, then investigate;
- an upgraded desktop shows the upgrade banner (its version is listed): roll
  back the write-stop rows of that version only, after owner approval;
- Postgres logs show a backend crash after refused calls;
- the old-client population is not zero, or a queued capture is still
  pending on any device.

## Owner decisions

1. **403 for old clients' content writes.** The contract says refusals are
   `P0001`, never `42501`/403, because v0.8.13 and v0.9.1 treat 403 as a
   sign-in failure. A privilege revoke can only answer `42501`: PostgREST
   checks privileges before any trigger runs, so the write stop cannot turn
   a content PATCH into `P0001`. The draft accepts 403 for content writes of
   pre-D3 desktops and pre-D2 web/Android builds (none should exist, given
   the preconditions). The alternative, a PostgREST `db-pre-request` check
   that refuses listed builds with `P0001` before any statement, is a new
   project-wide hook and is not drafted.
2. **The D3 desktop's version.** `1.1.0` is on main (pre-D3) and on the D3
   branch. The draft does not list `1.1.0`; if a pre-D3 `1.1.0` build was
   ever installed, the D3 release must take a new version and `1.1.0` is
   added to the list.
3. **Write-stop rows in the migration.** The draft lists the seven released
   pre-D3 desktops so they stop with the clear upgrade message. The contract
   warns that a listed build can still delete media through the worker
   (precondition 3 covers it). Alternative: leave the list to an operator
   step after apply.
4. **The old writers stay installed** (revoked, not dropped), so rollback is a
   grant. Dropping them is a later cleanup after D5 has run without
   rollback.
5. **`service_role` keeps EXECUTE** on `set_observation_identification_v2` and
   `set_observation_selected_taxon_v2` (unchanged; no server caller found
   besides the taxonomy rehearsal scripts, which run as `postgres`).

## After apply

- Update the "Version-checked observation saves" status table in
  `docs/supabase-sync-contract.md` in both repositories: direct content
  PATCH and the three RPCs refused; the refusal table gains the `42501`
  case for old clients.
- sporely-py: mark deletion item 18 `removed` in
  `tests/test_sync_deletion_inventory.py` and record D5 in the audit plan §9.
- The legacy-path pgTAP files restore the pre-D5 grants inside their own
  rolled-back transactions (their guards still run for `service_role` and
  definer writes); drop those fixtures when the old writers are dropped.

## Verification so far (isolated local stack, `npm run test:db`, 2026-12-17)

Nothing was run against production.
- Full suite at `20261217120000`: 112 passed, 0 failed, 4 known failures
  (the runner's pre-existing list). `observation_save_enforcement_test.sql`
  74/74; `observation_save_enforcement_rollback_test.sh` passes (pre-D5
  recognised at `20261214130000`, lock drain, idempotent apply, exact
  rollback twice, the pgTAP file fails without D5 and passes after re-apply).
- Existing tests adapted: the legacy-path pgTAP files restore the pre-D5
  grants inside their rolled-back transaction; the media-retirement and
  taxon-repair races now edit through `save_observation`; the
  ingestion-provenance probe expects the D5 state once `20261217120000` is
  recorded (and a re-grant fails it).
- Codex challenge (`gpt-6.2-astra`): 12 findings, all checked. Fixed: the
  lock drain at cutover (3), the preflight's column-ACL blind spot and the
  rollback's over-broad check (4), operator write-stop rows (5), the
  provenance probe (7), the two races (8), explicit transactions in two
  legacy tests (9), the writer inventory pinned with the media cores' body
  hashes (10), the cover and child-touch checks made observable (11), the
  rollback test no longer runs later migrations (12). Runbook-only: media
  loss from a reopened listed desktop (1: positive per-installation
  confirmation, or worker enforcement first, or no write-stop rows), the
  client-version gate (2: D4 must ship a new web/app version), emergency
  rollback only as a compensating migration (6).
