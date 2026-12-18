// Stage 8 (sync-key identity): web/Android key creation and adoption.
//
// A fake cloud enforces the per-owner sync_key indexes and answers with the
// real constraint names. The real images.js inserts and the real queue
// processor run against it; only storage, auth and media are replaced.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

import { supabase } from './supabase.js'
import {
  buildObservationImageRowPayload, buildObservationImageStoragePath, getVariantPath, imageExtensionForMimeType,
  insertObservationImage, normalizeMediaKey, reserveObservationImage, syncObservationMediaKeys,
} from './images.js'
import { CreateUncertainError, CREATE_UNCERTAIN_CODE, classifyQueueSyncError, _fieldsWrittenAfterInsert, _withQueuedSyncKeys } from './sync-queue.js'
import { identityForSave, newMutationId, saveObservation, settleSaveAttempt } from './save-observation.js'
import { buildCreateMarker, classifyFoundRow, isDefiniteInsertFailure, phase1Image, phase2UnitsState, reclassifyPhase2, rowHoldsRefusedIdentity, sameColumns } from './queue-create.js'
import { normalizeIngestMethod } from './observation-shapes.js'
import * as syncKeyModule from './sync-key.js'
import {
  EXTERNAL_TAXONOMY_IDENTITY_CAPABILITY, TAXONOMY_IDENTITY_CAPABILITY, TAXON_IDENTITY_COLUMNS, isProvenSporelySelection,
  resolveExternalTaxonomySelection, takeQueuedTaxonomySelection, taxonIdentityPatchForSelection,
} from './taxonomy-v2.js'
import { toCloudVisibility } from './visibility.js'
import { normalizeObservationGeography } from './observation-geography.js'
import { sanitizeQueuedLocationProvenance } from './location-provenance.js'

const { SYNC_KEY_INDEXES, isSyncKey } = syncKeyModule
const USER = 'user-1'

const OBSERVATION_NULL_DEFAULTS = [
  'genus', 'species', 'common_name', 'species_guess', 'red_list_category', 'red_list_categories_json',
  ...TAXON_IDENTITY_COLUMNS, 'selected_sporely_taxon_id',
]

function fakeCloud() {
  const tables = { observations: [], observation_images: [] }
  const calls = []
  const injections = []
  let nextId = 100
  // inject(fn): fn(op) may return { error } to answer instead of the server,
  // or { lose: true } to apply the write and then lose the response.
  const inject = fn => injections.push(fn)
  // timestamptz filters compare instants, as Postgres does.
  const same = (a, b) => String(a) === String(b)
    || (/T\d\d:/.test(String(a)) && /T\d\d:/.test(String(b)) && Date.parse(a) === Date.parse(b))
  const matches = (row, filters) => filters.every(([column, value]) => (value === null ? row[column] == null : same(row[column], value)))
  function from(table) {
    const q = { table, filters: [], op: 'select', payload: null, limit: null }
    function run() {
      const op = { ...q, payload: q.payload && structuredClone(q.payload) }
      calls.push(op)
      for (const fn of injections) {
        const result = fn(op)
        if (result?.error) return { data: null, error: result.error }
        if (result?.lose) { apply(); return { data: null, error: { message: 'TypeError: Failed to fetch' } } }
      }
      return apply()
    }
    function apply() {
      const rows = tables[table] || (tables[table] = [])
      if (q.op === 'insert') {
        const payload = q.payload
        if (payload.sync_key && rows.some(row => row.user_id === payload.user_id && row.sync_key === payload.sync_key)) {
          return {
            data: null,
            error: {
              code: '23505',
              message: `duplicate key value violates unique constraint "${SYNC_KEY_INDEXES[table]}"`,
              details: 'Key (user_id, sync_key)=(…) already exists.',
            },
          }
        }
        const row = { id: nextId++, deleted_at: null, ...structuredClone(payload) }
        // The version trigger (D0 §2): every INSERT starts at 1. A real
        // select('*') returns every column: those the INSERT left out read
        // back as their NULL defaults.
        if (table === 'observations') {
          for (const column of OBSERVATION_NULL_DEFAULTS) if (!(column in row)) row[column] = null
          row.row_version = 1
        }
        rows.push(row)
        return { data: structuredClone(row), error: null }
      }
      if (q.op === 'update') {
        for (const row of rows.filter(candidate => matches(candidate, q.filters))) Object.assign(row, structuredClone(q.payload))
        return { data: null, error: null }
      }
      if (q.op === 'delete') {
        for (const row of rows.filter(candidate => matches(candidate, q.filters))) rows.splice(rows.indexOf(row), 1)
        return { data: null, error: null }
      }
      const found = rows.filter(row => matches(row, q.filters)).map(row => structuredClone(row))
      return { data: q.single ? found[0] || null : found.slice(0, q.limit ?? found.length), error: null }
    }
    const builder = {
      insert(payload) { q.op = 'insert'; q.payload = payload; return builder },
      update(payload) { q.op = 'update'; q.payload = payload; return builder },
      delete() { q.op = 'delete'; return builder },
      select() { return builder },
      eq(column, value) { q.filters.push([column, value]); return builder },
      is(column, value) { q.filters.push([column, value]); return builder },
      order() { return builder },
      limit(count) { q.limit = count; return builder },
      single() { q.single = true; return Promise.resolve(run()) },
      maybeSingle() { q.single = true; return Promise.resolve(run()) },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject) },
      catch() { return Promise.resolve(run()) },
    }
    return builder
  }
  // RPCs are mutations too. save_observation and settle_save_attempt follow
  // D0 §3 and §3.6 on the fake rows: receipts per mutation id, the version
  // check, the identity actions of §4.1, the release decision of §4.2 (the
  // concepts in `excludedConcepts` are not in the active release) and the
  // assessment rule of §4.4.
  const receipts = new Map()
  const excludedConcepts = new Set()
  async function rpc(name, params) {
    const op = { op: 'rpc', table: name, payload: structuredClone(params), filters: [] }
    calls.push(op)
    let lose = false
    for (const fn of injections) {
      const result = fn(op)
      if (result?.error) return { data: null, error: result.error }
      if (result?.lose) lose = true
    }
    const response = applyRpc(name, params)
    return lose ? { data: null, error: { message: 'TypeError: Failed to fetch' } } : response
  }
  const IDENTITY = ['genus', 'species', 'common_name', 'selected_sporely_taxon_id', 'taxon_identity_state',
    'taxon_identity_source_system', 'taxon_identity_namespace', 'taxon_identity_external_id', 'taxon_identity_raw_external_id']
  function unitFor(identity, fallback) {
    const p = identity.provider || {}
    const tuple = identity.provider
      ? [p.source_system, p.namespace, p.external_id, p.raw_external_id ?? null]
      : [null, null, null, null]
    const state = identity.action === 'set_sporely' && !fallback ? 'sporely_v2'
      : (identity.action === 'clear' ? null : 'external_unresolved')
    const concept = state === 'sporely_v2' ? identity.sporely_taxon_id : null
    const values = [identity.genus, identity.species, identity.common_name, concept, state, ...(state ? tuple : [null, null, null, null])]
    return Object.fromEntries(IDENTITY.map((column, i) => [column, values[i] ?? null]))
  }
  const sameUnit = (row, unit) => IDENTITY.every(column => String(row[column] ?? '') === String(unit[column] ?? ''))
  function applyRpc(name, params) {
    const row = tables.observations.find(candidate => String(candidate.id) === String(params.p_observation_id))
    const receipt = receipts.get(params.p_mutation_id)
    if (!row || row.user_id !== USER) return { data: null, error: { code: '42501', hint: 'not_owner', message: 'not owner' } }
    if (name === 'settle_save_attempt') {
      if (receipt) return { data: { status: 'receipt', original: receipt, row: structuredClone(row) }, error: null }
      const abandoned = { status: 'abandoned', acknowledged_row_version: row.row_version }
      receipts.set(params.p_mutation_id, abandoned)
      return { data: { status: 'abandoned', row: structuredClone(row) }, error: null }
    }
    if (name !== 'save_observation') return { data: null, error: null }
    if (receipt) return { data: { status: 'replay', original: receipt, row: structuredClone(row) }, error: null }
    if (row.row_version !== params.p_expected_row_version) {
      return { data: { status: 'conflict', reason: 'version', row: structuredClone(row) }, error: null }
    }
    const patch = { ...params.p_changes }
    let outcome = 'none'
    const identity = params.p_identity
    if (identity) {
      const requested = unitFor(identity, false)
      const replacement = !sameUnit(row, requested)
      if (replacement && !('red_list_category' in patch && 'red_list_categories_json' in patch)) {
        return { data: null, error: { code: '22023', hint: 'invalid_input', message: 'a replacement needs the assessment' } }
      }
      let unit = requested
      outcome = 'applied'
      if (identity.action === 'set_sporely' && excludedConcepts.has(String(identity.sporely_taxon_id))) {
        if (identity.fallback === 'external_unresolved') {
          unit = unitFor(identity, true)
          outcome = 'preserved_unresolved'
        } else {
          const refused = { status: 'refused', reason: 'not_in_release', identity_outcome: 'refused', release_id: 'r1', acknowledged_row_version: row.row_version }
          receipts.set(params.p_mutation_id, refused)
          return { data: { ...refused, row: structuredClone(row) }, error: null }
        }
      }
      if (!sameUnit(row, unit)) {
        Object.assign(patch, unit)
        const genus = String(unit.genus ?? '').trim()
        const species = String(unit.species ?? '').trim()
        patch.species_guess = genus && species ? `${genus} ${species}` : null
      }
    }
    const changed = Object.entries(patch).some(([column, value]) => JSON.stringify(row[column] ?? null) !== JSON.stringify(value ?? null))
    Object.assign(row, patch)
    if (changed) row.row_version += 1
    const status = changed ? 'updated' : 'no_change'
    const saved = { status, identity_outcome: outcome, release_id: 'r1', acknowledged_row_version: row.row_version }
    receipts.set(params.p_mutation_id, saved)
    return { data: { ...saved, row: structuredClone(row) }, error: null }
  }
  const isMutation = call => call.op === 'update' || call.op === 'delete' || call.op === 'rpc'
  return {
    tables, calls, inject, from, rpc, receipts, excludedConcepts,
    inserts: table => calls.filter(call => call.op === 'insert' && call.table === table),
    rpcs: name => calls.filter(call => call.op === 'rpc' && call.table === name),
    patches: () => calls.filter(isMutation),
    // Every write other than an insert must be the real media-key writer's
    // PATCH of this item's own observation (the normal upload step).
    assertOnlyOwnMediaKeyPatches(obsId) {
      for (const call of calls.filter(isMutation)) {
        assert.equal(call.op, 'update', 'no delete')
        assert.equal(call.table, 'observations', 'no image row is ever PATCHed')
        assertConditionalCoverFill(call, obsId)
      }
    },
  }
}

