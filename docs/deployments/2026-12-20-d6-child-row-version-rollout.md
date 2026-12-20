# Runbook: D6 option B, child `row_version` in production

R0 of the desktop sync executor redesign (sporely-py
`docs/plans/active/2026-12-17-desktop-sync-executor-redesign.md` §11.4 R0,
§11.5, §11.7). It installs one additive migration,
`20261218120000_child_row_version.sql`: a server-owned `row_version` on
`observation_images` and `spore_measurements`, the two triggers that write
it, and the read-only RPC `get_observation_child_inventory`.

Nothing here changes a client. The redesigned desktop that requires option
B is not released; it ships later with its own runbook. Until then the
columns are written by every client as a side effect and read by none.

**Production step needs the owner's explicit approval.** The owner approved
R0 *preparation* on 2026-12-20 (§11.7 point 1): the wire checks, pgTAP on
the exact migration revision and this runbook. The production migration
itself (§3) is a separate, specific approval given in the conversation that
runs it. Nothing in this document has been run against production.

## 0. Exact candidate

| Item | Reference | Value |
|---|---|---|
| Branch / PR | sporely-web `claude/d6-child-row-version`, draft PR #101 | |
| Tested revision (merge of `main` 9fac586 into the branch) | | `ff87312` (full SHA: `git rev-parse ff87312`) |
| Last commit that changed the migration | | `784da585153d4c95ecab4b5ce29b0a65b5fc3c0f` |
| Migration file | `supabase/migrations/20261218120000_child_row_version.sql` | SHA-256 `c5098bef1fc28038a9a73ce782eb85290f39da45e25e2ea5e39b1c52e72bd2ff`, git blob `986cfe7b0a2c1cc8847bff9735829a80aeb24277` |
| Preflight query | `supabase/child-row-version-d6-preflight.sql` | SHA-256 `0e11aefabf8f976201d3d5639e0fb477413c6c2ff6313c673d146ae5d2a28011` |
| Post-apply query | `supabase/child-row-version-d6-postcheck.sql` | SHA-256 `d00001094df760a969572bbcda058629e00585741a05b90b66af73ba4cf525f4` |
| Production before D6 (D4a) | sporely-web `main` | `9fac586` (web 0.8.0), migrations up to `20261214130000` |
| Desktop in use | sporely-py | `v1.0.1` (`07b6330`) and main build `c46cee9` |

At the PR #101 head used for §3, all of these must hold (any output other
than the three `-ok` lines is a STOP):

    ( set -euo pipefail
      git merge-base --is-ancestor ff87312 HEAD && echo ancestor-ok
      git diff --exit-code ff87312 HEAD -- supabase/migrations supabase/tests scripts && echo unchanged-ok
      echo "c5098bef1fc28038a9a73ce782eb85290f39da45e25e2ea5e39b1c52e72bd2ff  supabase/migrations/20261218120000_child_row_version.sql" \
        | shasum -a 256 -c - && echo sha-ok )

Record the head used: `PR #101 head at §3: ________`

The migration is the only new version; it sorts after the D4a head
`20261214130000`. No other order exception is needed beyond the documented
deferred `20260914090000` (`supabase/deploy-exceptions.json`).

## 1. Release-candidate evidence (isolated stack only)

All on the local test stack `sporely-web-dbtest` (ports 55320–55330),
2026-12-20. None touched production; the wire harnesses run behind the
three-layer guard (requests, adapter, socket) that refuses every host but
`127.0.0.1:55321`, self-tested before each run.

- [x] **Merge.** `origin/main` (9fac586, the D4a release) merged into the
      branch without conflicts (`ff87312`). `main` changed no migration
      since the branch point; on a full reset the chain applies with D6 as
      the head (`20261218120000`, 151 versions).
- [x] **`npm run test:db` at `ff87312`:** 110 passed, 4 known failures that
      predate D1, 0 unexpected passes, 1 failure that was local setup only
      (`save_observation_client_test.sh`: `node_modules` missing in the
      worktree). Rerun with the dependencies present:
      `save_observation_client_test.sh` ok, `child_row_version_test.sql`
      pgTAP 84/84, `save_observation_test.sql` pgTAP 429/429 (it pins the
      D1 trigger fingerprint with the D6 trigger,
      `066774961b630e2f89bdd6ba1c7ea823`).
