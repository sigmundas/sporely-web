# Remaining findings from the 2026-11-25 security scan

Status: written 2026-11-25 as a handoff. Package C is done: PR #76, merged
as `01a28bc`, deployed to production on 2026-11-26: the upload worker first
(version `fc0bcc1a`; the obsolete-desktop brake checks passed and `/healthz`
shows all three rate limiters bound), then `delete-account` (version 4).
Package B is done: PR #74, merged
as `7811c8d`, migration `20261125233000` applied to production on 2026-11-25
through the deploy tree (post-verify passed; a read-only catalog check
confirmed the guard on all 20 tables and the comments read policy). Package A
is done: PR #72, merged as
`26c3779`, migration `20261125230000` applied to production on 2026-11-25
through the deploy tree (post-verify passed; a read-only catalog check
confirmed the policies, grants, view options and trigger functions). Item J.1
(found by the dashboard advisor on 2026-12-02, not by the scan) is done:
PR #85, merged as `24bfe4f`, migration `20261202110000` applied to production
on 2026-12-02 through the deploy tree (post-verify passed; a read-only catalog
check and signed-out API requests confirmed PostGIS and its table are gone).
Nothing else is implemented. Update this line when a work package
lands; move the file to `completed/` when the list is empty.

Written for an agent that has not seen the session that produced it.

## Where this comes from

On 2026-11-25 the whole repository was scanned at `703fe99` by Claude (own
pass plus two read-only scouts for the database and the client) and, in
parallel, by a Codex challenge review. Every finding was checked against the
code, and several against production with read-only aggregate queries.

Shipped from that scan:

| PR | Merged as | What |
|---|---|---|
| #69 | `9f44459` | Escaped AI provider status text in the review screens, `/.well-known/security.txt`, HSTS on `app.sporely.no` |
| #70 | `5374aab` | Migration `20261125210000`: an unfinished profile has no public name in five functions; friends list keeps a row for a friend without a public profile |
| #72 | `26c3779` | Migration `20261125230000`: package A (block, comment and friendship access; media parent errors; view security_barrier) |
| #74 | `7811c8d` | Migration `20261125233000`: package B (banned users cannot write content) |
| #76 | `01a28bc` | Package C (upload worker hardening, account-deletion media sweep, 2 GiB free quota, worker rate limits); worker and `delete-account` deployed, no migration |
| #85 | `24bfe4f` | Migration `20261202110000`: drop the unused PostGIS extension (item J.1, from the dashboard advisor) |

`20261125210000` is applied to production (remote head on 2026-11-25).

This file overlaps with the "Open findings from the November 2026 agent
security review" block in `INBOX.md` (2026-11-20). Where an item is in both,
it says so; do not fix it twice.

## How to work on these

- Read `AGENTS.md` first. Production is read-only by default. A worker
  deploy, an edge-function deploy and a migration push are all production
  writes: present the exact command and wait for the owner's explicit yes.
- Branch from `origin/main` (`git switch --no-track -c <branch> refs/remotes/origin/main`),
  one commit per concern, push, open a PR, wait for CI.
- Review before merge: `/codex:review` on the branch; `/codex:challenge` and
  the `sporely-security-reviewer` agent for anything touching RLS, auth,
  storage, privacy, moderation or deletion. Verify each finding against the
  code. On PR #70 both reviewers found three further paths the first commit
  missed, so do not skip this.
- Tests:
  - Node: `node --test $(git ls-files '*.test.js' '*.test.mjs')`.
  - SQL: `supabase db reset --local`, then `psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -v ON_ERROR_STOP=1 -f supabase/tests/<file>.sql`
    (password `postgres`). Tests are `BEGIN … ROLLBACK` DO blocks.
  - Baseline on a fresh local database at `5374aab`: 88 of 91 SQL files pass.
    `public_observation_spore_previews_eval_count_test.sql` and
    `…_order_test.sql` need pgTAP (`supabase test db`).
    `public_observation_point_prep_test.sql` fails on "image C point should
    have all prep keys stripped"; that failure predates the scan and is worth
    its own look. `ingestion_location_provenance_test.sql` passes once but is
    not re-runnable on the same database.
  - For every new test, show it fails against the unfixed code (restore the
    old definition inside a rolled-back transaction, or revert the hunk).