// A queue cover write sets both keys in one UPDATE, only where both are NULL.
function assertConditionalCoverFill(call, obsId = null) {
  assert.equal(call.op, 'update')
  assert.equal(call.table, 'observations')
  assert.deepEqual(Object.keys(call.payload).sort(), ['image_key', 'thumb_key'])
  assert.deepEqual(call.filters, [['id', obsId ?? call.filters[0][1]], ['image_key', null], ['thumb_key', null]])
}

async function withCloud(cloud, fn) {
  const original = { from: supabase.from, rpc: supabase.rpc }
  supabase.from = cloud.from
  supabase.rpc = cloud.rpc
  try { return await fn() } finally { Object.assign(supabase, original) }
}

const missingColumn = column => ({ code: 'PGRST204', message: `Could not find the '${column}' column of 'observation_images' in the schema cache` })

// ── images.js ───────────────────────────────────────────────────────────────

test('reserveObservationImage: every fallback payload keeps the same sync_key', async () => {
  const cloud = fakeCloud()
  const key = '1b4e28ba-2fa1-41d2-883f-0016d3cca427'
  let call = 0
  cloud.inject(op => {
    if (op.op !== 'insert') return null
    call++
    if (call === 1) return { error: missingColumn('ingest_method') }
    if (call === 2) return { error: missingColumn('ai_crop_is_custom') }
    return null
  })
  const row = await withCloud(cloud, () => reserveObservationImage({
    observation_id: 7, user_id: USER, sync_key: key, storage_path: `${USER}/7/a.webp`, ingestMethod: 'web_camera',
  }))
  const inserts = cloud.inserts('observation_images')
  assert.equal(inserts.length, 3)
  assert.deepEqual(inserts.map(insert => insert.payload.sync_key), [key, key, key])
  assert.equal('ingest_method' in inserts[1].payload, false)
  assert.equal('ai_crop_is_custom' in inserts[2].payload, false)
  assert.equal(row.sync_key, key)
  assert.equal('desktop_id' in inserts[0].payload, false)
})

test('reserveObservationImage mints a key for a direct upload that has none', async () => {
  const cloud = fakeCloud()
  await withCloud(cloud, () => reserveObservationImage({ observation_id: 7, user_id: USER, storage_path: `${USER}/7/a.webp` }))
  assert.ok(isSyncKey(cloud.inserts('observation_images')[0].payload.sync_key))
})

test('insertObservationImage: base, crop-only and upload-meta fallbacks all keep sync_key', async () => {
  const cloud = fakeCloud()
  const key = '2b4e28ba-2fa1-41d2-883f-0016d3cca427'
  let call = 0
  cloud.inject(op => {
    if (op.op !== 'insert') return null
    call++
    if (call === 1) return { error: missingColumn('upload_mode') }
    if (call === 2) return { error: missingColumn('ai_crop_x1') }
    return null
  })
  await withCloud(cloud, () => insertObservationImage({ observation_id: 7, user_id: USER, sync_key: key, storage_path: `${USER}/7/a.webp` }))
  const inserts = cloud.inserts('observation_images')
  assert.equal(inserts.length, 3)
  assert.deepEqual(inserts.map(insert => insert.payload.sync_key), [key, key, key])
  assert.equal('ai_crop_x1' in inserts[2].payload, false, 'last attempt is the base payload')
})

test('reserveObservationImage adopts a landed reservation and returns its reserved storage_path', async () => {
  const cloud = fakeCloud()
  const key = '3b4e28ba-2fa1-41d2-883f-0016d3cca427'
  const image = { observation_id: 7, user_id: USER, sync_key: key, image_type: 'field', sort_order: 0 }
  cloud.inject(op => (op.op === 'insert' && cloud.inserts('observation_images').length === 1 ? { lose: true } : null))
  await withCloud(cloud, async () => {
    await assert.rejects(reserveObservationImage({ ...image, storage_path: `${USER}/7/first.webp` }), error => /Failed to fetch/.test(error.message))
    const adopted = await reserveObservationImage({ ...image, storage_path: `${USER}/7/second.webp` })
    assert.equal(adopted.storage_path, `${USER}/7/first.webp`)
  })
  assert.equal(cloud.tables.observation_images.length, 1)
  assert.equal(cloud.patches().length, 0)
})

for (const [label, mutate, reason] of [
  ['differing content', row => { row.sort_order = 3 }, 'content'],
  ['another parent', row => { row.observation_id = 8 }, 'parent'],
  ['a tombstone', row => { row.deleted_at = '2026-10-16T00:00:00Z' }, 'deleted'],
]) {
  test(`reserveObservationImage fails visibly without PATCH when the adopted row has ${label}`, async () => {
    const cloud = fakeCloud()
    const key = '4b4e28ba-2fa1-41d2-883f-0016d3cca427'
    const image = { observation_id: 7, user_id: USER, sync_key: key, storage_path: `${USER}/7/a.webp`, sort_order: 0 }
    await withCloud(cloud, async () => {
      await reserveObservationImage(image)
      mutate(cloud.tables.observation_images[0])
      await assert.rejects(reserveObservationImage(image), error => error.code === 'sync_identity_conflict' && error.reason === reason)
    })
    assert.equal(cloud.patches().length, 0)
    assert.equal(cloud.tables.observation_images.length, 1)
  })
}

test('reserveObservationImage: other 23505, 23503 and 4xx answers are plain errors, never adoption', async () => {
  for (const error of [
    { code: '23505', message: 'duplicate key value violates unique constraint "observation_images_desktop_id_user_id_key"' },
    { code: '23503', message: 'insert or update on table "observation_images" violates foreign key constraint' },
    { code: '42501', message: 'new row violates row-level security policy' },
    { code: 'PGRST116', message: 'bad request', status: 400 },
  ]) {
    const cloud = fakeCloud()
    cloud.inject(op => (op.op === 'insert' ? { error } : null))
    await withCloud(cloud, async () => {
      await assert.rejects(
        reserveObservationImage({ observation_id: 7, user_id: USER, storage_path: `${USER}/7/a.webp` }),
        thrown => thrown === error,
      )
    })
    assert.equal(cloud.calls.filter(call => call.op === 'select').length, 0, `${error.code} must not look up a row to adopt`)
  }
})

// ── queue: keys on load ─────────────────────────────────────────────────────

test('items queued before keys gain stable keys on load; keyed items are untouched', () => {
  const legacy = {
    id: 1, syncInsertAttemptedAt: 5, obsPayload: { user_id: USER },
    imageEntries: [{ uploadBytes: null }, { uploadBytes: null }],
  }
  const keyed = _withQueuedSyncKeys(legacy)
  assert.ok(isSyncKey(keyed.obsPayload.sync_key))
  assert.ok(keyed.imageEntries.every(entry => isSyncKey(entry.syncKey) && entry.legacyRecoveryPending === true))
  assert.notEqual(keyed.imageEntries[0].syncKey, keyed.imageEntries[1].syncKey)
  assert.equal(keyed.legacyRecoveryPending, true, 'attempted before keys: one-time legacy lookup')
  // A second load keeps every key and returns the same object (no write).
  assert.equal(_withQueuedSyncKeys(keyed), keyed)
  // Never attempted / already linked items get keys but no legacy lookup.
  assert.equal(_withQueuedSyncKeys({ ...legacy, syncInsertAttemptedAt: null }).legacyRecoveryPending, undefined)
  assert.equal(_withQueuedSyncKeys({ ...legacy, remoteObservationId: 9 }).legacyRecoveryPending, undefined)
  // Raw Blob entries (oldest queue shape) keep their bytes.
  const blob = new Blob(['x'])
  const fromBlob = _withQueuedSyncKeys({ id: 2, obsPayload: { user_id: USER }, imageBlobs: [blob] })
  assert.equal(fromBlob.imageBlobs[0].blob, blob)
  assert.ok(isSyncKey(fromBlob.imageBlobs[0].syncKey))
})

