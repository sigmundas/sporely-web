import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { getVariantPath, imageExtensionForMimeType, buildObservationImageStoragePath, buildObservationImageRowPayload, buildWorkerUploadError } from './images.js'
import { classifyQueueSyncError, IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE } from './sync-queue.js'
import { buildCreateMarker } from './queue-create.js'
import { normalizeIngestMethod } from './observation-shapes.js'
import * as syncKeyModule from './sync-key.js'
import { toCloudVisibility } from './visibility.js'
import { normalizeObservationGeography } from './observation-geography.js'
import { sanitizeQueuedLocationProvenance } from './location-provenance.js'

const source = fs.readFileSync(new URL('./sync-queue.js', import.meta.url), 'utf8')
// Execute the production functions, replacing only external services/storage.
// Each pass gets a fresh runtime; only structured-cloned queue bytes survive.
function functionSource(name) {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm'))
  assert.ok(start >= 0, `Missing production function ${name}`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(end > start)
  return source.slice(start, end).replace(/^export /, '')
}
const functions = [
  '_normalizeQueueUserId', '_queueUserFromItem', '_isArrayBuffer', '_blobFromStoredBytes',
  '_blobToStoredBytes', '_normalizeQueuedImages', '_serializeQueuedImageForStorage',
  '_persistPreparedQueuedImage', '_queuedImageReservation', '_fetchRemoteObservationState',
  '_finalizeSyncedQueueItem', '_runSyncQueue',
  '_needsQueuedSyncKeys', '_withQueuedSyncKeys', '_ensureQueuedSyncKeys', 'shouldAttemptRemoteRecovery',
  'pickRecoveredRemoteObservationId', '_findRemoteObservationForQueueItem', '_freezeCreateMarker',
  '_verifyMissingQueuedReservation', '_fieldsWrittenAfterInsert',
].map(functionSource).join('\n')

function fixture({ count = 1, thumb = true, savedId = true, unprepared = false, methods = null, remoteRows = true } = {}) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: 40 + i, sort_order: i, storage_path: `user/123/${i}.webp`,
  }))
  // With remoteRows=false nothing is reserved yet; reservations append rows.
  const remote = remoteRows ? rows : []
  let queue = {
    id: 1, ts: 1, userId: 'user', remoteObservationId: 123,
    obsPayload: { user_id: 'user' },
    imageEntries: rows.map(row => ({
      ...(unprepared ? { blobBytes: new Uint8Array([1, 2, 3]).buffer, blobType: 'image/jpeg' }
        : { uploadBytes: new Uint8Array([1, 2, 3]).buffer, uploadType: 'image/webp' }),
      uploadMeta: { upload_mode: 'reduced', quality_profile: 'standard' },
      variantBytes: thumb && !unprepared ? { thumb: new Uint8Array([4, 5]).buffer } : null,
      variantTypes: { thumb: 'image/webp' },
      reservedImageId: savedId ? row.id : null,
      ...(methods ? { ingestMethod: methods[row.sort_order] } : {}),
    })),
  }
  const objects = new Set()
  const uploads = [], keyWrites = [], successes = [], checks = [], reservations = [], removals = []
  let failUpload = false, failHead = false, omitThumb = false
  let reserve = async () => { assert.fail('existing reservation must be reused') }
  const noop = () => {}
  async function pass() {
    const context = vm.createContext({
      Blob, ArrayBuffer, Uint8Array, crypto, console: { info: noop, warn: noop, error: noop },
      ...syncKeyModule, buildObservationImageRowPayload, toCloudVisibility, normalizeObservationGeography, sanitizeQueuedLocationProvenance,
      // These items have no identity to write: a one-phase create marker.
      buildCreateMarker,
      isBlob: value => value instanceof Blob,
      normalizeIngestMethod,
      getVariantPath, imageExtensionForMimeType, buildObservationImageStoragePath, classifyQueueSyncError,
      _cloudPlanCache: new Map(),
      canSyncOnCurrentConnection: () => true,
      canPerformCloudMutation: () => ({ allowed: true }),
      getSharedAuthSession: async () => ({ user: { id: 'user' } }),
      _readQueueItems: async () => queue ? [structuredClone(queue)] : [],
      _updateQueueItem: async (id, update) => {
        queue = structuredClone(update(structuredClone(queue)))
        return structuredClone(queue)
      },
      _deleteQueueItem: async () => {
        for (const row of remote) {
          assert.ok(objects.has(row.storage_path), 'must retain bytes until full exists')
          if (thumb) assert.ok(objects.has(getVariantPath(row.storage_path, 'thumb')))
        }
        queue = null
      },
      _setQueueSyncStatus: async (id, stage, extras = {}) => { Object.assign(queue, { syncStage: stage, syncErrorMessage: extras.syncErrorMessage ?? null }) },
      _markQueueItemBlocked: async (id, reason, extras = {}) => { Object.assign(queue, extras, { syncStage: 'blocked' }) },
      _isBlockedQueueItem: () => false,
      _queueKeyForUser: () => 'queue:user',
      _debugQueue: noop, startUploadForegroundService: noop, updateUploadForegroundService: noop,
      _persistQueuedObservationIdentifications: async () => {},
      takeQueuedTaxonomySelection: payload => ({ databasePayload: payload, selection: null }),
      fetchCloudPlanProfile: async () => ({ uploadMode: 'reduced', qualityProfile: 'standard' }),
      prepareImageVariants: async blob => ({ uploadBlob: blob, variants: thumb ? { thumb: new Blob(['thumb']) } : {}, uploadMeta: {} }),
      reserveObservationImage: payload => reserve(payload),
      deleteObservationMedia: async paths => { removals.push(['media', paths]) },
      uploadPreparedObservationImageVariants: async (image, path, options) => {
        assert.ok(queue.imageEntries.every(entry => entry.uploadBytes || entry.blobBytes))
        uploads.push({ path, id: options.imageId })
        assert.equal(await image.uploadBlob.arrayBuffer().then(bytes => bytes.byteLength), 3)
        if (failUpload?.status) throw buildWorkerUploadError(failUpload.status, JSON.stringify({ error: failUpload.code, message: failUpload.message }))
        if (failUpload) throw new TypeError('Failed to fetch')
        objects.add(path)
        if (image.variants?.thumb && !omitThumb) objects.add(getVariantPath(path, 'thumb'))
      },
      verifyWorkerObjectExists: async path => {
        checks.push(path)
        if (failHead) throw new Error('Worker HEAD failed: 503')
        return objects.has(path)
      },
      syncObservationMediaKeys: async (id, path) => { keyWrites.push(path) },
      // No update(): any metadata PATCH on retry/recovery would throw here.
      supabase: { from: table => ({
        select() { return this }, eq() { return this }, is() { return this },
        limit: async () => ({ data: [{ id: 123 }], error: null }),
        order: async () => { assert.equal(table, 'observation_images'); return { data: structuredClone(remote), error: null } },
        // Like the real client: awaitable, but without a .catch method.
        delete: () => ({ eq: (column, id) => ({ then: resolve => { removals.push(['row', id]); resolve({ error: null }) } }) }),
        update: patch => ({ eq: (column, id) => ({ then: resolve => { removals.push(['patch', id, patch]); resolve({ error: null }) } }) }),
      }) },
      notifyQueueChanged: noop, notifySyncSuccess: result => successes.push(result),
      _scheduleSyncRetry: noop,
    })
    vm.runInContext(functions, context)
    await context._runSyncQueue()
  }
  return {
    rows, remote, objects, uploads, keyWrites, successes, checks, reservations, removals, pass,
    // Records each reservation payload and creates the remote row it inserts.
    acceptReservations() {
      let nextId = 90
      reserve = async payload => {
        reservations.push(structuredClone(payload))
        const row = { id: nextId++, sort_order: payload.sort_order, storage_path: payload.storage_path }
        remote.push(row)
        return row
      }
    },
    get queue() { return queue },
    failUploads(value) { failUpload = value }, failHeads(value) { failHead = value },
    omitThumbnail(value) { omitThumb = value },
    markPresent(index, withThumb = thumb) {
      objects.add(rows[index].storage_path)
      if (withThumb) objects.add(getVariantPath(rows[index].storage_path, 'thumb'))
    },
  }
}

