# Runbook: sync-integrity D4a, server and web/Android rollout of `save_observation`

Package D4a of the sync-integrity plan (sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §9, row D4). It puts
the version-checked write protocol into production for the server, the web
app and Android, in this order:

1. checkpoint 1, the final desktop sync, checkpoint 2;
2. the D1 migrations (server);
3. the D2 web deploy;
4. the Android release that carries the D2 web code.

**Owner decision recorded (2026-12-17):** D4 is split. D4a (this runbook)
releases the server and web/Android only. The desktop stays on the released
**v1.0.1** and is not part of D4a; its move to `save_observation` (D3, with
B2 and C1) ships in a later desktop release, after a redesign of its
conflict executor. That later release has its own runbook. The earlier
decision that D3 lands with D4 is superseded.

**D5 waits for that desktop release.** Nothing in this runbook enforces the
new protocol on old clients. D5 (`claude/d5-enforcement`: revoke direct
`UPDATE`, revoke the old identity and location RPCs, raise the client block)
would stop every v1.0.1 upload, because every v1.0.1 observation write is a
direct POST, PATCH or RPC call. D5 may not be proposed before §6's entry
criteria hold.

Each numbered step in §3 needs its own explicit authorization from the owner
in the conversation that runs it. Approval of one step never covers the
next.

## 0. Exact candidates

| Item | Repository | Reference | SHA |
|---|---|---|---|
| Server migrations + web + Android code (D1 + D2) | sporely-web | PR #100, branch `claude/d4-release-candidate` | code: `55267b963ea462b783cda726da1a2f990f10f3ac` |
| **Verified candidate** (code + version 0.8.0 / 298) | sporely-web | PR #100 | `08e1f7b47550e7163165af0d6413b13fc61bb4ab` |
| Shared contract, desktop copy | sporely-py | draft PR #127, branch `claude/d4a-contract` (docs only) | `afd66e54420417074cc0b52173e3f0dcda79d8e6` |
| Desktop in use (unchanged) | sporely-py | tag `v1.0.1` | `07b633063d307927aa7ce64f05f1f9e2fcfff627` |
| Web production before D4a | sporely-web | `main` | `810ed074fbdc3c7042b3b8596e75b6ce26173cd6` |

The candidate is `main` + #95 (isolated DB-test runner) + #96 (D1) + #97
(D2) + the D4a contract + this runbook + the version bump. The §1 evidence
was taken at the verified candidate `08e1f7b`. Recording this runbook
changes the branch head, so every commit after `08e1f7b` must touch only
`docs/`. Before each step in §3, at the PR #100 head that will be used:

    git merge-base --is-ancestor 08e1f7b47550e7163165af0d6413b13fc61bb4ab HEAD && echo ancestor-ok
    git log --format=%h 08e1f7b47550e7163165af0d6413b13fc61bb4ab..HEAD -- . ':!docs'
    git diff --stat 08e1f7b47550e7163165af0d6413b13fc61bb4ab HEAD -- . ':!docs'

must print `ancestor-ok` and then nothing. Any other output is a STOP: that
change needs the §1 evidence again. Record the head each step uses (the
tested base stays `08e1f7b`):

    PR #100 head at 3.2: `782af95`  at 3.3 (merged): `f69b1a4` (merge `9fac586`, tree identical) Between the code SHA and `08e1f7b` the only non-docs change is the
version bump (`package.json`, `package-lock.json`,
`android/app/build.gradle`, version lines only):

    git diff --stat 55267b963ea462b783cda726da1a2f990f10f3ac 08e1f7b47550e7163165af0d6413b13fc61bb4ab -- . ':!docs'

New migrations, both additive, applied in this order (SHA-256 of the files
at `08e1f7b`, unchanged since the code SHA):

- `20261214120000_save_observation_rpc.sql`
  (`96819158904fdc838ab9682aeb561b80bc6755503ddc435571a3fe50090c180e`):
  `observations.row_version`, the `zzx_observations_row_version` trigger
  (`ENABLE ALWAYS`), `save_observation`, `settle_save_attempt`,
  `get_active_taxonomy_release`, receipts.
- `20261214130000_schedule_save_receipt_image_purge.sql`
  (`d14831c74a00efc160fbc8777af966c9f290e7251ae09261f77e61aeb2008936`): the
  pg_cron job that purges receipt images, and its admin warnings. The three
  RPCs are granted to `authenticated` only at the end of this migration.

Preflight query `supabase/save-observation-d4-preflight.sql`:
`a75409b34f3e2d47810ee93e2622b1591497bc443ed3719f90e83418fffb2973`.

    shasum -a 256 supabase/migrations/20261214120000_save_observation_rpc.sql \
      supabase/migrations/20261214130000_schedule_save_receipt_image_purge.sql \
      supabase/save-observation-d4-preflight.sql

Production head checked read-only on 2026-12-17: `20261209120000`
(`retired_key_sweep_unswept_first`), the same as sporely-web `main`. Both new
versions are later, so no order exception is needed beyond the documented
deferred `20260914090000`.

**Version (owner decision, 2026-12-18): `0.8.0` / versionCode 298.**
`0.7.19` / 297 is released. The bump is in the web deploy as well as the
Android build: the web and the apps report `package.json`'s version, and
D5's activity check (sporely-web `claude/d5-enforcement`,
`docs/plans/active/2026-12-17-d5-enforcement.md`, precondition 3) can tell
D2 clients from pre-D2 clients only by it. It was made with
`npm run release:version:minor` (`npm version minor --no-git-tag-version`,
then `sync-version.mjs --bump-code`) in commit `08e1f7b`. No tag is pushed
before §3.4.

## 1. Release-candidate evidence

All runs on the isolated test stack (`sporely-web-dbtest`, ports
55320–55330) or offline. None touched production. First recorded at the code
SHA on 2026-12-17; **rerun at the verified candidate `08e1f7b` on
2026-12-18** (the final evidence for §2):

- [x] `node --test src/` at `08e1f7b`: 1627 passed, 0 failed.
- [x] `npm run test:db` at `08e1f7b`: 110 passed, 0 failed, 4 known
      failures that predate D1, 0 known failures passed unexpectedly
      (the same result as at the code SHA).
- [x] D4a wire check at `08e1f7b`, against desktop `v1.0.1`
      (`07b6330`): all 11 scenarios (C1–C7b, R1–R3) PASS as described
      below; the guard refused all five self-test targets and recorded no
      request outside its self-test.

The 2026-12-17 runs at the code SHA:

- [x] `node --test src/` at the code SHA: 1627 passed, 0 failed.
- [x] `npm run test:db` at the code SHA (pgTAP, SQL and shell tests,
      including `save_observation_client_test.sh`,
      `save_observation_concurrency_test.sh` and
      `save_observation_preflight_test.sh`): 110 passed, 0 failed,
      4 known failures that predate D1 (listed in `scripts/test-db-local.sh`),
      0 known failures passed unexpectedly. Run at `f1788d3` (same code as
      the code SHA; later commits are docs only).
