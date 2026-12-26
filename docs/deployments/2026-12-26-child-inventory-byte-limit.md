# Byte limit on the photo inventory: rollout note

**Status: prepared, not deployed.** The production push needs the owner's
approval.

**What.** `20261226150000_child_inventory_byte_budget.sql` replaces
`get_observation_child_inventory` with the same function plus one condition:
more than 16 MiB of rows (as JSON text, the observation's own row included)
is answered as `complete: false, reason: "too_large"` with no child rows. This
closes open item 1 of `2026-12-20-d6-child-row-version-rollout.md`.

**Who notices.** Nobody with real data: the largest production observation on
2026-12-26 had 52 photos, 303 measurements and 0.23 MB. The desktop (the only
caller, since 1.1.0) already handles `too_large`: it leaves that observation's
photos and measurements unsynced and says so. Web and Android do not call it.

**Evidence** (local test stack at `20261218120000`, migration applied in the
test's transaction): `child_row_version_test.sql` 90/90, and its four refusal
checks fail without the migration; `save_observation_test.sql` 429/429. Owner,
grants, settings and volatility unchanged. Time: 2 000 photos and 20 000
measurements (11.7 MB) 0.45 s before, 0.53 s after; a set the size of the
largest real one 6 ms before, 9 to 13 ms after.

**What it does not limit.** The work of measuring: very large rows are still
read one at a time until the role's statement timeout (8 s), as a direct read
of the same rows is. The observation's own row is returned in a refusal.

## Deploy

No backup is needed: no table, row or grant changes, and no table lock is
taken. Before the push, read-only: the newest production migration is
`20261218120000`.

    node scripts/supabase-deploy-tree.mjs prepare --allow 20261226150000 --ref <reviewed commit>
    node <tree>/scripts/supabase-deploy-tree.mjs check --tree <tree>
    cd <tree> && supabase db push --linked
    node <tree>/scripts/supabase-deploy-tree.mjs post-verify --tree <tree>

## Check afterwards (read-only)

    SELECT md5(p.prosrc) AS body, p.proowner::regrole AS owner, p.prosecdef, p.provolatile, p.proconfig, p.proacl
      FROM pg_proc p WHERE p.oid = 'public.get_observation_child_inventory(bigint)'::regprocedure;

Expected: body `79db967e3de8d92f18bad9cb3daf42b4`; owner `postgres`; `t`; `s`;
`{"search_path=\"\"",extra_float_digits=1}`; EXECUTE for `postgres` and
`authenticated` only. Then one ordinary desktop sync without errors.

## If something goes wrong

Fix forward: a new migration with the function body of `20261218120000` and
`CREATE OR REPLACE`. It changes no data. Never drop the function: the desktop
needs it.
