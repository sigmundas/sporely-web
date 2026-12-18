# D1 follow-ups: work items split out of `save_observation` (2026-12-15)

The owner approved D1 (sporely-web #96: `row_version`, `save_observation`,
receipts) in principle on 2026-12-15. The decisions are recorded in sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §0 (fourth round). This
file holds the items the owner split out of D1, so they are tracked apart from
the migration. Nothing here is deployed; production steps stay owner-gated.

## 1. Security hardening: project-wide `TEMP` and `TRIGGER` (decision 4)

Not part of D1. D1 closes the direct-SQL-session risk only for its own code
and the tables a save writes (`REVOKE TRIGGER` on
`spore_measurement_mosaics`, the install fingerprint).

Open, before any revocation is proposed:
- Inventory the **effective** privileges of `anon`, `authenticated`,
  `service_role` and `PUBLIC`: `TEMP` and `CONNECT` on the database, `TRIGGER`
  (and the rest) on every table, including grants that reach a role through
  `PUBLIC` or role membership (`has_*_privilege`, not only `relacl`). D1's
  notes found `TEMP` on the database and `TRIGGER` on 12 public tables for
  `anon` and `authenticated`.
- Identify legitimate dependencies before revoking anything: PostgREST,
  Realtime, Storage, the edge functions, pgTAP and the local test runner, the
  Supabase dashboard, and any client path that creates temporary objects.
- Include the definer functions that run before their own gate: the
  Codex challenge of 2026-12-15 noted that `admin_sync_health`'s core (now
  `private.admin_sync_health_core`, body unchanged since `20261020120000`)
  declares unqualified types with `search_path = ''`, which a direct SQL
  session with `TEMP` could shadow from `pg_temp` before the admin check, and
  that its `auth.uid()` check trusts claims such a session can set itself.
  Both predate D1 and are only reachable from a direct SQL session, not
  through PostgREST. D1's own functions and the new wrapper qualify every
  type.
- Then propose the revocation as its own migration, with tests of the
  effective privileges and the owner's approval (a production privilege
  change).

## 2. Admin monitoring backlog (decision 5)

No hard per-observation receipt cap. The existing budget stays: 600 receipts
per owner per hour, receipt images at most 64 KiB each and 8 MiB per owner per
30 days. On the admin backlog (sporely-admin "Sync health"):
- receipt count, total and per owner;
- receipt storage (row and image bytes), total and per owner;
- an excessive-growth warning (for example receipts per owner per day well
  above the usual rate, or one observation with an unusual receipt count).

Bulk desktop sync and the 429 budget is a D3 acceptance criterion (sporely-py
plan §9 D3), not an admin item.

## 3. Receipt-image purge and backup retention (decision 6)

Done in #96 (`20261214130000_schedule_save_receipt_image_purge.sql`), required
for D4:
- pg_cron runs `private.purge_observation_save_receipt_images(500, 20)`
  hourly: at most 10 000 images per run, in batches that skip locked rows,
  oldest first;
- `public.admin_sync_health` reports the job's state, its last finished run
  and the images kept past 30 days plus three hours, and raises the warnings
  `save_receipt_purge_not_scheduled`, `save_receipt_purge_failed`,
  `save_receipt_images_overdue`, `save_receipt_purge_status_unavailable` and
  `save_receipt_purge_stalled` (watch; also when no run was ever recorded
  while an image is over three hours old). The admin app shows them without a
  change.
- The three D1 RPCs are granted to `authenticated` only at the end of that
  migration, so they never run without the scheduled cleanup.
- **Rollback order** (if D4 is ever undone): revoke `EXECUTE` on the three
  RPCs first; `SELECT cron.unschedule('observation-save-receipt-image-purge')`
  before dropping the purge function (pg_cron stores the command as text and
  would otherwise fail every hour); then drop the wrapper, move
  `private.admin_sync_health_core(text)` back to `public.admin_sync_health`
  and grant it to `authenticated` again.

**Backup retention, documented separately.** A cleared receipt image still
exists in every database backup taken while it was stored, until that backup
expires. The longest an image exists is therefore 30 days, plus the purge's
catch-up time (normally under an hour; a backlog clears at up to 10 000 images
per hourly run, and `save_receipt_images_overdue` warns after three hours),
plus the project's backup retention (daily backups, and
point-in-time recovery if it is enabled). At D4, read the project's backup
settings (Dashboard → Database → Backups), record the retention here, and
state it in the privacy text that covers receipts. A restore from a backup can
bring back images older than 30 days until the next hourly purge clears them;
the purge needs no change for that.

## 4. supautils permission-denial crash: D4 gate (decision 8)

On the local `supabase/postgres` 17.6.1.x images the test stack uses, supautils
crashes a backend (signal 11) when `anon`, `authenticated` or `service_role`
is refused `EXECUTE` and `supautils.hint_roles` is set. This is a known
supautils bug in 3.2.0 and 3.2.1, fixed in 3.2.2
(supabase/supautils PR #190; supabase/postgres issue #2112).

**Hosted, checked read-only on 2026-12-15** (no destructive probe):
`supabase/save-observation-d4-preflight.sql` reports supautils **4.0.1** with
`hint_roles = 'anon, authenticated, service_role'` on image 17.6.1.084. 4.0.1
contains the fix, so the hosted project is not affected by the known bug.

Gate for D4: re-run the preflight immediately before the migration. If
`supautils_version` is below 3.2.2, stop: the supported mitigation is a
Postgres upgrade from the dashboard (Infrastructure) or Supabase support; a
project owner cannot change `hint_roles` on the hosted platform. There is one
unconfirmed public report of a crash on a later image (supabase/supabase
#50900); after D4, check the production Postgres logs for `terminated by
signal` once refused calls to the new functions have occurred.

## 5. Database test runner (decision 9)

Done in #95: a known failure matches by file name and by the signature of its
failure, so another failure in the same file is an ordinary FAIL. Still open:
- `reference_client_capability_rollback_test.sh`,
  `reference_client_devices_clear_stale_test.sh` and
  `shared_reference_backfill_migration_test.sh` stop at their known failure,
  so their later checks do not run. Rewrite each against the state it was
  written for, or retire it with a note of what replaced it.

## 6. Pre-existing problems found during D1 (tracked separately)

None of these is changed by D1.
1. `get_public_observation` returns `"Not_set"` for per-point
   `contrastMethod`, `mountReagent` and `stainReagent`: `20260721120000`
   re-created it without the `20260716140000` filter. Needs a migration
   (`public_observation_point_prep_test.sql` is the known failure).
2. A visibility change racing an observation's first reference use can leave
   an eligible contribution unshared (a direct PATCH has the same race).
3. The reference-sharing trigger casts `selected_sporely_taxon_id` to
   `integer`, so a release concept above 2^31 breaks every identity writer.
4. Legacy images with a blank `storage_path` block an authenticated
   visibility change (the RPC refuses the same way, for parity).
5. The old identification RPC and a taxon save on the same row can deadlock
   (`40P01`, retried). Ends with D2/D5.
6. `media_key_retirement_concurrency_test.sh` is timing-flaky (fixed-sleep
   wait detection).

## 7. Shared contract (decision 10)

`docs/supabase-sync-contract.md` gains the section "Version-checked
observation saves" in both repositories (sporely-web #96, sporely-py #120),
with the server capability and the released clients' use in separate columns.
Each later step (D2, D3, D4, D5) updates both columns in both copies.