- [x] **D4a wire check:** the released desktop v1.0.1 (tag checkout, real
      sync code, offline Qt) against the D1 SQL at the code SHA, beside the
      D2 web's `save_observation` calls and the released web's direct
      PATCHes, with a three-layer guard that refuses any connection other
      than the local stack (self-tested before each run). All 11 scenarios
      behaved as stated; the guard recorded no request outside its self-test.
      Compatibility (must pass for D4a):
      - C1: v1.0.1 creates three rows, one POST each with its `sync_key`,
        `row_version` 1, no RPC.
      - C2: a v1.0.1 edit is one whole-row PATCH (45 columns); the trigger
        moves `row_version` 1 → 2; the next sync writes nothing.
      - C3: the released web's sparse and whole-form PATCHes are accepted
        and move the version; an unchanged whole-form PATCH does not.
      - C4: a D2 `save_observation` on a v1.0.1 row answers `updated`; a
        new call (fresh mutation id) at the old version answers `conflict`
        and writes nothing.
      - C5: a D2 queue-style creation (INSERT with key, phase 2 at version
        1) is pulled by v1.0.1 as one local row; v1.0.1 writes nothing.
      - C6: v1.0.1 pulls every web edit (PATCH and `save_observation`) and
        then stays quiet.
      - C7a/C7b: a v1.0.1 point move goes in the PATCH without a provenance
        pair (the server sets the pair NULL), or through
        `set_observation_location` and then the PATCH with an attributed
        pair (two writes, `row_version` +2); both are accepted.
      Risks, reproduced as §7 describes:
      - R1: a D2 save landing just before a v1.0.1 PATCH (version 4) is
        overwritten by the desktop's baseline value (version 5); the web's
        next save at version 4 answers `conflict`; the desktop's next sync
        stays quiet, so the web edit is gone on both sides.
      - R2: outside that window a same-field edit on both sides is held for
        review by v1.0.1 (no PATCH; both values kept).
      - R3: with that review open, a v1.0.1 public → private change is not
        sent; the cloud row stays public (P1).
      Harness: the session scratchpad `wirecheck/harness_d4a.py` and
      `run_d4a.sh` (not committed; they import the desktop from a
      `v1.0.1` checkout).
- [x] CI green on PR #100 at `08e1f7b` (2026-12-18): Node tests, CodeQL
      (actions, javascript-typescript, python) and the Cloudflare Pages
      preview all passed. Check again at the head used for §3
      (`gh pr checks 100`).
- [x] The contract file `docs/supabase-sync-contract.md` is byte-identical
      in the sporely-web candidate and the sporely-py `claude/d4a-contract`
      head `afd66e5` (`cmp`, 2026-12-18). Recheck at the heads used for §3.
- [x] CI green on sporely-py PR #127 at `afd66e5`: both Python test jobs
      and CodeQL passed.

Not run, by design: the desktop D3 wire check (no D3 desktop ships in D4a).

## 2. Preconditions (all must hold, otherwise STOP)

1. **Merges.** The candidate reaches sporely-web `main` only in step 3.3.
   Merging to `main` deploys the web app (Cloudflare Pages); the D2 web code
   fails without the D1 server, so the merge never comes before step 3.2 is
   verified. The server step deploys from the recorded PR #100 head through the
   deploy tree (`prepare --ref <SHA>` accepts any committed ref; it does not
   need the migrations on `main`). Between 3.2 and 3.3, production holds two
   migrations that `main` does not: keep that window short and merge no
   other migration PR to `main` inside it.
2. **CI and contract gate.** At the PR #100 head used for the step: every
   required check passed, the §0 docs-only diff against `08e1f7b` is empty,
   and the contract is byte-identical with the sporely-py PR #127 head. A
   failed or missing check is a STOP.
3. **The migration files are unchanged** since the evidence in §1:

       git diff --exit-code 55267b963ea462b783cda726da1a2f990f10f3ac HEAD -- \
         supabase/migrations/20261214120000_save_observation_rpc.sql \
         supabase/migrations/20261214130000_schedule_save_receipt_image_purge.sql

4. **Production migration head** is still `20261209120000`. List it
   read-only. Any newer version: STOP.
5. **No other pending migration** except the documented deferred
   `20260914090000` (`supabase/deploy-exceptions.json`).
6. **Read-only preflight** immediately before the migration:

       psql "$PROD_URL" -v ON_ERROR_STOP=1 -f supabase/save-observation-d4-preflight.sql

   Expected (header of that file): `matches_reviewed_pre_d1 = t`,
   `latest_migration = 20261209120000`, `read_only = on`, and the two
   `spore_measurement_mosaics` TRIGGER holders. `supautils_version` at or
   above 3.2.2 (4.0.1 on 2026-12-15); below that, STOP
   (`docs/plans/active/2026-12-15-d1-follow-ups.md` §4).
7. **Old clients keep working.** Verified on the isolated stack (§1): the
   released desktop v1.0.1 creates, edits, moves a point and pulls; the
   released web's PATCHes succeed; the trigger moves `row_version` for all
   of them; nothing refuses them before D5.
8. **No client block.** `private.sync_client_write_block` lists no version
   the owner's desktop runs (v1.0.1). Read-only.
9. **pg_cron (conditional step; owner decision 4, 2026-12-18).** Read-only:
   `select extname, extversion from pg_extension where extname = 'pg_cron'`
   and `select name, default_version, installed_version from
   pg_available_extensions where name = 'pg_cron'`. It is expected to be
   installed already: `20260830193144` (in production) runs the same
   `CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog`.
   - Installed: nothing to do; record the version. In a separate read-only
     query (it fails without pg_cron), list `cron.job`: expect
     `shared-reference-policy-retention` and no
     `observation-save-receipt-image-purge` (the migration schedules it by
     name).
   - Missing but available: the owner has approved its creation. The
     second migration creates it inside authorization 2; no separate step.
     Record that the older `shared-reference-policy-retention` job of
     `20260830193144` is then missing too; D1 does not recreate it (a
     follow-up, not a D4a stop).
   - Not available (no row in `pg_available_extensions`): STOP; the
     second migration would fail and leave the RPCs ungranted.

       pg_cron: ________ (installed version / to be created)