for (const savedId of [true, false]) {
  test(`reservation-only restart uploads and retains durable bytes on failure (saved ID: ${savedId})`, async () => {
    const f = fixture({ savedId })
    // Old clients may already have persisted the incorrect completion hint.
    f.queue.completedImageIndexes = [0, 99]
    f.failUploads(true)
    await f.pass()
    assert.deepEqual(f.uploads, [{ path: f.rows[0].storage_path, id: 40 }])
    assert.deepEqual([...new Uint8Array(f.queue.imageEntries[0].uploadBytes)], [1, 2, 3])
    assert.deepEqual([...new Uint8Array(f.queue.imageEntries[0].variantBytes.thumb)], [4, 5])
    assert.equal(f.queue.syncStage, 'retrying')
    assert.equal(f.keyWrites.length, 0)
    f.failUploads(false)
    await f.pass()
    assert.equal(f.queue, null)
    assert.equal(f.uploads.length, 2)
    assert.equal(f.rows.length, 1)
  })
}

test('full present / thumbnail absent is repaired on restart', async () => {
  const f = fixture()
  f.markPresent(0, false)
  await f.pass()
  assert.equal(f.uploads.length, 1)
  assert.ok(f.objects.has(getVariantPath(f.rows[0].storage_path, 'thumb')))
  assert.equal(f.queue, null)
})

