# Sporely R2 Upload Worker

Cloudflare Worker for authenticated media uploads to the `sporely-media` R2 bucket.

## What It Does

- Accepts authenticated `GET`, `PUT`, and `DELETE` requests at `/upload/{key}`.
- Accepts authenticated `POST /artsorakel` and `POST /artsorakel/media` requests that forward image identification to Artsdatabanken's Artsorakel `/identify` API. The Worker attaches the server-side `ARTSORAKEL_API_TOKEN` bearer credential so browsers never see it.
- Validates the caller's Supabase JWT before writing to R2.
- Enforces that the object key starts with the authenticated user's `sub`, for example:
  - `user_uuid/observation_uuid/field_001.jpg`
  - `user_uuid/observation_uuid/thumb_field_001.jpg`
- Returns the stored key and optional public URL.
- Accepts only `image/*` uploads (no SVG/XML, no missing type, no `application/octet-stream`).
- Refuses uploads from an account with no `profiles` row (`403 profile_missing`), and removes an upload whose profile was deleted while it ran.
- Overwrites go through a `<key>.pending-<nonce>` temp key in both storage modes, so a failed request keeps the previous object.
- Tracks successful upload/delete byte deltas in `public.profiles`.
- Enforces the free-plan storage quota: `FREE_STORAGE_QUOTA_BYTES` (2 GiB), or a non-null `profiles.storage_quota_bytes`. Pro accounts are unlimited. Over quota returns `413 storage_quota_exceeded`.
- `POST /account/media-sweep`: deletes every object under the caller's own `<sub>/` prefix in every bucket, only when the caller has no `profiles` row (otherwise `409 profile_exists`). The `delete-account` Edge Function calls it first as a readiness check and again after deleting the profile. At most 5,000 objects per call; repeat until the response says `done: true`.
- Rate limits (Cloudflare `[[ratelimits]]` bindings): uploads 300/min per user, Artsorakel 60/min per user, `/reverse-location` 60/min per client IP. Over the limit returns `429 rate_limited`. `/healthz` reports which limiters are bound.

## Expected Bindings and Vars

See `wrangler.toml` and `wrangler.toml.example`.

- `MEDIA_BUCKET`
- `MEDIA_STORAGE_MODE` (current production value: `legacy`)
- `SUPABASE_URL`
- `MEDIA_PUBLIC_BASE_URL`
- `ALLOWED_ORIGINS`
- `MAX_UPLOAD_BYTES`
- optional `SUPABASE_JWT_AUDIENCE`
- optional `SUPABASE_JWT_ISSUER`
- optional `SUPABASE_JWKS_URL`
- optional `SUPABASE_JWT_SECRET`
- secret `SUPABASE_SERVICE_ROLE_KEY` — required: profile lookup (ban, deletion, quota) and storage tally. Uploads return `503 upload_unavailable` and the sweep `503 sweep_unavailable` without it.
- secret `ARTSORAKEL_API_TOKEN` — Artsdatabanken Artsorakel `/identify` bearer token. Required for `/artsorakel` and `/artsorakel/media` routes.
- `FREE_STORAGE_QUOTA_BYTES` (0 = unlimited)
- rate limiters `UPLOAD_RATE_LIMITER`, `ARTSORAKEL_RATE_LIMITER`, `LOCATION_RATE_LIMITER` (optional; unbound means no limit)

Deploy the worker before any `delete-account` version that calls
`/account/media-sweep`. Never roll the worker back to a version without that
route while such a function is live: every account deletion then stops at
`sweep_preflight` (nothing deleted, but deletion is unavailable).

## Deploy

1. Review `wrangler.toml`.
2. Bind the `sporely-media` bucket as `MEDIA_BUCKET`.
3. If your Supabase project uses HS256 JWTs, add the secret:
   `wrangler secret put SUPABASE_JWT_SECRET`
4. Run `supabase/profile-storage-usage.sql` in Supabase SQL Editor.
5. Add the service role key secret:
   `wrangler secret put SUPABASE_SERVICE_ROLE_KEY`
6. Add the Artsorakel bearer token secret (required for `/artsorakel*`):
   `npx wrangler secret put ARTSORAKEL_API_TOKEN`
7. Deploy:
   `wrangler deploy`