10. **Backup retention and the privacy text** (receipt-image privacy):
   read the project's backup settings (Dashboard → Database → Backups) and
   record the retention and whether point-in-time recovery is on, here and
   in `docs/plans/active/2026-12-15-d1-follow-ups.md` §3. The privacy text
   (owner decision 3) is one paragraph, "Save receipts", in the existing
   privacy page `public/privacy.html` of sporely-landing (served as
   sporely.no/privacy.html; English only, as the page is). The draft is
   sporely-landing PR on branch `claude/d4a-receipt-privacy-text`; its
   `[BACKUP RETENTION]` placeholder is replaced with the value recorded
   here. The owner approves the wording, and it is published before §3.3
   (a cleared receipt image lives on in backups for the backup retention).
   Merging that PR to sporely-landing `main` deploys the landing site
   (Cloudflare Workers Builds), which is a production change of its own.

       Daily backup retention: ________  PITR: ________

   Recorded 2026-12-19: the organization is on the Supabase **Free** plan.
   Checkpoints 1 and 2 (§3.1) are the backups this rollout relies on. The
   privacy paragraph (sporely-landing PR #15) names the owner's own backups,
   deleted at most 90 days after they are taken, and any provider backups
   under the provider's retention, instead of a number.

11. **Cloudflare:** the web project's production branch is `main`. Record
    the currently deployed production build (deployment id and commit); it
    is the web rollback target.

        Deployment id: ________  Commit: ________

12. **Android:** record the current production version code in the Play
    Console (the rollback is halting the staged rollout).

        Production versionCode: ________

13. **The owner has read §7** (the risks while desktop v1.0.1 remains in
    use) and accepts operating under its advice.
14. **The owner has authorized §3.1** in writing in the current conversation.
    The approval request lists the exact operations of §3.1 and the
    read-only preflight; nothing in §3.1 runs before it.

## 3. Procedure

### 3.1 Backup, final desktop sync and second checkpoint (authorization 1)

Owner decision 6 (2026-12-18): keep the pre-sync backup (checkpoint 1),
and take a second recovery checkpoint after the final desktop sync
(checkpoint 2), both before any migration. Authorization 1 covers 3.1.1 to
3.1.5 and nothing else. The owner runs every command in their own terminal;
the database password and connection string never appear in a file, a log,
the shell history or a report.

What each step changes in production:

| Step | Production effect |
|---|---|
| 3.1.1 checkpoint 1, database dump | none: pg_dump reads; `--db-url` makes the CLI call no Management API (no temporary login role, no network-ban change) |
| 3.1.2 checkpoint 1, desktop copies | none: local files, the desktop is not started |
| 3.1.3 pending-deletion check | none: SQL on the checkpoint-1 copies, the desktop is not started |
| 3.1.4 final desktop sync | **write**: the real account, through v1.0.1's ordinary sync (rows, deletions, media uploads and deletions on R2; starting the app can also refresh its Auth session) |
| 3.1.5 checkpoint 2 | none, as 3.1.1 and 3.1.2 |

Paste each block below as a whole; each checking block runs in a subshell
with `set -euo pipefail` and uses absolute paths (no `cd`, so no shell
hook runs inside it), so a failed check aborts the block and prints no
`...-ok` line. A missing `...-ok` line is a STOP.

**Location and retention.** One new folder outside any repository and
outside iCloud-synced folders, readable by the owner only. `mkdir` without
`-p` fails if the folder exists, so nothing is overwritten:

    umask 077
    export B="$HOME/SporelyBackups/d4a-$(date -u +%Y%m%dT%H%M%SZ)"
    ( set -euo pipefail; mkdir -p "$HOME/SporelyBackups"; mkdir "$B" "$B/cp1" "$B/cp2"; echo folder-ok )

The dumps hold personal data (accounts, e-mail addresses, locations). Keep
both checkpoints until the desktop release after D4a is verified, and at
least 30 days after §3.2; then the owner deletes the folder. Do not copy it
to cloud storage.

**Connection.** Set the production connection string once per shell,
without echo, from the dashboard (Connect → Session pooler, password
percent-encoded); it is the same `$PROD_URL` as §2.6:

    unset SUPABASE_PROJECT_ID SUPABASE_DB_PASSWORD
    read -rs PROD_URL; export PROD_URL
    case "$PROD_URL" in
      postgresql://postgres.zkpjklzfwzefhjluvhfw:*@*.pooler.supabase.com:5432/postgres) echo ref-ok ;;
      *) echo STOP ;;
    esac

The pattern checks the user name `postgres.<ref>`, the session-pooler host
and port, and the database, not just a substring.

**3.1.1 Checkpoint 1: database dump.** First confirm in the dashboard
(Database → Backups) that the latest backup exists, and record the
recoverable window: the daily backups and their retention, or, with PITR
on, the PITR window (Supabase takes no daily backups while PITR is on).
Then, from the root of the sporely-web checkout (the CLI picks its
pg_dump image from `supabase/config.toml` there; a version-mismatch error
from pg_dump is a STOP), with `C=cp1`:

    export C=cp1
    ( set -euo pipefail
      for f in roles.sql schema.sql data.sql migrations.csv SHA256SUMS; do [ ! -e "$B/$C/$f" ]; done
      supabase db dump --db-url "$PROD_URL" --role-only -f "$B/$C/roles.sql"
      supabase db dump --db-url "$PROD_URL" -f "$B/$C/schema.sql"
      supabase db dump --db-url "$PROD_URL" --data-only --use-copy -f "$B/$C/data.sql"
      psql "$PROD_URL" -X -v ON_ERROR_STOP=1 -c "\copy (SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version) TO '$B/$C/migrations.csv' CSV HEADER"
      [ "$(grep -c '^COPY "public"."observations"' "$B/$C/data.sql")" = 1 ]
      [ "$(grep -c '^COPY "private"\.' "$B/$C/data.sql")" -gt 0 ]
      [ "$(grep -c '^COPY "auth"."users"' "$B/$C/data.sql")" = 1 ]
      shasum -a 256 "$B/$C/roles.sql" "$B/$C/schema.sql" "$B/$C/data.sql" "$B/$C/migrations.csv" > "$B/$C/SHA256SUMS"
      ls -l "$B/$C"; cat "$B/$C/SHA256SUMS"; echo dump-ok )

Any output line `Initialising login role` or a mention of network bans
means the CLI is calling the Management API: STOP (it must not, with
`--db-url`). `supabase db dump` runs pg_dump in Docker at the server's
version. The three files are taken at slightly different moments; that is
acceptable for row-level recovery, the purpose of these checkpoints. They
do not hold everything a whole-project restore needs (the
`supabase_migrations` history is in `migrations.csv`; custom definitions in
managed schemas, such as the `on_auth_user_created` trigger on
`auth.users`, are not in `schema.sql`). A whole-project restore uses
Supabase's own backups. Media are on R2 and in no dump.

    Checkpoint 1: time (UTC) ________ sizes ________ SHA-256 (SHA256SUMS) ________
    Recoverable window (daily retention or PITR): ________ latest backup: ________

