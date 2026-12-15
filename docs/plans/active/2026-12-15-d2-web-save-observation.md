# D2: the web client saves through `save_observation` (2026-12-15)

Sync-integrity milestone D, package D2 (sporely-py
`docs/plans/active/2026-12-14-sync-integrity-audit.md` §9). The contract is D0
revision 4.1 (sporely-py `docs/plans/active/2026-12-14-d0-save-observation-contract.md`);
the server is D1 (sporely-web #96). Builds on B1 (#94, `diffObservationScalars`).

**Release constraint.** The web app runs against the production database,
which has no `save_observation` until D4. Nothing from D2 merges or deploys
before D4's migration is live; Cloudflare branch previews of this work cannot
save until then. There is no fallback to the old writes (owner: no
compatibility layers).

## Current stage

**Stage 1a — done (this PR):** `src/save-observation.js`, the client side of
the RPC, with no UI change.
- One attempt, one mutation id; identical resends after a transport failure,
  a lost answer or `40P01`/`40001`, at most 3; then `settle_save_attempt`.
- A changeable refusal or a 429 after an ambiguous delivery is settled first
  (D0 §3.4); input errors are final; a reused id is an unknown outcome.
- Outcomes: `saved`, `conflict` (current row), `refused`, `rate_limited`
  (`retryAfterSeconds`, `reason`), `abandoned`, `error`, `unknown`. The
  client never sleeps on a 429 itself.
- `identityForSave`: `set_sporely` (provider tuple; `fallback:
  'external_unresolved'` for non-Sporely evidence), `set_external_unresolved`,
  `clear`, each with the whole name.
- Verification: `src/save-observation.test.js` (23 cases, fake client), and
  `supabase/tests/save_observation_client_test.sh`, which drives the module
  through the real `@supabase/supabase-js` against the isolated stack:
  updated, replay, conflict, an identity clear, settle and a late delivery,
  `invalid_input`, and a real 429 from the save budget. It found one client
  rule the fake could not: a taxon replacement must carry the assessment
  pair (D0 §4.4).

**Next: stage 1b — the detail screen.**
- `DETAIL_SELECT` loads `row_version`; the form keeps the version it shows.
- `_save` makes one `save_observation` call: the B1 scalar diff, the identity
  (from `_applyDetailIdentification`'s inputs), and the assessment pair with
  a taxon change. The separate `set_observation_identification_v2` call and
  the PATCH go.
- `_persistDetailAiSelection` (AI selection unit, plus identity and
  assessment when the name changes) and `_persistDetailLocation`
  (`set_point`; `annotate_point` for a same-point provenance or country
  correction) use the same call.
- **Conflict UX:** adopt the returned row. A control the user did not touch
  takes the server's value; a field both changed keeps the user's value and
  is listed in the message ("changed elsewhere: …"), so the next Save is an
  explicit decision. Never resend automatically.
- `rate_limited`: a message with the wait; `save_budget` blocks every save in
  this tab until then. `refused` (taxon not in the active release) and the
  D0 §3.3 errors get their own messages (i18n, nb/en).
- Deletions (plan §8): item 17 (whole-form echo; already narrowed by B1) and
  the web part of item 6 on these paths: `_removeMissingObservationColumnsFromPatch`
  (`find_detail.js:681`) and its loops (`:1612`–`:1624`, `:4880`–`:4895`),
  the read-side 42703 fallbacks (`:698`, `:725`–`:800`, `DETAIL_SELECT_LEGACY`),
  and `setObservationLocation`'s legacy UPDATE branch
  (`location-provenance.js:257`).
- Verification: unit tests for the conflict merge; the DB-backed check
  extended to the location operations; screenshots of the conflict message
  for the owner.

**Stage 2 — the offline queue.** `sync-queue.js` replays identity changes
through `set_observation_identification_v2` (`:824`). A queued edit becomes a
persisted attempt (mutation id and expected version stored with it); a
restored queue settles an attempt it cannot prove is still current before
sending anything new (D0 §3.4). Queue inserts (creation) stay direct; the
identity of a new observation follows D0 §10 (phase 2 only at version 1).

**Stage 3 — the rest.** Remove `taxonomy-v2.js`'s narrow fallback
(`set_observation_selected_taxon_v2` when the atomic RPC is missing, `:397`,
`:485`) and the queue's column-drop retries (`sync-queue.js:606`, `:1439`,
`:1443`). The media-key fills (`images.js:1660`; `image_key`/`thumb_key` are
server-owned, not versioned) and `_delete` stay direct writes: deletion has
its own design (D0 §9), and D5 decides the table grant.

## Write-site inventory (2026-12-15, at #96 + #94)

| Site | Kind | Trigger | D2 stage |
|---|---|---|---|
| `find_detail.js` `_save` (`:4725`; PATCH `:4872`, `:4893`) | edit | Save button | 1b |
| `find_detail.js` `_applyDetailIdentification` (`:1446`, RPC `set_observation_identification_v2`) | edit | Save with a taxon change, AI selection | 1b |
| `find_detail.js` `_persistDetailAiSelection` (`:1537`; PATCH `:1606`, `:1620`) | edit | AI selection | 1b |
| `find_detail.js` `_persistDetailLocation` (`:3839`, RPC `set_observation_location`) | edit | map pick | 1b |
| `location-provenance.js` `setObservationLocation` legacy UPDATE (`:257`) | edit | RPC missing | 1b (deleted) |
| `sync-queue.js` `_persistQueuedTaxonomyIdentity` (`:824`) | edit (RPC) | queue replay | 2 |
| `sync-queue.js` `_runSyncQueue` insert (`:1435`) and retries (`:606`, `:1439`, `:1443`) | create | queue replay | stays; retries deleted in 3 |
| `taxonomy-v2.js` `persistObservationTaxonomySelection` (`:397`) | edit (RPC) | fallback | 3 (deleted) |
| `images.js` `syncObservationMediaKeys` (`:1660`), `find_detail.js:5619`, `:2452` | edit (server-owned keys) | photos | stays |
| `find_detail.js` `_delete` (`:4960`) | delete | delete button | stays (deletion design) |

No web code reads `row_version` yet.