- [x] **Node tests at `ff87312`** (as CI runs them,
      `node --test $(git ls-files '*.test.js' '*.test.mjs')`): 2008 tests,
      1964 passed, 0 failed, 44 skipped.
- [x] **Desktop wire checks**, each run twice: against the D4a schema
      (reset to `20261214130000`, the control) and with D6 applied. The real
      sync code of each build (`sync_all`, offline Qt, a scratch profile)
      against the stack, with an audit trigger recording every child UPDATE
      (versions before and after, and whether a versioned column changed):
      - **main build `c46cee9`**: D1 create (observation, a metadata-only
        microscope anchor, three measurements: all at version 1); D2/D3
        photo metadata edits; D4 measurement edit (PATCH, version 1 → 2);
        D5 measurement **adoption** after a lost create answer (409, then the
        `select=*` read of `child_identity.py`, linked without a write,
        still version 1); D6 photo adoption after a lost create answer; D7
        a web photo edit pulled, nothing written back; D8 a web 0.8.0
        `save_observation` and a visibility change on the parent (the media
        cascade moved `media_version`, not the photo versions); D9 a local
        measurement delete. **All nine pass; the request and error sequences
        are identical with and without D6**, and every child UPDATE moved
        `row_version` by one exactly when a versioned column changed.
      - **v1.0.1** (`07b6330`): the same nine scenarios; the same result.
      - Two pre-existing behaviours, identical on the control, not caused by
        D6: a photo metadata edit followed by a full sync (`sync_images`
        true) is sent by the next Refresh, not by that sync (D2); a local
        measurement delete is not sent to the cloud (D9). Mosaic uploads go
        to the media worker, which the guard refuses (blocked
        `upload.sporely.no` requests in both runs; best-effort, no error).
- [x] **Old Android / pre-D2 web replay** (the v0.7.19 code paths of
      `src/sync-queue.js`, `src/images.js`, `src/screens/find_detail.js`,
      as supabase-js sends them): queued observation INSERT and its replay
      after a lost answer (409, adopted by key); image reservation INSERT
      with `select`, its replay (409, adopted, no write), cover fill, crop
      PATCH by id and its identical replay (version +1, then unchanged);
      legacy INSERT without `select`; metadata-only microscope INSERT;
      whole-form observation PATCH; detail soft delete and cover PATCH
      (version +1); observation DELETE (children cascade). All accepted, the
      same as on the D4a schema.
- [x] **Direct `spore_measurements` writes.** No web or Android version
      ever wrote this table (history searched); tested anyway as an unknown
      direct writer: INSERT (version 1), PATCH (+1), identical PATCH (same),
      a supplied `row_version` (overwritten, same), a supplied version with
      a content change (+1, not the supplied value), DELETE. All accepted.
- [x] **Web 0.8.0** (`9fac586`): two-phase queue create (INSERT at version
      1, phase 2 `save_observation`), two image reservations, cover fill,
      a detail save with a visibility change (photo versions unchanged), a
      crop PATCH (+1), a soft delete (+1), a stale save (`conflict`); the
      inventory RPC answers the owner and `null` for another user.
- [x] **Lock behaviour, with the real CLI** (`supabase db push --local` on a
      stack at the D4a head): with a transaction holding a read on
      `spore_measurements`, the push failed after 5 s with `55P03 canceling
      statement due to lock timeout` at the second `ADD COLUMN`; nothing was
      left behind (no column on either table, no function, the version not
      recorded). Readers of both tables that arrived during the wait were
      held until the push gave up (about 4 s here). After the holder ended,
      the push applied in 0.3 s.
- [x] **PostgREST schema cache.** `GET observation_images?select=row_version`
      answered 400 before the push and 200 at the first probe after it
      (within 0.5 s): the `pgrst_ddl_watch` event trigger reloads the cache.
- [x] **Restore effects.** A row reloaded with `row_version` 7 (even in
      replica mode) comes back at 1. `ALTER TABLE … DISABLE TRIGGER USER`
      followed by `ENABLE TRIGGER USER` leaves the version trigger
      `ENABLE` (origin) instead of `ENABLE ALWAYS` and changes the D1
      fingerprint. Both are covered in §4.