test('full and thumbnail present reconcile stale queue without upload or duplicate rows', async () => {
  const f = fixture()
  f.markPresent(0)
  await f.pass()
  assert.equal(f.uploads.length, 0)
  assert.equal(f.rows.length, 1)
  assert.equal(f.queue, null)
  assert.equal(f.successes[0].reason, 'remote-reconcile')
})

test('multi-image restart skips verified image and uploads reserved-only image', async () => {
  const f = fixture({ count: 2 })
  f.markPresent(0)
  await f.pass()
  assert.deepEqual(f.uploads, [{ path: f.rows[1].storage_path, id: 41 }])
  assert.equal(f.queue, null)
  assert.equal(f.rows.length, 2)
})

test('prepared full-only image reconciles without requiring a historical thumbnail', async () => {
  const f = fixture({ thumb: false })
  f.markPresent(0)
  await f.pass()
  assert.equal(f.queue, null)
  assert.equal(f.uploads.length, 0)
  assert.ok(f.checks.every(path => !path.includes('thumb_')))
})

test('unknown legacy variants are prepared and re-uploaded before finalization', async () => {
  const f = fixture({ unprepared: true })
  f.markPresent(0, false)
  await f.pass()
  assert.equal(f.uploads.length, 1)
  assert.equal(f.queue, null)
})

test('ambiguous HEAD preserves queue bytes and resumes when connectivity returns', async () => {
  const f = fixture()
  f.markPresent(0)
  f.failHeads(true)
  await f.pass()
  assert.ok(f.queue.imageEntries[0].uploadBytes)
  assert.equal(f.queue.syncStage, 'retrying')
  assert.equal(f.keyWrites.length, 0)
  f.failHeads(false)
  await f.pass()
  assert.equal(f.queue, null)
})

