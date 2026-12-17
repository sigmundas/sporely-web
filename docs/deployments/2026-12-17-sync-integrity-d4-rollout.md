# Runbook: sync-integrity D4, production rollout of `save_observation`

Package D4 of the sync-integrity plan (sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §9, row D4). It puts
the version-checked write protocol into production in this order:

1. backup;
2. the D1 migrations (server);
3. the D2 web deploy;
4. the Android release that carries the D2 web code;
5. the desktop release (B2 + C1 + D3).

Each numbered step in §3 needs its own explicit authorization from the owner
in the conversation that runs it. Nothing in this runbook enforces the new
protocol on old clients: that is D5 (`claude/d5-enforcement`), after §5's
exit criteria hold.

**Owner decision recorded:** D3 lands with D4 (2026-12-17). The desktop on
the release candidate cannot sync with a server without `row_version` (every
observation read selects it), so the desktop step comes last and never before
the server step is verified.

## 0. Exact candidates

Fill in before asking for the first authorization. Every check below names
these SHAs, never a branch.

| Item | Repository | Branch | SHA |
|---|---|---|---|
| Server migrations + web + Android | sporely-web | `claude/d4-release-candidate` | `________` |
| Desktop | sporely-py | `claude/d4-release-candidate` | `________` |
| Shared contract | both | (same file, byte-identical) | `cmp` = identical |

The web candidate is `main` + #95 (isolated DB-test runner) + #96 (D1) + #97
(D2) + the reconciled contract. The desktop candidate is `main` + #125 (D3
stages 1 and 2) + the D0 §10 create marker + the privacy ordering (P1) + the
reconciled contract.

New migrations, both additive, applied in this order:

- `20261214120000_save_observation_rpc.sql`: `observations.row_version`, the
  `zzx_observations_row_version` trigger (`ENABLE ALWAYS`),
  `save_observation`, `settle_save_attempt`, `get_active_taxonomy_release`,
  receipts.
- `20261214130000_schedule_save_receipt_image_purge.sql`: the pg_cron job
  that purges receipt images, and its admin warnings.

Production head checked read-only on 2026-12-17: `20261209120000`
(`retired_key_sweep_unswept_first`), the same as sporely-web `main`. Both new
versions are later, so no order exception is needed.

## 1. Release-candidate evidence (recorded before §2)

- [ ] sporely-py full suite on the desktop SHA: passed (count: ______).
- [ ] sporely-web `node --test src/` on the web SHA: passed (count: ______).
- [ ] `npm run test:db` (pgTAP) on the isolated stack at the web SHA: passed.
- [ ] `supabase/tests/save_observation_client_test.sh` on the isolated stack:
      passed.
- [ ] The desktop wire check on the isolated stack: the real desktop client
      against the D1 SQL. It covers create (single INSERT, phase 2 at
      version 1), edit and push, a web edit then a conflict, a lost answer
      then a settle, and a narrowing under review. Passed.
- [ ] CI green on both release-candidate branches at those SHAs.
- [ ] The contract file is byte-identical in both candidates.

## 2. Preconditions (all must hold, otherwise STOP)

1. **Merges.** The web candidate reaches sporely-web `main` only as part of
   step 3.3. Merging to `main` deploys the web app (Cloudflare Pages). The
   server step (3.2) deploys from the candidate SHA through the deploy tree,
   before the merge. If the deploy tree requires the migrations on `main`,
   STOP and ask: do not merge to `main` early.
2. **The migration files are unchanged:**

       git diff --exit-code <web SHA> -- supabase/migrations/20261214120000_save_observation_rpc.sql \
         supabase/migrations/20261214130000_schedule_save_receipt_image_purge.sql

3. **Production migration head** is still `20261209120000`. List it
   read-only. Any newer version: STOP.
4. **No other pending migration** except the documented deferred
   `20260914090000` (`supabase/deploy-exceptions.json`).