8. **Mandatory after every worker deploy until the sync-key cutover:** check
   that the obsolete-desktop brake is still active. Both checks must pass.
   - `curl -s https://upload.sporely.no/healthz` must report
     `"obsoleteDesktopBrake": true`. A missing field or `false` means the
     guard is not in the deployed code.
   - The 426 probe: a PUT with an old-desktop User-Agent to a throwaway key
     under your own test account, with no token, must return **426** with
     `X-Sporely-Error-Code: sporely_upgrade_required` and
     `"error":"sporely_upgrade_required"` in the body:

         curl -si -X PUT -A 'python-requests/2.32.3' --data-binary 'x' \
           https://upload.sporely.no/upload/<your test account user_id>/brake-probe/brake-probe.webp

     The refusal comes before authentication, so nothing is written. Any
     other status (in particular 401) means the guard is not active.

   If either check fails, deploy a tree that contains the guard at once.

   The guard (`src/obsolete-desktop-guard.js`, called at the top of
   `handleRequest` in `src/index.js`) is the media half of the obsolete-desktop
   sync brake (`docs/deployments/2026-10-13-obsolete-desktop-sync-brake-runbook.md`).
   A `wrangler deploy` from any tree without it, such as a branch cut before
   the brake was merged or an emergency hotfix, **silently removes the
   brake**. Old desktops can then delete media before the database refuses
   the row delete. Deploying such a tree is forbidden until the sync-key
   cutover removes the brake on purpose.

   One exception, only during the brake's own first deploy: until the brake
   migration has committed (the runbook's T2), the runbook's "Abort" may roll
   the worker back to the pre-brake version recorded in its step 1, and only
   when nothing was pushed, or its procedure Q has proved that the migration
   did not commit and cannot commit. Once the
   migration has committed, the rule above is absolute: never deploy or roll
   back to a worker without the guard.
9. **Mandatory after every worker deploy from media-key retirement Stage 0b
   on** (plan `docs/plans/active/2026-10-20-media-key-retirement-and-cloud-copy-delete.md`):
   `curl -s https://upload.sporely.no/healthz` must report
   `"workerVersion": "sporely-r2-upload-worker@media-key-retirement-1"` (or a
   later marker), `"syncIdentity3Accepted": true` and
   `"mediaKeyRetirementCheck": true`. Every upload calls the service-role RPCs
   `public.media_key_is_retired` and `public.media_prefix_owner_status`
   (migrations `20261126120000`, `20261126130000`) before the R2 write and
   again before the commit, and fails closed (503 `upload_gate_unavailable`)
   when they are missing or unreachable, so deploy it only against a
   database that has both. From the first deploy of this build on, roll back
   only to a build that reports all three fields (identity 2 and 3 accepted
   and retired keys refused): the release RPC is already live, so a retired
   key may exist before any identity-3 desktop ships. If retired-key
   refusal was ever off in production, run a full retired-key sweep
   afterwards.
   The fields are constants, so also prove the live RPC calls with a
   write-free authenticated probe: a PUT from your own test account to an
   owned, never-used key with `X-Sporely-Upload-Type: bogus` must return
   **400 `invalid_upload_type`**. That refusal comes after both gate RPCs
   and before any R2 write; a 503 `upload_gate_unavailable` means the
   Worker cannot call them.

## Request Format

```bash
curl -X PUT "https://upload.sporely.no/upload/<user_id>/<obs_id>/image.jpg" \
  -H "Authorization: Bearer <supabase_access_token>" \
  -H "Content-Type: image/jpeg" \
  -H "Cache-Control: public, max-age=31536000, immutable" \
  --data-binary @image.jpg
```

```bash
curl "https://upload.sporely.no/upload/<user_id>/<obs_id>/image.jpg" \
  -H "Authorization: Bearer <supabase_access_token>" \
  --output image.jpg
```

```bash
curl -X POST "https://upload.sporely.no/artsorakel/media" \
  -H "Authorization: Bearer <supabase_access_token>" \
  -H "Content-Type: application/json" \
  --data '{"keys":["<user_id>/<obs_id>/image.jpg"],"variant":"medium"}'
```

## Public media bucket CORS (`media.sporely.no`)

`cors.json` in this directory is the CORS policy for the **`sporely-media` R2
bucket** (served publicly via the `media.sporely.no` custom domain). It is NOT
part of `wrangler deploy` — it must be applied to the bucket separately:

```bash
npx wrangler r2 bucket cors set sporely-media --file cloudflare/r2-upload-worker/cors.json
```

(or paste the JSON into Cloudflare dashboard → R2 → `sporely-media` →
Settings → CORS policy.)

Why it matters: Stage B cache-first thumbnails call `fetch(publicUrl)` from
JS to warm the persistent blob cache. Unlike plain `<img src>` rendering,
a JS `fetch` requires `Access-Control-Allow-Origin` on the response. The
Capacitor Android WebView runs at origin `https://localhost`, so that origin
(and every other app origin) must be in `AllowedOrigins` or cache warming
fails with a CORS error.

- `AllowedOrigins` mirrors the Worker `ALLOWED_ORIGINS` allowlist in
  `wrangler.toml` — keep the two in sync; `wrangler.toml` is the source of
  truth for app origins.
- Only `GET`/`HEAD` are allowed: the browser never writes to the bucket
  directly (all uploads go through this Worker at `upload.sporely.no`).
- R2 bucket CORS supports exact origins only — LAN-dev origins
  (`https://192.168.x.x:5173`) cannot be listed. That is acceptable: the web
  client falls back to a direct `<img src>` render when cache warming is
  CORS-blocked, so images still display; only the persistent cache warm is
  skipped on LAN dev.
- After changing the policy, purge the Cloudflare cache for
  `media.sporely.no` (previously cached responses may lack the CORS headers).

## Notes

- The Worker validates JWT signatures against Supabase JWKS by default.
- The upload key must begin with the JWT `sub` claim.
- The Worker updates storage tallies for original images and generated thumbnails. `image_count` counts original images only.

## Cloudflare Images Prototype

Stage 3 for the web client is intentionally left as a design note rather than a live code path here.

- Default flag: `USE_CLOUDFLARE_IMAGES_PROCESSING=false`
- Intended behavior when enabled:
  - accept the original upload bytes at the Worker
  - resize and encode full-size and thumbnail derivatives through Cloudflare Images
  - store only transformed outputs in R2
  - account quota/storage against stored transformed bytes, not the incoming original bytes
- Not implemented here because the binding and account-side Cloudflare Images configuration are not available in this local repository.

If we later add the binding, the Worker should keep JWT/path-prefix enforcement unchanged and gate the new branch behind the flag so the current R2-only path remains canonical by default.