- Migrations: follow "Required workflow for a new migration" in `AGENTS.md`.
  While `supabase/deploy-exceptions.json` lists a deferred migration, deploy
  only through `node scripts/supabase-deploy-tree.mjs prepare --allow <version> --ref origin/main`,
  then `check`, then `supabase db push --linked` inside the deploy tree, then
  `post-verify`, then remove the tree. Merge the PR before deploying when the
  client has to ship first.
- A new SQL test fixture profile is unfinished unless it sets
  `profile_completed_at`; since `20261125210000` an unfinished profile has no
  public name, so tests that assert a name must set it.
- Branch previews (`*.pages.dev`) cannot sign in. Signed-in checks need
  localhost, which uses the production database.
- Each work package is done when it is merged, deployed, and checked in
  production with a read-only smoke test. Then stop and report: deployed
  commit, what was verified, what was not.
- The repository is public. Keep exploit detail out of PR text until the fix
  is deployed.

## Owner-only actions (not agent work)

- Cloudflare account: turn on 2FA. This account controls DNS, R2 and the
  worker that holds the Supabase service-role key.
- Cloudflare zone `sporely.no`: enable HSTS with include-subdomains and
  "Always Use HTTPS". On 2026-11-25 `media.sporely.no`, `upload.sporely.no`
  and the apex still answered plain HTTP without redirecting, and `media`,
  `upload` and `admin` sent no HSTS. `upload` receives sign-in tokens.
- DMARC is `p=none`. A Resend DKIM record (`resend._domainkey`) and SES SPF on
  `send.sporely.no` are published. Check the DMARC reports for aligned
  passes, then move to `p=quarantine`, later `p=reject`.
- Confirm `contact@sporely.no` is read; `security.txt` points at it and
  expires 2027-11-25.
- `sporely.no` (landing repo) still answers `/.well-known/security.txt` with
  an HTML page and status 200.
- `admin.sporely.no` (other repo) sends no CSP and no framing protection.

## Work packages

Suggested order. Severity is the scan's judgement, not a measured risk.
Line numbers are as of `5374aab`; trust the function name over the number.

### A. Blocking and comment privacy (one migration, small)

1. **A blocked user can list who blocked them.** Production policy on
   `user_blocks`: `auth.uid() = blocker_id OR auth.uid() = blocked_id`.
   Fix: SELECT for the blocker only. Check `is_blocked_between` and
   `current_user_is_blocked_with` are SECURITY DEFINER first, because the
   blocked side must still be filtered. Production had 0 blocks.
2. **The `comments` base table skips the view's filters.** Policy
   `phase7_comments_read` (`20260812120000`) checks observation access and
   moderation only; `comments_community_view` also filters banned authors and
   block pairs. A direct table read returns those comments. Fix: add both
   predicates to the policy; test both read paths on one friends-only thread.
3. **Friend requests ignore blocks and bans.** Insert policy in
   `20261118120000`. Also in `INBOX.md`. Reported by the database scout; not
   re-verified line by line.
4. **A rejected image or mosaic insert names the owner of any observation
   id**, including private and draft ones. `_media_get_observation_user_id`
   callers in `20260804120000` (image trigger) and `20261011100000` (mosaic
   trigger) raise different errors for "missing" and "owned by someone else",
   the second with the owner's id. Fix: one error and SQLSTATE for every
   inaccessible parent.
5. **`observations_follow_view` lost `security_barrier`.** Confirmed in
   production (`reloptions` is null). `20261001195524` re-created the view
   without the `WITH` clause that `20260809120000` set. Fix: restore it.
6. **Comment inserts accept a client-chosen `id` and `created_at`.**
   `20261119130000` restricted UPDATE only. Fix: `GENERATED ALWAYS` id and a
   column-level INSERT grant. Scout-reported; verify before changing.

Outcome of A (2026-11-25, reviewed by a Codex challenge and the
`sporely-security-reviewer` agent; `block_and_comment_privacy_test.sql`):
all six items are closed as written, plus: self-blocks are refused, anon has
no privileges on `comments` or `user_blocks`, and `comments_id_seq` is
`USAGE` for authenticated only. Left open, each worth its own change:

- **Block status is still testable for one known user id.** The RLS helpers
  are public RPCs: `current_user_is_blocked_with`, `can_read_observation`, and
  the two added by A (`comment_author_is_visible`, `can_befriend`) answer
  "blocked either way or banned". Listing every blocker is closed; testing a
  known id is not. Bidirectional filtering also shows a block by design.
  Fix: move all RLS helpers to a schema PostgREST does not expose, granting
  `USAGE` and `EXECUTE` to the roles whose policies call them.
