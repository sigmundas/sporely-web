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

## Stages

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

**Stage 1b — done:** the detail screen saves through `save_observation`.
- The owner read loads `row_version` and has no column-missing fallback.
- `_save`, `_persistDetailAiSelection` and `_persistDetailLocation` each make
  one call through `_sendDetailSave`: the B1 scalar diff (never a name
  column); the identity unit only when it differs from the row's, built by
  `identityForSave` after the resolver, always with its AI group and the
  Red List pair (null where none is proposed, D0 §4.4); a `set_point` for a
  hand-placed point. A moved point can move `row_version` by two.
- **Conflict** (and an `abandoned` settle): `planDetailConflictMerge`
  (`src/detail-save-conflict.js`) adopts the server's value into every
  control the user did not touch, keeps the user's edits, and the message
  names the fields both sides changed. Nothing is resent; the next Save is
  checked against the newer row.
- **Other answers:** a `save_budget` 429 pauses detail saves for its
  `Retry-After`; an unknown outcome is kept and settled before the next save
  of that observation (if it landed, the page shows the row instead of
  sending); refusals, the privacy quota, the upgrade stop and a suspended
  account have their own messages (en, nb, sv, de).
- Deleted: the owner read's fallback and `DETAIL_SELECT_LEGACY`, the PATCH
  column-drop retries, `_applyDetailIdentification` and
  `IdentificationUnavailableError` (plan deletion items 6 and 17, web).
  `setObservationLocation` and `persistObservationIdentification` stay for
  the offline queue (stage 2) and lose their fallbacks in stage 3.
- Codex review (`gpt-6.2-sol`), 8 findings, all verified and fixed: each
  save captures its observation, version and row before the first await and
  applies an answer only while that find is still shown (Save re-enabled in
  `finally`); conflicts merge against the live controls, so unsaved typing
  is never overwritten, and a replayed or settled row is reconciled the same
  way; the taxon compares the whole identity unit, not the label; a rejected
  AI candidate records only the five AI-history columns, and a search pick
  carries no stale prediction's AI fields or assessment; unknown attempts
  are kept per owner and observation and settled even by a Save with
  nothing new; 429 pauses are owner-wide (`save_budget`, also from a settle)
  or per observation (`taxon_rate`); a map-pick conflict refreshes the point
  and asks to place it again; `enrichment_refused` saves the rest and says
  the name was not changed.
- Verification: 1598 web unit tests pass (`detail-save-sparse-patch`
  rewritten against the RPC, plus conflict, pause, unknown-outcome, refusal
  and location tests; `detail-save-conflict.test.js`); the DB-backed client
  check adds a real `set_point`. No layout change: the new messages use the
  existing toast.

**Stage 2 — done: the offline queue creates in two phases (D0 §10).**
- `src/queue-create.js` (pure): `buildCreateMarker` freezes, before anything
  is sent, phase 1 (the INSERT; with a phase 2 the name, identity unit, Red
  List pair and `species_guess` are sent empty) and phase 2 (the
  `identityForSave` request, the Red List pair, expected version 1, its
  mutation id). `classifyFoundRow` decides a row found by `sync_key` against
  the frozen marker (adopt, adopt and run phase 2, settle phase 2 first, or
  review); `reclassifyPhase2` decides after a `conflict` or `abandoned`
  (done, a fresh attempt while still version 1 as phase 1 left it, or
  review). A plain-name capture has one phase.
- `sync-queue.js`: the identity is resolved once, at freeze time. The INSERT
  is never repeated automatically: an attempt with an unknown outcome is
  looked up by key on the next pass (as is a `23505` on the key index); a
  definite error clears the attempt. Nothing found is **create uncertain**:
  blocked until the user picks Upload again (finds card, same key) or
  deletes it. Phase 2 goes through `saveObservation` with the persisted id;
  `dispatchedAt` is persisted before each dispatch, and an attempt
  dispatched by an earlier pass is settled, never resent (D0 §3.6 rule 2).
  `save_budget` 429s pause every save of the owner (localStorage), a
  `taxon_rate` 429 only the item; input errors block the item. A refused
  phase 2 keeps the chosen name (owner decision, 2026-12-16): one more save,
  a new attempt at version 1, writes it as a plain name (`clear` with the
  name, no concept), and a toast asks the user to choose the taxon again
  (en, nb, sv, de). The DB-backed check runs that save on the real server.
  Its Codex review (`gpt-6.2-astra`), 5 findings, all fixed: the refused
  taxon's assessment is withheld (the pair is sent NULL, D0 §4.4); a row
  another client gave the refused concept since is done, with no refusal
  reported; with no name to keep the toast says so; an older item's row
  that already carries the name without a guess is recognised; and a second
  consumer's stale adoption resumes instead of blocking an item another tab
  moved on (no test: the interleaving cannot be forced in the harness).
- Deleted with the old path: `_persistQueuedTaxonomyIdentity`,
  `_adoptObservationBySyncKey`, `_reconcileObservationIdentity`, the
  identity-state helpers, `taxonomyWriteTargets`/`taxonomyIdentityDone`
  bookkeeping (kept only to mark an old item's identity done), and the
  INSERT's column-drop retries (`captured_at`, `is_draft`/
  `location_precision`, `_retryObservationInsertWithoutProvenance`): a frozen
  payload is sent as frozen. `queue-identity-durability.test.js` tested the
  removed writer; its properties (the tuple survives, a failed resolution
  keeps the identifier) are now queue tests.