test('enqueue mints the observation and image keys inside the queued item', () => {
  const source = fs.readFileSync(new URL('./sync-queue.js', import.meta.url), 'utf8')
  const start = source.indexOf('async function _enqueueObservation(')
  const chunk = source.slice(start, source.indexOf('\n}', start))
  assert.match(chunk, /obsPayload: \{ \.\.\.obsPayload, sync_key: ensureSyncKey\(obsPayload\?\.sync_key\) \}/)
  assert.match(chunk, /syncKey: ensureSyncKey\(entry\.syncKey\)/)
  assert.ok(chunk.indexOf('ensureSyncKey') < chunk.indexOf('store.add(queueItem)'))
})

// ── queue: the real processor against the fake cloud ────────────────────────

const queueSource = fs.readFileSync(new URL('./sync-queue.js', import.meta.url), 'utf8')
function functionSource(name) {
  const start = queueSource.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm'))
  assert.ok(start >= 0, `Missing production function ${name}`)
  // A closing brace alone on its line ends the function (`} = {}) {` does not).
  return queueSource.slice(start, queueSource.indexOf('\n}\n', start) + 2).replace(/^export /, '')
}
const processor = [
  '_normalizeQueueUserId', '_queueUserFromItem', '_isArrayBuffer', '_blobFromStoredBytes', '_blobToStoredBytes',
  '_normalizeQueuedImages', '_serializeQueuedImageForStorage', '_persistPreparedQueuedImage', '_queuedImageReservation',
  '_fetchRemoteObservationState', '_finalizeSyncedQueueItem', '_runSyncQueue', '_needsQueuedSyncKeys',
  '_withQueuedSyncKeys', '_ensureQueuedSyncKeys', 'shouldAttemptRemoteRecovery', 'pickRecoveredRemoteObservationId',
  '_findRemoteObservationForQueueItem', 'buildQueueStatusUpdate', '_markQueueItemBlocked', '_verifyMissingQueuedReservation',
  '_fieldsWrittenAfterInsert', '_persistQueuedObservationIdentifications', '_coverIsOwnFirstImage', '_resolveTaxonomyWriteTarget',
  '_saveOutcomeError', '_saveBudgetPauseUntil', '_recordSaveBudgetPause', '_savePauseMessage', '_activePhase2Pause',
  '_limitedOutcome', '_updateCreatePhase2', '_freezeCreateMarker', '_adoptCreatedObservation', '_runCreatePhase2',
  'recreateQueuedObservation', '_recordPhase2Limit', '_missingRemote', '_missingRemoteError', '_freshPhase2Attempt',
  '_readOwnObservation', '_rowHoldsLegacyTarget', '_verifyLegacyPhase2', '_readQueueItem', '_limitedOutcomes',
].map(functionSource).join('\n') + ['SAVE_BLOCKING_HINTS', 'SAVE_BUDGET_PAUSE_PREFIX', '_memorySaveBudgetPause', 'SAVE_ATTEMPT_DEADLINE_MS'].map(name => {
  const line = queueSource.match(new RegExp(`^const ${name} = .*$`, 'm'))
  assert.ok(line, `Missing production constant ${name}`)
  return `\n${line[0]}`
}).join('')

function queueHarness(cloud, item, overrides = {}) {
  let queue = structuredClone(item)
  const storage = overrides.storage || new Map()
  const objects = new Set()
  const uploads = []
  const successes = []
  let failUploads = false
  const noop = () => {}
  async function pass() {
    const context = vm.createContext({
      Blob, ArrayBuffer, Uint8Array, crypto, Date, Number, String, Object, Array, Set, Map, Error, Promise,
      console: { info: noop, warn: noop, error: noop, debug: noop },
      ...syncKeyModule, toCloudVisibility, normalizeObservationGeography, sanitizeQueuedLocationProvenance,
      localStorage: { getItem: key => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => storage.set(key, String(value)) },
      CreateUncertainError, CREATE_UNCERTAIN_CODE, identityForSave, newMutationId, saveObservation, settleSaveAttempt,
      buildCreateMarker, classifyFoundRow, isDefiniteInsertFailure, phase1Image, phase2UnitsState, reclassifyPhase2, rowHoldsRefusedIdentity, sameColumns, triggerSync: noop,
      isBlob: value => value instanceof Blob, normalizeIngestMethod,
      getVariantPath, imageExtensionForMimeType, buildObservationImageStoragePath, classifyQueueSyncError,
      BLOCKED_QUEUE_STAGE: 'blocked', _cloudPlanCache: new Map(),
      canSyncOnCurrentConnection: () => true,
      canPerformCloudMutation: () => ({ allowed: true }),
      getSharedAuthSession: async () => ({ user: { id: USER } }),
      _readQueueItems: async () => (queue ? [structuredClone(queue)] : []),
      _updateQueueItem: async (id, update) => {
        if (!queue) return null
        queue = structuredClone(update(structuredClone(queue)))
        return structuredClone(queue)
      },
      _deleteQueueItem: async () => { queue = null },
      _setQueueSyncStatus: async (id, stage, extras = {}) => { if (queue) Object.assign(queue, { syncStage: stage, ...extras }) },
      _isBlockedQueueItem: value => value?.syncStage === 'blocked',
      _queueKeyForUser: () => 'queue:user',
      _debugQueue: noop, _warnBlockedQueueItemOnce: noop,
      startUploadForegroundService: noop, updateUploadForegroundService: noop,
      // The real taxonomy extraction and identification writer (its RPC goes
      // to the fake cloud and is recorded); AI runs are recorded as writes.
      takeQueuedTaxonomySelection, isProvenSporelySelection, resolveExternalTaxonomySelection, taxonIdentityPatchForSelection,
      normalizeMediaKey,
      _isDebugQueueEnabled: () => false,
      saveIdentificationRun: async run => { cloud.calls.push({ op: 'rpc', table: 'saveIdentificationRun', payload: structuredClone(run), filters: [] }) },
      fetchCloudPlanProfile: async () => ({ uploadMode: 'reduced', qualityProfile: 'standard' }),
      prepareImageVariants: async blob => ({ uploadBlob: blob, variants: {}, uploadMeta: { upload_mode: 'reduced', quality_profile: 'standard' } }),
      reserveObservationImage, // the real one, against the fake cloud
      deleteObservationMedia: async () => {},
      uploadPreparedObservationImageVariants: async (image, path, options) => {
        if (failUploads) throw new TypeError('Failed to fetch')
        uploads.push({ path, id: options.imageId })
        overrides.duringUpload?.()
        objects.add(path)
      },
      verifyWorkerObjectExists: async path => objects.has(path),
      syncObservationMediaKeys, // the real writer: its PATCHes are recorded
      buildObservationImageRowPayload,
      supabase,
      notifyQueueChanged: noop, notifySyncSuccess: result => successes.push(result),
      _scheduleSyncRetry: noop,
      ...(overrides.context || {}),
    })
    vm.runInContext(processor, context)
    await withCloud(cloud, () => (overrides.run ? overrides.run(context) : context._runSyncQueue()))
  }
  // The user's "Upload again" on a create-uncertain item.
  async function recreate() {
    await queueHarness(cloud, null, { ...overrides, storage, run: async context => {
      context._updateQueueItem = async (id, update) => {
        queue = structuredClone(update(structuredClone(queue)))
        return structuredClone(queue)
      }
      await context.recreateQueuedObservation('queued-1')
    } }).pass()
  }
  return { pass, recreate, uploads, successes, storage, get queue() { return queue }, failUploads(value) { failUploads = value } }
}

const OBS_KEY = '5b4e28ba-2fa1-41d2-883f-0016d3cca427'
const IMG_KEY = '6b4e28ba-2fa1-41d2-883f-0016d3cca427'
function queuedItem(extra = {}) {
  return {
    id: 1, ts: 1, userId: USER, queueUserId: USER,
    obsPayload: { user_id: USER, sync_key: OBS_KEY, date: '2026-10-16', captured_at: '2026-10-16T10:00:00.000Z', notes: 'cap', visibility: 'public' },
    imageEntries: [{
      uploadBytes: new Uint8Array([1, 2, 3]).buffer, uploadType: 'image/webp',
      uploadMeta: { upload_mode: 'reduced', quality_profile: 'standard' }, syncKey: IMG_KEY,
    }],
    ...extra,
  }
}

test('queue: a lost observation INSERT response is never repeated; the row is looked up by key and adopted', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && cloud.inserts('observations').length === 1 ? { lose: true } : null))
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  assert.ok(h.queue.syncInsertAttemptedAt > 0, 'the attempt stays open')
  assert.equal(cloud.tables.observations.length, 1, 'the first POST landed')
  await h.pass()
  assert.equal(h.queue, null, 'finalized')
  const inserts = cloud.inserts('observations')
  assert.equal(inserts.length, 1, 'the INSERT is never repeated automatically (D0 §10)')
  assert.equal(inserts[0].payload.sync_key, OBS_KEY)
  assert.ok(!('desktop_id' in inserts[0].payload))
  assert.equal(cloud.tables.observations.length, 1, 'no duplicate')
  assert.equal(cloud.tables.observation_images.length, 1)
  assert.equal(cloud.tables.observation_images[0].observation_id, cloud.tables.observations[0].id)
  // The adopted row's fields are untouched; the only write after the insert
  // is the normal cover-image step on this item's own observation.
  assert.equal(cloud.tables.observations[0].notes, 'cap')
  cloud.assertOnlyOwnMediaKeyPatches(cloud.tables.observations[0].id)
})