- [x] **The preflight and post-apply queries** run on the stack at the D4a
      head and after the local push give exactly the expected values in
      their headers.

Harnesses (session scratchpad, not committed):
`r0/harness_desktop.py`, `r0/harness_clients.py`, `r0/reset_d6.sh`,
`r0/audit.sql`, `r0/compare.py`; results `desktop-*.json`, `clients-*.json`.

## 2. Preconditions (all must hold, otherwise STOP)

1. **§0 checks** print `ancestor-ok`, `unchanged-ok`, `sha-ok` at the head
   used. CI on that head is green (`gh pr checks 101`).
2. **D4a is the installed state.** Production migration head is
   `20261214130000`, read-only. Anything newer or older: STOP.
3. **No other pending migration** except the deferred `20260914090000`.
4. **Read-only preflight**, immediately before the push, in the owner's
   terminal (the connection string never appears in a file, log or report;
   set it as in the D4a runbook §3.1, "Connection", including the
   `ref-ok` pattern check):

       psql "$PROD_URL" -X -v ON_ERROR_STOP=1 -f supabase/child-row-version-d6-preflight.sql

   Expected: `read_only = on`, `latest_migration = 20261214130000`,
   `d4a_installed = t`,
   `save_observation_fingerprint = 8119b721c6e4f65fa65b91e9f79be40a`,
   `d6_absent = t`, and the two trigger lists exactly as in the file's
   header. A different fingerprint or trigger list means production is not
   the tested D4a state: STOP and compare with the same query on the local
   stack reset to `20261214130000`. Record the two row estimates. If
   `open_transactions_over_5s` is not 0, look at `pg_stat_activity` and wait
   for a quiet moment.
5. **Quiet window.** The owner quits the desktop (real and test profiles)
   and closes app.sporely.no tabs for the few minutes of §3.2; other users
   cannot be paused and need not be (§3.2 explains the 5 s bound).
6. **Backup checkpoint** taken (§3.1), and the latest Supabase backup
   exists (Dashboard → Database → Backups; the organization is on the
   Free plan, so the checkpoint is the recovery point this step relies on).
7. **The owner has authorized §3 in this conversation**, after reading the
   exact operation: the checkpoint, the push of exactly
   `20261218120000`, the post-apply queries and the smoke-test writes on the
   second test account. Nothing in §3 runs before it.

## 3. Procedure (one authorization)

### 3.1 Backup checkpoint (read-only)

As the D4a runbook §3.1.1 (folder, `umask 077`, `$PROD_URL` pattern check,
`supabase db dump --db-url` three times, `migrations.csv`, `SHA256SUMS`,
`dump-ok`), into a new folder `"$HOME/SporelyBackups/d6-<UTC time>/cp"`.
No desktop copy and no final desktop sync are needed: the migration changes
no desktop data. Keep the folder until the desktop release after D6 is
verified, at least 30 days; it holds personal data; never copy it to
cloud storage.

    Checkpoint: time (UTC) ________ sizes ________ SHA-256 ________

### 3.2 The migration (production write)

1. Verify the target right before use: `supabase/.temp/project-ref` of the
   linked checkout is `zkpjklzfwzefhjluvhfw`, and the dashboard shows the
   same project.
2. Re-run the §2.4 preflight. It must still match.
3. Deploy through the deploy tree only, with exactly one allowed version:

       node scripts/supabase-deploy-tree.mjs prepare --allow 20261218120000 --ref <PR #101 head recorded in §0>
       node <tree>/scripts/supabase-deploy-tree.mjs check --tree <tree>

   `check` must report that the dry run pushes exactly `20261218120000`.
   Anything else: STOP. Then, inside the tree:

       supabase db push --linked
       node <tree>/scripts/supabase-deploy-tree.mjs post-verify --tree <tree>

   Remove the tree afterwards. Never `--include-all`, `migration repair` or
   `apply_migration`.

   **Lock.** Each `ADD COLUMN` takes `ACCESS EXCLUSIVE` on its table until
   the commit; the migration sets `lock_timeout = 5s`. If a long query holds
   either table, the push fails with `55P03 … lock timeout` after at most
   5 s per lock, changes nothing and records no version (shown in §1). While
   it waits, new reads and writes of `observation_images` (and of
   `spore_measurements` once its lock is requested) queue behind it: at
   most about 5 s of stalled photo and measurement requests per attempt.
   Clients retry. On `55P03`: confirm with `supabase migration list` that
   `20261218120000` is not listed and with the preflight that `d6_absent =
   t`, wait for a quiet moment, then retry from step 3 (a new `prepare` and
   `check`; the authorization covers a retry of the same operation). Two
   failed attempts: STOP and look at `pg_stat_activity` with the owner.

   **Role.** The migration refuses to run as anything but `postgres`
   (`apply this migration as postgres, not …`): STOP, nothing applied.