- **Blocking does not end friendships.** No trigger on `user_blocks`. An
  accepted friendship stays accepted (every current `are_friends` caller
  checks blocks first, so nothing leaks today) and comes back after an
  unblock; a pending request from the blocker stays visible to the blocked
  user, and accepting it now fails with an RLS error. Fix (deletes data; owner
  decision): an AFTER INSERT trigger on `user_blocks` that deletes the pair's
  `friendships` rows.
- **Landing comment edits always fail.** `updateOwnComment` in
  `sporely-landing/src/lib/communityApi.ts` sends `mentioned_user_ids`, but
  only `body` is updatable since `20261119130000`. Fix in the landing repo:
  send only `body`.
- `observation_shares: owner full` checks `owner_id` only, so a user can
  create a share row for someone else's observation id. Nothing reads shares
  for access today; check before relying on them.
- `reports` INSERT checks only the reporter, so a report against an existing
  private observation succeeds where a missing id fails its foreign key. Ids
  are sequential, so this tells little.
- A banned user can no longer edit or delete their own comments (the read
  policy applies to UPDATE/DELETE). Consistent with B.

### B. Bans stop writes

Bans only hide content. The only ban trigger in production is
`trg_profile_ban_media_version_bump`; `SUPABASE_DB.md` (about line 309)
claims a write-blocking trigger that does not exist. The upload worker does
refuse banned users. A banned user can still insert observations, comments,
friend requests, follows and reports. Fix: the trigger, or an `is_banned`
check in the insert policies, and correct the doc. Production had 0 banned
users.

Outcome of B (2026-11-25, owner chose "all content writes"; reviewed by a
Codex challenge and the `sporely-security-reviewer` agent;
`banned_user_writes_test.sql`): migration `20261125233000` adds
`private.refuse_banned_writer()` as trigger `trg_000_writer_not_banned` on
every client-writable content table and on `profiles`. A banned signed-in
caller, or one with no profile row, gets 42501 with hint
`sporely_account_suspended`. DELETE, tombstones, the activity ping, blocking
others, service-role and nested trigger writes stay allowed, and banned
authors can read (so delete) their own comments. Left open:

- **Clients do not recognise the suspension.** Web `classifyQueueSyncError`
  treats it as retryable (one refused request every 30 s while the app is
  open; no data lost), desktop raises a generic `CloudWriteRejectedError`.
  A pending AI identification can be dropped from the web queue after its
  write is refused (`src/sync-queue.js` swallows identification errors).
  Fix: map the hint to a blocked, non-retryable state on both clients and
  show "account suspended".
- **Deleting the cover image on web half-succeeds for a banned user**: the
  tombstone commits, the follow-up `observations.image_key` update is
  refused, and the UI reports failure. Low; content is hidden anyway.
- **`avatars` storage bucket has no ban check.** Its policies are not in the
  migrations; a banned user can overwrite `<uid>/avatar.jpg` or host files
  under `<uid>/`. Banned profiles are hidden from the public profile paths,
  but the object URL is public. Needs a read-only check of production
  `storage` policies, then a tracked policy migration.
- **A banned admin keeps admin access.** `admin-ops` checks only `is_admin`
  and writes with service role. Fix: require `is_banned = false` in the admin
  gate (edge-function deploy).
- A banned user who never finished profile setup cannot save it.

### C. Upload worker (`cloudflare/r2-upload-worker/src/index.js`; needs a worker deploy)

1. **Account deletion leaves media behind.** `delete-account/plan.js` builds
   its R2 worklist only from database rows. In legacy mode an upload needs no
   `observation_images` row, a second device can upload after the snapshot,
   and a token that is still valid after deletion can keep uploading
   (`fetchStorageProfile` returns null for a missing profile and the upload
   proceeds). Fix: refuse uploads without a profile row, and end deletion
   with a sweep of the user's key prefix in every configured bucket through
   an authenticated route that only touches the caller's own prefix. Keep it
   retryable; `INBOX.md` separately notes deletion is not resumable.
2. **A failed overwrite loses both copies in legacy mode.** `handleUpload`
   uses the temp-key path only when `canonicalBucket === 'private'`. In legacy
   mode it writes straight to the key; if `applyStorageDelta` then fails,
   `rollbackWrittenBytesOnly` deletes that key. Fix: use the temp-key path in
   legacy mode too.