test('queue: a lost INSERT whose row is not in the cloud is create-uncertain; only the user uploads it again', async () => {
  const cloud = fakeCloud()
  let failing = true
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && failing ? { error: { message: 'TypeError: Failed to fetch' } } : null))
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  failing = false
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE)
  await h.pass()
  assert.equal(cloud.inserts('observations').length, 1, 'never re-INSERTed automatically')
  await h.recreate()
  assert.notEqual(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncInsertAttemptedAt, null)
  await h.pass()
  assert.equal(h.queue, null, 'uploaded after the user chose to')
  assert.deepEqual(cloud.inserts('observations').map(insert => insert.payload.sync_key), [OBS_KEY, OBS_KEY], 'the same key')
  assert.equal(cloud.tables.observations.length, 1)
})

test('queue: a definite INSERT refusal leaves no open attempt, so the next pass may send it again', async () => {
  const cloud = fakeCloud()
  let refuse = true
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && refuse ? { error: { code: '57014', message: 'canceling statement due to statement timeout' } } : null))
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  assert.equal(h.queue.syncInsertAttemptedAt, null)
  refuse = false
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observations').length, 2)
  assert.equal(cloud.tables.observations.length, 1)
})

test('queue: a lost image reservation response is adopted and uploads to the reserved key', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'insert' && op.table === 'observation_images' && cloud.inserts('observation_images').length === 1 ? { lose: true } : null))
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  assert.equal(h.uploads.length, 0)
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.tables.observation_images.length, 1, 'one image row')
  assert.deepEqual(cloud.inserts('observation_images').map(insert => insert.payload.sync_key), [IMG_KEY, IMG_KEY])
  assert.deepEqual(h.uploads, [{ path: cloud.tables.observation_images[0].storage_path, id: cloud.tables.observation_images[0].id }])
  cloud.assertOnlyOwnMediaKeyPatches(cloud.tables.observations[0].id)
})

test('queue: an adopted observation that differs fails visibly, without PATCH, and keeps the item', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && cloud.inserts('observations').length === 1 ? { lose: true } : null))
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  cloud.tables.observations[0].notes = 'edited on another device'
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
  assert.equal(h.queue.remoteObservationId, undefined, 'not linked')
  assert.equal(cloud.patches().length, 0)
  assert.equal(cloud.tables.observations.length, 1)
  assert.equal(cloud.tables.observations[0].notes, 'edited on another device')
  assert.equal(cloud.tables.observation_images.length, 0)
})

test('queue: other 23505, 23503 and 4xx answers stay plain retryable errors', async () => {
  for (const error of [
    { code: '23505', message: 'duplicate key value violates unique constraint "observations_desktop_id_user_id_key"' },
    { code: '23503', message: 'insert or update on table "observations" violates foreign key constraint' },
    { code: '22P02', message: 'invalid input syntax', status: 400 },
  ]) {
    const cloud = fakeCloud()
    cloud.inject(op => (op.op === 'insert' ? { error } : null))
    const h = queueHarness(cloud, queuedItem())
    await h.pass()
    assert.equal(h.queue.syncStage, 'retrying', error.code)
    assert.equal(h.queue.remoteObservationId, undefined)
    assert.equal(cloud.calls.some(call => call.filters.some(([column]) => column === 'sync_key')), false, `${error.code} is not adoption`)
  }
})

const legacyObservation = (extra = {}) => ({
  id: 42, user_id: USER, sync_key: null, date: '2026-10-16', captured_at: '2026-10-16T10:00:00+00:00', notes: 'cap', visibility: 'public',
  image_key: null, thumb_key: null, selected_sporely_taxon_id: null, ...extra,
})
function legacyItem(extraPayload = {}) {
  const legacy = queuedItem({ syncInsertAttemptedAt: 5 })
  delete legacy.obsPayload.sync_key
  delete legacy.imageEntries[0].syncKey
  Object.assign(legacy.obsPayload, extraPayload)
  return legacy
}
const SELECTION = { capability: TAXONOMY_IDENTITY_CAPABILITY, sporelyTaxonId: '167' }

test('queue: a pre-key item links its equal keyless row and never writes it, across a retry', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyObservation())
  const before = structuredClone(cloud.tables.observations[0])
  const h = queueHarness(cloud, legacyItem())
  h.failUploads(true)
  await h.pass()
  assert.equal(h.queue.remoteObservationId, 42)
  assert.equal(h.queue.remoteObservationRecovery, 'legacy', 'the disposition is persisted with the link')
  h.failUploads(false)
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observations').length, 0, 'linked, not re-inserted')
  assert.equal(cloud.tables.observation_images[0].observation_id, 42, 'only a child row is added')
  assert.deepEqual(cloud.patches(), [], 'no PATCH, RPC or delete of any kind')
  assert.deepEqual(cloud.tables.observations[0], before, 'the matched observation is unchanged, cover included')
})

test('queue: a pre-key item that cannot link its keyless row is create uncertain; Upload again inserts a keyed row', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyObservation({ image_key: `${USER}/42/cover.webp`, thumb_key: `${USER}/42/thumb_cover.webp` }))
  const before = structuredClone(cloud.tables.observations[0])
  const h = queueHarness(cloud, legacyItem())
  await h.pass()
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE, 'its keyless INSERT may have landed: never a second row automatically')
  assert.equal(cloud.inserts('observations').length, 0)
  await h.recreate()
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.tables.observations.length, 2, 'a new keyed row, by the user\'s choice')
  assert.deepEqual(cloud.tables.observations[0], before, 'the existing cover values are untouched')
  cloud.assertOnlyOwnMediaKeyPatches(cloud.tables.observations[1].id)
})

test('queue: a pre-key item with a taxonomy identity to write is not linked; after Upload again phase 2 targets only its new row', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyObservation())
  const before = structuredClone(cloud.tables.observations[0])
  const h = queueHarness(cloud, legacyItem({ taxonomySelection: SELECTION }))
  await h.pass()
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE)
  await h.recreate()
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.tables.observations.length, 2)
  assert.deepEqual(cloud.tables.observations[0], before)
  const saves = cloud.rpcs('save_observation')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].payload.p_observation_id, cloud.tables.observations[1].id)
  assert.equal(saves[0].payload.p_expected_row_version, 1)
})

test('queue: a pre-key item with AI identification runs is not linked; its runs go to the row the user chose to create', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyObservation())
  const run = { service: 'artsorakel', requestFingerprint: 'f', status: 'success', results: [] }
  const h = queueHarness(cloud, legacyItem({ aiIdentificationRuns: [run] }))
  await h.pass()
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE)
  await h.recreate()
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.tables.observations.length, 2)
  const writes = cloud.rpcs('saveIdentificationRun')
  assert.deepEqual(writes.map(write => write.payload.observationId), [cloud.tables.observations[1].id])
})

test('fields written after the INSERT cover the cover keys and every taxonomy identity column', () => {
  const row = Object.fromEntries(['image_key', 'thumb_key', 'selected_sporely_taxon_id', ...TAXON_IDENTITY_COLUMNS].map(field => [field, 'x']))
  assert.deepEqual(_fieldsWrittenAfterInsert(row).sort(), Object.keys(row).sort())
  assert.deepEqual(_fieldsWrittenAfterInsert({ image_key: null, thumb_key: '', notes: 'n' }), [])
})

// Lose the keyed INSERT's response, change the landed row, then retry.
async function adoptAfterEdit(edit, payloadExtra = {}) {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && cloud.inserts('observations').length === 1 ? { lose: true } : null))
  const item = queuedItem()
  Object.assign(item.obsPayload, payloadExtra)
  const h = queueHarness(cloud, item)
  await h.pass()
  edit(cloud.tables.observations[0])
  const before = structuredClone(cloud.tables.observations[0])
  await h.pass()
  return { cloud, h, before }
}

test('queue: keyed adoption fails visibly, with no RPC or PATCH, when the taxonomy was changed elsewhere', async () => {
  const { cloud, h, before } = await adoptAfterEdit(row => {
    Object.assign(row, { selected_sporely_taxon_id: '999', taxon_identity_state: 'sporely_v2' })
  }, { taxonomySelection: SELECTION })
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
  assert.deepEqual(cloud.patches(), [], 'the real identification writer never ran')
  assert.deepEqual(cloud.tables.observations[0], before)
})

test('queue: keyed adoption fails visibly when a cover was set elsewhere', async () => {
  const { cloud, h, before } = await adoptAfterEdit(row => { row.image_key = 'x/cover.webp'; row.thumb_key = 'x/thumb_cover.webp' })
  assert.equal(h.queue.syncStage, 'blocked')
  assert.deepEqual(cloud.patches(), [])
  assert.deepEqual(cloud.tables.observations[0], before)
})