- Items queued by an older version get a marker on their next pass; one
  already INSERTed with its name keeps that payload as phase 1.
- Verification: `node --test src/` 1631 pass after the review fixes (the queue harness's fake
  cloud now implements receipts, `row_version`, release refusal and the
  assessment rule; new: `queue-create.test.js`, new and rewritten queue
  cases, the finds card); the DB-backed client check adds the creation path against the real
  server: phase 2 writes exactly the units `phase2UnitsState` predicts,
  under both release outcomes, and a refused phase 2 writes nothing.
- Contract: a new section in `docs/supabase-sync-contract.md` covers stages
  1b and 2 (with the same text going to sporely-py when this PR merges).
- Codex challenge (`gpt-6.2-astra`), 16 findings, verified:
  - **Fixed (11):** a legacy item linked before D1 is verified against its
    row before phase 2 and sent at the row's version, never blindly at 1
    (a pre-D1 edit reads version 1); the INSERT and each phase-2 dispatch
    are claimed in the IndexedDB transaction that reads them, and passes
    are serialised across tabs with Web Locks where available; the queue
    database is version 2, so an older build cannot consume a two-phase
    item; Upload again on an older item sends the two-phase INSERT and keeps
    the old payload to recognise a late delivery; `not_owner` from a settle
    blocks the item instead of halting the queue; a reused id is persisted
    before anything else and never settled; markers are frozen only with a
    committed key and queue updates are strict-durability; `08xxx`,
    `40003` and `57P01`-`57P03` are ambiguous; a one-phase adoption
    compares the name, assessment and `species_guess` too, and
    `species_guess` uses the server's trim set; a 429 before a settle keeps
    its wait; the 25-day attempt deadline settles instead of sending; a
    queued card that turns create-uncertain is rebuilt, and Upload again
    during a pass schedules another. Each has a regression test (the
    concurrent-pass test fails with the claim removed).
  - **Not changed:** a refused phase 2 uploaded the find without a name
    (since changed by the owner's decision of 2026-12-16, above); the
    pre-key keyless duplicate path,
    the capture screens not sending the Red List pair, the comparator's
    date normalisation of text columns, separate pause stores for the
    detail page and the queue, and no request timeouts are pre-existing and
    left for follow-ups; replaying a receipt after a later edit elsewhere is
    correct for the queue, which keeps no baseline.

**Stage 3 — done: the superseded fallbacks are gone.**
- `taxonomy-v2.js`: `persistObservationTaxonomySelection` (the narrow
  `set_observation_selected_taxon_v2` writer), `persistObservationIdentification`
  (`set_observation_identification_v2`) and `isUnavailableIdentificationRpc`.
- `location-provenance.js`: `setObservationLocation` with its legacy
  coordinate UPDATE, `buildSetObservationLocationArgs`,
  `isMissingLocationProvenanceError`, `withoutLocationProvenance` and
  `SET_OBSERVATION_LOCATION_RPC`.
- The queue's INSERT column-drop retries went with stage 2 (a frozen payload
  is sent as frozen).
- Tests: `atomic-identification.test.js` and the writer cases in
  `taxonomy-v2.test.js` and `location-provenance.test.js` are removed; the
  capture-identity cases now check the phase-2 identity (`identityForSave`).
  No production code names the old RPCs any more.
- Kept, as planned: the media-key fills (`image_key`/`thumb_key` are
  server-owned and not versioned), `_delete` (deletion has its own design,
  D0 §9; D5 decides the table grant), and the non-owner detail views'
  column-missing read fallbacks (reads, not writes).
- Verification: `node --test src/` 1617 pass; ESLint adds nothing. After the
  second review: 1622 pass, and the DB-backed client check passes.

**Second Codex challenge (`gpt-6.2-astra`) of the stage-2 fixes and stage 3,**
14 findings and one low, verified:
- **Fixed (11):** a legacy item gets phase 2 only at version 1 with the
  units as its INSERT left them (values restored at a later version go to
  review); every phase-2 answer updates the marker only while it holds the
  attempt it answers, so a second consumer's stale answer reloads instead
  of replacing a newer attempt; a pre-key item whose keyless INSERT could
  not be linked is create uncertain instead of INSERTed again under a key;
  `PGRST0xx` (no database connection) is ambiguous; a recorded legacy
  target counts as done only with the INSERT's name, assessment and
  `species_guess`; a busy lock, an enqueue during a pass and Upload again
  each schedule another pass; a blocked upgrade of the queue database fails
  and is retried instead of hanging; adoption treats a reused id from
  settle as decided by the row; every 429 an answer carries is kept, by
  scope, in the queue and on the detail page; a failed key backfill is
  retried; the detail page stores its attempt id before dispatch, so a
  reload settles it before the next save (a stage 1b gap); queue changes
  are broadcast to the other tabs. Each has a test.
- **Not changed:** a marker from the first stage-2 commit without
  `firstDispatchedAt` (never released); the deadline inside one call
  (seconds); a deterministic INSERT rejection still halts the pass, as every
  queue error did before; the comparator's date normalisation of text
  columns (pre-existing).

**Release.** #97 stays a draft until D4. At merge, the contract section
"Web observation writes through `save_observation` (D2)" goes to sporely-py
unchanged.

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
