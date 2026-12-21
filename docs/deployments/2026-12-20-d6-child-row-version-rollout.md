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
| Preflight query | `supabase/child-row-version-d6-preflight.sql` | SHA-256 `8e3ac1ea008b5bd7fb25420165a18af961819ad989bef385271de050812618e2` |
| Post-apply query | `supabase/child-row-version-d6-postcheck.sql` | SHA-256 `284bb08c4e5393179bf8f112ffd3b5969ba69828c722f61dd2d86b7c3ecf6488` |
| Deploy helper fix (exit status of live CLI commands) | `scripts/supabase-deploy-tree.mjs` | commit `6d0db2c` |
| Production before D6 (D4a) | sporely-web `main` | `9fac586` (web 0.8.0), migrations up to `20261214130000` |
| Desktop in use | sporely-py | `v1.0.1` (`07b6330`) and main build `c46cee9` |

At the PR #101 head used for §3, run this from the sporely-web checkout.
Every check stops the block on its own; the last line must be
`candidate-ok`. Anything else is a STOP:

    ( set -euo pipefail
      git merge-base --is-ancestor ff87312 HEAD
      git diff --quiet ff87312 HEAD -- supabase/migrations supabase/tests
      git diff --quiet 6d0db2c HEAD -- scripts
      shasum -a 256 -c - <<'EOF'
    c5098bef1fc28038a9a73ce782eb85290f39da45e25e2ea5e39b1c52e72bd2ff  supabase/migrations/20261218120000_child_row_version.sql
    8e3ac1ea008b5bd7fb25420165a18af961819ad989bef385271de050812618e2  supabase/child-row-version-d6-preflight.sql
    284bb08c4e5393179bf8f112ffd3b5969ba69828c722f61dd2d86b7c3ecf6488  supabase/child-row-version-d6-postcheck.sql
    EOF
      echo candidate-ok )

(`shasum -c` prints one `OK` line per file before `candidate-ok`.) The
migration and the tests are unchanged since the tested revision `ff87312`;
the only later non-docs changes are the two check queries and the deploy
helper fix, verified in §1.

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
      their headers (rechecked after the Codex fixes: the policy digest,
      the per-trigger check, the RPC probe on an existing observation).
- [x] **Deploy helper** (`6d0db2c`): `check` and `post-verify` now refuse
      when a live CLI command exits non-zero, whatever it printed;
      `scripts/supabase-deploy-tree.test.mjs` 20/20.
- [x] **Codex challenge** (gpt-6.2-astra, read-only, `9fac586...e02744d`):
      13 findings, each verified; the fixes to this runbook, the two
      queries and the helper are in this revision. Open items for the owner
      are in §6.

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
   `d6_absent = t`, the two trigger lists exactly as in the file's header,
   `child_read_security_ok = t` and
   `child_policies_md5 = 9af879084efa3ac9656116e35c804ed9` (corrected 2026-12-21; see §3.5) (the RPC runs as
   its owner and returns whole rows; this proves the owner could read them
   directly, as the pgTAP parity block does on the stack). A different
   value means production is not the tested D4a state: STOP and compare
   with the same query on the local stack reset to `20261214130000`.
   Record the two row estimates. If `open_transactions_over_5s` or
   `sessions_locking_child_tables` is not 0, look at `pg_stat_activity` and
   `pg_locks` and wait for a quiet moment.

   **Credentials.** As in the D4a runbook: `$PROD_URL` is read with
   `read -rs`, never typed on a command line, written to a file or shown.
   Run `set +x` first. `psql "$PROD_URL"` and `supabase db dump --db-url`
   still put the URI in their process arguments while they run, visible to
   other processes of the same macOS user: run them on the owner's own
   machine with nothing else untrusted running, and `unset PROD_URL` when
   done.
5. **Quiet window.** The owner quits the desktop (real and test profiles)
   and closes app.sporely.no tabs for the few minutes of §3.2; other users
   cannot be paused and need not be (§3.2 explains the 5 s bound).
6. **Backup checkpoint** taken (§3.1), and the latest Supabase backup
   exists (Dashboard → Database → Backups; the organization is on the
   Free plan, so the checkpoint is the recovery point this step relies on).