test('queue: keyed adoption of an untouched row at version 1 runs its own phase 2 once', async () => {
  const { cloud, h } = await adoptAfterEdit(() => {}, { taxonomySelection: SELECTION })
  assert.equal(h.queue, null)
  const saves = cloud.rpcs('save_observation')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].payload.p_observation_id, cloud.tables.observations[0].id)
  assert.equal(saves[0].payload.p_expected_row_version, 1)
  assert.equal(saves[0].payload.p_identity.sporely_taxon_id, 167)
  assert.equal(String(cloud.tables.observations[0].selected_sporely_taxon_id), '167')
  assert.equal(cloud.tables.observations.length, 1)
})

const identityOf = row => ({
  selected_sporely_taxon_id: row.selected_sporely_taxon_id,
  taxon_identity_state: row.taxon_identity_state,
  taxon_identity_external_id: row.taxon_identity_external_id,
})
const OTHER_IDENTITY = {
  selected_sporely_taxon_id: '999', taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
  taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '999', taxon_identity_raw_external_id: null,
}

test('queue: an identity written once is never rewritten; a later edit elsewhere survives a failed upload and retry', async () => {
  const cloud = fakeCloud()
  const item = queuedItem()
  item.obsPayload.taxonomySelection = SELECTION
  const h = queueHarness(cloud, item)
  h.failUploads(true)
  await h.pass()
  assert.equal(cloud.rpcs('save_observation').length, 1, 'own identity written once')
  assert.equal(h.queue.createMarker.phase2.done, true, 'the completed phase is persisted')
  Object.assign(cloud.tables.observations[0], OTHER_IDENTITY)
  cloud.tables.observations[0].row_version += 1
  const mutationsBefore = cloud.patches().length
  h.failUploads(false)
  await h.pass()
  assert.equal(h.queue, null, 'pending media work still completes')
  assert.equal(cloud.rpcs('save_observation').length, 1, 'no second identity save')
  assert.deepEqual(identityOf(cloud.tables.observations[0]), identityOf(OTHER_IDENTITY), "the other client's edit survives")
  for (const call of cloud.patches().slice(mutationsBefore)) assertConditionalCoverFill(call)
})

test('queue: a phase 2 refused definitely is sent again with a fresh id, and an edit elsewhere meanwhile is a conflict, not overwritten', async () => {
  const cloud = fakeCloud()
  let fail = true
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && fail ? { error: { code: '57014', message: 'canceling statement' } } : null))
  const item = queuedItem()
  item.obsPayload.taxonomySelection = SELECTION
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying', 'the save failed')
  const firstId = cloud.rpcs('save_observation')[0].payload.p_mutation_id
  assert.notEqual(h.queue.createMarker.phase2.mutationId, firstId, 'a definite failure ends that attempt')
  assert.equal(h.queue.createMarker.phase2.dispatchedAt, null)
  Object.assign(cloud.tables.observations[0], OTHER_IDENTITY)
  cloud.tables.observations[0].row_version += 1
  fail = false
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
  assert.deepEqual(identityOf(cloud.tables.observations[0]), identityOf(OTHER_IDENTITY))
  assert.equal(cloud.tables.observations[0].row_version, 2, 'nothing written by the conflicting save')
})

test('queue: an unchanged copy of a completed item adopts its equal populated rows; phase 2 is settled, not resent', async () => {
  const cloud = fakeCloud()
  const item = queuedItem()
  item.obsPayload.taxonomySelection = SELECTION
  const first = queueHarness(cloud, item)
  await first.pass()
  assert.equal(first.queue, null)
  const obs = cloud.tables.observations[0]
  assert.equal(String(obs.selected_sporely_taxon_id), '167')
  assert.ok(obs.image_key, 'the first item set its cover')
  const before = structuredClone(cloud.tables)
  const savesBefore = cloud.rpcs('save_observation').length
  const writesBefore = cloud.patches().filter(call => call.op !== 'rpc').length
  // The same queued item again (same observation and image keys, same identity).
  const copy = queueHarness(cloud, item)
  await copy.pass()
  assert.equal(copy.queue, null, 'adopted and finalized, not blocked')
  assert.equal(cloud.rpcs('save_observation').length, savesBefore, 'no second save')
  assert.equal(cloud.rpcs('settle_save_attempt').length, 1, 'its own phase-2 id is settled before adoption')
  assert.equal(cloud.patches().filter(call => call.op !== 'rpc').length, writesBefore, 'no PATCH or delete')
  assert.deepEqual(cloud.tables, before, 'no row created or changed')
  assert.deepEqual(copy.uploads.map(upload => upload.path), [cloud.tables.observation_images[0].storage_path], 'bytes go to the adopted reserved key')
})

test('queue: keyed adoption fails visibly when the populated cover is not this item\'s own first image', async () => {
  const cloud = fakeCloud()
  const item = queuedItem()
  const first = queueHarness(cloud, item)
  await first.pass()
  Object.assign(cloud.tables.observations[0], { image_key: `${USER}/x/other.webp`, thumb_key: `${USER}/x/thumb_other.webp` })
  const before = structuredClone(cloud.tables.observations[0])
  const mutationsBefore = cloud.patches().length
  const copy = queueHarness(cloud, item)
  await copy.pass()
  assert.equal(copy.queue.syncStage, 'blocked')
  assert.equal(cloud.patches().length, mutationsBefore)
  assert.deepEqual(cloud.tables.observations[0], before)
})

test('queue: a pre-key item whose keyless match differs is create uncertain, and the matched row is never written', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push({
    id: 42, user_id: USER, sync_key: null, date: '2026-10-16', captured_at: '2026-10-16T10:00:00+00:00', notes: 'another device', visibility: 'public',
  })
  const legacy = queuedItem({ syncInsertAttemptedAt: 5 })
  delete legacy.obsPayload.sync_key
  const h = queueHarness(cloud, legacy)
  await h.pass()
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE)
  await h.recreate()
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.tables.observations.length, 2)
  assert.equal(cloud.tables.observations[0].notes, 'another device', 'the matched row is never written')
  assert.ok(isSyncKey(cloud.tables.observations[1].sync_key))
  assert.equal(cloud.tables.observations[0].image_key, undefined, 'the matched row is not given our media')
  cloud.assertOnlyOwnMediaKeyPatches(cloud.tables.observations[1].id)
})

// ── queue: saved and pre-key image reservations (sparring findings 1 and 2) ──

const LINKED_OBS = 42
function linkedObservation() {
  return { id: LINKED_OBS, user_id: USER, sync_key: OBS_KEY, date: '2026-10-16', notes: 'cap', visibility: 'public' }
}
function imageRow(extra = {}) {
  return {
    id: 70, observation_id: LINKED_OBS, user_id: USER, sync_key: null, storage_path: `${USER}/${LINKED_OBS}/legacy.webp`,
    image_type: 'field', sort_order: 0, ai_crop_x1: null, ai_crop_y1: null, ai_crop_x2: null, ai_crop_y2: null,
    ai_crop_source_w: null, ai_crop_source_h: null, ai_crop_is_custom: false, upload_mode: 'reduced',
    source_width: null, source_height: null, stored_width: null, stored_height: null, stored_bytes: null,
    storage_exif_safe: false, deleted_at: null, ...extra,
  }
}
// An item linked before keys existed, whose image key is minted on load.
function preKeyImageItem(entryExtra = {}) {
  const item = queuedItem({ remoteObservationId: LINKED_OBS })
  delete item.imageEntries[0].syncKey
  Object.assign(item.imageEntries[0], entryExtra)
  return item
}
const legacyPath = `${USER}/${LINKED_OBS}/legacy.webp`

test('queue: a pre-key image reuses its own equal keyless row at its position', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(linkedObservation())
  cloud.tables.observation_images.push(imageRow())
  const h = queueHarness(cloud, preKeyImageItem())
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observation_images').length, 0)
  assert.deepEqual(h.uploads, [{ path: legacyPath, id: 70 }])
  cloud.assertOnlyOwnMediaKeyPatches(LINKED_OBS)
})

for (const [label, rows] of [
  ['differing crop metadata', [imageRow({ ai_crop_x1: 0.25, ai_crop_x2: 0.75 })]],
  ['ambiguous keyless rows', [imageRow(), imageRow({ id: 71, storage_path: `${USER}/${LINKED_OBS}/other.webp` })]],
]) {
  test(`queue: a pre-key image with ${label} leaves the existing row and media alone`, async () => {
    const cloud = fakeCloud()
    cloud.tables.observations.push(linkedObservation())
    cloud.tables.observation_images.push(...rows)
    const before = structuredClone(cloud.tables.observation_images)
    const h = queueHarness(cloud, preKeyImageItem())
    await h.pass()
    assert.equal(h.queue, null)
    const inserted = cloud.inserts('observation_images')
    assert.equal(inserted.length, 1, 'a fresh keyed row')
    assert.ok(isSyncKey(inserted[0].payload.sync_key))
    const fresh = cloud.tables.observation_images.find(row => row.sync_key === inserted[0].payload.sync_key)
    assert.deepEqual(h.uploads, [{ path: fresh.storage_path, id: fresh.id }])
    assert.ok(h.uploads.every(upload => !before.some(row => row.storage_path === upload.path)), 'no bytes written to an existing key')
    assert.deepEqual(cloud.tables.observation_images.filter(row => row.id !== fresh.id), before, 'existing rows unchanged')
    cloud.assertOnlyOwnMediaKeyPatches(LINKED_OBS)
  })
}