4. **Post-apply checks** (read-only):

       psql "$PROD_URL" -X -v ON_ERROR_STOP=1 -f supabase/child-row-version-d6-postcheck.sql

   Expected exactly as the file's header: `latest_migration =
   20261218120000`, `columns_ok = t`, `rows_not_at_1 = 0 0` (a client write
   in the meantime may move a row; anything else needs an explanation),
   `triggers_always = t`, the two trigger tails, `inventory_grants_ok = t`,
   `trigger_functions_private = t`,
   `save_observation_fingerprint = 066774961b630e2f89bdd6ba1c7ea823`,
   `inventory_without_user_is_null = t`.
5. **PostgREST schema cache** (read-only, the public publishable key; no
   user data is returned to `anon`):

       curl -s -o /dev/null -w '%{http_code}\n' \
         "https://zkpjklzfwzefhjluvhfw.supabase.co/rest/v1/observation_images?select=id,row_version&limit=1" \
         -H "apikey: sb_publishable_nZrERVFN3WR4Aqn2yggc7Q_siAG1TCV"

   Expected `200` (before the push this answers `400`). If it still answers
   `400` a minute after the push, the cache did not reload: the remedy is
   `NOTIFY pgrst, 'reload schema'` as `postgres`, a production command that
   needs its own approval. No released client reads the column, so this is
   not urgent; record it.

### 3.3 Smoke tests (production writes on the second test account only)

Password sign-in from a script is refused by the auth captcha. Run these in
the browser console of app.sporely.no, signed in to the owner's **second
test account** (never the real account), with the page's own client and
session; no password or token is copied anywhere. Pick an observation of
that account with at least one photo (`OBS`), and note the photo id
(`IMG`).

    const sb = globalThis.__sporelySupabaseClient__
    const uid = (await sb.auth.getUser()).data.user.id
    // 1. Reads: the column is served, the RPC answers.
    await sb.from('observation_images').select('id,row_version').eq('observation_id', OBS)
    await sb.rpc('get_observation_child_inventory', { p_observation_id: OBS })      // complete: true, rows carry row_version
    await sb.rpc('get_observation_child_inventory', { p_observation_id: -1 })       // data: null
    // 2. A released-client write moves the version by one; an identical one does not.
    const { data: [before] } = await sb.from('observation_images').select('notes,row_version').eq('id', IMG)
    await sb.from('observation_images').update({ notes: (before.notes || '') + ' d6' }).eq('id', IMG).eq('user_id', uid)
    await sb.from('observation_images').select('row_version').eq('id', IMG)          // before.row_version + 1
    await sb.from('observation_images').update({ notes: (before.notes || '') + ' d6' }).eq('id', IMG).eq('user_id', uid)
    await sb.from('observation_images').select('row_version').eq('id', IMG)          // unchanged
    // 3. A version-conditional PATCH at a stale version updates nothing.
    await sb.from('observation_images').update({ notes: 'stale' }).eq('id', IMG).eq('user_id', uid)
      .eq('row_version', before.row_version).select('id')                           // data: []
    // 4. Restore the caption (one more version step).
    await sb.from('observation_images').update({ notes: before.notes }).eq('id', IMG).eq('user_id', uid)

Then:
- **web 0.8.0 UI**: on the same account, change a photo crop in the detail
  page and save; the save succeeds (one `save_observation` call when
  scalar fields changed, and the crop PATCH); the photo's `row_version`
  advanced.
- **desktop `c46cee9`** in its test profile (signed in to the test account,
  never the real profile): sync (pull only, no child writes); edit one
  photo caption and Refresh: one `PATCH observation_images`, the version
  +1; a second sync writes nothing.

Smoke stop conditions: any call above errors or answers otherwise; a
released client fails to save; a sync of the test profile shows a child
write error.

### 3.4 Logs (30 minutes)

API logs: 4xx/5xx on `observation_images`, `spore_measurements` and
`rpc/get_observation_child_inventory`; PostgREST `PGRST204` or `42703`
(column not in cache); `55P03`. Postgres logs: errors from
`observation_images_row_version` or `spore_measurements_row_version`,
`terminated by signal`. Background noise known from D4a (token-refresh
400s, image-list 401s, one missing avatar) is not a stop.

### 3.5 Execution record

    Preflight (time, values): ________
    Checkpoint: ________
    check output (allowed set): ________  push: ________  post-verify: ________
    Postcheck: ________  PostgREST probe: ________
    Smoke: ________  Logs: ________

Afterwards PR #101 is marked ready and merged by the owner, so `main`
holds the version production has (keep that window short; merge no other
migration PR inside it). The merge redeploys the web from `main`, with no
`src` change. Before that merge the contract `docs/supabase-sync-contract.md`
must be byte-identical with the sporely-py copy (it is not yet: the
sporely-py redesign branch and sporely-py `main` both differ).

## 4. Operational risks, fix forward, rollback

**Lock and timeout** (§3.2): bounded by `lock_timeout = 5s` per lock; a
failed attempt changes nothing. No table rewrite: the default is a constant,
so `ADD COLUMN` is a catalog change regardless of table size.

**PostgREST schema reload** (§3.2.5): automatic on Supabase through the
`pgrst_ddl_watch` event trigger. Released clients never name the column, so
a stale cache harms nobody; the redesigned desktop (not released) treats a
missing column as "cloud not ready" (redesign R1).

**Restore resets versions.** A logical reload (dump and restore, or any
re-insert) restarts every child at version 1: the trigger is `ENABLE
ALWAYS`, so even a replica-mode restore cannot carry old versions. A
desktop baseline at version N then sees a mismatch and re-reads, which is
safe, but "version unchanged proves not landed" assumes one uninterrupted
row history: **after any restore, every option-B desktop rebaselines**
(stated limit, migration header). A physical restore (Supabase backup or
PITR) keeps the values. A restore or repair that runs `DISABLE/ENABLE
TRIGGER USER` (or `ALL`) leaves the triggers `ENABLE` instead of `ENABLE
ALWAYS`: after any restore or trigger repair, run the post-apply query; a
`triggers_always = f` or a changed fingerprint needs a reviewed fix
(`ALTER TABLE … ENABLE ALWAYS TRIGGER …` as a new migration). Never restore a
pre-D6 database over production once an option-B desktop is released.

**Fix forward first.** A defect is fixed by a new, reviewed, additive
migration through the deploy tree, with its own authorization.

**Emergency rollback** (only if a released client's writes fail because of
the migration, and a fix forward is not possible in time): while **no
option-B client is released** (true until the redesigned desktop ships),
no deployed client reads `row_version` or calls the RPC, so a reviewed
compensating migration may remove D6: drop the two triggers, their two
functions, `get_observation_child_inventory`, and the two columns, in one
transaction with the same `lock_timeout`. It is not prepared in advance; it
needs a Codex review and the owner's authorization. After that the D1
fingerprint returns to `8119b721c6e4f65fa65b91e9f79be40a` (the
`save_observation_test.sql` expectation moves back with it). Disabling the
triggers alone is not a rollback: versions would stop moving while the
column stays, and a later option-B baseline would trust them. Once an
option-B desktop is released, D6 is never removed (it would read every
photo as "cloud not ready").

**Data.** If a write went wrong, stop the clients the owner controls and
assess from the §3.1 checkpoint restored into an isolated database; a
restore of rows into production is a separate, owner-authorized write.

## 5. Exit criteria

Seven days with no errors from the version triggers, no `55P03` outside
the deploy, no `terminated by signal`, and no child write failures from any
client on the owner's accounts. Then R0 is done and option-B desktop
stages may be released (each with its own runbook).