3. **Free storage is unlimited and accepts any bytes.**
   `FREE_STORAGE_QUOTA_BYTES = "0"` in `wrangler.toml`,
   `profiles.storage_quota_bytes` is nullable, there is no rate limit, and
   `normalizeUploadContentType` accepts `application/octet-stream`. Any
   signed-up user can host files on `media.sporely.no`. The live worker
   variables were not checked. Fix: a free quota, a Cloudflare rate-limit
   rule on `PUT upload.sporely.no`, and decide whether octet-stream is still
   needed for desktop originals. `INBOX.md` notes parallel uploads can exceed
   a quota once one exists.
4. **Open proxies.** `/reverse-location` needs no sign-in and `/artsorakel`
   relays any body for any signed-in user with Sporely's token. Neither is
   rate-limited.

Outcome of C (2026-11-25, branch `fix/upload-worker-hardening`; reviewed by
a Codex challenge and the `sporely-security-reviewer` agent; owner chose a
2 GiB free quota, worker rate limits of 300/60/60 per minute, and refusing
octet-stream). Merged as `01a28bc` and deployed on 2026-11-26 (worker
`fc0bcc1a`, then `delete-account` version 4). Read-only smoke test after
deploy: `/healthz` reports the brake and the three limiters, the 426 brake
probe passed, `POST /account/media-sweep` without or with a malformed token
returns 401, `/reverse-location` returns 200, and `delete-account` answers
OPTIONS with 204 and an unauthenticated call with 401. The previous worker
version was `e1ae9a06`; do not roll back to it while `delete-account`
version 4 or later is live (see the worker README). All four items are
closed as written:

- C1: uploads from an account with no `profiles` row get 403
  `profile_missing`; after its final write an upload looks the profile up
  again and removes its own write if the profile is gone (the reviewers'
  race: an overwrite could publish after the sweep). New worker route
  `POST /account/media-sweep` deletes the caller's `<sub>/` prefix in every
  bucket, only when the profile row is gone. `delete-account` calls it as
  `sweep_preflight` (first stage: must answer 409 `profile_exists`, so a
  worker without the route stops the deletion before anything is deleted)
  and as `sweep_r2_prefix` (between `delete_profile` and
  `delete_auth_user`, repeated until done, 30 s per call). The function now
  answers only POST; any authenticated GET used to run the whole plan.
- C2: overwrites use the temp key in legacy mode too; a throwing promotion
  now reverses the tally (it used to skip the reversal).
- C3: `FREE_STORAGE_QUOTA_BYTES` = 2 GiB. The variable never applied
  before: a null `profiles.storage_quota_bytes` (every account) parsed as 0,
  read as unlimited. A missing Content-Type and `application/octet-stream`
  get 415. Uploads return 503 when the worker has no service role (every
  profile check passed silently before).
- C4: rate-limit bindings: uploads 300/min per user, Artsorakel 60/min per
  user (both routes), `/reverse-location` 60/min per IP; 429 `rate_limited`.

Production facts checked read-only on 2026-11-25: no `auth.users` row lacks
a profile, `on_auth_user_created` is installed, no image, original or mosaic
key lies outside its owner's prefix, the largest free account uses 82 MB.

Deploy order: worker first, then `delete-account`. Never roll the worker
back past the sweep route while the new function is live (deletion then
stops at `sweep_preflight`; nothing is lost).

Left open:

- **Neither app recognises `storage_quota_exceeded`, `rate_limited` or
  `profile_missing`.** Web retries them like any upload error; the web
  profile shows "x / quota" only for a per-profile quota, so the 2 GiB
  limit is invisible. Fix with the suspension mapping in B.
- **A sweep failure after `delete_profile` still strands the user in the
  web app** (profile setup, no delete button). The preflight and the
  timeout make it rare; a retry needs the API. Same class as `INBOX.md`'s
  "deletion is not resumable".
- **Cached legacy media stays reachable after deletion.** `media.sporely.no`
  objects carry a one-year immutable cache; deleting from R2 does not purge
  the CDN. Part of G, or a cache purge of the account prefix.
- **Parallel uploads can exceed the quota** (check and tally are separate;
  also in `INBOX.md`). Two concurrent first writes to the same key can let
  one request's rollback delete the other's object (pre-existing; keys are
  random per image).
- **Upload bytes are not sniffed**: a non-image body labelled `image/jpeg`
  is stored. Desktop originals can be raw formats, so sniffing needs a list.