**3.1.2 Checkpoint 1: desktop copies.** For every desktop installation that
syncs to the owner's account. Quit Sporely. The database settings dialog
shows only the main database folder, and v1.0.1 can keep
`reference_values.db` elsewhere (legacy settings), so read the paths from
the settings file (default location shown; it prints only these keys):

    grep -E '"(database_folder|database_path|reference_database_path)"' \
      "$HOME/Library/Application Support/Sporely/app_settings.json"

With no such key, both files are in `$HOME/Library/Application
Support/Sporely`. `database_folder` holds both; otherwise
`database_path` / `reference_database_path` name each file (a reference
path that is not set is beside `mushrooms.db`). Set, per installation and
profile (`H` is a short, unique name for it):

    export H=macbook-real
    export DB="$HOME/Library/Application Support/Sporely/mushrooms.db"
    export REF="$HOME/Library/Application Support/Sporely/reference_values.db"
    ( set -euo pipefail
      [ -s "$DB" ]; [ -s "$REF" ]
      if lsof "$DB" "$REF" >/dev/null 2>&1; then echo "a process holds the database"; false; fi
      for w in "$DB-wal" "$REF-wal"; do [ ! -s "$w" ]; done
      cp -n "$DB"  "$B/$C/desktop-$H-mushrooms.db"
      cp -n "$REF" "$B/$C/desktop-$H-reference_values.db"
      cmp "$DB"  "$B/$C/desktop-$H-mushrooms.db"
      cmp "$REF" "$B/$C/desktop-$H-reference_values.db"
      shasum -a 256 "$B/$C/desktop-$H-mushrooms.db" "$B/$C/desktop-$H-reference_values.db" | tee -a "$B/$C/SHA256SUMS"
      [ "$(sqlite3 "file:$B/$C/desktop-$H-mushrooms.db?immutable=1" 'PRAGMA integrity_check')" = ok ]
      [ "$(sqlite3 "file:$B/$C/desktop-$H-reference_values.db?immutable=1" 'PRAGMA integrity_check')" = ok ]
      shasum -a 256 -c "$B/$C/SHA256SUMS"
      echo desktop-copy-ok )

A non-empty `-wal` means data may not be in the main file yet: STOP. Do
not start the real profile to fix it before authorization 1 is given (a
start can refresh its Auth session); resolve it with the owner.

(`immutable=1` opens the copy without a lock, `-wal` or `-shm` file, so the
check cannot change it.) The images folder is not copied: the owner's own
file backup covers it, and 3.1.4 says how to keep the sync from deleting
local originals.

    Installation/profile: ________ Size: ________ SHA-256: ________ integrity_check: ________

**3.1.3 Pending-deletion check (on the copy, no app).** The Sync log does
not list queued deletions of observations that are already gone locally,
so read the queues from the checkpoint-1 copy:

    sqlite3 "file:$B/$C/desktop-$H-mushrooms.db?immutable=1" \
      "SELECT 'observation', key, value FROM settings WHERE key LIKE 'sporely_cloud_observation_delete_pending_%';
       SELECT 'photo', id, local_observation_id, local_image_id, deleted_cloud_id, deleted_at FROM image_tombstones WHERE delete_synced_at IS NULL;"

Every row is a deletion intent that 3.1.4 may send (v1.0.1 skips or
cancels some: another account's intent, a relinked observation, a
protected photo). An observation deletion removes its media on R2 before
the rows, which no database backup can restore; a photo tombstone marks
that photo deleted in the cloud. If any row is not intended, STOP and
resolve it with the owner before the drain.

**3.1.4 Final desktop sync (production write).** One installation at a
time: start Sporely v1.0.1 with the real profile and use **Settings →
Preferences → Profile & Cloud → Sync now** (not the Sync button in the
observation list: its follow-up also uploads pending photos to
Artsobservasjoner). If the
sync offers to delete local copies of photos, decline. This is the drain:
v1.0.1 sends every pending local change of the real account (POST,
whole-row PATCH, identity and location RPCs, the deletions found in
3.1.3) and uploads or deletes media on R2. It is the only production write
in authorization 1. Afterwards the Sync log must show nothing pending,
held, blocked or in conflict review. If something remains, resolve it (a
further Sync now is part of this step), or STOP and record what remains.
Then quit Sporely and **leave the real desktop profile closed until §3.2
is verified**, so no v1.0.1 write is in flight while the trigger is
installed and checkpoint 2 stays the desktop's last state.

**3.1.5 Checkpoint 2.** Repeat 3.1.1 and 3.1.2 exactly with `export C=cp2`
(the same `B`), and the 3.1.3 query on the `cp2` copy (it must return no
rows).
Checkpoint 1 stays untouched. Record:

    Checkpoint 2: time (UTC) ________ sizes ________ SHA-256 ________
    Installation/profile: ________ SHA-256: ________ integrity_check: ________

Checkpoint 2 is the recovery point for the owner's desktop and the
database just before the migrations. It is not a freeze: other web and
Android users keep writing after it, and their later writes are covered
only by Supabase's own backups (with daily backups alone, writes after the
last backup are not covered). Start §3.2 in the same session.

**Stop conditions for 3.1** (stop, record, and do not start §3.2):
- a block does not print its `...-ok` line;
- `$PROD_URL` does not match the pattern, the dashboard shows
  another project, or the CLI prints `Initialising login role` or a
  network-ban message;
- a dump command fails, a file is empty, or a `COPY` check fails;
- `lsof` shows a process holding a desktop database, a database file is
  missing or empty, a `-wal` is not empty after quitting, `cp -n` or `cmp`
  fails, `integrity_check` is not `ok`, or `shasum -c` reports a mismatch;
- 3.1.3 shows a deletion the owner does not intend;
- after 3.1.4 the Sync log is not clean and the remainder cannot be
  resolved, or the `cp2` deletion query returns rows;
- the real desktop profile is opened or syncs after checkpoint 2: before
  the `db push` of §3.2 step 3, retake checkpoint 2 into a new folder
  `cp2b`; after it, keep checkpoint 2 as it is and record the event.

- [ ] Desktop smoke tests in 3.2 and 3.3 use a **separate desktop test
      profile** signed in to the test account, never the owner's real
      profile (a desktop database is bound to the account it syncs).
- [ ] Within authorization 1 only the drain (3.1.4) changes R2. Later
      steps can upload media too (the smoke tests' desktop syncs and
      web/Android captures, on the test account).

### 3.2 Server: the D1 migrations (authorization 2)

Authorization 2 covers: the two migrations (they add the column, the
trigger, the receipt tables, the RPCs and their grants, revoke `TRIGGER` on
`spore_measurement_mosaics` from `anon` and `authenticated`, and schedule
the pg_cron purge, creating pg_cron if it is missing), and the smoke-test
writes below on the test account (observation edits, and the receipts and
budget row that `save_observation` records, `no_change` included).

1. Verify the target right before use: the project ref is
   `zkpjklzfwzefhjluvhfw` in `supabase/.temp/project-ref` of the linked
   checkout, and the dashboard shows the same project.