5. **Old-client compatibility verified on the isolated stack.** After the D1
   migrations, the released desktop (the version currently published), the
   released web build and the released Android build still save. The trigger
   bumps `row_version` on their PATCHes, and nothing refuses them before D5.
6. **Desktop block list.** The release-candidate desktop's version is at or
   above the minimum in the sync brake, so it is not blocked by
   `sync_client_write_block` / the obsolete-desktop brake.
7. **pg_cron** is available on production. Check read-only:
   `select extname from pg_extension where extname = 'pg_cron'`. If it is
   missing, the second migration creates it. Confirm with the owner that
   this is acceptable, otherwise STOP.
8. **Cloudflare:** the web project's production branch is `main`. Record the
   currently deployed production build (deployment id and commit); it is the
   web rollback target.
9. **Android:** record the current production version code (the rollback
   target is halting the staged rollout).
10. **The owner has authorized §3.1** in writing in the current conversation.

## 3. Procedure

### 3.1 Backup (authorization 1)

- [ ] **Database:** take a fresh logical backup of production before the
      migration (Supabase dashboard backup, or a `pg_dump` of the `public`
      and `private` schemas by the owner). Record the time (UTC), the method,
      the size and where it is stored. Confirm that point-in-time recovery is
      available, if the plan has it.
- [ ] **Desktop data:** for every desktop installation that syncs to the
      owner's account, quit Sporely and copy the database outside the
      application's data directory. Record the path, size and SHA-256, and
      check that `PRAGMA integrity_check` on the copy returns `ok`. List the
      rows that are not synced, read-only from the copy.

      Installation: ________ Backup path: ________ Size: ________
      SHA-256: ________ integrity_check: ________ Pending rows: ________

- [ ] **Media:** no R2 change in D4. Nothing to back up.

### 3.2 Server: the D1 migrations (authorization 2)

1. Verify the target right before use: the project ref is
   `zkpjklzfwzefhjluvhfw` in `supabase/.temp/project-ref`, and the dashboard
   shows the same project.
2. Pre-apply checks (read-only): the migration head is `20261209120000`;
   `observations` has no `row_version` column; `save_observation` does not
   exist; pg_cron state as in §2.7.
3. Deploy through the deploy tree only:

       node scripts/supabase-deploy-tree.mjs prepare --allow 20261214120000,20261214130000 --ref <web SHA>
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
   - `zzx_observations_row_version` is enabled `ALWAYS` and is the last
     BEFORE UPDATE trigger;
   - `save_observation` and `settle_save_attempt` are `EXECUTE`-able by
     `authenticated` and not by `anon`;
   - the receipt-purge cron job exists and is active.
5. **Smoke test with the owner's own test account only** (no fixtures on
   production):
   - from the **currently released** desktop and web: edit one of the test
     account's observations; the save succeeds and `row_version` advances;
   - `save_observation` with a stale `p_expected_row_version` returns
     `conflict` and writes nothing;
   - `save_observation` with no change returns `no_change`.
6. Watch the API and Postgres logs for 30 minutes: errors from the new
   trigger, 5xx on `observations` PATCH, cron failures.

**Server-step stop conditions:** a pre-apply check fails; `check` lists
anything but the two versions; any post-apply check fails; a released client
fails to save; a trigger error appears in the logs. Then stop and go to §4.

### 3.3 Web deploy (authorization 3)

1. Record the current production web build again (rollback target).
2. Merge the web candidate to sporely-web `main` (#95, then #96, then #97, or
   one landing PR with the same commits). Production deploys from `main`.
   Confirm that the deployed commit is the merge commit.
3. **Smoke test** with the test account, on the deployed site:
   - edit and save a find: one `save_observation` call; the row version
     advances;
   - choose an AI candidate and save; set a point on the map and save;
   - edit the same find from a second tab, then save the stale tab: the
     conflict UI shows the other edit, and nothing is overwritten;
   - an offline capture, then reconnect: one INSERT, and phase 2 at version
     1 where the identity needs it; no duplicate row;
   - the Finds list and community views still load.