test('queue: a saved reservation that was tombstoned fails visibly without uploading or writing', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(linkedObservation())
  cloud.tables.observation_images.push(imageRow({ sync_key: IMG_KEY, deleted_at: '2026-10-16T12:00:00Z' }))
  const item = queuedItem({ remoteObservationId: LINKED_OBS })
  item.imageEntries[0].reservedImageId = 70
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
  assert.deepEqual(h.uploads, [])
  assert.equal(cloud.inserts('observation_images').length, 0)
  assert.equal(cloud.patches().length, 0, 'no observation media reference rewritten')
})

test('queue: a saved reservation under another observation fails visibly without uploading', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(linkedObservation())
  cloud.tables.observation_images.push(imageRow({ sync_key: IMG_KEY, observation_id: 99 }))
  const item = queuedItem({ remoteObservationId: LINKED_OBS })
  item.imageEntries[0].reservedImageId = 70
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.deepEqual(h.uploads, [])
  assert.equal(cloud.patches().length, 0)
})

test('queue: a saved reservation that no longer exists is reserved again with the same key', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(linkedObservation())
  const item = queuedItem({ remoteObservationId: LINKED_OBS })
  item.imageEntries[0].reservedImageId = 70
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue, null)
  const inserted = cloud.inserts('observation_images')
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0].payload.sync_key, IMG_KEY)
  const row = cloud.tables.observation_images[0]
  assert.deepEqual(h.uploads, [{ path: row.storage_path, id: row.id }])
  assert.notEqual(row.id, 70)
})

test('queue: a saved reservation whose sort_order changed keeps its reserved path', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(linkedObservation())
  cloud.tables.observation_images.push(imageRow({ sync_key: IMG_KEY, sort_order: 3 }))
  const item = queuedItem({ remoteObservationId: LINKED_OBS })
  item.imageEntries[0].reservedImageId = 70
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observation_images').length, 0)
  assert.deepEqual(h.uploads, [{ path: legacyPath, id: 70 }])
})

// ── queue: cover fills decided by the UPDATE; resolved identity recovery ─────

test('queue: a cover set elsewhere during the upload is never replaced', async () => {
  const cloud = fakeCloud()
  const other = { image_key: `${USER}/x/other.webp`, thumb_key: `${USER}/x/thumb_other.webp` }
  const h = queueHarness(cloud, queuedItem(), {
    // Another client sets the cover after this pass read the row.
    duringUpload: () => Object.assign(cloud.tables.observations[0], other),
  })
  await h.pass()
  assert.equal(h.queue, null, 'the upload itself still completes')
  assert.equal(cloud.tables.observations[0].image_key, other.image_key)
  assert.equal(cloud.tables.observations[0].thumb_key, other.thumb_key)
  for (const call of cloud.patches()) assertConditionalCoverFill(call, cloud.tables.observations[0].id)
})

test('queue: a partially populated cover is left exactly as it is', async () => {
  for (const partial of [{ image_key: `${USER}/x/only.webp`, thumb_key: null }, { image_key: null, thumb_key: `${USER}/x/thumb_only.webp` }]) {
    const cloud = fakeCloud()
    cloud.tables.observations.push({ ...linkedObservation(), ...partial })
    const h = queueHarness(cloud, queuedItem({ remoteObservationId: LINKED_OBS }))
    await h.pass()
    assert.equal(h.queue, null)
    assert.equal(cloud.tables.observations[0].image_key, partial.image_key)
    assert.equal(cloud.tables.observations[0].thumb_key, partial.thumb_key)
    for (const call of cloud.patches()) assertConditionalCoverFill(call, LINKED_OBS)
  }
})

test('queue: an empty cover is still filled with this item\'s own first image', async () => {
  const cloud = fakeCloud()
  const h = queueHarness(cloud, queuedItem())
  await h.pass()
  const image = cloud.tables.observation_images[0]
  assert.equal(cloud.tables.observations[0].image_key, normalizeMediaKey(image.storage_path))
  assert.equal(cloud.tables.observations[0].thumb_key, getVariantPath(normalizeMediaKey(image.storage_path), 'thumb'))
})

const UNRESOLVED = {
  capability: EXTERNAL_TAXONOMY_IDENTITY_CAPABILITY, sporelyTaxonId: null, sourceSystem: 'nbic', namespace: 'nortaxa_taxon_id',
  externalId: '53482', rawExternalId: 'NBIC:53482', scientificName: 'Amanita muscaria', taxonRank: null,
}
const RESOLVED = { ...UNRESOLVED, capability: TAXONOMY_IDENTITY_CAPABILITY, sporelyTaxonId: '7821', resolvedFromExternalId: true }
function namedItem(selection = SELECTION) {
  const item = queuedItem()
  Object.assign(item.obsPayload, { genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp', taxonomySelection: selection })
  return item
}

// ── queue: creation in two phases (D2 stage 2, D0 §10) ──────────────────────

test('queue: a capture with an identity is INSERTed without a name, then phase 2 writes name and identity at version 1', async () => {
  const cloud = fakeCloud()
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue, null)
  const [insert] = cloud.inserts('observations')
  for (const column of ['genus', 'species', 'common_name']) assert.equal(insert.payload[column], null, `${column} is written by phase 2 only`)
  for (const column of ['selected_sporely_taxon_id', 'taxon_identity_state']) assert.ok(!(column in insert.payload))
  const [save] = cloud.rpcs('save_observation')
  assert.equal(save.payload.p_expected_row_version, 1)
  assert.deepEqual(save.payload.p_changes, { red_list_category: null, red_list_categories_json: null }, 'the assessment travels with the replacement (D0 §4.4)')
  assert.equal(save.payload.p_identity.action, 'set_sporely')
  const row = cloud.tables.observations[0]
  assert.equal(row.genus, 'Amanita')
  assert.equal(row.species_guess, 'Amanita muscaria')
  assert.equal(String(row.selected_sporely_taxon_id), '167')
  assert.equal(row.row_version, 2)
})

test('queue: a plain-name capture has no phase 2; its INSERT carries the name', async () => {
  const cloud = fakeCloud()
  const item = namedItem(null)
  delete item.obsPayload.taxonomySelection
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observations')[0].payload.genus, 'Amanita')
  assert.equal(cloud.rpcs('save_observation').length, 0)
  assert.equal(cloud.tables.observations[0].row_version, 1)
})

test('queue: the identity is resolved once and frozen with its mutation id before the INSERT', async () => {
  const resolutions = []
  const context = { resolveExternalTaxonomySelection: async selection => { resolutions.push(selection); return RESOLVED } }
  const cloud = fakeCloud()
  let fail = true
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && fail ? { error: { code: '57014', message: 'canceling statement' } } : null))
  const h = queueHarness(cloud, namedItem(UNRESOLVED), { context })
  await h.pass()
  const frozen = h.queue.createMarker
  assert.ok(frozen.frozenAt > 0)
  assert.equal(frozen.phase2.identity.sporely_taxon_id, 7821)
  assert.deepEqual(frozen.phase2.identity.provider, { source_system: 'nbic', namespace: 'nortaxa_taxon_id', external_id: '53482', raw_external_id: 'NBIC:53482' })
  assert.equal(frozen.phase2.identity.fallback, 'external_unresolved', 'external evidence survives a concept outside the release')
  fail = false
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(resolutions.length, 1, 'never resolved again')
  assert.equal(String(cloud.tables.observations[0].selected_sporely_taxon_id), '7821')
})

test('queue: a resolution that throws keeps the external identifier in phase 2', async () => {
  const context = { resolveExternalTaxonomySelection: async () => { throw new Error('resolver down') } }
  const cloud = fakeCloud()
  const h = queueHarness(cloud, namedItem(UNRESOLVED), { context })
  await h.pass()
  assert.equal(h.queue, null)
  const [save] = cloud.rpcs('save_observation')
  assert.equal(save.payload.p_identity.action, 'set_external_unresolved')
  const row = cloud.tables.observations[0]
  assert.equal(row.taxon_identity_state, 'external_unresolved')
  assert.equal(row.taxon_identity_external_id, '53482')
})

test('queue: a concept outside the release with provider evidence is kept as external_unresolved', async () => {
  const context = { resolveExternalTaxonomySelection: async () => RESOLVED }
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('7821')
  const h = queueHarness(cloud, namedItem(UNRESOLVED), { context })
  await h.pass()
  assert.equal(h.queue, null)
  const row = cloud.tables.observations[0]
  assert.equal(row.taxon_identity_state, 'external_unresolved')
  assert.equal(row.selected_sporely_taxon_id, null)
  assert.equal(row.genus, 'Amanita')
})

test('queue: a refused phase 2 keeps the chosen name as a plain name, uploads the find and says so', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue, null, 'the photos are uploaded')
  assert.equal(cloud.tables.observation_images.length, 1)
  const [refused, plain] = cloud.rpcs('save_observation')
  assert.equal(refused.payload.p_identity.action, 'set_sporely')
  assert.equal(plain.payload.p_identity.action, 'clear', 'the name alone, with no concept')
  assert.deepEqual([plain.payload.p_identity.genus, plain.payload.p_identity.species, plain.payload.p_identity.common_name], ['Amanita', 'muscaria', 'rød fluesopp'])
  assert.notEqual(plain.payload.p_mutation_id, refused.payload.p_mutation_id, 'a new attempt')
  assert.equal(plain.payload.p_expected_row_version, 1)
  const row = cloud.tables.observations[0]
  assert.deepEqual([row.genus, row.species, row.species_guess], ['Amanita', 'muscaria', 'Amanita muscaria'])
  assert.equal(row.selected_sporely_taxon_id ?? null, null)
  assert.equal(row.taxon_identity_state ?? null, null)
  assert.equal(h.successes[0].identityRefused, true)
})