2. Pre-apply checks (read-only): §2.4–2.6 and §2.8–2.9 again;
   `observations` has no `row_version` column; `save_observation` does not
   exist.
3. Deploy through the deploy tree only:

       node scripts/supabase-deploy-tree.mjs prepare --allow 20261214120000,20261214130000 --ref <PR #100 head recorded in §0>
       node <tree>/scripts/supabase-deploy-tree.mjs check --tree <tree>

   `check` must report a dry run that pushes exactly these two versions.
   Anything else: STOP. Then, inside the tree:

       supabase db push --linked
       node <tree>/scripts/supabase-deploy-tree.mjs post-verify --tree <tree>

   Remove the tree afterwards. Never use `--include-all`, `migration repair`
   or `apply_migration`.
4. Post-apply checks (read-only):
   - both versions are listed;
   - every `observations` row has a non-null `row_version`;
   - `zzx_observations_row_version` is enabled `ALWAYS` and sorts after every
     BEFORE trigger that rewrites `NEW`, before `zzy_…` and `zzz_…`;
   - `save_observation`, `settle_save_attempt` and
     `get_active_taxonomy_release` are `EXECUTE`-able by `authenticated` and
     not by `anon`;
   - the cron job `observation-save-receipt-image-purge` exists and is
     active.
5. **Smoke test with the owner's test account only** (no fixtures on
   production; the real account is not used for writes in this step):
   - **released web** (production `main`, still the old build): edit one of
     the test account's observations; the save succeeds and `row_version`
     advances;
   - **desktop v1.0.1** in its test profile, signed in to the test
     account: edit one observation
     and sync; it succeeds and `row_version` advances; a second sync writes
     nothing;
   - explicit test-account RPC calls (a test-account JWT, not the page:
     Save on an unchanged page sends nothing): `save_observation` with a
     fresh mutation id and a stale `p_expected_row_version` returns
     `conflict`, changes no observation and records no receipt; with the current version and an
     unchanged value it returns `no_change`; an identical resend of an
     `updated` or `no_change` call returns `replay` (a `conflict` records no
     receipt, so its resend is judged again). A first save of the account
     may create its empty budget row even when it answers `conflict`.
6. Watch the API and Postgres logs for 30 minutes: errors from the new
   trigger, 5xx on `observations` PATCH, `terminated by signal`, cron
   failures.

**Server stop conditions:** a pre-apply check fails; `check` lists anything
but the two versions; the push fails; any post-apply check or smoke
assertion fails; a released client fails to save; a trigger error, a
backend crash or a cron failure appears in the logs. Then stop and go to
§4. Each migration runs in its own transaction: if the second fails, the
first stays installed with the three RPCs granted to no client (old
clients keep working). Record `supabase migration list` and the error, and
do not retry without a new `check` and a new authorization for the
remaining version.

### 3.2a Execution record (authorizations 1 and 2)

**3.1 (2026-12-18).** Photo backup on the owner's external disk verified
(12,421 files, checksum diff empty). Checkpoints 1 and 2 taken and verified
(SHA256SUMS ok, desktop copies `integrity_check` ok, no pending deletions).
Deviation: the final desktop sync ran with the **main build `c46cee9`**
(sporely-py PR #124 merged), not v1.0.1. That build migrated the owner's real
desktop database to the B2 sync-state tables, wrote 4 observations, 32
measurements and photo metadata patches, and left 37 observations dirty with
an identity-only local difference (same genus and species on both sides;
mostly a local `sporely_v2` against a cloud `external_unresolved` with the
same NorTaxa id). They are held unsent. Three errors were benign (photos
deleted in the cloud are not resurrected; a local tombstone skips one cloud
photo). Consequence: v1.0.1 has not been tested against the B2-migrated
real database. The real desktop stays closed until the owner decides which
build it uses before the desktop release (authorization 3).

**3.2 (2026-12-18/19).** Preflight re-run immediately before the push (all
§2 checks held; no `row_version`, no D1 functions; one cron job). `check`:
the dry run pushed exactly `20261214120000, 20261214130000`. Both applied;
`post-verify` matched the tree; the tree was removed. Post-apply checks all
held (809 rows, 0 null `row_version`; trigger order; grants
authenticated-only; cron job active; `TRIGGER` revoked on the mosaic
table). The purge job `observation-save-receipt-image-purge` succeeded on
every run (first 15:41 UTC; 16 runs by 2026-12-19 07:36, 0 failures).

Smoke tests (2026-12-19), on the owner's second account (6 observations),
not the real account:
- released web: an edit on app.sporely.no saved; `row_version` advanced;
- desktop **main build `c46cee9`** in a fresh test profile (the build the
  owner's database now matches; v1.0.1 was not used, see 3.1): full pull,
  then a sync that wrote no observation, then a photo-metadata edit that
  saved (`row_version` 1 → 2) and a second sync that sent nothing. One
  wart: the second sync resent soft deletes for two photos already deleted
  in October; `deleted_at` was unchanged;
- RPC sequence (updated, its replay, stale conflict that changes nothing,
  no_change, its replay, exact restore): all passed. Password sign-in from a
  script is refused by the auth captcha, so it ran in the browser console of
  the signed-in web app with the page's own session (no password handled).
  Three receipts recorded.

Logs: no 5xx, no Postgres errors, no trigger errors, no cron failures. The
4xx seen were token-refresh 400s and image-list 401s from a `python-requests`
client between 22:00 and 00:00 UTC (no observation writes), the captcha
refusal, and one missing avatar.

### 3.3 Web deploy (authorization 3)

1. Record the current production web build again (rollback target).
   Verify that the PR #100 head passes the §0 check against the verified
   candidate `08e1f7b` (docs-only after it), record that head in §0, and that sporely-web `main` is still `810ed07`. If
   `main` moved, STOP: the merge result is a new candidate and needs CI
   and the §0 diff check again.
2. Merge PR #100 to sporely-web `main` (one landing merge commit; it carries
   #95, #96 and #97, which GitHub then shows as merged). In the same
   session the owner merges the sporely-py contract PR (`claude/d4a-contract`)
   so that both `main` branches hold the identical contract. Close the
   superseded contract-only PRs: sporely-web #93, #98, #99 and sporely-py
   #121 (their text is in the D4a contract or belongs to the later desktop
   release). Production deploys from `main`: confirm that the deployed
   commit is the merge commit.
3. **Smoke test** with the test account, on the deployed site:
   - edit and save a find: one `save_observation` call; the row version
     advances;
   - choose an AI candidate and save; set a point on the map and save;
   - edit the same field of a find in a second tab, then save the stale
     tab: the conflict UI keeps the stale tab's value in the form, names the
     field changed on both sides, and overwrites nothing;
   - an offline capture, then reconnect: one INSERT, and phase 2 at version
     1 where the identity needs it; no duplicate row;
   - **desktop v1.0.1** (test profile, test account): sync; the web edits arrive,
     the desktop writes nothing; then edit one of those finds on the desktop
     and sync; the web shows the desktop's edit after a reload;
   - the Finds list and community views still load.
4. Watch the logs for 30 minutes: 4xx/5xx on `rpc/save_observation`, 429
   rates (`save_budget`, `taxon_rate`), `40P01`.
5. Old browser tabs and installed PWAs keep the previous build until they
   reload. They keep using the direct writes, which still work.

**Web stop conditions:** any smoke failure; `save_observation` errors above
background; unexpected 429s. Then stop, and decide with the owner between a
fix forward and the web rollback in §4 (which has a cost).

### 3.3a Execution record (authorization 3, 2026-12-20)

- Pre-merge: sporely-web `main` was still `810ed07`; PR #100 head `f69b1a4`
  passed the §0 check (no non-docs change after `08e1f7b`) and CI. Rollback
  target: production served `main-DB6wQhsh.js` built from `810ed07`.
- Privacy text: sporely-landing PR #15 merged by the owner; sporely.no/privacy
  shows the "Save receipts" paragraph with the backup sentence.
- Web: the owner merged PR #100 (merge `9fac586`, tree identical to
  `f69b1a4`). Cloudflare Pages built it; app.sporely.no serves
  `main-DqEAfLlM.js`, which contains `save_observation` and 0.8.0.