test('final confirmation refuses deletion if upload returns but expected thumbnail is absent', async () => {
  const f = fixture()
  f.omitThumbnail(true)
  await f.pass()
  assert.ok(f.queue.imageEntries[0].uploadBytes)
  assert.equal(f.successes.length, 0)
  f.omitThumbnail(false)
  await f.pass()
  assert.equal(f.uploads.length, 2)
  assert.equal(f.queue, null)
})

const MIXED = ['native_picker', 'web_camera', 'sporely_camera']

test('ingest method survives prepared-byte replacement, upload retry and restart', async () => {
  const f = fixture({ count: 3, unprepared: true, savedId: false, remoteRows: false, methods: MIXED })
  f.acceptReservations()
  f.failUploads(true)
  await f.pass()
  // First image: prepared bytes replaced the original and the reservation was
  // persisted, then the upload failed. The method must still be on the entry.
  const [first] = f.queue.imageEntries
  assert.ok(first.uploadBytes, 'prepared bytes persisted')
  assert.equal(first.blobBytes, null)
  assert.equal(first.reservedImageId, 90)
  assert.equal(first.ingestMethod, 'native_picker')
  assert.deepEqual(f.queue.imageEntries.map(entry => entry.ingestMethod), MIXED)

  f.failUploads(false)
  await f.pass()
  assert.equal(f.queue, null)
  // One reservation per image, each with its own method; the retry reused the
  // persisted reservation instead of re-sending metadata.
  assert.deepEqual(f.reservations.map(r => [r.sort_order, r.ingestMethod]), [
    [0, 'native_picker'], [1, 'web_camera'], [2, 'sporely_camera'],
  ])
})

const REFUSALS = [
  { status: 401, code: 'token_expired', message: 'JWT has expired' },
  { status: 403, code: 'profile_missing', message: 'This account has no profile; uploads are refused' },
  { status: 408, code: 'request_timeout', message: 'Request timed out' },
  { status: 413, code: 'storage_quota_exceeded', message: 'This account has reached its storage limit' },
  { status: 415, code: 'unsupported_media_type', message: 'Only raster image uploads are supported' },
  { status: 429, code: 'rate_limited', message: 'Too many requests; try again in a minute' },
]
for (const refusal of REFUSALS) {
  test(`a ${refusal.status} ${refusal.code} refusal deletes nothing and the next try uses the same row and key`, async () => {
    const f = fixture({ unprepared: true, savedId: false, remoteRows: false, methods: ['system_camera'] })
    f.acceptReservations()
    f.failUploads(refusal)
    await f.pass()
    assert.deepEqual(f.removals, [])
    assert.equal(f.remote.length, 1)
    assert.equal(f.queue.imageEntries[0].reservedImageId, 90)
    assert.deepEqual([...new Uint8Array(f.queue.imageEntries[0].uploadBytes)], [1, 2, 3])
    assert.equal(f.queue.syncStage, 'retrying')
    assert.equal(f.queue.syncErrorMessage, `Worker upload failed (${refusal.status} ${refusal.code}): ${refusal.message}`)

    f.failUploads(false)
    await f.pass()
    assert.equal(f.queue, null)
    assert.equal(f.reservations.length, 1)
    assert.equal(f.reservations[0].ingestMethod, 'system_camera')
    assert.equal(f.remote.length, 1)
    assert.equal(f.uploads.length, 2)
    assert.deepEqual(f.uploads[0], f.uploads[1])
    assert.deepEqual(f.removals, [])
  })
}

for (const code of ['payload_too_large', 'image_too_large_for_plan']) {
  test(`a 413 ${code} refusal blocks the item with the explanation and deletes nothing`, async () => {
    const f = fixture({ unprepared: true, savedId: false, remoteRows: false })
    f.acceptReservations()
    f.failUploads({ status: 413, code, message: 'Upload exceeds 10 bytes' })
    await f.pass()
    assert.equal(f.queue.syncStage, 'blocked')
    assert.equal(f.queue.blockedReason, IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE)
    assert.equal(f.queue.syncErrorCode, 'image_too_large_for_plan')
    assert.equal(f.queue.imageEntries[0].reservedImageId, 90)
    assert.ok(f.queue.imageEntries[0].uploadBytes)
    assert.deepEqual(f.removals, [])
  })
}