- **The sweep trusts the current bucket bindings.** When the private bucket
  holds media (G), a deploy without its binding would report the sweep done.
- `delete_r2_media` rebuilds its whole worklist on each retry (large
  accounts, `INBOX.md`); the sweep could replace it once G settles buckets.

### D. Moderation hold

`hide_reported_observation` in `supabase/functions/admin-ops/adminActions.ts`
sets `visibility` and `spore_data_visibility` to `private`. Both are
owner-editable, and observations have no moderation column, so the owner can
republish at once. Fix: a moderator-only hold on the observation, enforced in
the community views, the public RPCs and `media_authorize_delivery`. Touches
the admin repo's UI.

### E. Stripe delayed payments

`handleCheckoutSessionCompleted` in
`supabase/functions/stripe-webhook/entitlement.js` ignores a session whose
`payment_status` is not `paid`, and `index.ts` has no case for
`checkout.session.async_payment_succeeded`, so a delayed method that settles
later never grants Pro. Only matters if the Stripe account offers delayed
methods; check that first. Fix: route that event through the same handler
and subscribe the webhook to it. `INBOX.md` also lists the one
`billing_payment_id` per profile limit.

### F. Client hardening (web and Android; no backend)

1. **The Android app has no CSP.** `index.html` has no CSP meta tag and
   `public/_headers` applies only on Cloudflare Pages. Fix: a meta tag that
   matches the header policy. Test sign-in, Turnstile, maps and media on a
   device.
2. `android:allowBackup="true"` with no extraction rules
   (`AndroidManifest.xml`), so the refresh token in WebView storage may be
   backed up. Fix: `allowBackup="false"` or rules that exclude `app_webview`
   and shared prefs.
3. `esc()` in `src/esc.js` does not escape `'`. No single-quoted attribute
   sink uses it today.
4. Taxon search results interpolate `r.displayName` and `r.family` unescaped
   (`src/screens/find_detail.js` about line 4527, `src/screens/review.js`
   about line 1587). The source is the curated taxonomy RPC.
5. `avatar_url` is free text with no database constraint and is rendered as
   an image source to other users. Fix: constrain it to the avatars bucket or
   derive it from the user id; narrow `img-src` from `https://*.supabase.co`
   to the project host.
6. Web CSP still allows `'unsafe-inline'` scripts (also in `INBOX.md`); the
   Report-Only line duplicates the enforced policy.
7. The hosted Turnstile page allows framing from `http://localhost`
   (`public/_headers`); drop it once every shipped build uses https.
8. `WRITE_EXTERNAL_STORAGE` has no `maxSdkVersion`, and `file_paths.xml`
   exposes more than `native-camera/`. Scout-reported.

### G. Private media cutover (the existing Stage 2 programme)

`MEDIA_STORAGE_MODE = "legacy"`: every object is public at
`media.sporely.no/<key>` with a one-year immutable cache, so a URL keeps
working after an observation goes private. Design and status are in
`docs/security/stage-2-media-authorization.md`; this is that plan's work, not
a new one. Facts from this scan:

- 3,941 live image rows still have the old time-based key
  (`<user>/<observation>/<n>_<timestamp>.<ext>`). Keys are random since
  `1ab1a16` (2026-10-01).
- `private.public_observation_spore_mosaic_raw` (`20261012100000`) still
  returns `https://media.sporely.no/<storage_key>` as `sporeMosaic.url` to
  signed-out callers. `src/screens/find_detail.js` (about line 1162) reads
  `mosaic.url`, so the client must switch to `mosaicMediaUrl` before the
  field is dropped.
- `search_public_observation_images` returns a full-size worker URL even when
  `storage_exif_safe` is false, so GPS in a photo could defeat a fuzzed
  location. `src/publish-notice.js` already warns about it. In production 2
  public images were unverified and none belonged to a fuzzed observation.
- `media.sporely.no` sends no `nosniff` (also in `INBOX.md`).

### H. Admin purge race

`purgeSingleTombstoneRow` in `admin-ops/adminActions.ts` deletes the R2
objects of a tombstone selected at the start of the batch; an owner restore
(`20260717120000`) that lands in between loses its image, because
`finalize_observation_image_purge` checks only `purged_at`. Narrow window.
Fix: claim the row atomically before touching R2.

### I. Smaller hardening (batch when convenient)