- Contract: sporely-py PR #127 (brought up to date with `main`, CI green)
  merged by the owner; both `main` copies of `docs/supabase-sync-contract.md`
  are byte-identical. Closed as superseded: sporely-web #93, #98, #99 and
  sporely-py #121.
- Smoke tests on the owner's second account, all reported passing by the
  owner and checked in the logs: three `save_observation` calls (two
  `updated` with receipts, one stale-tab conflict without a receipt); an
  offline capture from an Android browser made one INSERT (observation
  1533), its image, and one phase-2 PATCH, no duplicate; the desktop test
  profile (main build `c46cee9`) pulled the web edits without writing in
  that sync, then pushed the owner's desktop edit (observation PATCH,
  `set_observation_identification_v2`, one photo-metadata PATCH), which the
  web showed after a reload. The owner confirmed the identification change
  (to the genus *Amanita*) was the desktop edit, so no web value was
  overwritten. The desktop's pull marked that observation
  dirty for a local-only `species_guess` difference; nothing was sent for
  it in that sync and the cloud `species_guess` stayed empty.
- Logs from the deploy on: every `save_observation` answered 200; no 5xx,
  no 429, no `40P01`, no Postgres errors other than one malformed read-only
  query of the operator. PostgREST "Thread killed by timeout manager"
  messages follow the background rate seen before the deploy. The other
  4xx are a `python-requests` client's failing OAuth refreshes and
  image-list 401s, also seen before the deploy, and one missing avatar.

### 3.4 Android (authorization 4)

1. The version commit is already on `main` (§0, 3.3).
2. Push the tag `v<version>` on that commit. `release-android.yml` builds the
   signed APK and AAB, and publishes the APK to a **public GitHub Release**
   for the tag. The owner uploads the AAB to the Play Console and starts a
   staged rollout. Record the version code.
3. Smoke test on a device with the test account: a capture, an offline queue
   flush, an edit, a conflict against a web edit.
4. Older Android builds (0.7.19 and earlier) keep saving with direct
   PATCHes until D5 (§7, risk 8). Track their share before D5.

**Android stop conditions:** any failed smoke check in step 3, a crash, or
a queue-flush failure in the staged group. Then do not promote, and halt
the rollout.

### 3.5 No desktop step

The desktop stays on v1.0.1. There is no desktop build, no B2 repair and no
desktop smoke test beyond the v1.0.1 checks in 3.2 and 3.3. The desktop
release (B2 + C1 + D3 after the redesign) follows with its own runbook,
backup and approvals, after §5 holds.

## 4. Fix forward first; emergency rollback

**Strategy (owner decision 2, 2026-12-18).** A failure after a step is
fixed forward: a reviewed fix on a new branch, the §1 checks that the fix
touches, CI, and a new authorization for its deploy (web: merge; server: a
new additive migration through the deploy tree). Rollback is kept only as
an emergency option, chosen by the owner with its cost stated, when a fix
forward is not possible in time and the failure harms data or blocks saves.

**Invariant for every fix and every rollback: never remove a server
capability that a deployed client depends on.** That is:
- desktop v1.0.1 and the released web/Android (≤ 0.7.19): direct
  `INSERT`/`UPDATE`/`DELETE` on `observations` and the child tables, the
  identity and location RPCs, the media worker paths, and the absence of a
  client block for their versions. Nothing in D4a removes them; no rollback
  may either.
- every D2 client (0.8.0 web tabs, installed Android 0.8.0, queued or
  unsettled attempts): `save_observation`, `settle_save_attempt`,
  `get_active_taxonomy_release`, `observations.row_version` and its
  trigger, and the receipt tables they use. They stay installed and
  callable while any D2 client can exist, which after an Android release
  is effectively permanent: installed builds cannot be recalled.

So once a D2 client can exist, no step below drops or revokes anything
from D1. The only exception is the pre-3.3 emergency below, and only while
no D2 client can exist. A removal would need a reviewed compensating
migration, a proof that no deployed client calls the capability, and its
own authorization; none is prepared and none is part of D4a. For the same
reason, never restore a pre-D1 checkpoint over production once a D2 client
can exist: it would remove the RPCs, the versions and the receipts. Restore
a checkpoint into an isolated database and copy back only the rows needed.

**Emergency procedures, by step:**
- **After 3.2 (server), before 3.3.** Production web is still the old
  build. Fix forward with a new migration. If the trigger itself breaks released clients' writes (a
  §3.2 stop condition), the emergency measure is a reviewed migration that
  disables only the row-version trigger
  (`ALTER TABLE public.observations DISABLE TRIGGER zzx_observations_row_version`)
  and revokes `EXECUTE` on the three RPCs from `authenticated` until the
  fix. It is allowed only when no D2 client can exist, verified at that
  moment: the read-only count of `private.observation_save_receipts` and
  `private.observation_save_budget` rows of accounts other than the smoke
  test account is 0, and no build that calls `save_observation` against
  production has been used (PR #100's Cloudflare preview points at the
  production backend by default, `src/supabase.js`; no Android 0.8.0 build
  has been distributed), and the owner keeps that preview closed until the
  measure is applied. Otherwise it is a fix forward. It is not prepared in advance; it needs Codex review and the
  owner's authorization. Do not proceed to 3.3.