// Removing an item from the queue, as the bin button on its card does.
async function discard(item, { row = { id: 90, storage_path: 'user/123/0.webp' }, exists = false, allowed = true } = {}) {
  const log = []
  const pending = []
  const removedFor = []
  // Answers only a query for this row under the item's own find.
  const filters = {}
  const query = { select() { return this }, eq(key, value) { filters[key] = value; return this }, is() { return this }, limit: async () => ({ data: row && row.id === filters.id && (row.observation_id ?? 123) === filters.observation_id ? [row] : [], error: null }) }
  const context = vm.createContext({
    console: { warn() {} },
    BLOCKED_QUEUE_STAGE: 'blocked',
    _deleteQueueItem: async id => { log.push(['item', id]); return structuredClone(item) },
    notifyQueueChanged() {},
    _trackQueueOperation: promise => { pending.push(promise); return promise },
    canPerformCloudMutation: () => ({ allowed }),
    supabase: { from: () => query },
    verifyWorkerObjectExists: async () => { if (exists instanceof Error) throw exists; return exists },
    removeImageRowWithoutPicture: async id => { log.push(['row', id]) },
  })
  vm.runInContext(['_isBlockedQueueItem', 'deleteQueuedObservation', '_removeDiscardedReservations'].map(functionSource).join('\n'), context)
  await context.deleteQueuedObservation(`queued-${item.id}`, { onPhotoRowsRemoved: id => removedFor.push(id) })
  await Promise.all(pending)
  assert.deepEqual(removedFor, log.some(([kind]) => kind === 'row') ? [123] : [])
  return log
}
const blockedItem = { id: 7, remoteObservationId: 123, syncStage: 'blocked', imageEntries: [{ reservedImageId: 90 }, { reservedImageId: null }] }

test('removing a blocked item removes its reserved row only when the file is confirmed missing', async () => {
  assert.deepEqual(await discard(blockedItem), [['item', 7], ['row', 90]])
  assert.deepEqual(await discard(blockedItem, { exists: true }), [['item', 7]])
  assert.deepEqual(await discard(blockedItem, { exists: new Error('Worker HEAD failed: 401') }), [['item', 7]])
  assert.deepEqual(await discard(blockedItem, { row: null }), [['item', 7]])
  // A row of another find is never touched.
  assert.deepEqual(await discard(blockedItem, { row: { id: 90, observation_id: 124, storage_path: 'x' } }), [['item', 7]])
  assert.deepEqual(await discard({ ...blockedItem, remoteObservationId: null }), [['item', 7]])
  assert.deepEqual(await discard(blockedItem, { allowed: false }), [['item', 7]])
  assert.deepEqual(await discard({ ...blockedItem, syncStage: 'uploading-image' }), [['item', 7]])
})

test('lost reservation response is recovered without a second insert or metadata PATCH', async () => {
  // The row (already carrying ingest_method from its insert) exists remotely
  // but the local ID write was lost: reuse it; reserve() would assert.fail.
  const f = fixture({ count: 2, savedId: false, methods: ['web_file_picker', 'unknown'] })
  await f.pass()
  assert.equal(f.queue, null)
  assert.deepEqual(f.uploads.map(upload => upload.id), [40, 41])
  assert.equal(f.reservations.length, 0)
})

test('legacy queue entries without ingest method reserve with null provenance', async () => {
  const f = fixture({ unprepared: true, savedId: false, remoteRows: false })
  f.acceptReservations()
  await f.pass()
  assert.equal(f.queue, null)
  assert.equal(f.reservations.length, 1)
  assert.equal(f.reservations[0].ingestMethod, null)
})
