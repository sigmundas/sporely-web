# Plan: "Delete cloud copy" keeps a metadata-only spore anchor (option b), revision 7

Repos:
- sporely-web: Stage 0a (database), 0b (Worker), 0c (header enforcement, later), and the admin-ops purge.
- sporely-py: Stages 1-3.

The revisions below were written as planning only; the current status comes first.

## Status (2026-12-25)

Owner decision 2026-12-24: deleting a measured microscope photo on the web, like unticking it on
the desktop, removes only its picture. Its measurements and mosaic spores stay.

- **Stage 0a (database):** live since 2026-11-30.
- **Stage 0b (Worker):** live since 2026-12-02, deployed from the branch of sigmundas/sporely-web#89.
  Until that PR is merged, do not deploy the Worker from `main`: it would remove the check. A second,
  smaller version (sigmundas/sporely-web#105) was written by mistake and closed.
- **Stage 1 (sporely-py):** sigmundas/sporely#136, rebuilt on the 1.1.0 sync. One stored attempt per
  photo (release id and expected keys) instead of the marker lifecycle of S1.2; removals made
  elsewhere are adopted at the start of each child pass (S1.5). No SQLite schema change. The owner's
  canary on the real account passed 2026-12-25. Not released.
- **Web delete:** sigmundas/sporely-web#106. The photo page releases the picture of a measured
  microscope photo (`planDetailImageDeletion`, `releaseDetailImagePicture`).

**Go-live order (each step needs its own approval): the desktop release, then the web merge.**
Desktop 1.1.0 does not know that a missing picture was removed on purpose and would upload it again.

The contract is `docs/supabase-sync-contract.md`, "Release of a measured photo's picture". Old data:
nine measured photos were unticked before this change and still have their picture in the cloud;
with the new desktop, ticking and unticking each one and syncing removes it.

## Changes since the Codex review (revision 2)
- Ordering corrected:
  - A global tombstone flush runs before the per-observation loop (sporely-py utils/cloud_sync.py:9925).
  - The anchors then run (image_push.py:828) and cancel tombstones by cloud id (anchors.py:480/540).
  - A second flush follows (image_push.py:851).
- The tombstone flush resolves and validates only. Conversion runs inside the anchor lifecycle as one resumable state machine.
- Cloud measurements count when deciding whether an image needs an anchor.
- Persistent retry marker, preflight re-dirty and fast-path veto.
- Server Stage 0 added. Re-promotion keys get a nonce.
- Device B adopts byte removal before storing a baseline.
- Measurement and cover keys are cleaned.
- Repair is a crash-safe CLI.
- UI rewording without a badge.
- Stage 1 stays uncommitted until the live canary.

## Changes since the second Codex review (revision 3)
1. Remote-only measurements:
   - S1.1 persists the release marker as soon as it establishes a cloud-only anchor need.
   - Pending releases are dispatched at the top of `_ensure_metadata_anchors_for_public_spore_observation`, before the private-observation gate (anchors.py:821) and the per-image predicate gates (anchors.py:350-373).
2. Lost RPC response plus recheck:
   - The marker records `rpc_attempted=true` before the RPC is sent.
   - After that, a recheck changes only byte intent. `set_image_cloud_selected` (image_policy.py:538) no longer cancels unconditionally.
   - The release is resolved by a remote re-read and finished before any promotion.
3. Keys referenced elsewhere or attached concurrently:
   - The release RPC refuses while any other canonical or derived reference exists.
   - Release and every attachment path take per-key advisory locks through one shared helper, in a deterministic order.
4. Variants and trusted writers:
   - The registry holds the complete key family: canonical, every derived variant, and the original.
   - The retirement check is a separate trigger that runs for every role. It does not sit behind the trusted-writer early return at sporely-web 20260804120000_media_authorization.sql:460-467.
5. Worker (reduced form, user-accepted):
   - Rejects released keys in every upload mode, including the legacy no-image-id mode (index.js:534-548).
   - Checks again before the final commit (index.js:704-707).
   - No lease. A late write that passed authorization before the release leaves an unreferenceable orphan.
   - A new admin released-key sweep (S0a.6) removes such orphans. The existing tombstone purge only covers deleted rows.
6. One persisted promotion nonce per re-upload. It is used for both the reduced-image key and the original key (`_build_original_storage_path`, cloud_sync.py:7892-7900), and reused across interrupted retries.
7. Byte-removal adoption also runs in the post-push snapshot callback (`_adopt_remote_image_edits_before_baseline`, image_push.py:574-606, reached from `_store_post_push_snapshot`, cloud_sync.py:4683). It also runs before any push-side promotion (image_push.py ~1268).
8. Client key cache:
   - On adoption or release, the `_cloud_image_storage_key_cache` entry (cloud_sync.py:6754-6763) is seeded with ''.
   - The server rejects released keys on measurement image_key/thumb_key and on observation covers. That also covers web writes (src/images.js:1678/1703, screens/find_detail.js:2432).
9. The obsolete brake is keyed on the header, not the version (20261015090000:27-40). Replaced by sync identity 3 with a three-step rollout (S0c).
- Architecture: option A chosen. One PostgreSQL transaction clears the row, sets the purpose, registers the key family, and clears this image's measurement keys and the observation's cover keys when they point into the family. The client lifecycle becomes: marker → RPC (resolved by re-read) → R2 delete → local state.
- Decisions recorded:
  - Stage 0 is mandatory and must be verified before any conversion.
  - Conversion runs on "Sync now" only. The Refresh hook is removed. Refresh may only adopt device-B exclusions and local state.
- New sections: attachment-path inventory, lock helper, two-session concurrency tests, admin purge changes, deployment and rollback order, separate acceptance evidence for 0a and 0b.

## Changes since the third Codex review (revision 4; design changes 1 and 2 approved by the user)
- Lock order (Codex 1):
  - All "deadlock-free" claims removed.
  - One canonical acquisition order (§L), used by every new path.
  - Known pre-existing inversions documented.
  - Bounded retry on 40P01 / 40001 / 55P03 in every RPC caller (desktop and admin).
  - `lock_timeout` set inside the RPCs.
- Irreversible purge claim (Codex 6):
  - Admin purge first atomically claims the tombstoned row AND retires its key family (one transaction, §L order). Only then may R2 deletion run (adminActions.ts ~1159).
  - Restore (20260717120000) and any attachment are refused afterwards by the same guard.
  - The sweep uses the same claim-then-delete pattern.
- Variant names: one exact, idempotent root and family rule (§K). A cross-language fixture test runs JS, Python and SQL over the same list. `originals/` keys are untouched.
- Foreign-owned measurements:
  - Only rows cleared in the same transaction are exempt: this image's measurements with `user_id` = image owner.
  - Any other reference raises `media_key_shared`, and the bytes stay.
  - The older RLS gap (20260925120000:110-116) is noted as out of scope.
- Registry privileges: the table lives in `private`. Explicit `REVOKE ALL` (including DELETE and TRUNCATE) from anon, authenticated and service_role overrides the baseline default grants (20260521120000:2511-2514). SELECT goes to service_role only. Sweep status changes only through a SECURITY DEFINER function. Tested.
- API boundary:
  - Helpers live in `private`.
  - Every REST-called function gets a `public` wrapper, with EXECUTE revoked from PUBLIC.
  - Only the release wrapper is granted to authenticated, with owner checks. All other wrappers are service_role only.
  - 0a and 0b acceptance includes real `/rest/v1/rpc` calls.
- Worker rollback target: a build that accepts identity 2 and 3 and keeps released-key rejection. Never roll back to the identity-2-only build (obsolete-desktop-guard.js:27) after Stage 1 has shipped. The sweep is repeatable, not one-shot.
- Worker second check: runs after quota accounting (index.js:676). Refusal reuses the byte-and-quota compensation (index.js:689-692), with a test that quota is restored.
- Concurrency tests: two-session psql with controlled pause points (a GUC-gated advisory barrier), the full case list, and expression indexes on `media_key_root(col)`.

## Changes since the fourth Codex review (revision 5; only the eight listed items)
1. §K root is now a true fixed point:
   - It strips any one supported prefix (`thumb_|small_|medium_|cards_|preview_`) repeatedly until the name is stable.
   - The family is expanded from both the root and the preserved stored filename.
   - New fixtures: `small_thumb_f`, `thumb_small_thumb_f`, Worker `thumb_thumb_f`, desktop `thumb_<variant>_<file>`.
   - JS, Python and SQL must agree.
2. Exact delete keys are persisted:
   - Each release and each claim stores its immutable `delete_keys text[]` in a retirement record, alongside the indexed roots.
   - Replay and sweep delete only from those stored keys, never from a recomputed family.
3. Function ACLs:
   - Default privileges grant EXECUTE on public functions to anon, authenticated and service_role (baseline 20260521120000:2501-2504).
   - Every new function and wrapper gets `REVOKE EXECUTE … FROM PUBLIC, anon, authenticated, service_role`, then a GRANT to exactly the intended role.
   - A test asserts each new function's ACL equals the intended set.
4. Guard trigger spec made explicit:
   - SECURITY DEFINER, `SET search_path = ''`, schema-qualified names.
   - A fresh registry read after the key locks.
   - A global check, not scoped to the caller's rows.
   - Style follows `_media_guard_key_ownership_image` (media_authorization.sql:456).
5. The purge claim blocks restore on its own:
   - `purge_claimed_at` is a server-owned, immutable column.
   - The guard refuses clearing it, and refuses `deleted_at = NULL` while it is set, even when the paths are NULL (the restore policy permits NULL-path microscope rows, 20260717120000:30-33).
   - `finalize_observation_image_purge` (20260809130000:45ff) requires the claim to be set and the row to still be tombstoned.
6. Rollout:
   - The existing purge deletes preselected targets directly (adminActions.ts:1160). That race exists in production today, independent of this plan.
   - The purge action is disabled before 0a and re-enabled only after claim-aware admin-ops is deployed and verified.
   - The rollback entry is "disable purge".
7. Sweep vs. claimed tombstones: the reference refusal excludes only the matching, permanently claimed tombstone row of that retirement. Any other reference still refuses. A test covers recovery of an interrupted purge.
8. Concurrency barriers:
   - Barriers live in the test harness: explicit held row or advisory locks in a test session.
   - Test-only triggers live in a test-only schema installed only in local test databases.
   - No pause hooks in production functions. This settles Q-r4-2.

## Changes since the fifth Codex review (revision 6; only the five listed items)
1. **The claim GUC is a hint, not authorization.**
   - Any SQL caller can run `SET LOCAL` / `set_config`, including direct service-role SQL.
   - The guard allows the `purge_claimed_at` transition only with an exact link to a private 'purge' retirement record for that image (revision 7 replaced the `xmin` proof with `purge_retirement_id`, see below). The finalizer verifies that record too.
   - Tests cover forged flags, including through a test-only RPC that sets the GUC.
2. **Variant set extended:** V(n) now also includes `thumb_cards_<n>` and `thumb_preview_<n>`, for both the root and the stored filename. The desktop only produces thumb/small/medium (sporely-py cloud_sync.py:9050), so this is a cheap safeguard; deleting a missing key is harmless.
3. **Release and claim identities:**
   - The desktop generates a release UUID, persists it in the SQLite marker before the RPC, and passes it. The registry stores it under a UNIQUE constraint.
   - Replay resolves by UUID first and returns the stored `delete_keys`. It never retargets newly observed keys.
   - An unknown UUID on changed paths (for example another device's promotion, cloud_sync.py:8147/8191) gives `row_changed`. The desktop abandons that attempt, clears the marker and re-evaluates from scratch with a NEW UUID.
   - Purge claims work the same way with a claim UUID.
4. **Disabling the purge drains running executions:**
   - Step 0 is enforced in the backend: the disable check runs inside `purgeSingleTombstoneRow`, before any R2 call. The batch loop (adminActions.ts:193-195, then `deleteObjects` at :1160) otherwise never rechecks a flag.
   - Before 0a there must be evidence that no old invocation is still running: the admin action log shows no unfinished purge run, and the edge-function maximum runtime has elapsed since the flag was set.
   - A UI toggle alone is not enough.
5. **Cross-row attachment race tests and an isolation requirement:**
   - Every guarded table is tested: release or claim vs. an INSERT/UPDATE on a DIFFERENT row attaching the same key, in both orders. The tests assert the actual lock wait (the wait-observation pattern in shared_reference_consent_concurrency_test.sh ~L155) and the final reference and registry state. They include a foreign-owned measurement attaching through the documented ownership gap.
   - The new functions and the guard require READ COMMITTED, and reject any other level with an explicit error, because the post-lock fresh read relies on it.

## Changes since the sixth Codex review (revision 7; Codex verdict on revision 6: ACCEPT WITH CHANGES)
1. **Claim proof replaced.** The `xmin = txid_current()` same-transaction check is removed. It was unsound: `xmin` is 32-bit while `txid_current()` carries the epoch, and inserts inside savepoints or PL/pgSQL EXCEPTION blocks get a subtransaction xid. Instead, a server-owned, immutable `observation_images.purge_retirement_id` links the row to its 'purge' retirement (matching image, owner and reason). The claim function inserts the retirement and sets `purge_claimed_at` and `purge_retirement_id` in one SECURITY DEFINER body. The finalizer requires that link. New tests: a claim whose retirement insert runs inside an EXCEPTION block or savepoint still succeeds; a forged `purge_retirement_id` (wrong image, wrong owner, a 'release' record) is refused.
2. **Trigger firing coverage.** The guard is an unconditional `BEFORE INSERT OR UPDATE FOR EACH ROW` trigger, never `UPDATE OF <columns>`, and its `observation_images` coverage lists `purge_claimed_at` and `purge_retirement_id`. New tests: a claim-only PATCH that sets or clears `purge_claimed_at` (or `purge_retirement_id`) is refused for authenticated and service_role callers, and a following restore of a NULL-path microscope row is refused.

## Invariants
- Fresh worktree off sporely-py `main` (19af384), for example `git -C sporely-py worktree add ../sporely-worktrees/cloud-copy-spore-anchor -b fix/cloud-copy-delete-keeps-spore-anchor main`. The uncommitted taxon edits stay untouched. Use the absolute `.venv` python/pytest.
- Read first: `.claude/rules/cloud-sync.md`; contract L111-115, L720-770, L850-1000; architecture L150-160 and L305-311. In sporely-web, its AGENTS.md/CLAUDE.md.
- Never resurrect a soft-deleted row.
- Never upload bytes for an excluded image.
- No no-op writes.
- Pull-only mode makes zero cloud writes.
- `metadata_purpose` is intent, never authorization.
- `queue_image_tombstones_for_local_images` keeps `local_image_id` NULL.
- A retired key root is never reusable, and its registry row is never deleted.

## Architecture choice: A (one release transaction), unchanged from revision 3

| Criterion | A: one RPC transaction (chosen) | B: client steps |
|---|---|---|
| Intermediate cloud states | none visible | metadata-only row with dangling measurement/cover keys |
| Retry/marker | one idempotent step, resolvable by re-read | four steps, each with its own recovery |
| Ownership | explicit checks inside SECURITY DEFINER (`search_path=''`) | RLS per PATCH, scoped by the client |
| Optional columns | none (baseline :1097-1098, :1408-1409) | per-column probes |
| Locks | §L order, one observation, `lock_timeout` | no cross-step serialisation |
| Failure | all or nothing; 40P01/55P03 → caller retry (idempotent) | partial success at every boundary |

Client lifecycle: marker with `rpc_attempted` → RPC (or re-read) → R2 delete → local state.

## §L Canonical lock order (single definition; every new code path follows it)
1. **Observation row**: `SELECT … FROM observations WHERE id = $obs FOR NO KEY UPDATE` (the new paths change no key columns; NO KEY UPDATE conflicts with every UPDATE and with other NO KEY UPDATE locks, but not with FK KEY SHARE checks).
2. **Per-user cascade lock**: `pg_advisory_xact_lock(hashtextextended(user_id::text, 42))`. This is the lock the existing visibility cascade `_media_bump_child_images_on_obs` takes (media_authorization.sql:558-562).
   - The cascade runs as an AFTER trigger on observations, so its order is observation row → user lock 42 → image rows.
   - New paths take lock 42 AFTER the observation row, which matches the cascade.
   - Taking it before the observation row would create a cycle with the cascade, so that is forbidden.
3. **Image rows**, sorted by id: `SELECT … FROM observation_images WHERE id = ANY($ids) ORDER BY id FOR NO KEY UPDATE`.
4. **Measurement rows of those images**, sorted by id, `FOR NO KEY UPDATE` (release and claim: both clear the owner's measurement keys).
5. **Media-key advisory locks**: `private.lock_media_key_roots(roots)`. DISTINCT roots, ordered by `(hashtextextended(root, 7311), root)`, each with `pg_advisory_xact_lock(hashtextextended(root, 7311))`. Equal hashes simply re-acquire the same lock.

Guard trigger on single-row writes (`private.media_key_retirement_guard`, BEFORE INSERT/UPDATE):
- For an UPDATE, PostgreSQL has already locked the target tuple before BEFORE ROW triggers run (`ExecBRUpdateTriggers` / `GetTupleForTrigger`).
- For an INSERT, the new tuple is not yet visible to anyone.
- The trigger then takes only key locks, sorted (step 5). A single-row writer's sequence is therefore {its own row} → keys. That is a suffix-consistent subset of §L: an image write is step 3 → 5, a measurement write 4 → 5, a cover write 1 → 5.
- Remaining cycle: a writer that already holds a key lock and then, through a pre-existing trigger, locks a row earlier in §L.

Known pre-existing inversions (not changed by this plan):
- The child-touch trigger (20260719120000_touch_observation_updated_at_from_children.sql:20-29) updates the parent observation AFTER an image or measurement write. A plain image PATCH therefore goes image → (keys) → observation, while the release RPC goes observation → image → keys. That can deadlock: 40P01.
- The visibility cascade goes observation → user lock 42 → images. The release follows the same prefix.
- These inversions remain, so:
  - **Retry.** Every RPC caller retries on SQLSTATE 40P01 (deadlock_detected), 40001 (serialization_failure) and 55P03 (lock_not_available): at most 3 attempts, 100-400 ms random jitter. Callers are the desktop lifecycle and the admin claim and sweep.
  - Release and claim are idempotent (the replay branch), so a retry after an abort is always safe.
  - Ordinary desktop and web PATCHes get no new retry. They already treat a failed write as retryable on the next sync.
- **`lock_timeout`**: the release, claim and sweep functions declare `SET lock_timeout = '5s'` (and `statement_timeout = '15s'`), so a stuck lock fails fast with 55P03 and the caller retries.

## §K Key root and family rule (one definition)
- Normalise: trim whitespace, strip leading and trailing `/`.
- **Originals**: if any path segment equals `originals` (desktop `…/originals/<id>/<name>`, cloud_sync.py:7892-7900), root = family = {the key}. The filename is untouched.
- **Others**:
  - Split into `dir/file`.
  - `base` = the fixed point of "strip ONE leading prefix from `{thumb_, small_, medium_, cards_, preview_}`". Repeat until the name no longer starts with any of them. Examples:
    - `small_thumb_f` → `thumb_f` → `f`
    - `thumb_small_thumb_f` → `f`
    - `thumb_thumb_f` → `f`
  - Applying the rule to `base` again changes nothing, so root(root(k)) = root(k) by construction.
  - `root = dir || '/' || base`.
  - Variant set V(n) for a filename n = {`thumb_<n>`, `thumb_small_<n>`, `thumb_medium_<n>`, `thumb_cards_<n>`, `thumb_preview_<n>`, `small_<n>`, `medium_<n>`, `cards_<n>`, `preview_<n>`}. The desktop only produces thumb/small/medium (cloud_sync.py:9050); the cards/preview forms are a cheap safeguard, since deleting a missing key is harmless.
  - Family = {the stored key} ∪ {root} ∪ V(base) ∪ V(stored filename) ∪ {Worker `deriveThumbKey(stored key)`}, each under `dir`. Expanding from BOTH the root and the preserved stored filename covers variants that clients derived from a prefixed canonical name.
  - This covers the desktop's `media_variant_key` (r2_storage.py:263: `thumb_<f>`, `thumb_<v>_<f>`) and the Worker's `deriveThumbKey` (index.js:1911: strip one `thumb_|small_|medium_|cards_|preview_`, then add `thumb_`).
  - A canonical filename that itself begins with one of those prefixes shares a root with its stripped form. That is conservative: over-locking, or a `media_key_shared` refusal, never an unprotected key.
- `private.media_key_root(text)` and `private.media_key_family(text)` are IMMUTABLE, so they can back expression indexes.
- **Cross-language fixture test** (0a, run in CI). One JSON fixture list covering:
  - canonical keys and each variant form;
  - originals;
  - names starting with `small_`;
  - interleaved prefixes (`small_thumb_f`, `thumb_small_thumb_f`);
  - the Worker-derived `thumb_thumb_f`;
  - desktop `thumb_<variant>_<file>` for every variant.

  Requirements:
  - root and family must be identical across the JS, Python and SQL implementations;
  - root is a fixed point in all three.
  - Python `media_variant_key` and JS `deriveThumbKey`: every variant they produce satisfies `root(variant) = root(key)` and is in `family(key)` under SQL.
  - SQL root is idempotent.
  - The JS, Python and SQL results must be identical. The test reads the fixture from one file.

## Attachment-path inventory (every writer passes the guard)
Unchanged from revision 3:
- desktop: `set_image_storage_path`/reserve/release cloud_sync.py:8100-8191, `push_image_metadata`, `push_measurement` :8939-9013, cover :6709/:6727, mosaic and calibration
- web: sync-queue.js:1575, find_detail.js:5402 and :2432, images.js:1678/1703
- Worker (service role): canonical_bucket PATCH index.js:1916-1944
- admin-ops: purge metadata (adminActions.ts:1244)
- no SQL function assigns key columns.

Added: **the restore transition** (`deleted_at` non-NULL → NULL; owner policy 20260717120000) is an attachment of the row's existing keys. The guard checks `deleted_at` changes too, and refuses a restore when any of the row's key roots is retired or `purge_claimed_at` is set.

Choke point: an unconditional `BEFORE INSERT OR UPDATE ... FOR EACH ROW` trigger (never `UPDATE OF <columns>`, so a write touching only an unlisted column cannot bypass it) on `observation_images` (storage_path, original_storage_path, deleted_at, purge_claimed_at, purge_retirement_id), `spore_measurements` (image_key, thumb_key), `observations` (image_key, thumb_key), `spore_measurement_mosaics` (storage_key) and `calibrations` (image_storage_path). There is no role exemption. Never run `session_replication_role=replica` on these tables.

## Stage 0a (sporely-web database). Server change; deploying it needs explicit user approval
1. `private.media_key_root`, `private.media_key_family` (§K), `private.lock_media_key_roots` (§L.5).
2. Registry, two tables:
   - Retirement records: `private.media_key_retirements(id bigserial PRIMARY KEY, user_id uuid, image_id bigint, reason text CHECK IN ('release','purge'), operation_id uuid NOT NULL UNIQUE, delete_keys text[] NOT NULL, retired_at timestamptz DEFAULT now(), last_swept_at timestamptz)`.
     - `delete_keys` is the exact family computed once, at retirement time, from the stored keys.
     - It is immutable: no function updates it, and a trigger raises on any UPDATE of it.
   - Indexed roots: `private.retired_media_key_roots(user_id uuid, key_root text, retirement_id bigint REFERENCES private.media_key_retirements, PRIMARY KEY(user_id, key_root))`.
   - RLS enabled on both.
   - `REVOKE ALL ON private.media_key_retirements, private.retired_media_key_roots FROM PUBLIC, anon, authenticated, service_role`. This includes DELETE, TRUNCATE, INSERT, UPDATE, REFERENCES and TRIGGER, and overrides the baseline default grants (20260521120000:2511-2514; those apply to `public`, and the explicit REVOKE protects against any default privileges on `private`).
   - Then `GRANT SELECT … TO service_role`.
   - Writes happen only inside the SECURITY DEFINER functions below, owned by the migration owner.
3. Guard `private.media_key_retirement_guard()` on the five tables:
   - SECURITY DEFINER, `SET search_path = ''`, all names schema-qualified (`pg_catalog.`, `private.`, `public.`), in the style of `_media_guard_key_ownership_image` (media_authorization.sql:456). Owned by the migration owner, with EXECUTE revoked per item 7.
   - For each NEW non-NULL key that differs from OLD:
     - compute the root;
     - `private.lock_media_key_roots`;
     - then a FRESH read: a separate statement after the locks, READ COMMITTED, seeing committed retirements.
   - The read is `private.retired_media_key_roots` for that root, global across all users and rows, not limited to the caller's rows.
   - On `observation_images`:
     - `purge_claimed_at` is server-owned and immutable: any UPDATE that changes it from non-NULL is refused, and client INSERT/UPDATE may never set it. The claim core function may set a transaction-local GUC (`sporely.purge_claim`), but only as a hint for diagnostics; it is never authorization, because any SQL caller can set it.
     - The guard permits NULL → non-NULL `purge_claimed_at` only through an exact, immutable link: a new server-owned column `observation_images.purge_retirement_id` must reference a `private.media_key_retirements` row with `reason = 'purge'`, `image_id = NEW.id` and `user_id = NEW.user_id`. `purge_claimed_at` and `purge_retirement_id` are set together, once, by the SECURITY DEFINER claim function, which inserts the retirement and sets both columns in the same function body. No transaction-identity proof is used (no `xmin`/`txid_current()` comparison: `xmin` is a 32-bit xid that differs from the epoch-extended `txid_current()` and from the top-level xid inside savepoints and PL/pgSQL EXCEPTION blocks). Freshness is not needed, because a retirement is permanent. `purge_retirement_id` is immutable once set, like `purge_claimed_at`.
     - The claim function inserts that record first and only then updates the row.
     - Without the record the transition is refused, whatever the GUC says.
     - `deleted_at` non-NULL → NULL is refused while `purge_claimed_at` is set, regardless of paths (the restore policy allows NULL-path microscope rows, 20260717120000:30-33), and also when any of the row's key roots is retired.
   - A rejection raises P0001 with HINT `sporely_media_key_released` / `sporely_purge_claimed`.
   - Isolation requirement:
     - The guard and all new functions first check `current_setting('transaction_isolation') = 'read committed'`.
     - Otherwise they raise P0001, HINT `sporely_requires_read_committed`, because the fresh post-lock read is only correct under READ COMMITTED.
     - PostgREST and the Worker/admin REST paths use READ COMMITTED by default.
4. Release `private.release_observation_image_bytes_core(p_release_id uuid, p_image_id, p_expected_storage_path, p_expected_original, p_metadata_purpose)`:
   - Takes all §L locks up front: the observation (via the image's `observation_id`, read without a lock, then re-verified after locking), user lock 42, the image, the image's owner measurements, and the family key locks. Only then does it write.
   - Checks:
     - `auth.uid()` = image owner = observation owner.
     - Refusals:
       - `deleted`: `deleted_at` is set.
       - `not_microscope`.
       - `row_changed`: the paths differ from the expected values and this is not a replay.
       - `purpose_invalid`.
       - `media_key_shared`: ANY other reference to a family root on any of the five tables. The only exemption is the rows this transaction clears: measurements with `image_id = p_image_id AND user_id = owner`, and the owning observation's cover. Foreign-owned measurements on this image count as references. The older RLS gap that lets them exist (20260925120000:110-116; proposal `docs/proposals/spore-measurement-image-ownership-rls.md`) is a separate security issue, out of scope here.
   - Replay resolves by identity first:
     - If a record with `operation_id = p_release_id` exists (same user, image and reason), return its stored `delete_keys` with `replayed=true` and no writes, whatever the row looks like now.
     - A replay never retargets newly observed keys.
     - If the UUID is unknown and the row's paths differ from the expected values (for example another device's promotion, cloud_sync.py:8147/8191), refuse with `row_changed`.
   - Apply:
     - compute the family once from the stored keys;
     - insert the retirement record (exact `delete_keys`) and its roots;
     - NULL the paths and upload-meta columns; set the purpose;
     - clear the owner measurement keys and the owning cover keys that point into the family.
   - Return `{image_id, delete_keys[] (from the record), purpose, replayed}`.
5. Purge claim `private.claim_tombstoned_image_purge_core(p_claim_id uuid, p_image_id)` (design change 2):
   - Same §L order.
   - Requires `deleted_at` set, `purged_at` NULL, and the restore window passed (the same cutoff as admin-ops `getPurgeCutoffAt`).
   - `media_key_shared` if any other row (live or deleted) references a family root.
   - Inserts a 'purge' retirement record (exact `delete_keys`) and its roots. Sets `purge_claimed_at` and `purge_retirement_id` (new server-owned, immutable columns, item 3) on the row, in the same function body.
   - Replay resolves by `p_claim_id` first and returns the stored `delete_keys`. An unknown claim id on a row that is already claimed gives `already_claimed` with no new record. admin-ops then reads the existing record through the sweep path; it never computes new keys.
   - `finalize_observation_image_purge` (20260809130000:45ff) is replaced. It refuses unless `purge_claimed_at IS NOT NULL AND deleted_at IS NOT NULL` AND `purge_retirement_id` references a 'purge' retirement record with this image and owner. Then it marks the row purged as today. The tombstone keeps its paths, as today.
   - **Irreversible**: afterwards the guard refuses restoring the row and attaching any of its keys.
6. Sweep:
   - `private.claim_retired_key_sweep_core(p_limit)` returns batches of retirement records (all reasons) with their stored `delete_keys`, ordered by `last_swept_at NULLS FIRST`. It never recomputes a family.
     - **Status 2026-12-09: queue order fix, migration `20261209120000_retired_key_sweep_unswept_first.sql`. Merged in PR #90 (`4431cff`) and applied to production. Checked read-only on 2026-12-11: `supabase migration list` shows the version on both sides, and the live `private.claim_retired_key_sweep_core` orders by `last_swept_at NULLS FIRST`. No deploy record (deploy-tree run, post-verify) was written here.** The deployed `20261126120000` ordered by `last_attempted_at NULLS FIRST, id` only, and returned its rows in id order. Every claim stamps `last_attempted_at`, so after one run swept and unswept records competed equally. A claim with a limit at least the queue size handed out every record in id order; admin-ops re-deleted the swept low ids and its 90 s budget ran out at the same place each run. Production 2026-12-09: two limit-50 runs (`admin_action_log` 10 and 11) swept 35 and 37 records from retirement 1 up; 38-46 (including the fresh `release` records 43-46 of the desktop Stage 1 canary) were never reached. Stopgap until deployed: run with limit 20 (the default), repeatedly.
     - Fixed order, as specified above: `last_swept_at NULLS FIRST` (unswept first, then already-swept records oldest sweep first), ties by `last_attempted_at NULLS FIRST, id` as before (unswept records that keep failing still rotate within their group). Ordering the swept group by oldest sweep (Codex challenge finding) makes a full repeat sweep progress too: by `last_attempted_at` alone, a deadline-cut repeat run would hand out the same records first every time, since every claim restamps all it hands out. The rows come back in that queue order, so admin-ops (stable sort: interrupted purges first, then the database's order) does the unswept records first even when the time budget cuts the batch. Locks, reference re-check, rotation, grants, SECURITY DEFINER and search_path unchanged. Test: `supabase/tests/media_key_retirement_sweep_order_test.sql`.
     - Repeat sweeps of swept records stay (next bullet): they come after every unswept record, so a routine run reaches new records first, and a full sweep still re-deletes every record once the unswept ones are taken. admin-ops is unchanged apart from comments. Note: admin-ops records a `guard_failed` record too (to rotate it), so `last_swept_at` means "handled", not "bytes deleted"; such a record now waits in the swept group and is re-checked on every run whose batch reaches past the unswept records.
     - Accepted limits (Codex challenge 2026-12-09, open follow-ups): (a) strict priority: if at least `limit` unswept records fail on every run (R2 or finalize errors), swept records, including a once-`guard_failed` purge whose blocker is gone, are not reached until those failures are fixed; (b) admin-ops still puts interrupted purges first, so one purge that eats the whole 90 s budget and fails blocks the rest of the run (pre-existing caller behaviour); (c) two overlapping sweep runs can claim the same unswept records; the deletion ledger and finalizer keep that idempotent, but run one sweep at a time.
   - `private.record_retired_key_sweep_core(p_retirement_ids)` sets `last_swept_at`.
   - Repeatable at any time: there is no one-shot flag, and admins run a full sweep after any period in which released-key rejection might have been off (a Worker rollback, see the rollback table).
   - Before deleting, the sweep re-checks references with the same lock order.
     - The only exemption is, for a 'purge' record, the matching tombstone row itself (`id = image_id`, `purge_claimed_at IS NOT NULL`, `deleted_at IS NOT NULL`), which keeps its paths permanently.
     - Every other reference (live or deleted, any table) is reported as a guard failure and skipped.
   - The same exemption lets the sweep recover an interrupted purge: the claim committed but R2 deletion or finalisation failed.
7. Function privileges.
   - Baseline default privileges grant EXECUTE on new public functions to anon, authenticated and service_role (20260521120000:2501-2504).
   - Every new function, the `private` helpers, core functions and guard as well as the `public` wrappers, is followed by `REVOKE EXECUTE ON FUNCTION … FROM PUBLIC, anon, authenticated, service_role`, then a GRANT to exactly the intended role. Helpers, core functions and the guard get no grants; they run only as owner, inside SECURITY DEFINER callers or triggers.
   - Public wrappers are `SECURITY DEFINER`, `search_path=''`, and delegate to the core function:
   - `public.release_observation_image_bytes(p_release_id, ...)`: GRANT EXECUTE to authenticated (the owner check is in core).
   - `public.media_key_is_retired(p_user uuid, p_key text)`: Worker, service_role only.
   - `public.claim_tombstoned_image_purge(p_claim_id, p_image_id)`: admin-ops (one claim UUID per row attempt, kept in the action log), service_role only.
   - `public.claim_retired_key_sweep(p_limit)` and `public.record_retired_key_sweep(p_roots)`: admin-ops, service_role only.
8. Admin-ops changes (supabase/functions/admin-ops/adminActions.ts):
   - `purgeSingleTombstoneRow` (:1135) calls `claim_tombstoned_image_purge` (with the retry policy) and uses the RETURNED `delete_keys` for `r2Client.deleteObjects` (:1159). It no longer uses the client-side `buildTombstoneDeleteTargets`. Then `finalize_observation_image_purge` as today.
   - A claim refusal sets `purge_error` (`media_key_shared` / `not_eligible`) with no R2 call.
   - New action `sweep_retired_media_keys`: claim, delete, record, in batches, with the retry policy.
9. Indexes: expression btree indexes on `private.media_key_root(storage_path)`, `(original_storage_path)` for `observation_images`; `(image_key)`, `(thumb_key)` for `spore_measurements` and `observations`; `(storage_key)` for `spore_measurement_mosaics`; and `(image_storage_path)` for `calibrations`, each partial `WHERE col IS NOT NULL`. Reference checks query through the same expression, and the tests assert the plans with EXPLAIN.
10. Brake (20261015090000:27-40): accept identity '2' or '3'.
11. Acceptance evidence for 0a (a local `supabase db reset --local`):
    - SQL tests:
      - every refusal and the replay;
      - owner, foreign user and anon checks;
      - measurement and cover clearing limited to owner rows;
      - a foreign-owned measurement leads to `media_key_shared`;
      - every family form rejected on INSERT, UPDATE and restore, in all five tables, for authenticated AND service_role;
      - the promotion rollback is unaffected;
      - the brake accepts 2 and 3;
      - service_role cannot INSERT, UPDATE, DELETE or TRUNCATE the registry;
      - anon and authenticated cannot SELECT it;
      - an ACL test: for every new function, `proacl` from `pg_proc` equals exactly the intended set from item 7 (no implicit PUBLIC, anon or authenticated);
      - `purge_claimed_at` cannot be set or cleared by authenticated or service_role writes;
      - restore is refused while it is set, including for a NULL-path microscope row;
      - finalize is refused without the claim or after an un-tombstone attempt;
      - replay and sweep return exactly the stored `delete_keys`;
      - the sweep exempts only the matching claimed tombstone;
      - interrupted purge (claim committed, no finalize): sweep plus re-run finalize recover.
    - Real REST calls (curl against the local API with anon, authenticated and service keys): release, `media_key_is_retired`, claim and sweep are allowed or refused as granted.
    - `media_key_retirement_concurrency_test.sh`, extending the two-session pattern of `shared_reference_consent_concurrency_test.sh`.
      - Barriers live only in the harness. Production functions contain no pause hooks.
        - The inversion is created with explicit locks held open by a test session: `BEGIN; SELECT … FOR UPDATE` on the observation or image, or `pg_advisory_xact_lock` on a key root or on user lock 42. A third session releases them on cue.
        - A pause inside an ordinary write path (a plain PATCH, the child-touch trigger) uses a test-only trigger in a test-only schema (`test_barriers`), installed by the harness only into the local test database and dropped afterwards. It waits on a harness-held advisory lock before or after the parent/child update.
        - The migration never creates the schema. A probe asserts it is absent outside tests.
      - Cases, each run in both orders:
        1. release vs. PATCH of the same image's storage_path;
        2. release vs. the visibility cascade on the same observation;
        3. multi-row writes in opposite order (image → observation touch vs. release);
        4. release with a foreign-owned measurement referencing the key;
        5. purge claim vs. owner restore vs. a second claim;
        6. two pre-seeded rows sharing a key: both releases refused (`media_key_shared`), no registry row;
        7. lost-response retry: replay by the same UUID returns the stored keys, no writes, `updated_at` unchanged. A different UUID after a promotion gives `row_changed`;
        8. cross-row attachment, for EACH guarded table (`observation_images` storage_path, original_storage_path and restore; `spore_measurements` image_key, thumb_key; `observations` cover; `spore_measurement_mosaics.storage_key`; `calibrations.image_storage_path`): release or claim vs. an INSERT/UPDATE on a DIFFERENT row attaching a key from the same family, in both orders.
           - Assert the actual wait: the second session is observed blocked in `pg_stat_activity` (`wait_event_type='Lock'`, `wait_event='advisory'`) before the first commits, using the wait-observation pattern in shared_reference_consent_concurrency_test.sh ~L155.
           - Assert the final state: either the attach is refused (`sporely_media_key_released`) with registry rows present, or the release/claim is refused (`media_key_shared`) with no registry rows and the attach committed;
        9. a foreign-owned measurement attaching the key through the documented ownership gap (20260925120000:110-116), in both orders: the same two outcomes;
        10. forged claim: `set_config('sporely.purge_claim', …)` through a test-only RPC (in the test-only schema), then an UPDATE of `purge_claimed_at` and a finalize call. Both are refused without a valid `purge_retirement_id` link. Also: a forged link (wrong image, wrong owner, a 'release' record) is refused; a claim whose retirement insert runs inside a savepoint or EXCEPTION block succeeds; claim-only PATCHes that set or clear `purge_claimed_at`/`purge_retirement_id` are refused for authenticated and service_role, and a following NULL-path restore is refused;
        11. a non-READ-COMMITTED session (REPEATABLE READ / SERIALIZABLE) calling release, claim or a guarded write gets `sporely_requires_read_committed`.
      - Each case passes on either correct serialisation (the waiter sees the committed result) or a 40P01/55P03 that the harness's retry loop (3 attempts, jitter) resolves to the same final state. Any other error fails the case.
    - Cross-language §K fixture test.

## Stage 0b (sporely-web Worker). Deploying it needs explicit user approval
- `media_key_is_retired` is checked:
  - (1) after JWT verification and before any R2 write, in every upload mode: image-id, legacy no-image-id (index.js:534-548), the original and thumb variants, and mosaic;
  - (2) again after quota accounting (index.js:676) and before the final commit/promotion (:704-707).
- A refusal at (2) reuses the existing compensation: `rollbackWrittenBytesOnly` plus `applyStorageDelta(-delta, -imageDelta)`, as at :689-692. Then HTTP 409 with `X-Sporely-Error-Code: media_key_released`.
- RPC unavailable means fail closed (5xx, compensation runs).
- No lease (user-accepted): a write that commits before retirement leaves an orphan, which the sweep removes.
- `obsolete-desktop-guard.js` (SYNC_KEY_PROTOCOL at :27) accepts '2' and '3'.
- Acceptance evidence for 0b:
  - Worker unit tests: each mode is refused for a retired key; retirement between authorization and commit triggers the compensation with quota restored (assert the `applyStorageDelta` calls net to zero); identity 2 and 3 are accepted; RPC failure fails closed.
  - Real REST check of the Worker's RPC call against local Supabase, using the service key.

## Stage 0c (later; separate approval): identity-3 enforcement
Order:
1. Deploy 0a and 0b.
2. Ship Stage 1 (sends 3).
3. After the adoption decision: refuse identity-2 desktop writes that set non-NULL key columns, and calls to the release RPC (P0001, HINT `sporely_upgrade_required`), plus the Worker 426.

Old identity-2 clients already show the persistent upgrade banner: errors.py:196 → `CloudUploadRefusedError`, `UPGRADE_REQUIRED_MESSAGE` persisted through `cloud_upload_blocked_reason` (sync_client_identity.py:36-43), and the Worker 426 latch (r2_storage.py:688/911).

## Deployment and rollback order

| Step | Deploy | Allowed rollback | What a rollback leaves behind / never |
|---|---|---|---|
| 1 | 0a migration | Before the first retirement only: drop the wrappers, guard and functions. | After any release or purge claim: **never** drop the registry, the guard or `media_key_root`. Forward fixes only. |
| 2 | 0b Worker | Only to a build that accepts identity 2 and 3 AND keeps retired-key rejection. | **Never** go back to the identity-2-only build (obsolete-desktop-guard.js:27) after Stage 1 has shipped: it would brake current desktops. If rejection was ever off, run a full sweep afterwards. |
| 3 | sporely-py Stage 1 | A client that stops calling the release RPC. | Converted rows stay metadata-only. Client markers finish R2 deletion. |
| 0 | Disable the existing purge BEFORE 0a. **Backend-enforced:** a server-side flag (admin-ops env or a settings row) is read inside `purgeSingleTombstoneRow` before any R2 call, not only at batch start, because the loop at adminActions.ts:193-195 iterates preselected rows. Deploy that check, set the flag, then collect drain evidence: the admin action log shows no unfinished `purge_expired_tombstoned_images` run, and the edge-function maximum runtime has elapsed since the flag was set. A UI toggle alone is not enough. | Re-enable only after step 4 is deployed and verified. | The current purge deletes preselected targets directly (adminActions.ts:1160) without revalidation. That race exists in production today, independent of this plan. |
| 4 | Claim-aware admin-ops claim/sweep, then re-enable purge after verification | **Disable purge.** Never roll back to the previous admin-ops. | With purge disabled, tombstoned bytes simply stay. Claimed rows stay claimed (irreversible). |
| 5 | 0c enforcement | Drop the enforcement trigger and the Worker check. | Identity-2 writes resume, still constrained by the guard. |

Irreversible by design:
- a release (row → metadata-only, keys retired);
- a purge claim (row can never be restored, keys retired);
- registry rows.

Stage 1 must not be deployed before 0a and 0b are verified in production (Q-new-1).

## Stage 1 (sporely-py): prevention. Human-gated canary; stays UNCOMMITTED until the user approves
Unchanged from revision 3 except where noted:
- S1.0 capability gate. Conversion requires the release RPC and `metadata_purpose`. Q2 fallback otherwise. Probe error fails closed. Send identity 3.
- S1.1 tombstone flush resolves, validates and defers. It persists the marker on any anchor need, local or cloud-only.
- S1.2 lifecycle, dispatched before the anchor gates (anchors.py:786 top, before :821 and :350-373):
  1. `rpc_attempted` → RPC.
     - **New:** 40P01/40001/55P03 (PostgREST error `code`) are retried in place: 3 attempts, 100-400 ms jitter. After that, the observation stays dirty for the next Sync now.
     - Before the first call, generate `release_id` (UUID v4) and persist it in the marker together with `rpc_attempted=true`.
     - Lost response → call again with the SAME `release_id`. The server returns the stored `delete_keys`.
     - `row_changed` with the persisted id → abandon the attempt: clear the marker and re-evaluate the image from scratch in the next lifecycle entry, with a NEW `release_id`. The desktop never re-sends the old id against new keys.
     - `media_key_shared` → Q2 fallback.
     - `deleted` → drop the marker.
  2. R2 delete of `delete_keys` (404 = success; per-key progress).
  3. Local finalization (metadata-only state, key cache seeded with '', tombstone cleared, marker deleted last). A recheck after `rpc_attempted` changes only intent.
  - The desktop never computes delete keys itself. It uses the RPC's family, so §K stays single-sourced.
- S1.3 promotion nonce for both the reduced-image and original keys, persisted and reused.
- S1.4 retry scheduling on Sync now only: an ungated preflight re-dirty while the marker or protected tombstone exists, the fast-path veto routing to a prepare-free image push, and the dirty→synced block. Refresh ignores D. Markers survive restarts in SQLite.
- S1.5 cross-device adoption in the pull, in `_adopt_remote_image_edits_before_baseline`, and before push-side promotion. It seeds the key cache with ''.
- S1.6 docs.
- Tests: as in revision 3, plus:
  - a fake client raising 40P01 twice then succeeding gives one effect;
  - three failures give a dirty observation and no partial local state;
  - `delete_keys` taken from the RPC response, not computed locally;
  - restore of a claimed or retired row is refused (fake client mirrors the guard).

## Stage 2 (sporely-py): UI wording
Unchanged:
- Variant prompts in both `_on_gallery_delete_cloud_copies_requested` handlers. The removal happens on "Sync now". The text never says the data "has synced".
- DELETE_PENDING tooltip variant. No new badge.
- Localization rule applies. Commit after the user approves the wording.

## Stage 3 (sporely-py): explicit historical repair CLI
Unchanged scope:
- `--dry-run` / `--apply`, local DB only.
- Crash-safe order: marker → exclusion and ledger → restore source → guarded `clear_image_cloud_sync_state` → clear marker.
- Old measurements stay hidden. Old R2 files go to the admin purge, which now claims and retires the family before deleting.
- Note: once an old deleted row's keys are claimed by the purge, that row can never be restored. Stage 3 never restores rows anyway; it creates new ones.

## Review and landing (AGENTS.md L19-21; no Agent Sparring)
- 0a, 0b and the admin-ops change: commit after local verification. Each production deploy needs its own explicit approval, with its evidence: 0a SQL, REST and concurrency output; 0b Worker tests; afterwards, read-only production probes of functions, triggers, grants and indexes.
- Security review covers the SECURITY DEFINER functions, grants, guard, Worker and admin-ops.
- Stage 1: uncommitted until the user's canary passes after 0a and 0b are live. The canary list is as in revision 3, plus: restoring the converted image through the web is refused.
- After that: commit, push, sporely-reviewer plus sporely-security-reviewer.
- Stage 2 commits after the wording is approved. Stage 3 is committable on tests; `--apply` is the user's action.
- 0c is a later, separate approval.

## Risks
- Pre-existing lock inversions (the child-touch trigger) can still produce 40P01. Mitigated by retry plus idempotency, not eliminated.
- The conservative §K grouping can over-refuse unusual canonical names (`media_key_shared`). Those images keep their bytes.
- Expression indexes add write cost to five tables. Measure on the local DB, and check against `admin_database_health`.
- Foreign-owned measurements (the older RLS gap) can block releases until that separate fix lands.

## Recorded decisions
- Q1: explicit CLI repair.
- Q2: no capability → keep the bytes. Probe error → fail closed.
- Q3: orphaned measurements stay hidden.
- Q4: the admin purge handles old R2 files, with the claim.
- Q-new-1: Stage 0 is mandatory and must be verified first.
- Q-new-2: Sync now only.
- Q-new-3: identity 3 with ordered enforcement.
- Design change 1: canonical lock order plus bounded retries.
- Design change 2: an irreversible purge claim before any R2 delete.
- Stages 1 and 3 stay separate.

## Open questions
- Q-r3-1: the grace window and trigger for the sweep. Still open; it is now repeatable, so it could be a scheduled job plus a manual "full sweep".
- Q-r3-2: whether to surface `media_key_shared` in admin sync health.
- Q-r3-3: the adoption threshold for 0c.
- Q-r4-1: should the restore window cutoff used by the purge claim live in SQL (one source) instead of the admin-ops environment (`getPurgeCutoffAt`)? Recommended: pass it as a parameter, validated against a minimum in SQL.
- Q-r4-2: RESOLVED (revision 5). No hooks in production functions. Harness-held locks plus a test-only trigger schema in local test databases.

## Current stage / handoff (2026-10-20, Step 0 + Stage 0a implemented; not deployed)

Branch `feature/media-key-retirement` (base `origin/main` 292beb3). Nothing was applied
to production; no deploy, push to the database or function deploy happened.

Done:
- Step 0: `ADMIN_TOMBSTONE_PURGE_ENABLED` (fail closed: purge runs only when it is exactly
  `true`), checked at action start before the R2 preflight and per row in
  `purgeSingleTombstoneRow` before any R2 call or row write. Edge-function env is fixed per
  invocation, so the per-row check stops a run only through a fresh deploy/secret change;
  drain evidence (action log, max runtime) is still required before 0a.
- Stage 0a migration `supabase/migrations/20261126120000_media_key_retirement.sql`.
- Stage 0a item 8 (claim-aware admin-ops purge and `sweep_retired_media_keys`), behind the
  same flag. Deploy it only at rollout step 4.
- Tests: `supabase/tests/media_key_retirement_test.sql`,
  `media_key_family_fixture_test.sh` + `fixtures/media_key_family_fixture.json`,
  `js/media-key-fixture.test.js` (today's Worker `deriveThumbKey` against the fixture),
  `media_key_retirement_concurrency_test.sh`, `media_key_retirement_rest_test.sh`,
  admin-ops Deno tests.

Deviations from the plan text, found against the real code:
- Index expressions are evaluated as the writing role: `private.media_key_root` is
  self-contained (pg_catalog only) and granted EXECUTE to authenticated and service_role.
  No USAGE on schema `private` is granted. All other helpers have no grants.
- The guard trigger is `zzy_media_key_retirement_guard`, so the non-mutating
  `zzz_sync_identity_guard_*` stays last (sync_key_identity_test asserts that).
- The mosaics index is not partial (`storage_key` is NOT NULL; the planner cannot match the
  partial predicate).
- §K: a name made only of prefixes keeps its last prefix (strip while longer than the
  prefix); needed for root(member) = root(key). JS/Python must follow the fixture.
- Claim takes `p_restore_window_days` (default 30, refused below 30): Q-r4-1 recommended answer.
- Sweep record takes retirement ids (`record_retired_key_sweep(p_retirement_ids bigint[])`),
  not roots. guard_failed records are recorded too so the queue rotates.
- Isolation check: the guard checks READ COMMITTED only when it has work (a changed key,
  a restore or a claim-column change), not on every write.
- Release refuses a row with no stored keys as `row_changed`.
- `finalize_observation_image_purge` is now SECURITY DEFINER with an empty search_path
  (still service_role only).
- The authenticated foreign-measurement RLS gap is closed (20260925160000); foreign-owned
  measurements are seeded through the service role in the tests (superseded by review round 1 below).
- The admin_database_health classifier gets one rule for the two registry tables.

Open for review / next stages:
- Registry rows keep `user_id` after account deletion (no FK, never deleted): privacy review.
- Release does not change profile storage quota; byte accounting stays with the Worker delete.
- Stage 0b (Worker), Stage 1 (sporely-py) and the JS/Python §K implementations are pending;
  they must pass `supabase/tests/fixtures/media_key_family_fixture.json`.
- Security review (sporely-security-reviewer) of the SECURITY DEFINER functions, grants,
  guard and admin-ops before any deploy.

### Review round 1 (candidate 289fffa: NEEDS CHANGES), fixed in follow-up commits

- B1 cross-owner references: the guard now refuses, for EVERY role (round 3; no exemption)
  and before any key lock or registry read, a new or changed key that is not under the row owner's `<uid>/` prefix
  (HINT `sporely_media_key_foreign`, SQLSTATE 42501, same refusal whether or not the key is
  retired). Release, claim and sweep count every reference of the image or record owner, whatever
  its prefix, and ignore other owners' rows (`private.media_key_owner_references`, round 4). A planted foreign measurement or cover no
  longer blocks a release; it is left untouched. Plan cases 4/9 change accordingly: a foreign
  attach is refused outright and never waits.
- Sweep: `last_attempted_at` (set with clock_timestamp for every handed-out record) drives
  the order, so failing records rotate to the back. The sweep returns `image_exists` and
  `image_purged_at`; admin-ops skips finalize for a gone or purged row and records it as done.
- Claim: locks, exempts and clears the owner's measurements of the image and the owning
  cover exactly like the release, so measured tombstones are purgeable.
- `statement_timeout` removed (inert); `lock_timeout` kept. Guard and registry triggers are
  `ENABLE ALWAYS`. Keys with `.`/`..` segments, any `%` (round 4) or a backslash are refused for
  every role's new or changed keys (`sporely_media_key_invalid`); release and claim return
  `key_invalid` for a malformed stored key. **The Worker must apply the same rule in Stage 0b**
  (fixture field `valid`).
- Release/claim take `FOR NO KEY UPDATE` row locks (§L updated above).

### Deploy prechecks (read-only production queries the user runs before 0a)

1. Btree cap (2704 bytes): `max(octet_length(col))` for observation_images.storage_path,
   original_storage_path; spore_measurements.image_key, thumb_key; observations.image_key,
   thumb_key; spore_measurement_mosaics.storage_key; calibrations.image_storage_path.
2. **HARD GATE.** Keys outside their row owner's prefix: per column of the five tables,
   `count(*) WHERE col IS NOT NULL AND NOT starts_with(btrim(btrim(col), '/'), user_id::text || '/')`.
   0a may deploy only when every count is zero, or when each such row is listed and the user has
   accepted it. Round 5: non-zero rows now only cause refusals, never deletion. Release and claim
   return `key_foreign` for an image whose own keys are outside its owner's prefix; another owner's
   legacy row carrying the key (outside that row's own prefix) gives `media_key_shared`; the sweep
   refuses records with keys outside their prefix. In every case the bytes are kept. They also escape
   prefix-based account deletion (see the GDPR gaps below).
3. Tombstones that would still refuse a claim: tombstoned, unpurged images whose key roots are
   referenced by an owned row other than the image, the owner's measurements of it and its
   observation's cover (run after deploying the functions, or as the equivalent join).
4. The eight `CREATE INDEX` statements are not CONCURRENTLY: writes to the five tables block
   while they build inside the migration transaction. Check table sizes and pick a quiet window.
5. **Gate (2026-11-21).** Unfinished purges by main's admin-ops:
   `count(*) FROM observation_images WHERE purged_at IS NULL AND purge_accounting_bytes IS NOT NULL`
   must be 0, with `ADMIN_TOMBSTONE_PURGE_ENABLED` off from this check until the deploy. Such a row
   had bytes deleted before the ledger existed; the new code debits only what is still in R2 or in
   the ledger, so those bytes would stay charged. Any row found is listed and settled with
   `recalculate_profile_storage_usage` for its owner after the deploy. (0 on 2026-11-21.)

### Open items (need a user decision)

- Privacy erasure of registry rows after account deletion (rows keep `user_id`, never deleted).
  Not implemented.

### Review round 3 (user decisions of 2026-10-20)

Owner-prefix and malformed-key checks apply to EVERY role (option a), only to new or changed
keys. There is no exemption mechanism; no migration needed one. Nine existing test files that
wrote unprefixed or `../` keys were changed:
- Seven now use owner-prefixed fixture values: admin_sync_health, child_parent_updated_at_triggers,
  metadata_only_microscope_images, observation_microscopy_presentations,
  public_observation_rpc_validation (including the one expected URL), sample_source_public_rpc_validation,
  and public_observation_spore_previews (the `x/` thumb keys).
- Three tests exist to prove read-side defences against legacy malformed rows: media_authorization,
  mosaic_storage_key_ownership and public_observation_spore_previews. They now first assert that the
  guard refuses the malformed write, then plant the legacy row with only
  `zzy_media_key_retirement_guard` disabled (owner-only DDL inside the test transaction). Their
  read-side assertions are unchanged. mosaic_storage_key_ownership has one extra pgTAP assertion
  (plan 38 -> 39).

Account deletion erases all of the user's media and registry rows (GDPR storage limitation and
erasure):
- Order in supabase/functions/delete-account/plan.js:
  1. snapshot the image, mosaic and calibration keys;
  2. `delete_r2_prefix`: list and delete everything under `<uid>/` in every configured bucket
     through the S3 API (r2Prefix.ts);
  3. snapshot-based Worker deletes;
  4. the existing DB stages;
  5. `delete_r2_prefix_second_pass`;
  6. `verify_r2_prefix_empty`;
  7. `erase_media_retirements`;
  8. profile, then auth user.

  Any failure stops before the auth user is deleted. The prefix is derived only from a UUID-shaped
  uid, so it can never widen to a whole bucket.
- Erasure mechanism: `private.media_key_registry_erasable(uid)` is true only when the server-owned
  account-deletion marker `private.reference_account_deletions` exists and no row of the user
  remains in observations, observation_images, spore_measurements, spore_measurement_mosaics or
  calibrations.
  - Who writes the marker: only the service-role-only `delete_reference_library_for_account` stage
    writes it, and it cascades away with the auth user.
  - The DELETE exception sits in the immutability trigger itself: a data condition, not a GUC.
  - `public.erase_account_media_retirements` (service_role) refuses otherwise
    (`sporely_account_not_erasable`). TRUNCATE and every other DELETE stay refused.
- Why erasing is safe: no row can carry the deleted uid (FKs to profiles/auth.users). The guard
  refuses any new or changed key outside the writing row owner's prefix for every role, so nothing
  can attach a key under the erased prefix again (tested for authenticated, service_role and owner).
- Env and secrets for delete-account: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_S3_ENDPOINT`
  (required; without them the run fails closed at `delete_r2_prefix`), `R2_BUCKET_NAME` (default
  `sporely-media`) and `R2_PRIVATE_BUCKET_NAME` (REQUIRED, round 4: the private bucket name, or the
  literal `none` when the Worker binds no PRIVATE_MEDIA_BUCKET; unset or empty fails closed before
  any erasure). The token needs List, Read and Delete on both buckets. Edge-function secrets
  are project-wide, so admin-ops' values apply.

GDPR inventory: personal data that remains after a completed account deletion (not changed this round):
- `public.admin_action_log` (20260623170000_admin_moderation_actions.sql:1). `target_id`,
  `request_payload`, `before_snapshot` and `result_snapshot` keep user ids and storage keys for
  purge, sweep, ban, report and storage-recalculation actions (adminActions.ts:139/161/196/266;
  rows carry user_id, storage_path and delete_targets). There is no FK and no erasure.
- `private.reference_curation_events` (20260829141735_add_curated_reference_library.sql:194):
  `target_id` and other uuid columns without a cascade; `actor_user_id` is SET NULL via profiles.
- private.reference_curation_* (`target_id`, `reporter_id`, `claimed_by`, `accepted_by`) and
  curated_reference_* (`created_by`, `updated_by`): SET NULL where an FK exists. Columns without an FK
  keep the uuid; that needs an audit.
- Comments and moderation: `comment_moderation.hidden_by`, `reports.dismissed_by` and
  `resolved_by` (admin ids) keep admin uuids.
- Edge-function and Worker logs, R2 access logs: outside the database.
- Round 4 additions:
  - Supabase backups and PITR: deleted data stays in backups until they expire. **The retention
    policy must be stated** (plan tier, PITR window), plus whether a restore re-runs pending erasures.
  - `auth.audit_log_entries`: GoTrue keeps the account's login, logout and deletion events with
    the uid and email in the payload; Supabase-managed retention.
  - CDN and edge caches on media.sporely.no: public media may stay cached after R2 deletion. A
    cache purge of `<uid>/` on account deletion is needed (not implemented).
  - Postgres, PostgREST and auth logs (Supabase log retention) contain uids, IPs and request paths.
  - Email (auth mail) and CAPTCHA processors: provider-side records under their own retention.
  - Other users' copies (corrected in round 5): other users' `observation_reference_uses.snapshot_json`
    cannot reference the deleted user's sets. The FK is `(user_id, reference_measurement_set_id)` against the user's
    own sets (20260828143513_add_normalized_reference_library.sql:113-132). Shared default-on
    contributions are handled by the profile-delete trigger
    `private.anonymize_shared_reference_contributions_for_profile`
    (20260930224506_fail_closed_reference_sharing_consent.sql:882-913). It withdraws each
    contribution (`account_deleted`), nulls `owner_id` and `source_measurement_set_id`, and rewrites
    the envelope contributor to "Deleted user".
    - What remains: the envelope content (reference values, raw text, notes), revisions,
      `content_hash`, timestamps, and other users' curated forks (20261002150000).
    - This is pseudonymisation, not anonymisation, wherever the free text can identify the person.
      Whether to keep or erase it is a user decision.
  - Legacy R2 objects outside `<uid>/` (keys counted by precheck 2) are NOT removed by prefix
    deletion; only the snapshot pass reaches the ones still referenced. Remediation: a separate,
    one-off cleanup that inventories R2 objects outside every `<uid>/` prefix and maps or deletes
    them. Out of scope here.
  - Desktop local caches (the SQLite database and image folders on the user's computers) are the
    user's own responsibility; the server cannot erase them. State this in the account-deletion UI
    and privacy text.

Round 4: account-deletion write fence. Once `private.reference_account_deletions` has a row for the
owner, the guard refuses every top-level INSERT and UPDATE of that owner's rows in the five tables,
for every role (HINT `sporely_account_deleting`). It checks this before any early return. Nested
trigger writes (pg_trigger_depth() > 1, such as the child-touch update during delete-account's own
deletes) carry no keys and pass. delete-account starts with `sign_out_everywhere`
(`admin.auth.admin.signOut(token, 'global')`). A retry after a partial failure needs a fresh sign-in;
the marker persists, so the rerun completes.

Round 5: the marker is written by a new first stage `begin_account_deletion` (right after
`sign_out_everywhere`; `public.begin_account_deletion`, service_role, idempotent, under the same
7301 advisory lock as delete_reference_library_for_account). I chose this over moving the
reference-library stage, which also deletes the user's reference graph and has its own ordering. The
fence now also checks `OLD.user_id`. Nested trigger writes (depth > 1) pass only when key-neutral:
INSERT, a changed key, a restore or a claim-column change is refused at any depth.
An abandoned deletion leaves the account permanently fenced. There is no silent recovery: the user
must retry the deletion, or an admin must clear the marker.

Stage 0b items:
- The Worker refuses uploads when the account-deletion marker exists, at both points where it
  checks retirement.
- A periodic admin-ops sweep deletes top-level R2 prefixes that have no matching auth user.

Residual risks and open items:
- A still-valid access token can upload through the Worker after `verify_r2_prefix_empty` and before
  the token expires. The 0b Worker fence and the orphan-prefix sweep above close it.
- Admin-log retention and erasure policy (the inventory above): user decision.

## Revival (2026-11-21): brought current with main; still not deployed

Decision: still needed as designed. On main (7422e79) nothing replaces this design. Neither
sporely-web nor sporely-py has any media-key retirement or cloud-copy anchor work after
2026-10-20, and the desktop's `set_image_cloud_selected` still queues a tombstone for an
uploaded microscope image. A read-only production check of obs 635 still shows 21 of 31 images
tombstoned, 8 cloud measurements and no metadata-only anchors.

Changes on the branch:
- Merged `origin/main` (no rebase, no force-push). delete-account conflicts resolved: main's
  keyset-paged snapshots, page-limit guard, legacy Storage offset fix and bounded-concurrency R2
  deletes are kept, alongside this branch's sign-out, fence, prefix erasure and registry erasure.
  The calibration snapshot is now keyset-paged too.
- The migration is renumbered `20261020120000` → `20261120120000`: the old version belongs to
  main's `admin_sync_health_detail`, which is applied in production. This file was never applied
  remotely. `supabase migration list` before the change: only the deferred `20260914090000` is
  local-only; remote head is `20261119130000`.
- Re-checked against main's newer migrations. 20261118120000 (profiles/friendships) and
  20261119130000 (comments) touch none of the five guarded tables and no function this migration
  replaces. No newer migration writes a key column. Production's `private.sync_brake_guard` and
  `private.admin_database_health_classify` bodies match 20261015090000 and 20261020100100 (md5 of
  prosrc), the bodies this migration replaces. The desktop still sends identity 2; the Worker check
  is unchanged.
- main's `admin_sync_health_detail_test.sql` used unprefixed keys; it now uses owner-prefixed ones.
- Break-check of every guard rule (remove the rule, run the tests, restore, md5 verified): four
  rules had no failing test. New assertions now cover the nested-write fence, restore of a row whose
  root is retired, claim of a live row, and insert-already-claimed. The two "claim columns
  immutable" conditions cover each other; removing both is caught. ENABLE ALWAYS is caught.

Local verification (isolated stack, Postgres image 17.6.1.084 as production):
- SQL: 88 of 91 pass. The 3 failures (`public_observation_point_prep_test.sql`,
  `public_observation_spore_previews_eval_count_test.sql`, `..._order_test.sql`) fail the same way
  on a stack built from `origin/main`.
- Note: the newer local image 17.6.1.106 (Supabase CLI default now) segfaults the backend in 8
  tests on main as well (for example `admin_sync_health_detail_test.sql`). Pin
  `supabase/.temp/postgres-version` to 17.6.1.084 for local test runs.
- Shell: §K fixture (32 cases), REST, concurrency (46 races) pass. Node 1815 pass / 0 fail; Deno
  admin-ops 37/37 and r2Prefix 5/5 (run from the function directory with admin-ops' deno.json).

Deploy prerequisites are unchanged (rollout table and deploy prechecks above). With the new
version, deploy via `node scripts/supabase-deploy-tree.mjs prepare --allow 20261120120000 ...`.

### Codex challenge of the revived branch (2026-11-21, gpt-6.2-astra, HEAD 001d81d): NOT ready to deploy

Each finding was checked against the code, on the local stack, and with read-only production
queries. None is fixed yet; they need a user decision (deletion, accounting and erasure semantics).

Confirmed:
1. Noncanonical keys are accepted. `media_key_is_valid` allows tabs, newlines, leading or trailing
   whitespace and empty segments (`//`). SQL `btrim` strips only spaces, while admin-ops
   (`normalizeMediaKey`, JS trim) and the Worker (collapses `//`) normalize further. So a claim or
   release of a tombstone keyed `<uid>/x/f.webp\t` can delete the live `<uid>/x/f.webp` (owner-scoped).
   Production has 0 such keys. Mitigation: refuse control characters, surrounding whitespace and
   empty segments in `media_key_is_valid` (and the fixture), and pass `delete_keys` to R2 verbatim.
2. A family member can fall outside the retired roots. For the name `small_`, the Worker-derived
   `thumb_` has its own root, so it is neither locked, reference-checked nor retired. Production has
   0 prefix-only or mixed-case names. Mitigation: refuse release or claim when any `delete_keys`
   root is not in the retired roots (or refuse prefix-only names).
3. Release and claim clear owner measurement and cover keys by root, but `delete_keys` comes only
   from the image paths. A same-root key outside the family (`thumb_thumb_f.webp`) is cleared but
   never deleted, leaving orphan bytes. Production has 0. Mitigation: add the cleared keys to
   `delete_keys`.
5. The owner can clear `purged_at` and set `purge_accounting_bytes` on their own tombstone (verified
   locally). The finalizer gates on `purged_at IS NULL` and debits `purge_accounting_bytes`, so this
   gives a second debit or lowers the owner's quota usage. Partly pre-existing on main. Mitigation:
   the guard refuses client changes to these server-owned columns.
6. The sweep can delete released bytes before the desktop's Worker DELETE. That DELETE then finds
   nothing and never decrements quota (release leaves accounting to the Worker, see above).
   Mitigation: a sweep grace window (Q-r3-1), or accounting in the sweep.
7. The owner can change `storage_path` on a claimed tombstone (verified locally). The new key is
   neither retired nor deleted, and finalize still succeeds. Mitigation: the guard freezes key
   columns once `purge_claimed_at` is set.
8. The write fence reads the marker without a lock, so a writer that passed the guard before the
   marker committed can commit afterwards. Bounded: `erase_media_retirements` then refuses and a
   retry completes. Mitigation: a shared per-owner lock in the guard, or accept and document.
9. A Worker PUT admitted before sign-out can land after `verify_r2_prefix_empty` (known residual
   risk). Mitigation: deploy delete-account only together with the 0b Worker fence.
11. After the prefix delete, delete-account still sends one Worker DELETE per snapshotted key, and a
   timeout restarts all of them. Mitigation: skip keys under the verified `<uid>/` prefix.
12. admin-ops treats `R2_PRIVATE_BUCKET_NAME=none` as a real bucket; delete-account treats it as
   "no private bucket". delete-account validates R2 config only after sign-out and the fence.
   Mitigation: one shared parser, validated before `sign_out_everywhere`.
13. `observation_images.purge_retirement_id` (FK) has no index, so registry erasure scans the image
   table once per record. Mitigation: a partial index WHERE purge_retirement_id IS NOT NULL.

Plausible:
4. 21 same-key copies remain in the legacy Storage bucket `observation-images`; none belongs to a
   live microscope image, which is the only kind release accepts. Purge deletes only R2 (as on main).
   To settle: are any of the 21 tombstones that a purge would claim?
10. Prefix erasure versus foreign-prefix legacy rows: production precheck 2 is 0 in all eight
   columns, so it does not apply today. Keep precheck 2 a strict zero gate (drop "accepted rows").

### Fix status of the Codex challenge findings (2026-11-21)

Fixed on the branch, each with tests and a break-check (remove the rule, a test fails, restore):
- 1 and 2: `media_key_is_valid` refuses control characters, `//`, whitespace at the start or end of
  the key or any segment (judged on the raw value; the guard now validates raw values), and, outside
  `originals/`, prefix-only filenames and non-lowercase variant prefixes. admin-ops refuses any claimed
  or swept key its R2 client would rewrite (`canonicalDeleteKeys`) and deletes nothing for that row.
  The Worker must apply the same key rule in Stage 0b (fixture field `valid`).
- 3: the measurement and cover keys a release or claim clears are added to `delete_keys`
  (`private.media_key_cleared_keys`). Release and claim refuse (`key_invalid`) if a delete key is
  invalid or has a root they do not retire.
- 5 (partly): `purged_at` never changes once set (every role), and end users (`auth.uid()` set) cannot
  write `purged_at`, `purge_accounting_bytes`, `purge_attempted_at` or `purge_error`. The remaining
  part (the finalizer also counted the client-writable `stored_bytes`) is fixed with finding 6 below.
- 7: key and owner changes on a claimed row are refused.
- 12: one parser for `R2_PRIVATE_BUCKET_NAME` (`supabase/functions/_shared/r2Buckets.ts`). delete-account
  first checks R2 (list plus a delete-permission probe on a missing key) before the sign-out and fence.
- 13: partial index on `observation_images.purge_retirement_id`.

Not changed:
- 11 (per-key worker deletes after the prefix delete): a fix was committed and then reverted
  (90e545e, 07f0810). The Codex review of the fixes showed that the per-key worker pass is the only
  path that still reaches the Worker's private bucket when `R2_PRIVATE_BUCKET_NAME` wrongly says
  `none`. It stays; after the prefix delete its calls mostly return 404.
- 4 and 10 (plausible), as recorded above. 6, 8 and 9: see the design decisions below.

Codex review of the fix commits (gpt-6.2-sol): findings 3 (originals with prefix-like names), 4 (raw
versus normalized validation) and 5 (list-only R2 token) fixed; 1 answered by the revert above; 2 is
the pre-existing `stored_bytes` debit listed under finding 5.

Local verification after the fixes (isolated stack, Postgres 17.6.1.084): SQL 88 of 91 (the same 3
failures as on main), §K fixture (42 cases), REST and concurrency (46 races) pass; Node 1816 pass /
0 fail; Deno admin-ops 41, shared 3, r2Prefix 6.

### Design decisions for findings 6, 8 and 9 (user decision 2026-11-21: the recommended options)

- 6 and the `stored_bytes` debit (quota accounting): implemented on this branch, revised after the
  Codex review of the first version (findings 1-5 of that review).
  - Every key a purge or the sweep deletes is debited through the Worker's per-key ledger
    (`prepare_media_object_deletion` before the delete, with the size measured in R2, and
    `finalize_media_object_deletion` after the key is gone from every bucket). This covers releases
    and purges alike. The ledger keeps one row per (user, key), so admin-ops and a Worker DELETE of
    the same key (the desktop's release cleanup, or the web hard delete of a tombstoned image)
    debit once between them.
  - A finalized ledger entry of a retired key is never re-opened (migration section 13), so two
    deletes that both measured the object before either deleted it still debit once.
  - A failed prepare deletes nothing for that key. A failed finalize, or a key left in one bucket,
    leaves the record for the next sweep, which finalizes the kept snapshot of each key.
  - The image is debited only on the family's unprefixed primary key, when it is held (the Worker's
    `isPrimaryImageKey` rule without `small_`/`medium_`/`cards_`/`preview_` copies).
  - `finalize_observation_image_purge` only marks the row purged and records the measured bytes
    (never `stored_bytes`); it no longer debits. Production check (read-only, 2026-11-21): no
    unpurged row carries a `purge_accounting_bytes` value, and the ledger has no unfinalized rows.
  - A finalized entry of a retired key is re-opened only if it was finalized before the key's
    retirement (the key may have been uploaded again while live); the retirement time is read with
    a fresh snapshot. `purge_accounting_bytes` records the ledger's sum for the record's keys.
  - Known limits:
    - Safe direction (the user stays charged; `recalculate_profile_storage_usage` repairs it): a
      tombstone whose primary object is already missing in R2 keeps its image count. If admin-ops
      runs with `R2_PRIVATE_BUCKET_NAME=none` while the Worker has a private bucket, a private-only
      object is finalized at 0 bytes and a later Worker DELETE of it debits nothing. main's
      admin-ops cannot reach the new finalizer: it never claims, and the finalizer refuses an
      unclaimed row.
    - Possible double debit, both needing two Worker requests on the same key (a race main already
      has): two Worker DELETEs that both measured the object, the first finalizing before a
      retirement of the key starts; and a Worker upload whose `canonical_bucket` PATCH fails after a
      purge or release deleted and debited its object (the upload's rollback refunds directly).
      Stage 0b's Worker retirement check before and after the write closes the second.
    - Image count depends on who deletes first for a `small_`/`medium_`/`cards_`/`preview_` key:
      the Worker counts such a key as an image (upload and delete), admin-ops never does. When
      admin-ops is first the image stays charged (safe direction); when the Worker is first its own
      rule applies, as on main.
- 8 (fence race): accepted. In addition, delete-account reruns the stages from `media_snapshot`
  through `erase_media_retirements` once, after 2 s, when the erase refuses with
  `sporely_account_not_erasable`. Other erase errors do not rerun. The rerun forgets the first
  pass's keys, so it sends Worker DELETEs only for rows that appeared since. Accepted gap: if
  `R2_PRIVATE_BUCKET_NAME` wrongly says `none` and a delayed write recreates a first-pass key in the
  private bucket, the rerun no longer sends that key to the Worker, and the prefix passes cannot
  see the private bucket. Both faults are needed; the configuration check before the sign-out is
  the place to catch the first.
- 9 (late Worker PUT after the empty check): mostly covered by main's Worker work (merged
  2026-11-26, see below), not by this branch; two gaps remain (Stage 0b).
  - Original plan (Stage 0b): the Worker checks the account-deletion marker before the write and
    again right after the R2 put, and deletes what it just wrote if the marker exists by then.
  - What main has instead: the Worker refuses uploads from an account without a profile row, looks
    the profile up again after its final write and deletes that write when the profile is gone, and
    `POST /account/media-sweep` deletes everything under `<uid>/` once the profile is deleted.
    delete-account calls that sweep after `delete_profile` (stage `sweep_r2_prefix`) and checks the
    route first (`sweep_preflight`). A write that finished before the post-write lookup is seen by
    the sweep; a later one is removed by the Worker itself.
  - Remaining gaps (Codex review 2026-11-26, confirmed in `handleUpload`): the post-write lookup
    fails open. If the profile lookup errors (`profile_fetch_failed`), the Worker returns 500 and
    keeps the write; if the cleanup delete fails, it only logs. In both cases a write that lands
    after the final sweep survives the account. Open (user undecided 2026-11-26): whether a failed
    lookup should remove the write (it would also drop a live user's overwrite on a transient
    error). The orphan-prefix sweep below cleans up both cases afterwards.
  - Orphan-prefix sweep (implemented 2026-11-26 on this branch, user decision): admin-ops action
    `sweep_orphan_media_prefixes` with migration `20261126130000_media_prefix_owner_status.sql`.
    - It lists the top-level `<user_id>/` prefixes in every configured bucket (canonical lowercase
      UUIDs only; other folders are counted and left alone) and classifies them through
      `public.media_prefix_owner_status`. Sweepable: no profile, and either no auth user (fully
      deleted; the account-deletion marker cascades with it) or the marker set (a run that got
      past `delete_profile` and never finished). No profile, an auth user and no marker:
      `needs_review`, never deleted. A profile: live.
    - Per sweepable prefix: list the objects; if any other owner's key value mentions `<uid>/`
      anywhere, case-insensitively (`public.media_prefix_foreign_references`; this also catches
      the alias forms the web reader accepts: media or Storage URLs, `sporely-media/` or
      `observation-images/` prefixes, a leading slash), leave the prefix for review; otherwise
      check the owner again, delete exactly the listed objects, and list again (`incomplete` if
      anything is left). At most 50,000 objects per run (charged before each delete; a larger
      prefix is `partial` and continues next run), `limit` prefixes per run (default 20, max 200).
      The foreign check scans the eight key columns once per prefix.
    - Dry run by default; it pages through the sweepable prefixes with `after` (the result's
      `next_after`). A real run needs `dry_run: false`, `ADMIN_TOMBSTONE_PURGE_ENABLED`, a reason,
      and `user_ids`: the prefixes to sweep, copied from the dry run's `would_delete` rows. Only
      those are touched; one that is no longer sweepable is reported as `not_sweepable`. A real run
      is refused when any bucket holding user prefixes has none of a live account (the dry run
      reports such buckets in `buckets_without_live`): this catches a database and a bucket of
      different environments (local functions with production R2 keys, a private bucket setting
      of another project). `R2_PRIVATE_BUCKET_NAME` must be set (a name or `none`). No quota
      accounting (the profile is gone). Logged in the admin action log; `result.complete` is false
      whenever a rerun is needed.
    - Codex challenge (2026-11-26, astra), fixed: the environment mismatch, foreign references,
      'swept' with objects left, the budget bypass on a failed delete, and the forever-deferred
      large prefix. Rejected: same-UID account recovery racing the sweep (no recovery flow exists)
      and the Worker sweep's weaker owner rule (it only deletes the caller's own prefix with the
      caller's token). Pre-existing: admin-ops checked only `is_admin`, so a banned admin kept every
      admin action. Fixed in 4778154 (user decision 2026-11-30); see "Banned admins" below.
    - Codex review of the fixes (2026-11-26, sol), fixed: the environment check now runs per
      bucket; the approval is bound to explicit `user_ids` instead of a count; `after` paging so
      review items do not block later prefixes; alias key forms in the foreign check; a missing
      foreign-reference count is an error, not zero. Production check (read-only, 2026-11-30): no
      row in the eight key columns uses an alias form (0 URLs, 0 `sporely-media/` or
      `observation-images/` prefixes, 0 leading slashes).
    - Rollout: deploy with this branch, then run a dry run and review `needs_review`,
      `buckets_without_live` and `would_delete` before any real run. A real run deletes production
      data and needs the user's approval of the specific run and its `user_ids`.
  - Banned admins (user decision 2026-11-30).
    - 4778154: the admin-ops gate (`index.ts`) reads `is_banned` and allows only
      `is_admin = true AND is_banned = false` (`isAdminAccessAllowed`; both columns are NOT NULL),
      for the dashboard and every action, before the service-role client is created. Users cannot
      change either flag themselves (`protect_profile_privileged_fields`).
    - 721f7b6: `ban_profile` refuses the caller's own id (`cannot_ban_self`); with the new gate a
      self-ban would lock that admin out of admin-ops.
    - Codex challenge of 4778154 (2026-11-30, astra), not fixed here:
      - The read-only SQL admin reports `admin_sync_health`, `admin_sync_health_detail` and
        `admin_client_activity_summary` are executable by `authenticated` and still check only
        `is_admin`, so a banned admin can still read them (usernames, user and observation ids,
        app versions, activity times). Fixing them needs a new migration that replaces the three
        functions; follow-up. Curation writes are already refused for banned users by main's
        `20261125233000` trigger and the curation RPCs' own checks.
      - A ban lands only on new requests: an admin action already past the gate finishes (writes
        run as service role, so the banned-writer trigger does not apply), and a running orphan
        sweep does not re-check its actor between deletes. Accepted; admins are few and trusted.
      - Two admins can still ban each other at the same time (no last-active-admin check), and
        `ban_profile`/`unban_profile` have no request id, so a retried unban after a lost response
        can undo a later ban. Pre-existing; follow-up.
      - Pre-existing: a ban's cascade trigger updates all of the target's observations and images
        in one statement; for a very large account it can time out and roll the ban back.
      - Rolling admin-ops back to a build before 4778154 lets banned admins in again (their
        `is_admin` stays true).
- Rollout rule: delete-account with this branch's stages needs main's Worker at or after 92eb862
  (post-write profile fence) and f7f3a4d (refuse uploads without the profile lookup) live. Check
  the deployed Worker version before deploying delete-account. `sweep_preflight` only proves the
  sweep route exists (8b68b7b and later), not that the fence is there. Checked 2026-11-26: the
  live Worker is version `fc0bcc1a` (100% of traffic, `wrangler deployments status`), deployed
  from PR #76 (`01a28bc`), which contains both commits.
- Known limit (Codex review 2026-11-26, low): `delete_r2_prefix` deletes objects before
  `delete_r2_media` sends the per-key Worker DELETEs, so those find nothing and debit 0. If a later
  stage fails, the fenced account stays charged for media it no longer has (safe direction;
  `recalculate_profile_storage_usage` repairs it; the profile is deleted at the end anyway).

## Second merge of main (2026-11-26); still not deployed

- Merged `origin/main` (no rebase, no force-push). delete-account conflicts resolved: main's
  `sweep_preflight` (first stage) and `sweep_r2_prefix` (after `delete_profile`) are kept alongside
  this branch's R2 check, sign-out, fence, prefix passes, emptiness check, registry erase and rerun.
  Stage order: `sweep_preflight`, `check_r2_configuration`, `sign_out_everywhere`,
  `begin_account_deletion`, ..., `erase_media_retirements`, `delete_profile`, `sweep_r2_prefix`,
  `delete_auth_user`. The rerun stays within `media_snapshot`..`erase_media_retirements`. A retry
  after `delete_profile` still gets `fenced` (begin_account_deletion checks `auth.users`).
- The migration is renumbered `20261120120000` → `20261126120000`. `supabase migration list`
  before the change: main's `20261125210000`, `20261125230000` and `20261125233000` are applied
  remotely; this file never was; only the deferred `20260914090000` is otherwise local-only.
- Re-checked against main's three new migrations: none creates, replaces or drops an object this
  migration touches. `20261125233000` adds `trg_000_writer_not_banned` (BEFORE INSERT OR UPDATE) to
  all five guarded tables; it sorts before `zzy_media_key_retirement_guard`, so the guard only sees
  writes the ban check let through. Service-role paths (purge claim and finalize, sweep, account
  erase) have no `auth.uid()` and pass it. A banned user's `release_observation_image_bytes` is
  refused (`sporely_account_suspended`, nothing changed, no registry record), as main's rule for
  SECURITY DEFINER RPCs intends; the user can still tombstone the image, and the purge erases it.
  New SQL test; break-checked by disabling the ban trigger.

Local verification (isolated stack, Postgres 17.6.1.084):
- SQL: 91 of 94 pass; the same 3 fail on main (`public_observation_point_prep_test.sql`, and the
  two `public_observation_spore_previews_*` pgTAP tests without `plan()`).
- Shell: §K fixture (42 cases), REST, concurrency (46 races) pass. Node 1857 pass / 0 fail
  (`node --test $(git ls-files '*.test.js' '*.test.mjs')`); Deno admin-ops 54/54, r2Prefix 6/6;
  `deno check` of delete-account passes; admin-ops' only error is the pre-existing TS2345 in
  `index.ts:123` (file identical to main).

Deploy with `node scripts/supabase-deploy-tree.mjs prepare --allow 20261126120000,20261126130000 ...`
(`20261126130000_media_prefix_owner_status.sql` needs `20261126120000`).

## Deployed (2026-11-30): Stage 0a migrations and admin-ops

User approval in the session of 2026-11-30 ("merge PR 44, deploy admin-ops, then push both
migrations"). PR #44 merged as `78fa3e0`.

Read-only prechecks before the deploy (production `zkpjklzfwzefhjluvhfw`):
1. Longest key 89 bytes (cap 2704).
2. Hard gate: keys outside their row owner's prefix: 0 in all eight columns.
4. Table sizes at most 9.3k rows and 5 MB, so the eight non-concurrent indexes lock for well under
   a second.
5. Gate: unfinished purges (`purged_at IS NULL AND purge_accounting_bytes IS NOT NULL`): 0.
- Drain: `admin_action_log` has 2 `purge_expired_tombstoned_images` runs, the last in July 2026,
  none unfinished.

Order (rollout step 0 before step 1):
1. admin-ops deployed from `78fa3e0` (version 23 of 2026-08-09 -> version 24). Its purge and sweeps
   check `ADMIN_TOMBSTONE_PURGE_ENABLED` on the server; that secret is not set, so they are
   refused. The previous build had no such switch, and after the migration its purge would have
   deleted bytes and then failed to finalize. Smoke test: OPTIONS 200, GET 405, POST without a
   token 401.
2. Migrations `20261126120000` and `20261126130000` through the deploy tree
   (`prepare --allow 20261126120000,20261126130000 --ref 78fa3e0`, `check`, `supabase db push
   --linked`, `post-verify`). Post-verify: remote matches the deploy tree exactly; the deferred
   `20260914090000` is still absent. Note: `supabase db push --linked` ignores an answer piped to
   its prompt and applies (the run meant as a preview pushed); the list it applied was exactly
   the allowlist that `check` had verified.

Read-only verification after the deploy:
- `zzy_media_key_retirement_guard` is ENABLE ALWAYS on all five tables, and
  `trg_000_writer_not_banned` sorts before it on each.
- Every new or replaced public function is SECURITY DEFINER with an empty search_path; EXECUTE
  is service_role only, except `release_observation_image_bytes` (authenticated only).
- Registry empty (0 retirements, 0 roots), no claimed rows; the sync brake accepts identity 3;
  `media_prefix_owner_status` classifies an unknown id as sweepable.
- Precheck 3: of 206 tombstoned, unpurged images, 1 would be refused a purge claim because
  another of the owner's `observation_images` rows references the same key family. A refusal
  keeps the bytes (safe direction); review it before enabling the purge.

Not deployed yet (each needs its own approval):
- delete-account with this branch's stages: needs the `R2_PRIVATE_BUCKET_NAME` secret (a bucket
  name or `none`; not set in production) and an R2 token with list and delete. Without the
  secret its R2 check refuses every deletion before anything is removed. Production still runs
  version 4 (main's code before this merge), which works with the new migration.
- Enabling `ADMIN_TOMBSTONE_PURGE_ENABLED` (rollout step 4): only after a claim-aware purge and
  sweep run is verified.
- The orphan prefix sweep: needs `R2_PRIVATE_BUCKET_NAME` too; start with a dry run.
- Stage 0b Worker retirement check (`media_key_is_retired`), sporely-py Stage 1, and the
  follow-up migration requiring `is_banned = false` in the three SQL admin reports.

## Stage 0b implemented (2026-12-01): Worker upload gate; NOT deployed

Branch `claude/worker-media-key-retired-check-4d3dc4` off main `98897bc`. Context: the desktop
owner chose option b on 2026-12-01; Stage 1 (sporely-py) needs this stage verified in production
first.

Read-only production checks (project `zkpjklzfwzefhjluvhfw`, `BEGIN READ ONLY`):
- `public.media_key_is_retired(uuid,text)` and `public.media_prefix_owner_status(uuid[])` exist,
  SECURITY DEFINER, EXECUTE for service_role only.
- `private.media_key_is_valid` over the eight key columns: 1 invalid key in 23,000+ (image 666, a
  URL-encoded `%20` filename from March 2026, tombstoned and purged). No live row is affected by
  the Worker's new validity rule.
- Existing branches: `origin/feature/worker-expose-error-code` and
  `origin/fix/upload-worker-hardening` are merged into main; the local
  `fix/r2-worker-expose-error-code-header` (b5107aa) is superseded by main's
  `Access-Control-Expose-Headers`. Nothing to carry over.

What the Worker does now (`cloudflare/r2-upload-worker/src/index.js`, `handleUpload`):
- New upload keys must pass `mediaKeyIsValid`, the JS twin of `private.media_key_is_valid`,
  judged on the decoded path before normalisation (400 `media_key_invalid`). Reads and deletes
  still accept historical keys. `supabase/tests/js/media-key-fixture.test.js` checks it against
  every `valid` case of the §K fixture. The Worker keeps no JS root/family: the RPC computes the
  root.
- Upload gate, twice: check 1 after the JWT, profile, ban and quota checks and before any R2 write
  (every upload type, with or without image/mosaic id, legacy and private); check 2 after the
  storage tally and the tally's profile check, before the `canonical_bucket` PATCH and the
  temp→final promotion. Each check runs `media_key_is_retired` and `media_prefix_owner_status`
  in parallel, 5 s deadline each.
  - Retired → 409 `media_key_released`. Deletion marker → 403 `account_deletion_in_progress`.
    No profile or no auth user (a fully deleted account; its marker cascaded away) → 403
    `profile_missing`.
    Anything but the expected shape (HTTP error, wrong body, timeout, network) → 503
    `upload_gate_unavailable` (fail closed).
  - A refusal at check 2 deletes the written bytes (`rollbackWrittenBytesOnly`) and reverses the
    tally (`applyStorageDelta(-delta, -imageDelta)`), as a failed commit does.
- `obsolete-desktop-guard.js` accepts sync identity '2' and '3' exactly (like the database's
  `IN ('2','3')`).
- `/healthz`: `workerVersion` `sporely-r2-upload-worker@media-key-retirement-1`,
  `syncIdentity3Accepted: true`, `mediaKeyRetirementCheck: true`. README deploy step 9.

Verification (all local; nothing deployed, no production writes):
- Node: `node --test $(git ls-files '*.test.js' '*.test.mjs')` 1915 pass / 0 fail. New Worker
  tests: each of nine modes refused at check 1 (no R2 write, no tally) and compensated at check 2
  (the `applyStorageDelta` calls net to zero, canonical_bucket untouched); an overwrite keeps its
  previous bytes; RPC error, bad body and network failure fail closed at both checks, for both
  RPCs; identity 2 and 3 accepted, '4', '23', '3.0', '02' refused; invalid keys refused before any
  RPC; deletion marker at both checks.
- Break-checks (each makes tests fail, then restored): guard back to identity 2 only; check 1
  removed; check-2 compensation removed; fail-open on a non-boolean answer; validity call dropped;
  the case rule dropped; marker ignored; owner-status shape check dropped; the
  missing-profile/auth-user rule dropped.
- Real REST check against the local stack with the service key,
  `supabase/tests/worker_media_key_retirement_rest_check.mjs` (runs the Worker's own code, R2 in
  memory, refuses a non-local URL, erases its fixture user and registry rows):
  a key released through the real release RPC (identity-3 desktop) and its thumb variant → 409 at
  check 1; a live key → both checks false, 201, tally +1234; a release between the two checks →
  409 at check 2, bytes removed, tally and image count restored; `SMALL_` key → 400 before any
  RPC; deletion marker → 403, no write.

Codex challenge (gpt-6.2-astra, HEAD 9421ed9), each finding verified:
- 3 (no RPC deadline) confirmed: fixed (5 s). Its other parts (refund lost when Supabase fails
  right after the charge; a swallowed R2 delete leaving a `.pending-` temp) are the existing
  compensation pattern on main (tally and PATCH failures), unchanged here.
- 4 (Worker does not apply `media_key_is_valid`) confirmed, and a plan item (L524, L776): fixed.
- 7 (no deletion-marker check) confirmed, and a plan item (L667-671): fixed.
- 8 (`/healthz` cannot tell builds apart) confirmed: fixed.
- 1 (two concurrent first writes of one key; one's rollback deletes the other's acknowledged
  bytes) plausible, pre-existing: every rollback path on main deletes `key` on a first write.
  This change adds one more trigger (check 2). Fix needs conditional R2 writes; follow-up.
- 2 (double refund when a release plus Worker DELETE debits the object between the upload's write
  and check 2) plausible, needs a same-key upload and delete within milliseconds; under-charges
  (safe direction). The plan's finding-6 notes already list this race class. Follow-up.
- 5 (a valid but odd variant such as `thumb_thumb_f.webp` written just before the release is not
  in the release's `delete_keys`, so the sweep never deletes it) plausible: the accepted no-lease
  residual, plus the family's finite variant set. Follow-up: have the sweep match object names
  under the directory by root.
- 6 (`canonical_bucket` PATCH by id after a release, `[]` counted as success, a thrown PATCH
  skips compensation) pre-existing on main; follow-up.

Second Codex pass (HEAD b5a56e3), each finding verified:
- Owner-status row of a fully deleted account (no marker, no profile, no auth user) was accepted:
  confirmed, fixed (403 `profile_missing`, test and break-check).
- README allowed a rollback to an identity-2-only build until an identity-3 desktop ships, but the
  release RPC is live since 0a: confirmed, fixed (rule applies from the first 0b deploy, plus the
  plan's full-sweep instruction).
- `/healthz` flags are constants, so they cannot prove the RPCs are callable: confirmed, fixed
  with the write-free probe below (tested).
- A legacy first write is public (`immutable` cache) between the write and check 2: pre-existing
  for every legacy first write and its rollbacks; the bytes are the uploader's own and the upload
  was meant to be public. Not changed; the conditional-write follow-up for finding 1 would close it.
- `new URL()` resolves dot segments before the Worker sees the path, so a key with `..` lands on
  the resolved, same-owner key: pre-existing, ownership and the gate apply to the real target.
- Reversing a clamped negative delta can raise an undercounted tally: pre-existing in every
  compensation path (`apply_profile_storage_delta` clamps at 0); follow-up.
- A check-2 timeout awaits an unbounded refund; a confirmed retirement (409) wins over an unusable
  owner-status answer: noted (documented in the code), not changed.
- The REST check's fixed fixture user collides with a concurrent run on the same local stack:
  rejected, local only, same pattern as `media_key_retirement_rest_test.sh`.

Deploy step (needs the owner's explicit approval; not done):
1. From this branch's reviewed commit (or main after merge), in `cloudflare/r2-upload-worker`:
   `npx wrangler deploy`.
2. Verify (README steps 8 and 9): `curl -s https://upload.sporely.no/healthz` shows the new
   `workerVersion`, `syncIdentity3Accepted: true`, `mediaKeyRetirementCheck: true`,
   `obsoleteDesktopBrake: true`; the 426 probe still returns 426; the write-free authenticated
   probe (a PUT from the owner's test account to an owned, unused key with
   `X-Sporely-Upload-Type: bogus`) returns 400 `invalid_upload_type`, which proves both gate RPCs
   answered (a 503 `upload_gate_unavailable` means they did not). The probe runs one rate-limited
   request, two read-only RPCs and an R2 HEAD; nothing is written.
3. Retired-key refusal in production needs a retired key. The registry is empty today, so the
   first real check comes with Stage 1's canary release: re-uploading the released key must get
   409 `media_key_released`. Doing it earlier needs a release on a test account (a production
   write, separate approval).
Rollback: from this deploy on, only to a build with the three `/healthz` fields above (the
release RPC is already live, so a retired key may exist before Stage 1 ships).

## Deployed (2026-12-02): Stage 0b Worker

Owner approval relayed by the coordinating session ("Yes, deploy 0b"). The owner ran the deploy
themselves (this session's `wrangler deploy` was refused by its permission check): `npx wrangler
deploy` in `cloudflare/r2-upload-worker` from commit `a21f3d4` (branch
`claude/worker-media-key-retired-check-4d3dc4`, not merged to main), wrangler 4.170.0.
- New version `69bff693-9116-4210-97d8-28d230aa332a`, 100% of traffic (`wrangler deployments
  status`, created 2026-12-02T10:44:13Z), custom domain upload.sporely.no.
- Rollback target: the previous version `fc0bcc1a-53a6-4992-87c4-f64a705a0799` (deployed
  2026-11-26 from `01a28bc`). Allowed only until an identity-3 desktop ships or a key is retired
  (README step 9); after that, roll back only to a build with the three `/healthz` fields.
- Prechecks: no main-only deploy rule; clean tree at `a21f3d4`; the Worker diff against
  `01a28bc` is Stage 0b only; `SUPABASE_SERVICE_ROLE_KEY` set; `--dry-run` bundled with the
  production bindings (legacy mode, `sporely-media`).

Read-only verification (2026-12-02T10:44Z, after edge propagation):
- `/healthz`, 6 consecutive reads: `workerVersion` `sporely-r2-upload-worker@media-key-retirement-1`,
  `syncIdentity3Accepted: true`, `mediaKeyRetirementCheck: true`, `obsoleteDesktopBrake: true`,
  `ok: true`, `mediaStorageMode: legacy`. The coordinating session's first two reads right after
  the deploy still showed the old marker (propagation).
- README step 8 probe (python-requests User-Agent, no token, no identity): HTTP 426,
  `X-Sporely-Error-Code: sporely_upgrade_required`, upgrade message in the body.
- Same probe with `x-sporely-sync-identity: 3`: HTTP 401 `missing_token`, so identity 3 passes the
  brake in production (refused at authentication; nothing written).
- Not run here: README step 9's authenticated probe (unknown upload type → 400
  `invalid_upload_type`), which proves both gate RPCs answer in production. It needs the owner's
  access token. Retired-key refusal (409) is first observable at the Stage 1 canary; the
  registry is still empty.