test('queue: after a refusal, a lost answer to the plain-name save is recognised, never written twice', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  let seen = 0
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && ++seen === 2 ? { lose: true } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue, null)
  const saves = cloud.rpcs('save_observation')
  assert.equal(saves[1].payload.p_mutation_id, saves[2].payload.p_mutation_id, 'the plain-name save is resent under its id')
  assert.equal(cloud.tables.observations[0].row_version, 2, 'applied once')
})
test('queue: a lost phase-2 answer is resent with the same id and replayed, never applied twice', async () => {
  const cloud = fakeCloud()
  let lost = false
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && !lost ? (lost = true, { lose: true }) : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue, null)
  const saves = cloud.rpcs('save_observation')
  assert.equal(saves.length, 2)
  assert.equal(saves[0].payload.p_mutation_id, saves[1].payload.p_mutation_id)
  assert.equal(cloud.tables.observations[0].row_version, 2, 'applied once')
})

test('queue: a phase 2 dispatched by an earlier pass is settled, never sent again', async () => {
  for (const landed of [true, false]) {
    const cloud = fakeCloud()
    // Pass 1 sends phase 2 and every delivery loses its answer, and so does
    // every settle: the outcome stays unknown and the attempt dispatched.
    let blackout = true
    cloud.inject(op => (op.op === 'rpc' && blackout ? (landed && op.table === 'save_observation' ? { lose: true } : { error: { message: 'TypeError: Failed to fetch' } }) : null))
    const h = queueHarness(cloud, namedItem())
    await h.pass()
    assert.equal(h.queue.syncStage, 'retrying', `landed=${landed}`)
    assert.ok(h.queue.createMarker.phase2.dispatchedAt > 0)
    const sent = cloud.rpcs('save_observation').length
    blackout = false
    await h.pass()
    assert.equal(h.queue, null, `landed=${landed}`)
    const after = cloud.rpcs('save_observation').slice(sent)
    if (landed) {
      assert.equal(after.length, 0, 'the receipt settles it')
    } else {
      // Settled as abandoned: the row is still at version 1, as phase 1 left
      // it, so the same request goes as a new attempt with a fresh id.
      assert.equal(after.length, 1)
      assert.notEqual(after[0].payload.p_mutation_id, cloud.rpcs('save_observation')[0].payload.p_mutation_id)
    }
    assert.equal(cloud.tables.observations[0].genus, 'Amanita')
    assert.equal(cloud.tables.observations[0].row_version, 2)
  }
})

test('queue: a lost INSERT whose row already holds the phase-2 values is settled before it is adopted', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'insert' && op.table === 'observations' && cloud.inserts('observations').length === 1 ? { lose: true } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  // Another client of the same owner named the find exactly as phase 2 would.
  const phase2 = h.queue.createMarker.phase2
  Object.assign(cloud.tables.observations[0], {
    genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp', species_guess: 'Amanita muscaria',
    selected_sporely_taxon_id: 167, taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
    taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '167', taxon_identity_raw_external_id: null,
    red_list_category: null, red_list_categories_json: null, row_version: 2,
  })
  await h.pass()
  assert.equal(h.queue, null)
  assert.deepEqual(cloud.rpcs('settle_save_attempt').map(call => call.payload.p_mutation_id), [phase2.mutationId])
  assert.equal(cloud.rpcs('save_observation').length, 0)
  assert.equal(cloud.receipts.get(phase2.mutationId).status, 'abandoned', 'a late delivery of that id can never write')
})

test('queue: a save_budget 429 pauses every save of the owner, persisted, and resumes on its own', async () => {
  const cloud = fakeCloud()
  let limited = true
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && limited
    ? { error: { status: 'rate_limited', retry_after_seconds: 600, reason: 'save_budget' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  assert.match(h.queue.syncErrorMessage, /save limit/)
  assert.equal(h.queue.createMarker.phase2.dispatchedAt, null, 'a 429 is definite: no open delivery')
  assert.ok(Number(h.storage.get(`sporely-save-budget-pause:${USER}`)) > Date.now() + 500_000, 'owner-wide, persisted')
  limited = false
  const sent = cloud.rpcs('save_observation').length
  await h.pass()
  assert.equal(cloud.rpcs('save_observation').length, sent, 'nothing is sent before the pause ends')
  h.storage.set(`sporely-save-budget-pause:${USER}`, String(Date.now() - 1))
  await h.pass()
  assert.equal(h.queue, null)
  const saves = cloud.rpcs('save_observation')
  assert.equal(saves.at(-1).payload.p_mutation_id, saves[0].payload.p_mutation_id, 'the same request with the same id')
})

test('queue: a taxon_rate 429 waits only that item', async () => {
  const cloud = fakeCloud()
  let limited = true
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && limited
    ? { error: { status: 'rate_limited', retry_after_seconds: 30, reason: 'taxon_rate' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.ok(h.queue.createMarker.phase2.notBefore > Date.now())
  assert.equal(h.storage.size, 0, 'not owner-wide')
})

test('queue: an invalid identity is blocked visibly, not retried forever', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' ? { error: { code: '22023', hint: 'invalid_identity', message: 'bad identity' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'save_refused')
})

test('queue: classification keeps create-uncertain blocked and non-retryable', () => {
  const classified = classifyQueueSyncError(new CreateUncertainError())
  assert.equal(classified.isBlocked, true)
  assert.equal(classified.isRetryable, false)
  assert.equal(classified.syncErrorCode, CREATE_UNCERTAIN_CODE)
})

// ── Codex challenge of D2 stage 2: regression tests ─────────────────────────

// An item an older version INSERTed with its name (before D1 numbered rows),
// whose identity write was still pending.
function legacyLinkedItem(extra = {}) {
  const item = namedItem()
  return { ...item, remoteObservationId: LINKED_OBS, syncInsertAttemptedAt: 5, ...extra }
}
function legacyLinkedRow(extra = {}) {
  const row = {
    id: LINKED_OBS, user_id: USER, sync_key: OBS_KEY, date: '2026-10-16', captured_at: '2026-10-16T10:00:00.000Z',
    notes: 'cap', visibility: 'public', genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp', row_version: 1,
  }
  for (const column of OBSERVATION_NULL_DEFAULTS) if (!(column in row)) row[column] = null
  return { ...row, ...extra }
}

test('challenge 1: a legacy row edited before D1 still reads version 1, and is never overwritten', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyLinkedRow({ genus: 'Boletus', species: 'edulis', common_name: null, red_list_category: 'VU', ...OTHER_IDENTITY }))
  const before = structuredClone(cloud.tables.observations[0])
  const h = queueHarness(cloud, legacyLinkedItem())
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
  assert.equal(cloud.rpcs('save_observation').length, 0)
  assert.deepEqual(cloud.tables.observations[0], before)
})

test('challenge 1: a legacy row as its INSERT left it gets phase 2 at version 1 only; a later version is for review', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyLinkedRow())
  const h = queueHarness(cloud, legacyLinkedItem())
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.rpcs('save_observation')[0].payload.p_expected_row_version, 1)
  assert.equal(String(cloud.tables.observations[0].selected_sporely_taxon_id), '167')

  // The same values restored at a later version (bound, then cleared back).
  const later = fakeCloud()
  later.tables.observations.push(legacyLinkedRow({ row_version: 3 }))
  const h2 = queueHarness(later, legacyLinkedItem())
  await h2.pass()
  assert.equal(h2.queue.syncErrorCode, 'sync_identity_conflict')
  assert.equal(later.rpcs('save_observation').length, 0)
})

test('challenge 1: a legacy identity write that landed is recognised and not repeated', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyLinkedRow({
    selected_sporely_taxon_id: '167', taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
    taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '167',
  }))
  const h = queueHarness(cloud, legacyLinkedItem({ taxonomyWriteTargets: [SELECTION] }))
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.rpcs('save_observation').length, 0)
})

test('challenge 2: two concurrent passes send the INSERT and phase 2 once', async () => {
  const cloud = fakeCloud()
  const h = queueHarness(cloud, namedItem())
  await Promise.all([h.pass(), h.pass()])
  assert.equal(cloud.inserts('observations').length, 1)
  assert.equal(new Set(cloud.rpcs('save_observation').map(call => call.payload.p_mutation_id)).size, 1)
  assert.equal(cloud.tables.observations.length, 1)
})

test('challenge 3: the queue database is fenced from older versions by its version', () => {
  assert.match(queueSource, /const DB_VERSION = 2\n/)
  assert.match(queueSource, /indexedDB\.open\(DB_NAME, DB_VERSION\)/)
})

