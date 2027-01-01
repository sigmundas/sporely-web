# Byte limit on the photo inventory: rollout note

**Status: applied to production on 2026-12-26** from `07d55c7`, with the
owner's approval; the owner answered `y` to `supabase db push --linked` after
a passed `check`. `post-verify` passed. Body, owner, settings and grants are as
expected below. Read as the owner (read-only), the five observations with the
most measurements are all `complete: true`; the largest answer is 0.23 MB. The
owner's next desktop sync is still to come.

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
measurements (11.7 MB) about 0.4 s before and after; a set the size of the
largest real one about 5 ms before and after; 600 MB of rows is refused in
0.05 s.

**What it does not limit.** The observation's own row is returned in a
refusal, whatever its size: the contract promises it, and it is one row the
owner can read directly anyway.

## Deploy

No backup is needed: no table, row or grant changes, and no table lock is
taken. Before the push, read-only: the newest production migration is
`20261218120000`.

    node scripts/supabase-deploy-tree.mjs prepare --allow 20261226150000 --ref <reviewed commit>
    node <tree>/scripts/supabase-deploy-tree.mjs check --tree <tree>

**Stop unless `check` passes** and its dry run lists exactly
`20261226150000`. Then:

    cd <tree> && node scripts/supabase-deploy-tree.mjs check --tree <tree> && supabase db push --linked
    node <tree>/scripts/supabase-deploy-tree.mjs post-verify --tree <tree>

## Check afterwards (read-only)

    SELECT md5(p.prosrc) AS body, p.proowner::regrole AS owner, p.prosecdef, p.provolatile, p.proconfig, p.proacl
      FROM pg_proc p WHERE p.oid = 'public.get_observation_child_inventory(bigint)'::regprocedure;

Expected: body `fe9b1c3f96651a71c9adc4f10ce9bb19`; owner `postgres`; `t`; `s`;
`{"search_path=\"\"",extra_float_digits=1}`; EXECUTE for `postgres` and
`authenticated` only.

The owner's next ordinary desktop sync should then finish without errors. It
is not a read-only check (it sends whatever is waiting), so the owner runs it.

## If something goes wrong

Fix forward: a new migration with the function body of `20261218120000` and
`CREATE OR REPLACE`. It changes no data. Never drop the function: the desktop
needs it.