- GitHub Actions are pinned by tag, not by commit; `release-android.yml`
  handles the signing key.
- `stripe-webhook`, `create-pro-checkout` and `delete-account` import
  `npm:stripe@16` and `jsr:@supabase/supabase-js@2` unpinned and have no
  lock file.
- `handle_new_user()` still seeds `username` from the email local part. It is
  no longer public before setup, but 33 finished profiles kept it. Consider
  a neutral seed and an explicit choice in setup.
- `profile_completed_at` is writable by the owner (also in `INBOX.md`).
  Acceptable for visibility; it only publishes or hides yourself.
- Reported by the database scout and not re-verified: 19 media functions
  declare `search_path = 'public,pg_catalog'` as one quoted name; the image
  key guard checks the user prefix but not `.` / `..` segments; baseline
  `GRANT ALL` to `anon` remains on some tables; `search_community_spore_datasets`
  has no upper bound on `p_limit`; `can_see_exact_observation_location` is
  unused and executable by PUBLIC.
- Pending friend requests fall back to the raw user id as the name
  (`src/screens/profile.js` `_loadPending`, `src/screens/home.js` about line
  744); the friends and blocked lists use "Unknown · <id start>".

### J. Supabase dashboard advisor (checked 2026-12-02)

The dashboard's security advisor was checked against production, read-only.
One finding was real; the rest is recorded here so it is not redone.

1. **`public.spatial_ref_sys` was writable by signed-out callers.** PostGIS
   was enabled from the dashboard into `public`. Its table is owned by
   `supabase_admin`, has RLS off, and `anon` and `authenticated` hold INSERT,
   UPDATE and DELETE, so `/rest/v1/spatial_ref_sys` accepted writes (a
   signed-out read returned 200; the write was reproduced on a local database
   with PostGIS installed the same way, not in production). `postgres` cannot
   revoke the grants or enable RLS. Nothing uses PostGIS, so migration
   `20261202110000` drops the extension. That also clears
   `extension_in_public` and the `st_estimatedextent` warnings. The table held
   the stock 8,500 rows on 2026-12-02 (same content hash as a fresh PostGIS
   3.3.7 install). Done: PR #85, applied to production on 2026-12-02. After
   the push a signed-out request to `/rest/v1/spatial_ref_sys` returns 404,
   no table in `public` has RLS off, and the advisor no longer lists
   `rls_disabled_in_public`, `extension_in_public` or `st_estimatedextent`.
   If PostGIS is needed later, install it with
   `CREATE EXTENSION postgis WITH SCHEMA extensions`, never into `public`.
2. **Leaked password protection is off** (owner action: Auth settings in the
   dashboard; needs the Pro plan). The app has email and password sign-up.

By design, leave as is:

- **Security definer view** (six `*_community_view`, `*_follow_view`,
  `*_friend_view`): the base tables are owner-only, so these views are the
  read path for other people's public and friends content, and they mask
  coordinates and storage keys. `security_invoker` would empty the feeds.
- **SECURITY DEFINER function executable by `anon` or `authenticated`**: the
  public explorer, sync and sharing RPCs. All have a pinned `search_path`.
  The RLS helpers in this list are the open item under A ("block status is
  still testable"); a signed-out caller can test ban status the same way
  through `can_read_observation`. The four trigger functions in the list
  cannot be called outside a trigger; revoking EXECUTE would only silence the
  warnings.
- **Function search path mutable**: the seven functions are not SECURITY
  DEFINER and read no tables. `pg_temp_*.count_estimate` is a temporary
  function from a dashboard session.
- **RLS enabled, no policy** (46 tables): intended deny-all. `anon` and
  `authenticated` hold no grants on any of them.

## Checked and found sound (do not redo)

- No secrets in tracked files or git history; `npm audit` clean for
  production dependencies; secret scanning and push protection are on.
- The worker's JWT verification, the Stripe signature check, the admin gate
  (`is_admin` is not self-grantable since `20261118120000`), RLS enabled on
  every public table.
- No stored XSS from another user's content: comments, names, bios,
  locations and map popups are escaped.
- OAuth consent, native OAuth and the Turnstile bridge validate origin, state
  and client id.

## Not verified

- Storage bucket policies for `avatars` and `observation-images` are not in
  the migrations.
- Live worker variables and secrets (only `wrangler.toml` was read).
- Whether dynamic OAuth client registration is enabled in Supabase.
- What Android Auto Backup actually includes on current devices.
