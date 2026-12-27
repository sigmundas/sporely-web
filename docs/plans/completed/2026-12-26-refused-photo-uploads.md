# Refused photo uploads: report the real reason, delete nothing by accident (2026-12-26)

**Status: implemented 2026-12-27; live on the web once its pull request is
merged, in Android with its next release.** Bug fix in the web app (and so in
Android). No schema, Worker or contract change.

## What was built, where it differs from the stages below

- Stage 2 marks the row deleted (`deleted_at`), as the app does for any photo,
  instead of a hard `DELETE`: the desktop then sees the row go. Storage keys
  are random, so the removed row cannot block a later upload.
- The row is removed before its picture, so a live row never loses its picture
  to a failed clean-up. This also settles the question about retired keys.
- An "adopted row" cannot occur on the find page: each added photo gets a new
  key in the same call.
- Stage 1's check: removing a blocked item from the queue left its reserved row
  behind. It is now marked deleted when the file is confirmed missing. Offline
  or signed out, the empty row stays (known limit).
- The upload error carries `status`, `code` and `reason`; the find page shows
  the reason.
- Known limit: a refusal that is not about size (a full storage quota, for
  example) is still retried by the queue, now with its reason on the card.
- Known limit: a queued photo blocked as too large for the plan has no "try
  again" after an upgrade to Pro. This already applied when the app itself
  found it too large.

## The problem

When the upload Worker refuses a photo (an HTTP 4xx), the clean-up runs

    await supabase.from('observation_images').delete().eq('id', …).catch(() => {})

in `src/sync-queue.js` (`_runSyncQueue`) and twice in
`src/screens/find_detail.js` (adding a photo to a find). A Supabase query is
awaitable but has no `.catch` method (checked with the installed
`supabase-js` 2.116.0), so this line throws a `TypeError`. Then:

- the `DELETE` is never sent, and the lines after it do not run;
- **the `TypeError` replaces the real error.** The Worker answers
  `413 payload_too_large`, which `classifyQueueSyncError` would show as a
  blocked item with an explanation. Instead the item counts as a temporary
  failure and is retried, with the same refusal each time;
- on the find page the user sees a technical message instead of the reason.

No photo is lost: the queue keeps the bytes and the reserved row. The queue
test does not see this because its stand-in `delete()` returns a real promise,
which has `.catch`.

## Why the obvious fix is wrong

Making the `DELETE` work would start deleting rows that today survive. "4xx"
is not one case: 401 (session expired), 408 and 429 (too many uploads) pass
with time, and 403 can mean a missing profile or a key mismatch. The row may
also be one the queue adopted, and a hard delete leaves the desktop no trace
to read.

## Stage 1. The queue deletes nothing

In the queue's 4xx branch, remove the media delete, the row delete and the
clearing of `reservedImageId`; let the upload error through unchanged. The
next try finds the reserved row and uploads to the same key, which is what
already happens after a network error.

- 413: blocked, with the existing "too large" message.
- Other answers: today's retry rules, now with the real message stored.
- An item blocked for size can still be removed by the user as today. Check
  what that does with the reserved row, so that no empty photo stays behind.

*Done when* `sync-queue-recovery.test.js`, with a stand-in that has no
`.catch` (like the real client), shows for 401, 403, 408, 413, 415 and 429: no
row or media delete, the bytes and reservation kept, the real message stored,
413 blocked, and 401 and 429 followed by success with one row and the same
key. The three source-text tests in `sync-queue.test.js` that demand the
clean-up are replaced by these.

## Stage 2. Adding a photo on the find page

There is no queue here, so a refused photo would leave an empty row.

- Remove the row only if this call created it and the refusal is final for
  this file (400, 413, 415), or the probe has shown that an object is missing.
  Send it as an ordinary awaited `delete()` and read the returned `error`;
  record a failed clean-up without hiding the upload error.
- For any other answer keep the row, as after an unclear network error.
- Before writing it, check that deleting the media first does not retire the
  key of a row that is then kept (media key retirement,
  `2026-10-20-media-key-retirement-and-cloud-copy-delete.md`).

*Done when* tests cover each answer, a failed clean-up and an adopted row, and
the user sees the real reason.

## Stage 3. Keep it from coming back

One test that fails when `.catch(` follows a `supabase.from(` or
`supabase.rpc(` chain anywhere in `src/`. A search of `src/` on 2026-12-26
found only the three above.

## Review and release

Stages 1 and 2 change when rows are deleted: Codex review before merging.
Merging deploys the web app; Android gets it with its next release. Smoke test
with stubbed answers, not by sending oversized files to production.