4. Watch the logs for 30 minutes: 4xx/5xx on `rpc/save_observation`, 429
   rates (`save_budget`, `taxon_rate`).

**Web stop conditions:** any smoke failure; `save_observation` errors above
background; unexpected 429s. Then redeploy the recorded previous build (§4).

### 3.4 Android (authorization 4)

1. Build the candidate through the GitHub Actions release builder
   (`release-android.yml`, tag `v…` on the merged `main`) and release it as a
   staged rollout. Record the version code.
2. Smoke test on a device with the test account: a capture, an offline queue
   flush, an edit, a conflict.
3. Older Android builds keep saving with direct PATCHes until D5. Track their
   share before D5 (§5).

**Android stop conditions:** a crash, or a queue-flush failure in the staged
group. Then halt the rollout.

### 3.5 Desktop release (authorization 5)

1. Build the desktop candidate with the release workflow
   (`.github/workflows/release.yml`, `workflow_dispatch` with the new tag). It
   creates a draft; do not publish yet.
2. On the owner's machine, with the §3.1 backup in place: install the
   candidate and start it once. The B2/D3 migrations run.
3. With Sporely closed, run the B2 repair: a dry run first, then `--apply`
   after the owner has reviewed the report.

       .venv/bin/python -m tools.sync_b2_repair
       .venv/bin/python -m tools.sync_b2_repair --apply

4. **Smoke test** with the test account first, then the owner's real
   account:
   - Sync now with nothing pending: quiet, no writes;
   - edit one observation and sync: one `save_observation` call;
   - create one observation and sync: one INSERT; phase 2 at version 1 when
     its identity needs it;
   - edit on the web, then sync: pulled by `row_version`, applied;
   - edit the same field on both sides: a review opens; resolve it with Keep
     local, Keep cloud and Merge on three test observations;
   - change public→private with a field conflict open: the narrowing reaches
     the cloud (check the web as another account);
   - the Sync log shows no `create_uncertain` rows and no unexplained held
     rows.
5. Publish the release, with notes that every desktop installation must be
   upgraded before it syncs again.

**Desktop stop conditions:** any smoke failure; an unexpected review or held
state after the repair; a 429 loop; an `attempt` that is not settled after
two syncs. Do not publish; restore the local backup if the data is wrong (§4).

## 4. Rollback and disable

- **Web:** redeploy the recorded previous build. The old web uses PATCH, which
  keeps working because the D1 schema is additive.
- **Android:** halt the staged rollout. Installed candidate builds keep
  working (the server is unchanged).
- **Desktop:** do not publish the draft. The owner restores the §3.1 local
  backup with the previous app version. Downgrading a migrated database is not
  supported (owner decision); restore the backup copy, not the migrated file.
- **Server:** the D1 schema is additive and stays. Released clients keep
  working on it. Do not drop `row_version`, the trigger or the RPCs ad hoc:
  removing them needs a reviewed compensating migration with its own
  authorization, applied through the deploy tree. None is prepared. To pause
  the receipt purge, unschedule its cron job (the migration header gives the
  order).
- **Data:** if a write went wrong in production, stop all clients and assess
  from the §3.1 database backup before restoring anything. A restore is a
  separate, owner-authorized operation.

## 5. Exit criteria for D4, and the entry to D5

D4 is done when all of these hold:
- seven days with no `save_observation` errors above background, and no
  unexplained conflicts or held rows on the owner's account;
- the receipt-purge job has run successfully on schedule;
- every desktop installation that syncs to the owner's account runs the new
  release.

D5 (`claude/d5-enforcement`: revoke direct `UPDATE`, revoke the old
identity and location RPCs, raise the client block) may then be proposed. It
also needs:
- old web builds gone (the web deploy replaced them; PWA caches refreshed);
- old Android builds below the agreed share, or blocked with an upgrade
  message;
- no queued captures from pre-D2 builds outstanding;
- a fresh capture of production grants (D5's read-only query) taken right
  before it.

## 6. Out of scope

C2, C3 and D6 (the children: `observation_images`, `spore_measurements`).