test('challenge 5: Upload again on an older item sends the two-phase INSERT and still recognises the old one', async () => {
  const cloud = fakeCloud()
  const item = namedItem()
  item.syncInsertAttemptedAt = 5 // an older version sent it with the name; its outcome is unknown
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue.syncErrorCode, CREATE_UNCERTAIN_CODE)
  assert.equal(h.queue.createMarker.phase1.genus, 'Amanita', 'the old payload, for recognition')
  await h.recreate()
  assert.equal(h.queue.createMarker.phase1.genus, null)
  assert.equal(h.queue.createMarker.priorPhase1[0].genus, 'Amanita')
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.inserts('observations')[0].payload.genus, null)
  assert.equal(cloud.tables.observations[0].genus, 'Amanita', 'written by phase 2')
})

test('challenge 8: a find deleted elsewhere while phase 2 is unresolved is blocked, not retried forever', async () => {
  const cloud = fakeCloud()
  let blackout = true
  cloud.inject(op => (op.op === 'rpc' && blackout ? { error: { message: 'TypeError: Failed to fetch' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.ok(h.queue.createMarker.phase2.dispatchedAt > 0)
  blackout = false
  cloud.tables.observations.splice(0, 1)
  await h.pass()
  assert.equal(h.queue.syncStage, 'blocked')
  assert.equal(h.queue.syncErrorCode, 'save_refused')
})

test('challenge 9: a reused mutation id is recorded and never settled', async () => {
  const cloud = fakeCloud()
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' ? { error: { code: '22023', hint: 'mutation_id_reused', message: 'reused' } } : null))
  let failRead = true
  cloud.inject(op => (op.op === 'select' && op.table === 'observations' && op.filters.some(([column]) => column === 'id') && failRead
    ? { error: { message: 'TypeError: Failed to fetch' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue.createMarker.phase2.reused, true, 'persisted before the read')
  failRead = false
  await h.pass()
  assert.equal(cloud.rpcs('settle_save_attempt').length, 0)
  assert.equal(h.queue.syncStage, 'blocked')
})

test('challenge 13: a one-phase row whose assessment changed is not adopted', () => {
  const marker = buildCreateMarker({ user_id: USER, sync_key: OBS_KEY, notes: 'n', genus: 'Amanita' }, { identity: null })
  const row = { id: 1, user_id: USER, sync_key: OBS_KEY, notes: 'n', genus: 'Amanita', row_version: 2 }
  for (const column of OBSERVATION_NULL_DEFAULTS) if (!(column in row)) row[column] = null
  assert.deepEqual(classifyFoundRow(marker, row), { action: 'adopt' })
  assert.equal(classifyFoundRow(marker, { ...row, red_list_category: 'VU' }).action, 'review')
})

test('challenge 15: an attempt past its 25-day deadline is settled, not sent again', async () => {
  const cloud = fakeCloud()
  let limited = true
  cloud.inject(op => (op.op === 'rpc' && op.table === 'save_observation' && limited
    ? { error: { status: 'rate_limited', retry_after_seconds: 1, reason: 'taxon_rate' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  const oldId = h.queue.createMarker.phase2.mutationId
  // Long gone: the deadline has passed and the pause with it.
  h.queue.createMarker.phase2.firstDispatchedAt = Date.now() - 26 * 24 * 3600 * 1000
  h.queue.createMarker.phase2.notBefore = 0
  limited = false
  await h.pass()
  assert.equal(h.queue, null)
  assert.deepEqual(cloud.rpcs('settle_save_attempt').map(call => call.payload.p_mutation_id), [oldId])
  const saves = cloud.rpcs('save_observation')
  assert.notEqual(saves.at(-1).payload.p_mutation_id, oldId, 'the edit goes again as a new attempt')
})

// ── Codex challenge, second round ───────────────────────────────────────────

test('challenge 2b: a stale answer never replaces a newer attempt', async () => {
  // Two consumers without Web Locks: B answers abandoned for M after A has
  // already installed and sent M1. B's answer must not replace M1.
  const cloud = fakeCloud()
  let blackout = true
  cloud.inject(op => (op.op === 'rpc' && blackout ? { error: { message: 'TypeError: Failed to fetch' } } : null))
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  const m = h.queue.createMarker.phase2.mutationId
  blackout = false
  let replaced = false
  cloud.inject(op => {
    // While B's settle of M is on the wire, A has moved on to M1.
    if (op.op === 'rpc' && op.table === 'settle_save_attempt' && !replaced) {
      replaced = true
      h.queue.createMarker.phase2 = { ...h.queue.createMarker.phase2, mutationId: 'm1-installed-by-a', dispatchedAt: Date.now() }
    }
    return null
  })
  await h.pass()
  // B's stale answer for M did not install a new attempt over M1: B reloaded,
  // settled A's M1 first (so a late M1 can never write), and only then sent
  // the edit again under a fresh id. One outstanding save at any time.
  const rpcs = cloud.calls.filter(call => call.op === 'rpc')
  const settleM1 = rpcs.findIndex(call => call.table === 'settle_save_attempt' && call.payload.p_mutation_id === 'm1-installed-by-a')
  const firstNew = rpcs.findIndex(call => call.table === 'save_observation' && ![m, 'm1-installed-by-a'].includes(call.payload.p_mutation_id))
  assert.ok(settleM1 >= 0, 'A\'s attempt is settled')
  assert.ok(firstNew === -1 || firstNew > settleM1, 'no new attempt before A\'s is settled')
  assert.equal(cloud.tables.observations[0].row_version, h.queue ? 1 : 2)
})

test('challenge 5b: a legacy tuple with a changed name or assessment is for review', async () => {
  const cloud = fakeCloud()
  cloud.tables.observations.push(legacyLinkedRow({
    common_name: 'renamed elsewhere', red_list_category: 'VU',
    selected_sporely_taxon_id: '167', taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
    taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '167',
  }))
  const h = queueHarness(cloud, legacyLinkedItem({ taxonomyWriteTargets: [SELECTION] }))
  await h.pass()
  assert.equal(h.queue.syncErrorCode, 'sync_identity_conflict')
})

test('challenge 4b: a PostgREST connection failure never re-arms the INSERT', () => {
  assert.equal(isDefiniteInsertFailure({ code: 'PGRST001', message: 'connection' }, 503), false)
  assert.equal(isDefiniteInsertFailure({ code: 'PGRST204', message: 'column' }, 400), true)
})

test('challenge 11b: an item whose key backfill failed is retried, not dropped from the pass', async () => {
  const cloud = fakeCloud()
  const item = queuedItem()
  delete item.obsPayload.sync_key
  // The key backfill's write fails: the item stays keyless for this pass.
  const h = queueHarness(cloud, item, { run: context => { context._ensureQueuedSyncKeys = async () => {}; return context._runSyncQueue() } })
  await h.pass()
  assert.equal(h.queue.syncStage, 'retrying')
  assert.equal(h.queue.createMarker, undefined)
  assert.equal(cloud.inserts('observations').length, 0)
})

// ── Keeping the name after a refusal (owner, 2026-12-16): review findings ───

test('refusal: the refused taxon\'s assessment is withheld from the plain-name save', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  const item = namedItem()
  Object.assign(item.obsPayload, { red_list_category: 'VU', red_list_categories_json: { NO: 'VU' } })
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue, null)
  const plain = cloud.rpcs('save_observation')[1]
  assert.deepEqual(plain.payload.p_changes, { red_list_category: null, red_list_categories_json: null })
  assert.equal(cloud.tables.observations[0].red_list_category, null)
})

test('refusal: a row another client gave the refused concept since is done, and no refusal is reported', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  let seen = 0
  cloud.inject(op => {
    if (op.op === 'rpc' && op.table === 'save_observation' && ++seen === 2) {
      Object.assign(cloud.tables.observations[0], {
        genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp', species_guess: 'Amanita muscaria',
        selected_sporely_taxon_id: 167, taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
        taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '167', red_list_category: 'LC', row_version: 2,
      })
    }
    return null
  })
  const h = queueHarness(cloud, namedItem())
  await h.pass()
  assert.equal(h.queue, null, 'not blocked')
  assert.equal(String(cloud.tables.observations[0].selected_sporely_taxon_id), '167', 'the other client\'s write stands')
  assert.equal(cloud.tables.observations[0].red_list_category, 'LC')
  assert.equal(h.successes[0].identityRefused, undefined)
})

test('refusal: with no name to keep, the find is reported as uploaded without a name', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  const item = queuedItem()
  item.obsPayload.taxonomySelection = SELECTION
  const h = queueHarness(cloud, item)
  await h.pass()
  assert.equal(h.queue, null)
  assert.equal(cloud.rpcs('save_observation').length, 1, 'no plain-name save')
  assert.deepEqual([h.successes[0].identityRefused, h.successes[0].nameKept], [true, false])
})

test('refusal: an older item whose row already has the plain name without a guess is done after a conflict', async () => {
  const cloud = fakeCloud()
  cloud.excludedConcepts.add('167')
  cloud.tables.observations.push(legacyLinkedRow())
  let seen = 0
  cloud.inject(op => {
    // An unrelated edit lands between the refusal and the plain-name save.
    if (op.op === 'rpc' && op.table === 'save_observation' && ++seen === 2) {
      Object.assign(cloud.tables.observations[0], { notes: 'edited elsewhere', row_version: 2 })
    }
    return null
  })
  const h = queueHarness(cloud, legacyLinkedItem())
  await h.pass()
  assert.equal(h.queue, null, 'not blocked')
  assert.equal(cloud.tables.observations[0].notes, 'edited elsewhere')
  assert.equal(cloud.tables.observations[0].species_guess, null)
})