- **After 3.3 (web).** Fix forward. Emergency web rollback: redeploy the
  recorded previous Cloudflare build (§2.11). The server stays as it is.
  Cost: D2 moved the offline queue to IndexedDB version 2
  (`src/sync-queue.js`, `DB_VERSION`), and the previous build opens
  version 1, so in every browser that ran D2 it fails with a
  `VersionError` and can neither queue a new capture nor upload a queued
  one. The captures stay in the browser until a D2 or later build returns.
  No rollback build that opens version 2 exists. From now on the D1 RPCs
  must stay granted (cached D2 tabs).
- **After 3.4 (Android).** Halt the staged rollout; do not promote. Installed
  D2 builds keep calling `save_observation`, so the server capabilities
  stay. A public GitHub Release can be marked as a pre-release or deleted
  by the owner. A fix ships as a new versionCode.
- **Desktop.** Nothing to roll back: v1.0.1 keeps working against the D1
  server (§1). If its local data is wrong, the owner restores the desktop
  copy from checkpoint 2 (or checkpoint 1) of §3.1, with Sporely quit,
  after moving any existing `-wal` and `-shm` beside the database aside.
- **Data.** If a write went wrong in production, stop all clients the owner
  controls and assess from checkpoint 2 (and checkpoint 1, and Supabase's
  backups), restored into an isolated database, before restoring anything.
  A restore, even of single rows, is a separate, owner-authorized
  production write. A whole-database restore would discard every other
  user's later writes and, after D2 exposure, the D1 capabilities (see
  above); it is not an option within this runbook.
- **Purge job.** If the receipt-image purge fails, fix forward; do not
  unschedule it while receipts are written (`docs/plans/active/2026-12-15-d1-follow-ups.md`
  §3 gives the order if the receipts are ever retired: revoke `EXECUTE` on
  the three RPCs first, then unschedule the job, then drop its function,
  which the invariant above forbids while D2 clients exist).

## 5. Exit criteria for D4a

D4a is done when all of these hold:
- seven days with no `save_observation` errors above background, no
  `terminated by signal` in the Postgres logs, and no unexplained conflicts
  on the owner's account;
- the receipt-purge job has run successfully on schedule:
  `admin_sync_health` shows a `save_receipts.last_succeeded_at` within the
  last two hours and no warning whose key starts with `save_receipt_`
  (the purge family and `save_receipt_images_overdue`);
- the staged Android rollout is at 100 % without a stop condition;
- the §7 operating advice has been followed, and any v1.0.1 overwrite the
  owner noticed is recorded here.

D4a's exit is the entry condition for the desktop release. It is not the
entry to D5.

## 6. D5 waits for the desktop release

D5 (`claude/d5-enforcement`) may be proposed only when §5 holds, the
desktop release that moves to `save_observation` is published, and every
precondition of the D5 plan (`docs/plans/active/2026-12-17-d5-enforcement.md`
on that branch) holds. That plan still names D4 as one step with the D3
desktop; read its desktop preconditions as "the desktop release after
D4a". Its key gates:
- **every desktop installation positively confirmed** upgraded or removed,
  per installation. "Closed" is not enough: a v1.0.1 reopened after D5 with
  a pending deletion deletes the media through the worker before its row
  deletion is refused (the worker does not read the version block), which
  leaves live rows pointing at missing files;