7. **The owner has authorized §3 in this conversation**, after reading the
   exact operation: the checkpoint, the push of exactly
   `20261218120000`, the post-apply queries and the smoke-test writes on the
   second test account, and has decided §6.1 (the inventory RPC size).
   Nothing in §3 runs before it.

## 3. Procedure (one authorization)

### 3.1 Backup checkpoint (read-only)

As the D4a runbook §3.1.1 (folder, `umask 077`, `$PROD_URL` pattern check,
`supabase db dump --db-url` three times, `migrations.csv`, `SHA256SUMS`,
`dump-ok`), into a new folder `"$HOME/SporelyBackups/d6-<UTC time>/cp"`.
No desktop copy and no final desktop sync are needed: the migration changes
no desktop data. It holds personal data (and save receipts): never copy it
to cloud storage. Keep it at least 30 days and **delete it no later than 90
days after it was taken** (the published privacy commitment for the
owner's backups), even if the desktop release is later.

    Checkpoint: time (UTC) ________ sizes ________ SHA-256 ________ delete by ________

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
   the commit; the migration sets `lock_timeout = 5s` per lock. The two
   waits add up: photo requests can queue for up to about 5 s while the
   image lock is requested, and then for up to about 5 s more while the
   migration holds it and waits for the measurement lock, so **up to about
   10 s** of stalled photo requests (and about 5 s of measurement requests)
   per attempt, plus the DDL itself (0.3 s on the stack). If either wait
   runs out, the push fails with `55P03 … lock timeout`, changes nothing and
   records no version (shown in §1). Clients retry their requests.

   **A failed or uncertain push.** Keep the deploy tree (a new `prepare` at
   the same SHA refuses while it exists). Reconcile, read-only:
   - `supabase migration list --linked` in the tree: `20261218120000` in
     the **Remote** column or not (it is always in the Local column);
   - the preflight: `d6_absent`;
   - the postcheck, if the version is on Remote.

   Then: Remote empty and `d6_absent = t` (a clean failure, e.g. `55P03`):
   wait for a quiet moment, run `check` in the same tree again, and push
   again (the authorization covers a retry of the same operation). Remote
   lists it and the postcheck passes (the connection was lost around the
   commit): continue with `post-verify` and step 4. Anything mixed (the
   version without the objects, or objects without the version): STOP,
   keep the tree and the output, and resolve it with the owner; never
   `migration repair`. Two failed attempts: STOP and look at
   `pg_stat_activity` and `pg_locks` with the owner.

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
5. **PostgREST schema cache.** `anon` holds no privilege on the child
   tables (20260803120000), so the probe runs with the signed-in test
   account, as the first block of §3.3: `row_version` selected on both
   tables with `limit(0)` returns no error, and the RPC answers. An error
   with code `PGRST204`, `PGRST202` or `42703` a minute after the push means
   the cache did not reload; any other error code is a different problem
   (STOP and read it). The remedy for a stale cache is
   `NOTIFY pgrst, 'reload schema'` as `postgres`, a production command that
   needs its own approval. No released client reads the column, so it is
   not urgent; record it.

### 3.3 Smoke tests (production writes on the second test account only)

Password sign-in from a script is refused by the auth captcha. Run these in
the browser console of app.sporely.no, signed in to the owner's **second
test account** (never the real account), with the page's own client and
session; no password or token is copied anywhere. Pick an observation of
that account with at least one photo (`OBS`), note the photo id (`IMG`),
and copy the test account's user id (`TEST_UID`) from the dashboard
(Authentication → Users) beforehand. The block refuses to write unless the
page is signed in to that account, stops at the first error or unexpected
answer, writes only with the version it expects, and restores the caption
only if nobody else changed the photo meanwhile. Paste it as a whole:

    await (async () => {
      const OBS = 0, IMG = 0, TEST_UID = '00000000-0000-0000-0000-000000000000'   // fill in
      const sb = globalThis.__sporelySupabaseClient__
      const must = (cond, what) => { if (!cond) throw new Error('STOP: ' + what) }
      const ok = (r, what) => { must(!r.error, what + ': ' + JSON.stringify(r.error)); return r.data }
      const uid = ok(await sb.auth.getUser(), 'getUser').user.id
      must(uid === TEST_UID, 'signed in to another account')
      // 1. Reads: the column is served on both tables, the RPC answers.
      ok(await sb.from('observation_images').select('id,row_version').limit(0), 'images row_version')
      ok(await sb.from('spore_measurements').select('id,row_version').limit(0), 'measurements row_version')
      const inv = ok(await sb.rpc('get_observation_child_inventory', { p_observation_id: OBS }), 'inventory')
      must(inv && inv.complete === true && inv.images.every(i => Number.isInteger(i.row_version)), 'inventory complete with versions')
      must(ok(await sb.rpc('get_observation_child_inventory', { p_observation_id: -1 }), 'inventory -1') === null, 'unknown id: null')
      // 2. A released-client write moves the version by one; an identical one does not.
      const [b] = ok(await sb.from('observation_images').select('notes,row_version,user_id').eq('id', IMG), 'read')
      must(b && b.user_id === TEST_UID, 'IMG is not the test account\'s photo')
      const edited = (b.notes || '') + ' d6'
      let rows = ok(await sb.from('observation_images').update({ notes: edited }).eq('id', IMG).eq('user_id', TEST_UID)
        .eq('row_version', b.row_version).select('row_version'), 'edit')
      must(rows.length === 1 && rows[0].row_version === b.row_version + 1, 'edit moved the version by one')
      rows = ok(await sb.from('observation_images').update({ notes: edited }).eq('id', IMG).eq('user_id', TEST_UID)
        .select('row_version'), 'identical edit')
      must(rows.length === 1 && rows[0].row_version === b.row_version + 1, 'identical edit kept the version')
      // 3. A version-conditional PATCH at a stale version updates nothing.
      rows = ok(await sb.from('observation_images').update({ notes: 'stale' }).eq('id', IMG).eq('user_id', TEST_UID)
        .eq('row_version', b.row_version).select('id'), 'stale')
      must(rows.length === 0, 'stale version updated nothing')
      // 4. Restore the caption, only at the version this block left.
      rows = ok(await sb.from('observation_images').update({ notes: b.notes }).eq('id', IMG).eq('user_id', TEST_UID)
        .eq('row_version', b.row_version + 1).select('row_version'), 'restore')
      must(rows.length === 1, 'restore (0 rows: someone changed the photo meanwhile; restore it by hand)')
      return 'smoke-ok, version ' + b.row_version + ' -> ' + rows[0].row_version
    })()

Expected: `smoke-ok, version N -> N+2`. A `STOP:` error is a stop
condition; an error code `PGRST204`, `PGRST202` or `42703` in step 1 is
the stale schema cache of §3.2.5.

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

Executed 2026-12-21 under the owner's authorization, at PR #101 head
`35b9c25` (§0 gate: `candidate-ok`; CI green).

- **Preflight** (read-only, through the read-only query tool, so
  `read_only` showed `off`; the query has no writes): `latest_migration =
  20261214130000`, `d4a_installed = t`, fingerprint `8119b721…`,
  `d6_absent = t`, both trigger lists as expected, `child_read_security_ok
  = t`, estimates 5,795 photos / 9,515 measurements, 0 long transactions,
  0 sessions locking the child tables. `child_policies_md5` was
  `9af879084efa3ac9656116e35c804ed9`, not the `d61093c1…` this runbook
  expected. The isolated stack built from the tested chain gives the same
  `9af879…`, and all eight policies match one by one (name, command, both
  expression hashes), so the expected value in §2 was wrong; production
  was in the tested state.
- **Checkpoint:** not retaken, by the owner's decision. Checkpoint 2 of
  D4a (2026-12-18) is the recovery point; since then only the owner's
  second test account changed data. It must be deleted by 2027-03-17.
- **Deploy tree:** `check`: the dry run pushes exactly `20261218120000`;
  the owner answered `y`; `Finished supabase db push`; `post-verify`:
  remote matches the tree, deferred migrations absent; tree removed.
- **Postcheck:** every value as expected (`columns_ok`, `rows_not_at_1 =
  0 0`, `triggers_always`, both trigger tails, `inventory_grants_ok`,
  `trigger_functions_private`, fingerprint `066774961b630e2f89bdd6ba1c7ea823`,
  `inventory_without_user_is_null`).
- **Smoke** (second test account): the console block returned `smoke-ok,
  version 1 -> 3` on photo 4212 (caption restored; the inventory RPC
  answered 200, so the schema cache had reloaded); a web 0.8.0 crop save
  moved photo 7990 to version 2 (`save_observation` 200); desktop `c46cee9`
  in its test profile pulled without errors, then a photo-metadata edit
  moved photo 6475 from 1 to 2. No other photo or measurement moved from 1.
- **Logs** from the push on: no 4xx/5xx on the child tables or the RPC, no
  `PGRST204`/`42703`/`55P03`, no Postgres errors. Only the known missing
  avatar 400.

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

**Restore changes versions.** A data reload into tables whose trigger is
already installed (a data-only restore, any re-insert) restarts every child
at version 1: the trigger is `ENABLE ALWAYS`, so even replica mode cannot
carry old versions (shown in §1). A schema-and-data restore that creates the
triggers after loading the data keeps the dumped versions, and a physical
restore (Supabase backup or PITR) rewinds them to that point in time. Either
way a version an option-B desktop holds can reappear on different content
(a desktop holding version 1, or a rewound counter), so "version unchanged"
proves nothing across a restore. **After any restore, every option-B
desktop must rebaseline before it writes again**; how that is enforced for
offline profiles is an open design item for the desktop release (§6). A
restore or repair that runs `DISABLE/ENABLE TRIGGER USER` (or `ALL`)
leaves the triggers `ENABLE` instead of `ENABLE ALWAYS`, and edits made
while a trigger was disabled never moved a version: after any restore or
trigger repair, run the post-apply query; `triggers_always = f` or a
changed fingerprint needs a reviewed fix (a new migration). Never restore a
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

## 6. Open items for the owner (from the Codex challenge)

None of these blocks the R0 deploy of the tested migration by itself; the
first is a decision before it, the others before the option-B desktop
release.

1. **Inventory RPC size (decide before §3).** The RPC is granted to
   `authenticated` as soon as the migration lands and builds one JSONB
   value of whole rows: up to 2 000 photo rows and 20 000 measurement rows,
   with unbounded text fields (notes), in one backend. PostgREST's direct
   reads are capped by the project's API max rows setting (Supabase's
   default is 1 000; check Settings → API); this scalar value is not. A signed-in user
   who builds a huge observation can make the server build a very large
   value, repeatedly. No released client calls it. Options: (a) deploy as
   tested and add a byte budget (`pg_column_size` over the candidate rows,
   answered as `complete: false, reason: "too_large"`) in a follow-up
   migration before the desktop starts calling it; (b) add the budget to
   this migration now, which changes the tested revision and needs pgTAP and
   the wire checks again; (c) deploy without the `EXECUTE` grant and grant
   it with the budget later. Recommendation: (a), since nothing calls it
   yet and the exposure is the account owner's own rows.
2. **An unchanged version does not settle an in-flight PATCH (desktop
   release).** A version-conditional PATCH whose answer was lost can still
   be waiting on a row lock when the desktop rereads and sees the old
   version; it commits afterwards. "Version unchanged" therefore proves
   "not landed" only once the original request can no longer commit. The
   sync contract's lost-answer rule must keep such an operation uncertain
   (resend with the same expectation, which is safe) instead of dropping it,
   unless the server can fence it. A correction to the contract text, for
   the redesign's R1/R4.
3. **Restore and offline desktops (desktop release).** §4: a restore can
   make a held version match different content. Before option B ships,
   define an enforced rebaseline after a restore (for example a server
   generation value that the desktop stores with its baselines and that a
   restore rotates).
4. **Contract copies.** `docs/supabase-sync-contract.md` differs between
   this branch and sporely-py (`main` and the redesign branch). They must be
   byte-identical before PR #101 is merged (§3.5).