- the activity check shows no web or app client below the D4a version
  (which is why §0's version bump is required), and no desktop below the
  version of the desktop release;
- no queued captures from pre-D2 builds outstanding, and old web/PWA
  builds refreshed;
- a fresh capture of production grants right before it.

## 7. Synchronization risks while desktop v1.0.1 remains in use

Between D4a and the desktop release, three kinds of client write to the
same observations: desktop v1.0.1 with unconditional direct writes, the D2
web and Android with version-checked saves, and any not-yet-updated web tab
or Android build with direct writes. The owner is the only desktop-sync
user, so the risks that involve the desktop (1–7, 9) concern only the
owner's own data and can be avoided by the operating advice. Risks 8 and
the queue part of 4 also reach other web/Android users.

Sources: the audit (sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §2, finding IDs
below), the D0 contract (sporely-py
`docs/plans/active/2026-12-14-d0-save-observation-contract.md`), the D1 SQL,
and the D4a wire check (§1, scenario IDs below). None of the audit's desktop
fixes (#113, #115, B2, C1) are in v1.0.1 (tag `07b6330`, 2026-11-22): every
desktop finding in the audit applies to it.

| # | What can happen | Caused by | Do D1/D2 reduce it? | Severity | Operating advice | Closes |
|---|---|---|---|---|---|---|
| 1 | **Last writer wins against a web/Android save.** v1.0.1 PATCHes the whole observation (45 columns, wire C2) with no version. A web or Android save that lands between the desktop sync's read and its PATCH is overwritten on every column the desktop did not change: the desktop sends its baseline value back (audit D1; reproduced in wire R1: the web's `notes` was lost on both sides, and the desktop's next sync stayed quiet). The name can go back beside a newer web identity (I5). | desktop v1.0.1 | Partly. The trigger moves `row_version` on the v1.0.1 PATCH, so the D2 web/Android no longer overwrite the desktop: their next save at the old version is a `conflict` that shows the other edit (wire R1, C4). The desktop's overwrite of the web edit is not prevented. Outside that window, v1.0.1's three-way preflight keeps a two-sided edit for review (wire R2). | High (silent loss of an edit), rare (the window is one sync) | Do not edit an observation on web/Android while the desktop is syncing. Sync the desktop before and after a session of web/Android edits. When web/Android reports a conflict, check the other side's value before saving again. | desktop release (D3) |
| 2 | **Baseline from a read after the write.** After its PATCH, v1.0.1 baselines from a fresh read; a web/Android edit landing between the PATCH and that read is treated as already seen. The pull then skips it, and a later desktop edit sends the stale local value over it (audit D2; the incremental pull can prune the row until a full pull). | desktop v1.0.1 | No (the desktop reads no version). The web/Android still notice a later desktop overwrite through `row_version`. | High, rare | As 1. If a web edit seems missing on the desktop, do not edit that observation on the desktop; fix it on the web, then sync the desktop. | desktop release |
| 3 | **No receipts, no attempt record.** v1.0.1 has no mutation id. A lost PATCH answer is resent as a whole PATCH by a later sync (back into risk 1 if the web edited meanwhile). A lost INSERT answer repeats the same POST; the `sync_key` unique index refuses a second row (`23505`), and v1.0.1 adopts the row if its content is equal, otherwise opens a sync conflict. | desktop v1.0.1 | No for the desktop. The web/Android get receipts and `settle_save_attempt`. | Medium | After a network error during a desktop sync, sync again before editing elsewhere; open any reported conflict. | desktop release |
| 4 | **Creation and identity.** v1.0.1 creates with a `sync_key` (wire C1, one POST per row, `row_version` 1), so a resend cannot duplicate. Remaining: the name travels in the POST/PATCH and the identity in a second RPC call (W2), so a crash, refusal or concurrent web identification between the two leaves a name beside another identity; an attributed point move is likewise a location RPC plus the PATCH (wire C7b, two versions); the one-time legacy recovery of pre-key rows can still create a visible duplicate ("possible duplicate of an earlier upload"). A D2 capture (INSERT with key, then phase 2 at version 1) is pulled by v1.0.1 as one ordinary row (wire C5); but if v1.0.1 pulls the row between the two phases and the owner edits it on the desktop before phase 2 runs, the row leaves version 1 and phase 2 becomes a sync conflict in the web/Android queue: the row stays without its name until the owner resolves it. A D2 identity change sets `species_guess` from the new name, replacing a guess the desktop wrote; v1.0.1 pulls that as a cloud change. | desktop v1.0.1; the phase gap is the coexistence of both | The D2 web/Android write name and identity atomically and never repeat a keyed creation automatically (an explicit Upload again on an item queued before sync keys can still duplicate an earlier INSERT); nothing changes for the desktop. | Medium | After an interrupted desktop sync, check the identification of the observations it was uploading. Check the Sync log for "possible duplicate" and delete a duplicate on one side only after comparing. Let a phone finish uploading its captures before editing them on the desktop. | desktop release |
| 5 | **Lock-order deadlock.** A D2 save that changes the taxon and a v1.0.1 identity RPC or taxon PATCH on the same observation at the same moment can deadlock; PostgreSQL aborts one with `40P01` (D0 §3.7). The aborted statement writes nothing, but it cannot undo the name PATCH v1.0.1 already sent before its identity RPC, so the row can be left with the name and the old identity until the next desktop sync (as in risk 4). | both | It is introduced by the coexistence and ends with D5. | Low | None beyond risk 4's; a failed desktop sync is retried by the next sync. | D5 (and the desktop release for the split write) |
| 5b | **Shared taxon rate limit.** Taxon changes from every client of one account share the per-user, per-minute shared-reference bucket (60 a minute, `20260830193144`): v1.0.1's identity RPCs and a D2 save that changes the taxon count against the same budget, also on different observations. A D2 save over the limit answers HTTP 429 `taxon_rate` with `Retry-After` and changes no observation (the guard counts its bucket). v1.0.1's direct writes use no D1 receipt budget. | both | Introduced as a visible 429 for D2; the bucket itself predates D1. | Low (transient) | After a large desktop identification sync, wait a minute before re-identifying on the web. The find-detail page says when to try again and the user saves again then; the offline queue waits and retries by itself. | none planned (it is the abuse limit) |
| 6 | **Privacy narrowing waits behind a review (P1).** On v1.0.1, a public→private (or friends) change on the desktop is not sent while the observation has an open conflict review, except in the no-baseline identity case (Case F). The observation stays visible to others until the conflict is resolved (audit P1; reproduced in wire R3). | desktop v1.0.1 | No for the desktop. A narrowing made on the D2 web/Android is a versioned save, sent at once and independent of desktop reviews, but it can be refused (a conflict, the privacy quota, a legacy image without a storage path). | High (privacy), owner-controlled | Make privacy changes on the web or Android while v1.0.1 is in use, with the desktop not syncing: confirm the save succeeded (a conflict, a privacy-quota refusal or a legacy image can refuse it), then sync the desktop and check the audience again, because a v1.0.1 PATCH sent from a stale read could restore the old visibility (risk 1). After any desktop privacy change, check on the web (signed out, or as another account) that the observation is no longer shown. | desktop release (the P1 ordering is D3 work) |
| 7 | **Photos and their metadata, measurements, mosaics.** Child rows are not versioned for any client until D6. v1.0.1 shapes an image PATCH against the live cloud row (`push_image_metadata`, three-way) but sends it unconditionally; its known limitations stay: the no-baseline refusal is not honoured on two paths, an automatic conflict finalization can snapshot an unresolved image, and an automatic plan can baseline an undecided image conflict (audit D8). Web image writes are direct too. Separately, the observation's cover keys (`image_key`, `thumb_key`) and `media_version` are outside `row_version`: a D2 photo deletion recomputes and PATCHes the cover unconditionally, as v1.0.1's lead-image upload does, so the last cover write wins and no client sees a version change for it. | desktop v1.0.1 and web/Android | No. D4a changes no child write and no cover write. | Medium (photo metadata); low (cover, cosmetic) | Edit photo metadata, order and deletions on one device at a time, and sync the desktop before and after. Do not delete a photo on the web while the desktop has unsynced changes to that observation. | D6, and the desktop release (the redesign removes automatic photo merging) |
| 8 | **Old web tabs and Android builds keep direct writes.** A web tab or PWA that has not reloaded, and Android 0.7.19 or older, still save with PATCH. Android 0.7.19 predates the B1 sparse PATCH, so it sends the whole form and can revert a concurrent desktop edit (audit W1). | old web/Android builds | D2 removes it once the build is updated. | Medium, shrinking | Update the owner's own phones to the D4a Android build first; reload open web tabs after the deploy. | Android rollout; D5 blocks the rest |
| 9 | **v1.0.1's local defects.** A desktop edit made while a sync runs can be stamped synced without being pushed (D3, S1); a pull can lose an altitude/accuracy or provenance conflict (D4, D10); a review marker can be cleared (D5, D7); a two-sided edit on a field without a dialog row blocks with no way to resolve it in the dialog (D6); the media retry can stamp pending work synced (D9); Download from Cloud can drop a pending image edit (S4). | desktop v1.0.1 | No: they are local to the desktop. | Medium | Do not edit on the desktop while it syncs. If an observation stays blocked with no dialog row, resolve it by editing that field on one side to match the other. | desktop release (#113, #115, B2, C1 are on sporely-py `main`), except D6: 30 synced fields still have no dialog row on `main`, which closes with C2 |
| 10 | **D5 would block v1.0.1.** D5 revokes direct `UPDATE` and the old identity and location RPCs, which v1.0.1 needs for every edit, and its version block refuses v1.0.1's remaining creates, deletes and cover writes (which keep their grants). The media worker does not read that block (§6). | — | — | Blocking | D5 waits (§6). | desktop release, then D5 |

What D4a does improve while v1.0.1 is in use: a D2 web or Android save of
a versioned observation field no longer overwrites a desktop edit silently
(W1 for D2 clients; a save from a stale version is a `conflict`), their
creations have no duplicates or half-written identities, and every v1.0.1
write that changes a versioned field moves `row_version`, so the D2 clients
see it. Not covered: the cover keys, the observation DELETE and the child
rows (risk 7).

## 8. Out of scope

The desktop release (B2, C1, D3 and the redesign), C2, C3, D5 and D6 (the
children: `observation_images`, `spore_measurements`).
