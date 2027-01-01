import { supabase } from './supabase.js'
import { getSharedAuthSession } from './auth-session.js'
import { isExplicitAuthRejection, isTransportSessionError } from './auth-classification.js'
import { verifyWorkerObjectExists, getVariantPath, normalizeMediaKey, reserveObservationImage, buildObservationImageRowPayload, syncObservationMediaKeys, prepareImageVariants, uploadPreparedObservationImageVariants, removeImageRowWithoutPicture, imageExtensionForMimeType, buildObservationImageStoragePath, UNDECODABLE_IMAGE_USER_MESSAGE } from './images.js'
import { saveIdentificationRun } from './ai-identification.js'
import { CLOUD_UPLOAD_POLICY_CHANGED_EVENT, fetchCloudPlanProfile } from './cloud-plan.js'
import { canSyncOnCurrentConnection, onConnectionTypeChange } from './settings.js'
import { BackgroundTask } from '@capawesome/capacitor-background-task'
import { isNativeApp } from './platform.js'
import { startUploadForegroundService, updateUploadForegroundService, stopUploadForegroundService } from './upload-foreground-service.js'
import { normalizeObservationVisibility, toCloudVisibility } from './visibility.js'
import { debugImagePipeline } from './image-pipeline-debug.js'
import { isBlob, normalizeIngestMethod } from './observation-shapes.js'
import { normalizeObservationGeography } from './observation-geography.js'
import {
  isProvenSporelySelection,
  resolveExternalTaxonomySelection,
  takeQueuedTaxonomySelection,
  taxonIdentityPatchForSelection,
} from './taxonomy-v2.js'
import { canPerformCloudMutation } from './capabilities.js'
import { sanitizeQueuedLocationProvenance } from './location-provenance.js'
import { SYNC_IDENTITY_CONFLICT_CODE, SYNC_IDENTITY_CONFLICT_USER_MESSAGE, SyncIdentityConflictError, ensureSyncKey, isSyncKey, isSyncKeyConflict, syncRowDifferences } from './sync-key.js'
import { identityForSave, newMutationId, saveObservation, settleSaveAttempt } from './save-observation.js'
import { buildCreateMarker, classifyFoundRow, isDefiniteInsertFailure, phase1Image, phase2UnitsState, reclassifyPhase2, rowHoldsRefusedIdentity, sameColumns } from './queue-create.js'

const DB_NAME = 'sporely_sync'
const STORE_NAME = 'offline_queue'
const QUEUE_EVENT = 'sporely-sync-queue-changed'
const SYNC_SUCCESS_EVENT = 'sporely-sync-upload-complete'
const RETRY_DELAY_MS = 30_000
// With the app backgrounded the foreground service is the only thing keeping
// retries alive, so cap how many failed passes it may bridge before giving up.
const KEEPALIVE_MAX_RETRY_CYCLES = 3
const BLOCKED_QUEUE_REASON = 'queued item belongs to a different auth user'
const BLOCKED_QUEUE_STAGE = 'blocked'
export const PRIVACY_SLOT_LIMIT_SYNC_ERROR_CODE = 'privacy_slot_limit'
export const PRIVACY_SLOT_LIMIT_USER_MESSAGE = 'Free accounts can keep up to 20 private/fuzzed observations. Publish this observation or use exact public location to sync.'
export const IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE = 'Image is too large for your plan. Make it smaller or upgrade to Pro.'
const QUEUE_NAMESPACE_PREFIX = 'sporely-upload-queue'
const _queuedPreviewUrls = new Map()
let _retryTimer = null
let _currentSyncPromise = null
let _keepaliveRetryCycles = 0
const _activeQueueOperations = new Set()
let _backgroundTaskRegistered = false
const _devWarnedBlockedQueueItems = new Set()

function _isDebugQueueEnabled() {
  try {
    return import.meta.env?.DEV || globalThis.localStorage?.getItem('sporely-debug-sync-queue') === 'true'
  } catch (_) {
    return import.meta.env?.DEV || false
  }
}

function _debugQueue(message, details = {}) {
  if (!_isDebugQueueEnabled()) return
  console.debug(`[sync-queue] ${message}`, details)
}

function _normalizeQueueUserId(value) {
  return String(value || '').trim()
}

function _queueKeyForUser(userId) {
  const normalized = _normalizeQueueUserId(userId) || 'anonymous'
  return `${QUEUE_NAMESPACE_PREFIX}:${normalized}`
}

function _queueUserFromItem(item) {
  return _normalizeQueueUserId(item?.queueUserId || item?.userId || item?.obsPayload?.user_id)
}

function _isBlockedQueueItem(item) {
  return String(item?.syncStage || '').trim() === BLOCKED_QUEUE_STAGE
}

function _collectSyncErrorDetails(value, seen = new Set()) {
  const code = ''
  const texts = []
  if (value === null || value === undefined) return { code, texts }

  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return { code, texts }
    texts.push(text)
    if (/^[\[{]/.test(text)) {
      try {
        const parsed = JSON.parse(text)
        const nested = _collectSyncErrorDetails(parsed, seen)
        return {
          code: nested.code || code,
          texts: texts.concat(nested.texts || []),
        }
      } catch (_) {
        return { code, texts }
      }
    }
    return { code, texts }
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return { code, texts }
    seen.add(value)
    let nextCode = ''
    for (const key of ['code', 'sqlstate', 'status_code', 'statusCode', 'status']) {
      const raw = value?.[key]
      if (raw !== null && raw !== undefined && String(raw).trim()) {
        nextCode = String(raw).trim()
        break
      }
    }
    for (const key of ['message', 'details', 'hint', 'error', 'body', 'text', 'reason', 'response']) {
      if (!(key in value)) continue
      const nested = _collectSyncErrorDetails(value[key], seen)
      if (!nextCode && nested.code) nextCode = nested.code
      texts.push(...(nested.texts || []))
    }
    return {
      code: nextCode,
      texts: texts.concat(String(value).trim() ? [String(value).trim()] : []),
    }
  }

  const text = String(value).trim()
  return {
    code,
    texts: text ? [text] : [],
  }
}

export function isPrivacySlotLimitError(error) {
  const { code, texts } = _collectSyncErrorDetails(error)
  const haystack = [...new Set(texts)].join(' ').toLowerCase()
  const hasPhrase = [
    'free sporely accounts',
    '20 privacy slot',
    'privacy slot observations',
    'private/fuzzed observations',
    'private or fuzzed-location cloud observations',
  ]
    .some(phrase => haystack.includes(phrase))
  const hasCode = (
    String(code || '').trim() === '23514'
    || String(code || '').trim().toLowerCase() === 'check_violation'
    || haystack.includes('23514')
    || haystack.includes('check_violation')
  )
  return hasPhrase || (hasCode && haystack.includes('privacy slot'))
}

function isUndecodableImageError(error) {
  const { code, texts } = _collectSyncErrorDetails(error)
  const haystack = [...new Set(texts)].join(' ').toLowerCase()
  const undecodableMessage = String(UNDECODABLE_IMAGE_USER_MESSAGE || '').trim().toLowerCase()
  return String(code || '').trim().toLowerCase() === 'image_undecodable'
    || (undecodableMessage && haystack.includes(undecodableMessage))
    || haystack.includes('could not decode this image format')
}

export function classifyQueueSyncError(error) {
  if (isPrivacySlotLimitError(error)) {
    return {
      syncErrorCode: PRIVACY_SLOT_LIMIT_SYNC_ERROR_CODE,
      blockedReason: PRIVACY_SLOT_LIMIT_USER_MESSAGE,
      syncErrorMessage: String(_collectSyncErrorDetails(error).texts.join(' ') || '').trim() || PRIVACY_SLOT_LIMIT_USER_MESSAGE,
      isBlocked: true,
      isRetryable: false,
    }
  }

  if (isImageTooLargeForPlanError(error)) {
    return {
      syncErrorCode: 'image_too_large_for_plan',
      blockedReason: IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE,
      syncErrorMessage: String(_collectSyncErrorDetails(error).texts.join(' ') || '').trim() || IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE,
      isBlocked: true,
      isRetryable: false,
    }
  }

  if (String(error?.code || '') === SYNC_IDENTITY_CONFLICT_CODE) {
    // Adoption found a differing, tombstoned or re-parented row: fail visibly
    // and keep the local item; a retry would never change the outcome.
    return {
      syncErrorCode: SYNC_IDENTITY_CONFLICT_CODE,
      blockedReason: SYNC_IDENTITY_CONFLICT_USER_MESSAGE,
      syncErrorMessage: String(error?.message || SYNC_IDENTITY_CONFLICT_USER_MESSAGE),
      isBlocked: true,
      isRetryable: false,
    }
  }

  if (String(error?.code || '') === CREATE_UNCERTAIN_CODE) {
    // Never re-INSERTed automatically: the user chooses (D0 §10 point 3).
    return {
      syncErrorCode: CREATE_UNCERTAIN_CODE,
      blockedReason: CREATE_UNCERTAIN_USER_MESSAGE,
      syncErrorMessage: CREATE_UNCERTAIN_USER_MESSAGE,
      isBlocked: true,
      isRetryable: false,
    }
  }

  if (error?.saveObservationBlocked === true) {
    // A save_observation answer that waiting would only repeat.
    const message = `The name could not be saved: ${String(error.message || error.hint || 'refused')}`
    return {
      syncErrorCode: 'save_refused',
      blockedReason: message,
      syncErrorMessage: message,
      isBlocked: true,
      isRetryable: false,
    }
  }

  if (isUndecodableImageError(error)) {
    return {
      syncErrorCode: 'image_undecodable',
      blockedReason: UNDECODABLE_IMAGE_USER_MESSAGE,
      syncErrorMessage: UNDECODABLE_IMAGE_USER_MESSAGE,
      isBlocked: true,
      isRetryable: false,
    }
  }

  return {
    syncErrorCode: null,
    blockedReason: null,
    syncErrorMessage: String(_collectSyncErrorDetails(error).texts.join(' ') || '').trim() || String(error?.message || error || 'Upload failed'),
    isBlocked: false,
    isRetryable: true,
  }
}

// Classify a thrown getSharedAuthSession({ refresh: true }) failure inside
// _runSyncQueue's sync pass for logging only — does not affect the pass's
// skip/retry behavior, which is unchanged regardless of label.
export function classifySessionRefreshFailure(err) {
  if (isExplicitAuthRejection(err)) return 'rejected'
  if (isTransportSessionError(err)) return 'transport'
  return 'unknown'
}

export function buildQueueStatusUpdate(current, stage, extras = {}) {
  const isBlockedStage = String(stage || '').trim() === BLOCKED_QUEUE_STAGE
  return current ? {
    ...current,
    syncStage: stage,
    syncErrorMessage: extras.syncErrorMessage ?? null,
    syncErrorCode: extras.syncErrorCode ?? (isBlockedStage ? current.syncErrorCode ?? null : null),
    syncBlockedReason: extras.syncBlockedReason ?? (isBlockedStage ? current.syncBlockedReason ?? current.blockedReason ?? null : null),
    blockedReason: extras.blockedReason ?? (isBlockedStage ? current.blockedReason ?? current.syncBlockedReason ?? null : null),
    blockedAt: extras.blockedAt ?? (isBlockedStage ? current.blockedAt ?? Date.now() : null),
    blockedByUserId: extras.blockedByUserId ?? (isBlockedStage ? current.blockedByUserId ?? null : null),
    blockedQueueUserId: extras.blockedQueueUserId ?? (isBlockedStage ? current.blockedQueueUserId ?? null : null),
    syncImageIndex: extras.syncImageIndex ?? current.syncImageIndex ?? null,
    syncImageCount: extras.syncImageCount ?? current.syncImageCount ?? null,
    lastAttemptAt: Date.now(),
  } : current
}

export function isImageTooLargeForPlanError(error) {
  const { code, texts } = _collectSyncErrorDetails(error)
  const haystack = [...new Set(texts)].join(' ').toLowerCase()
  const hasPhrase = [
    'image too large for plan',
    'too large for your plan',
  ].some(phrase => haystack.includes(phrase))
  const hasCode = String(code || '').trim().toLowerCase() === 'image_too_large_for_plan'
    || haystack.includes('image_too_large_for_plan')
    || haystack.includes('payload_too_large')
  return hasPhrase || hasCode
}

async function _markQueueItemBlocked(itemId, reason, extras = {}) {
  try {
    await _updateQueueItem(itemId, current => buildQueueStatusUpdate(current, BLOCKED_QUEUE_STAGE, {
      ...extras,
      syncErrorMessage: extras.syncErrorMessage ?? reason,
      blockedReason: extras.blockedReason ?? reason,
      syncBlockedReason: extras.syncBlockedReason ?? extras.blockedReason ?? reason,
    }))
  } catch (error) {
    console.warn('Failed to mark queue item blocked', itemId, error)
  }
}

function _warnBlockedQueueItemOnce(itemId, details) {
  if (_devWarnedBlockedQueueItems.has(itemId)) return
  _devWarnedBlockedQueueItems.add(itemId)
  console.warn('Skipping blocked queued upload:', details)
}

function _isArrayBuffer(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

function _blobFromStoredBytes(bytes, type = 'image/jpeg') {
  if (!_isArrayBuffer(bytes)) return null
  const data = bytes instanceof ArrayBuffer
    ? bytes
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  return new Blob([data], { type: type || 'image/jpeg' })
}

async function _blobToStoredBytes(blob) {
  if (!isBlob(blob)) return null
  return {
    bytes: await blob.arrayBuffer(),
    type: blob.type || 'image/jpeg',
    size: blob.size || 0,
  }
}

// Every caller closes the connection it opened once its transaction settles
// (close() lets in-flight transactions finish). Leaving connections open leaks
// one per queue operation and blocks any later version change of the database.
//
// Version 2 (D2) fences older app versions out of the queue: an item may now
// carry a create marker whose INSERT left the name to phase 2, and an older
// consumer would finalize it without its name. An older build opens version 1
// and fails with a VersionError instead of consuming those items.
const DB_VERSION = 2

// A blocked open (an older tab still holds version 1 during the upgrade) is
// a failure, retried later like any other: waiting for it would stall the
// queue. A connection that opens after that is closed at once.
function openDB() {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = e => {
      const db = e.target.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true })
      }
    }
    req.onsuccess = () => {
      if (settled) {
        req.result?.close?.()
        return
      }
      settled = true
      // Never hold up a later version change.
      req.result.onversionchange = () => req.result.close()
      resolve(req.result)
    }
    req.onerror = () => {
      if (settled) return
      settled = true
      reject(req.error)
    }
    req.onblocked = () => {
      if (settled) return
      settled = true
      reject(Object.assign(new Error('The upload queue is open in an older Sporely tab. Close or reload other Sporely tabs.'), { name: 'BlockedError' }))
    }
  })
}

function readAll(store) {
  return new Promise((resolve, reject) => {
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

// Queue changes are announced to the other tabs too: only one tab consumes
// the queue, and the others show its items.
let _queueChannel = null
function _queueBroadcastChannel() {
  if (_queueChannel || typeof globalThis.BroadcastChannel !== 'function') return _queueChannel
  _queueChannel = new globalThis.BroadcastChannel('sporely-sync-queue')
  _queueChannel.onmessage = () => _notifyQueueChangedHere()
  // Never what keeps a process alive (Node's channel can be unref'd).
  _queueChannel.unref?.()
  return _queueChannel
}

function _notifyQueueChangedHere() {
  window.dispatchEvent(new CustomEvent(QUEUE_EVENT))
}

function notifyQueueChanged() {
  _notifyQueueChangedHere()
  try {
    _queueBroadcastChannel()?.postMessage('changed')
  } catch {
    // Another tab simply refreshes on its next own event.
  }
}

function notifySyncSuccess(detail) {
  window.dispatchEvent(new CustomEvent(SYNC_SUCCESS_EVENT, { detail }))
}

function _trackQueueOperation(promise) {
  const tracked = Promise.resolve(promise).finally(() => {
    _activeQueueOperations.delete(tracked)
  })
  _activeQueueOperations.add(tracked)
  return tracked
}

function _revokeQueuedPreviewUrl(id) {
  const existing = _queuedPreviewUrls.get(id)
  if (!existing) return
  URL.revokeObjectURL(existing)
  _queuedPreviewUrls.delete(id)
}

function _previewUrlForQueueItem(item) {
  const id = item?.id
  if (!id) return null

  const existing = _queuedPreviewUrls.get(id)
  if (existing) return existing

  const entry = _normalizeQueuedImages(item?.imageEntries || item?.imageBlobs)[0]
  if (!entry) return null
  const blobToUrl = entry.uploadBlob || entry.blob
  if (!isBlob(blobToUrl)) return null

  const nextUrl = URL.createObjectURL(blobToUrl)
  _queuedPreviewUrls.set(id, nextUrl)
  return nextUrl
}

function _pruneQueuedPreviewUrls(activeIds) {
  const keep = new Set(activeIds || [])
  for (const id of _queuedPreviewUrls.keys()) {
    if (!keep.has(id)) _revokeQueuedPreviewUrl(id)
  }
}

async function _readQueueItems() {
  const db = await openDB()
  try {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const store = tx.objectStore(STORE_NAME)
    return await readAll(store)
  } finally {
    db.close()
  }
}

async function _updateQueueItem(itemId, updater) {
  const db = await openDB()
  try {
    return await _updateQueueItemInDb(db, itemId, updater)
  } finally {
    db.close()
  }
}

function _updateQueueItemInDb(db, itemId, updater) {
  return new Promise((resolve, reject) => {
    // Strict: an update that precedes a network call (an attempt or dispatch
    // marker) is on disk before the request leaves.
    const tx = db.transaction(STORE_NAME, 'readwrite', { durability: 'strict' })
    const store = tx.objectStore(STORE_NAME)
    let nextValue = null
    const req = store.get(itemId)
    req.onerror = () => reject(req.error || tx.error)
    req.onsuccess = () => {
      try {
        const current = req.result || null
        if (!current) return
        nextValue = updater(current)
        if (nextValue) store.put(nextValue)
      } catch (error) {
        tx.abort()
        reject(error)
      }
    }
    tx.oncomplete = () => resolve(nextValue)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('Queue update aborted'))
  })
}

// Returns the item as it was when it was deleted.
async function _deleteQueueItem(itemId) {
  const db = await openDB()
  let item = null
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const read = store.get(itemId)
      read.onsuccess = () => { item = read.result || null }
      store.delete(itemId)
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
      // A commit failure fires only abort, so without this the delete never settles.
      tx.onabort = () => reject(tx.error || new Error('Queue delete aborted'))
    })
  } finally {
    db.close()
  }
  _revokeQueuedPreviewUrl(itemId)
  return item
}

async function _setQueueSyncStatus(itemId, stage, extras = {}) {
  try {
    await _updateQueueItem(itemId, current => buildQueueStatusUpdate(current, stage, extras))
  } catch (error) {
    console.warn('Failed to update queue sync status', itemId, error)
  }
}

function _scheduleSyncRetry() {
  // QA round 3: navigator.onLine is NOT consulted — on Android WebViews it
  // can stay stale (false) after Capacitor reports connectivity restored,
  // which previously stranded the queue until a process restart. If the
  // network is genuinely down, the retry attempt fails on its capability
  // gate / transport error and reschedules; that is cheap and correct.
  if (_retryTimer) return
  _retryTimer = window.setTimeout(() => {
    _retryTimer = null
    triggerSync()
  }, RETRY_DELAY_MS)
}

/**
 * Normalize the mixed queue image shapes we persist: live blobs, restored
 * blobs, and byte-backed records from IndexedDB.
 *
 * @param {Array<import('./observation-shapes.js').ObservationImageEntry|Blob|Object>} imageEntries
 * @returns {Array<import('./observation-shapes.js').ObservationImageEntry>}
 */
function _normalizeQueuedImages(imageEntries) {
  return (imageEntries || []).map(entry => {
    if (isBlob(entry)) {
      return {
        blob: entry,
        aiCropRect: null,
        aiCropSourceW: null,
        aiCropSourceH: null,
        aiCropIsCustom: false,
        uploadBlob: null,
        uploadMeta: null,
        variants: null,
        variantMeta: null,
        ingestMethod: null,
        syncKey: null,
        legacyRecoveryPending: false,
      }
    }
    const realBlob = isBlob(entry?.blob)
      ? entry.blob
      : (isBlob(entry?.file)
        ? entry.file
        : _blobFromStoredBytes(entry?.blobBytes || entry?.originalBytes, entry?.blobType || entry?.originalType))
    const uploadBlob = isBlob(entry?.uploadBlob)
      ? entry.uploadBlob
      : _blobFromStoredBytes(entry?.uploadBytes, entry?.uploadType)
    const thumbBlob = isBlob(entry?.variants?.thumb)
      ? entry.variants.thumb
      : _blobFromStoredBytes(entry?.variantBytes?.thumb, entry?.variantTypes?.thumb)
    return {
      blob: realBlob,
      aiCropRect: entry?.aiCropRect || null,
      aiCropSourceW: entry?.aiCropSourceW ?? null,
      aiCropSourceH: entry?.aiCropSourceH ?? null,
      aiCropIsCustom: entry?.aiCropIsCustom === true,
      uploadBlob,
      uploadMeta: entry?.uploadMeta || null,
      variants: thumbBlob ? { thumb: thumbBlob } : (entry?.variants || null),
      variantMeta: entry?.variantMeta || null,
      reservedImageId: entry?.reservedImageId ?? null,
      // Per-image provenance; legacy entries have none and stay NULL.
      ingestMethod: normalizeIngestMethod(entry?.ingestMethod),
      syncKey: isSyncKey(entry?.syncKey) ? entry.syncKey : null,
      legacyRecoveryPending: entry?.legacyRecoveryPending === true,
    }
  }).filter(entry => isBlob(entry.blob) || isBlob(entry.uploadBlob))
}

async function _serializeQueuedImagesForStorage(images) {
  const serialized = []
  for (const image of images || []) {
    serialized.push(await _serializeQueuedImageForStorage(image))
  }
  return serialized
}

async function _serializeQueuedImageForStorage(image) {
  const upload = await _blobToStoredBytes(image?.uploadBlob)
  const thumb = await _blobToStoredBytes(image?.variants?.thumb)
  const original = upload ? null : await _blobToStoredBytes(image?.blob)
  return {
    aiCropRect: image?.aiCropRect || null,
    aiCropSourceW: image?.aiCropSourceW ?? null,
    aiCropSourceH: image?.aiCropSourceH ?? null,
    aiCropIsCustom: image?.aiCropIsCustom === true,
    blobBytes: original?.bytes || null,
    blobType: original?.type || null,
    blobSize: original?.size || null,
    uploadBytes: upload?.bytes || null,
    uploadType: upload?.type || null,
    uploadSize: upload?.size || null,
    uploadMeta: image?.uploadMeta || null,
    variantBytes: thumb ? { thumb: thumb.bytes } : null,
    variantTypes: thumb ? { thumb: thumb.type } : null,
    variantSizes: thumb ? { thumb: thumb.size } : null,
    variantMeta: image?.variantMeta || null,
    reservedImageId: image?.reservedImageId ?? null,
    ingestMethod: normalizeIngestMethod(image?.ingestMethod),
    syncKey: isSyncKey(image?.syncKey) ? image.syncKey : null,
    legacyRecoveryPending: image?.legacyRecoveryPending === true,
  }
}

async function _persistPreparedQueuedImage(itemId, index, preparedImage) {
  const storedImage = await _serializeQueuedImageForStorage(preparedImage)
  await _updateQueueItem(itemId, current => {
    if (!current) return current
    const entries = [...(current.imageEntries || current.imageBlobs || [])]
    entries[index] = {
      ...(entries[index] || {}),
      ...storedImage,
    }
    return {
      ...current,
      imageEntries: entries,
    }
  })
}

export async function enqueueObservation(obsPayload, imageEntries) {
  debugImagePipeline('enqueue observation', {
    imageEntryCount: Array.isArray(imageEntries) ? imageEntries.length : 0,
  })
  return _trackQueueOperation(_enqueueObservation(obsPayload, imageEntries))
}

async function _enqueueObservation(obsPayload, imageEntries) {
  const queuedImages = _normalizeQueuedImages(imageEntries)
  const persistentImages = await _serializeQueuedImagesForStorage(queuedImages)
  const queueUserId = _normalizeQueueUserId(obsPayload.user_id)
  // Keys are minted once, at queue time, and persisted with the item so every
  // retry repeats the same POST.
  const queueItem = {
    obsPayload: { ...obsPayload, sync_key: ensureSyncKey(obsPayload?.sync_key) },
    imageEntries: persistentImages.map(entry => ({ ...entry, syncKey: ensureSyncKey(entry.syncKey) })),
    userId: queueUserId,
    queueUserId,
    queueKey: _queueKeyForUser(queueUserId),
    ts: Date.now(),
  }

  const db = await openDB()
  const written = new Promise((resolve, reject) => {
    // Strict: oncomplete fires only once the item is flushed to disk, so a
    // caller may then drop its own copy. Engines without the option ignore it.
    const tx = db.transaction(STORE_NAME, 'readwrite', { durability: 'strict' })
    const store = tx.objectStore(STORE_NAME)
    const req = store.add(queueItem)

    req.onerror = () => reject(req.error || tx.error)
    tx.oncomplete = () => {
      notifyQueueChanged()
      // A pass already running read the queue before this item existed.
      triggerSync({ rerunIfActive: true })
      resolve()
    }
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('Queue write aborted'))
  })
  try {
    return await written
  } finally {
    db.close()
  }
}

export async function getQueuedObservations(userId) {
  if (!userId) return []

  const items = await _readQueueItems()
  const queueKey = _queueKeyForUser(userId)
  const filteredItems = items.filter(item => {
    const itemQueueUserId = _queueUserFromItem(item)
    const itemQueueKey = String(item?.queueKey || '').trim()
    return (itemQueueKey === queueKey || itemQueueUserId === userId) && item?.obsPayload
  })
  _pruneQueuedPreviewUrls(filteredItems.map(item => item.id))

  return filteredItems
    .map(item => ({
      id: `queued-${item.id}`,
      user_id: item.userId,
      date: item.obsPayload.date || null,
      captured_at: item.obsPayload.captured_at || null,
      created_at: item.obsPayload.created_at || null,
      genus: item.obsPayload.genus || null,
      species: item.obsPayload.species || null,
      common_name: item.obsPayload.common_name || null,
      location: item.obsPayload.location || null,
      notes: item.obsPayload.notes || null,
      uncertain: !!item.obsPayload.uncertain,
      visibility: normalizeObservationVisibility(item.obsPayload.visibility),
      is_draft: item.obsPayload.is_draft !== false,
      location_precision: item.obsPayload.location_precision || 'exact',
      gps_latitude: item.obsPayload.gps_latitude ?? item.obsPayload.gpsLat ?? null,
      gps_longitude: item.obsPayload.gps_longitude ?? item.obsPayload.gpsLon ?? null,
      gps_altitude: item.obsPayload.gps_altitude ?? item.obsPayload.gpsAltitude ?? null,
      source_type: item.obsPayload.source_type || 'personal',
      _pendingSync: true,
      _queuedAt: item.ts || Date.now(),
      _pendingPreviewUrl: _previewUrlForQueueItem(item),
      _pendingPhotoCount: _normalizeQueuedImages(item.imageEntries || item.imageBlobs).length,
      _remoteObservationId: item.remoteObservationId || null,
      _syncStage: item.syncStage || null,
      _syncStatus: item.syncStage || null,
      _syncErrorMessage: item.syncErrorMessage || null,
      _syncErrorCode: item.syncErrorCode || null,
      _blockedReason: item.blockedReason || null,
      _syncBlockedReason: item.syncBlockedReason || item.blockedReason || null,
      _blockedAt: item.blockedAt || null,
      _syncImageIndex: item.syncImageIndex ?? null,
      _syncImageCount: item.syncImageCount ?? null,
      _queueKey: item.queueKey || _queueKeyForUser(item.userId),
    }))
}

// `onPhotoRowsRemoved` gets the find's cloud id when its card is out of date.
export async function deleteQueuedObservation(queueId, { onPhotoRowsRemoved = () => {} } = {}) {
  const numId = parseInt(String(queueId).replace('queued-', ''), 10)
  if (!numId) return

  const item = await _deleteQueueItem(numId)
  notifyQueueChanged()
  if (_isBlockedQueueItem(item)) {
    void _trackQueueOperation(_removeDiscardedReservations(item, onPhotoRowsRemoved))
  }
}

// A blocked item can leave reserved rows in the cloud that no picture will
// ever fill. Only a row of this find whose file is confirmed missing is removed.
async function _removeDiscardedReservations(item, onPhotoRowsRemoved) {
  if (!item.remoteObservationId || !canPerformCloudMutation().allowed) return
  let removed = false
  for (const entry of item.imageEntries || item.imageBlobs || []) {
    if (!entry?.reservedImageId) continue
    try {
      const { data, error } = await supabase
        .from('observation_images')
        .select('id, storage_path')
        .eq('id', entry.reservedImageId)
        .eq('observation_id', item.remoteObservationId)
        .is('deleted_at', null)
        .limit(1)
      if (error) throw error
      const row = data?.[0]
      if (!row?.storage_path || await verifyWorkerObjectExists(row.storage_path)) continue
      await removeImageRowWithoutPicture(row.id)
      removed = true
    } catch (error) {
      console.warn('Could not remove the empty photo row of a discarded upload', entry.reservedImageId, error)
    }
  }
  if (removed) onPhotoRowsRemoved(item.remoteObservationId)
}

export async function deleteQueuedObservationsForUser(userId) {
  const queueKey = _queueKeyForUser(userId)
  const items = await _readQueueItems()
  const targets = items.filter(item => {
    const itemQueueUserId = _queueUserFromItem(item)
    const itemQueueKey = String(item?.queueKey || '').trim()
    return itemQueueKey === queueKey || itemQueueUserId === userId
  })

  for (const item of targets) {
    await _deleteQueueItem(item.id)
  }
  if (targets.length) notifyQueueChanged()
  return targets.length
}

export { QUEUE_EVENT, SYNC_SUCCESS_EVENT }

// Listen from the start, so this tab sees the consuming tab's changes.
if (typeof window !== 'undefined') _queueBroadcastChannel()

let isSyncing = false

// True while a sync pass is consuming the queue. Read-only introspection for
// UI: Finds uses it to avoid flashing "No observations yet" in the window
// between a queue item's deletion and the follow-up remote refresh that
// renders the freshly synced observation.
export function hasActiveSyncPass() {
  return isSyncing
}
const _cloudPlanCache = new Map()

// A remote image row belongs to a queued image through its cloud id (the
// persisted reservedImageId), whatever its current sort_order. A keyed image
// whose reservation response was lost re-POSTs the same key and adopts on the
// named-index 23505. Only an image whose key was minted on load (it predates
// keys) may still reuse a keyless row of its own observation, and only when
// exactly one keyless row holds its position and that row's content equals
// what this image would reserve. Anything else reserves a fresh keyed row and
// leaves the existing row and its media untouched.
function _queuedImageReservation(rows, image, index) {
  if (image.reservedImageId) return rows.find(row => row.id === image.reservedImageId) || null
  if (!image.legacyRecoveryPending) return null
  const candidates = rows.filter(row => Number(row.sort_order) === index
    && (row.sync_key === null || row.sync_key === undefined))
  if (candidates.length !== 1) return null
  const expected = buildObservationImageRowPayload({
    image_type: 'field',
    sort_order: index,
    aiCropRect: image.aiCropRect,
    aiCropSourceW: image.aiCropSourceW,
    aiCropSourceH: image.aiCropSourceH,
    aiCropIsCustom: image.aiCropIsCustom === true,
    ...image.uploadMeta,
    storage_exif_safe: image.uploadMeta?.storage_exif_safe === true,
    ingestMethod: image.ingestMethod,
  })
  const differing = syncRowDifferences(expected, candidates[0], {
    table: 'observation_images',
    ignore: ['observation_id', 'user_id', 'storage_path'],
  })
  return differing.length ? null : candidates[0]
}

// The saved reservation is not among this observation's live rows. Read it
// by id and owner: a tombstone or another parent is an identity conflict and
// nothing is uploaded; a row that no longer exists is forgotten so the image
// reserves again with its own key; a row that is live under this observation
// after all is used with its own storage_path.
async function _verifyMissingQueuedReservation(itemId, index, reservedImageId, obsId, userId) {
  const { data, error } = await supabase
    .from('observation_images')
    .select('id, observation_id, user_id, storage_path, sort_order, deleted_at')
    .eq('id', reservedImageId)
    .eq('user_id', userId)
    .limit(1)
  if (error) throw error
  const row = Array.isArray(data) ? data[0] || null : null
  if (row && String(row.user_id) === String(userId)) {
    if (row.deleted_at) throw new SyncIdentityConflictError('observation_images', 'deleted')
    if (String(row.observation_id) !== String(obsId)) throw new SyncIdentityConflictError('observation_images', 'parent')
    return row
  }
  await _updateQueueItem(itemId, current => {
    if (!current) return current
    const entries = [...(current.imageEntries || current.imageBlobs || [])]
    if (!entries[index] || isBlob(entries[index])) return current
    entries[index] = { ...entries[index], reservedImageId: null }
    return current.imageEntries ? { ...current, imageEntries: entries } : { ...current, imageBlobs: entries }
  })
  return null
}

// Items queued before keys existed get them on load, written inside the item's
// own IndexedDB transaction so an existing key is never replaced. Keys minted
// here are flagged legacyRecoveryPending: the item may already have reached
// the cloud keyless, so its one-time recovery lookup still applies.
export function _needsQueuedSyncKeys(item) {
  if (!item?.obsPayload) return false
  const entries = item.imageEntries || item.imageBlobs
  return !isSyncKey(item.obsPayload.sync_key)
    || (Array.isArray(entries) && entries.some(entry => !isSyncKey(entry?.syncKey)))
}

export function _withQueuedSyncKeys(item, cryptoImpl = globalThis.crypto) {
  if (!_needsQueuedSyncKeys(item)) return item
  const priorAttempt = Boolean(item.remoteObservationId)
    || (Number.isFinite(Number(item.syncInsertAttemptedAt)) && Number(item.syncInsertAttemptedAt) > 0)
  let next = item
  if (!isSyncKey(item.obsPayload.sync_key)) {
    next = {
      ...next,
      obsPayload: { ...item.obsPayload, sync_key: ensureSyncKey(null, cryptoImpl) },
      ...(priorAttempt && !item.remoteObservationId ? { legacyRecoveryPending: true } : {}),
    }
  }
  const entries = item.imageEntries || item.imageBlobs
  if (Array.isArray(entries) && entries.some(entry => !isSyncKey(entry?.syncKey))) {
    const keyed = entries.map(entry => {
      if (isSyncKey(entry?.syncKey)) return entry
      const base = isBlob(entry) ? { blob: entry } : (entry || {})
      return { ...base, syncKey: ensureSyncKey(null, cryptoImpl), legacyRecoveryPending: true }
    })
    next = item.imageEntries ? { ...next, imageEntries: keyed } : { ...next, imageBlobs: keyed }
  }
  return next
}

async function _ensureQueuedSyncKeys(items) {
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (!_needsQueuedSyncKeys(item)) continue
    try {
      const updated = await _updateQueueItem(item.id, current => _withQueuedSyncKeys(current))
      if (updated) items[index] = updated
    } catch (error) {
      // The item stays keyless and is refused before any POST below.
      console.warn('[sync-queue] could not add sync keys to queued item', item.id, error?.message || error)
    }
  }
}


async function _fetchRemoteObservationState(observationId, queuedImages, { writeProtected = false } = {}) {
  if (!observationId) {
    return {
      observationExists: false,
      imageRows: [],
      completedIndexes: [],
      confirmed: false,
    }
  }

  const [{ data: observationRows, error: observationError }, { data: imageRows, error: imageError }] = await Promise.all([
    supabase
      .from('observations')
      .select('id, image_key, thumb_key')
      .eq('id', observationId)
      .limit(1),
    supabase
      .from('observation_images')
      // Full rows: a pre-key image is reused only after a content comparison.
      .select('*')
      .eq('observation_id', observationId)
      .is('deleted_at', null)
      .order('sort_order', { ascending: true }),
  ])

  if (observationError) throw observationError
  if (imageError) throw imageError

  const observation = Array.isArray(observationRows) ? observationRows[0] || null : null
  const rows = Array.isArray(imageRows) ? imageRows : []
  const completedIndexes = []
  for (const [index, image] of queuedImages.entries()) {
    const row = _queuedImageReservation(rows, image, index)
    // Unprepared legacy entries have unknown variants: prepare/re-upload them.
    // A prepared full-only entry, however, does not require a thumbnail.
    if (!row?.storage_path || !isBlob(image.uploadBlob)) continue
    if (!await verifyWorkerObjectExists(row.storage_path)) continue
    if (image.variants?.thumb
      && !await verifyWorkerObjectExists(getVariantPath(row.storage_path, 'thumb'))) continue
    completedIndexes.push(index)
  }

  const firstRow = completedIndexes.includes(0)
    ? _queuedImageReservation(rows, queuedImages[0], 0) : null
  // A legacy-linked observation is never written to, not even its cover.
  if (!writeProtected && observation && firstRow && (!observation.image_key || !observation.thumb_key)) {
    await syncObservationMediaKeys(observationId, firstRow.storage_path, { sortOrder: 0, fillOnly: true })
  }

  return {
    observationExists: !!observation,
    coverComplete: Boolean(observation?.image_key && observation?.thumb_key),
    imageRows: rows,
    completedIndexes,
    confirmed: false,
  }
}

async function _finalizeSyncedQueueItem(item, obsId, queuedImages, reason = 'local', options = {}) {
  const expectedImageCount = queuedImages.length
  await _setQueueSyncStatus(item.id, 'finalizing', {
    syncImageCount: expectedImageCount,
  })

  const remoteState = await _fetchRemoteObservationState(obsId, queuedImages, options)
  const confirmed = remoteState.observationExists
    && remoteState.completedIndexes.length >= expectedImageCount

  if (!confirmed) {
    throw new Error(`Sync confirmation incomplete for observation ${obsId}`)
  }

  await _deleteQueueItem(item.id)
  notifyQueueChanged()
  notifySyncSuccess({
    observationId: obsId,
    imageCount: expectedImageCount,
    reason,
    // Phase 2 was refused: the find was uploaded with its name only, or
    // with no name when it had none to keep.
    ...(options.identityRefused ? { identityRefused: true, nameKept: options.identityRefused.nameKept === true } : {}),
  })
}

// Remote-recovery eligibility (QA round 2 — multi-item integrity).
//
// The user_id + captured_at match below is NOT collision-safe: two offline
// captures can legitimately share a captured_at (burst captures, imported
// photos with second-granularity EXIF timestamps, payloads without a
// captured_at fallback). If recovery ran unconditionally, Q2/Q3 could attach
// to Q1's freshly inserted remote row, see its image set as "complete",
// finalize and be DELETED without ever uploading — silently collapsing
// several local observations into one remote observation (observed on
// device: only one Find appeared after reconnect).
//
// Recovery therefore only runs for items that genuinely need it: a previous
// pass ATTEMPTED the insert (syncInsertAttemptedAt is persisted immediately
// before the insert request) but the response was lost before
// remoteObservationId could be recorded. Fresh, never-attempted items always
// insert a new remote row.
//
// Since sync keys, this lookup is the one-time legacy recovery only: an item
// whose key was minted on load (legacyRecoveryPending) may have reached the
// cloud keyless. A keyed item recovers by repeating its POST and adopting on
// the named-index 23505 instead.
export function shouldAttemptRemoteRecovery(item) {
  if (!item) return false
  if (item.remoteObservationId) return false
  if (isSyncKey(item.obsPayload?.sync_key) && item.legacyRecoveryPending !== true) return false
  return Number.isFinite(Number(item.syncInsertAttemptedAt)) && Number(item.syncInsertAttemptedAt) > 0
}

// Second collision guard: a remote id already claimed by ANOTHER queue item
// (persisted remoteObservationId, or inserted/recovered earlier in this same
// pass) can never be recovered again. Ambiguity resolves toward a fresh
// insert — never toward collapsing two local observations into one row.
export function pickRecoveredRemoteObservationId(candidateIds, claimedRemoteIds) {
  const claimed = claimedRemoteIds instanceof Set ? claimedRemoteIds : new Set(claimedRemoteIds || [])
  for (const id of candidateIds || []) {
    if (id && !claimed.has(id)) return id
  }
  return null
}

// Observation fields the queue writes only AFTER its INSERT (cover keys, then
// the taxonomy identity; the identity list mirrors TAXON_IDENTITY_COLUMNS).
// A row whose INSERT response was lost is still in exactly the state that
// INSERT left: every one of these empty. Any value here was written by
// another client, so recovery must not link (legacy) or adopt (keyed) it.
export function _fieldsWrittenAfterInsert(row) {
  return [
    'image_key', 'thumb_key', 'selected_sporely_taxon_id',
    'taxon_identity_state', 'taxon_identity_source_system', 'taxon_identity_namespace',
    'taxon_identity_external_id', 'taxon_identity_raw_external_id',
  ].filter(field => row && row[field] !== null && row[field] !== undefined && row[field] !== '')
}

// Read-only. Links only exactly one unclaimed keyless row whose content equals
// the insert payload and which nobody has written since. An item that still
// has observation-level data to write (a taxonomy identity or AI
// identification runs) is never linked: the matched observation must not be
// written to, so linking would drop that data. Anything else returns null and
// the item POSTs a new keyed row. A row found here is never written to (see
// remoteObservationRecovery: 'legacy' in _runSyncQueue).
async function _findRemoteObservationForQueueItem(item, claimedRemoteIds = new Set(), insertPayload = null, pendingObservationWrites = false) {
  if (pendingObservationWrites) return null
  const payload = item?.obsPayload || {}
  const capturedAt = String(payload.captured_at || '').trim()
  const userId = String(item?.userId || payload.user_id || '').trim()
  if (!capturedAt || !userId) return null

  const { data, error } = await supabase
    .from('observations')
    .select('*')
    .eq('user_id', userId)
    .eq('captured_at', capturedAt)
    .is('sync_key', null)
    .order('id', { ascending: false })
    .limit(5)

  if (error) {
    if (error?.message?.includes('captured_at')) return null
    throw error
  }

  const rows = (Array.isArray(data) ? data : []).filter(row => row?.id && !claimedRemoteIds.has(row.id))
  if (rows.length !== 1) return null
  if (insertPayload && syncRowDifferences(insertPayload, rows[0], { table: 'observations' }).length) return null
  if (_fieldsWrittenAfterInsert(rows[0]).length) return null
  return pickRecoveredRemoteObservationId([rows[0].id], claimedRemoteIds)
}

// The exact selection this item will write: a proven selection as is, an
// external one offered to the resolver first (a failed resolution keeps the
// identifier).
async function _resolveTaxonomyWriteTarget(selection) {
  if (isProvenSporelySelection(selection)) return selection
  try {
    return (await resolveExternalTaxonomySelection(selection)) || selection
  } catch (error) {
    console.warn('[sync-queue] external taxonomy resolution threw; keeping unresolved', error)
    return selection
  }
}

// Whether a populated cover is exactly what this item's first image sets: the
// keys of the live image row carrying that image's own sync_key.
async function _coverIsOwnFirstImage(row, userId, firstImageSyncKey) {
  if (!isSyncKey(firstImageSyncKey)) return false
  const { data, error } = await supabase
    .from('observation_images')
    .select('id, storage_path, sync_key, deleted_at')
    .eq('observation_id', row.id)
    .eq('user_id', userId)
    .eq('sync_key', firstImageSyncKey)
    .limit(1)
  if (error) throw error
  const image = Array.isArray(data) ? data[0] : null
  if (!image?.storage_path || image.deleted_at) return false
  const imageKey = normalizeMediaKey(image.storage_path)
  return row.image_key === imageKey && row.thumb_key === getVariantPath(imageKey, 'thumb')
}

// ── Sync-integrity D2 stage 2: creation in two phases (D0 §10) ──────────────

export const CREATE_UNCERTAIN_CODE = 'create_uncertain'
export const CREATE_UNCERTAIN_USER_MESSAGE = 'This find may not have reached the cloud, and it is not there now. Upload it again or delete it.'

// The upload of a capture whose INSERT had an unknown outcome found no row
// with its sync_key. It is never re-INSERTed automatically (D0 §10 point 3):
// the user chooses, with recreateQueuedObservation().
export class CreateUncertainError extends Error {
  constructor() {
    super(CREATE_UNCERTAIN_USER_MESSAGE)
    this.name = 'CreateUncertainError'
    this.code = CREATE_UNCERTAIN_CODE
  }
}

// A save_observation answer the queue cannot fix by waiting: a client defect
// or a refusal that a retry would only repeat. The item is blocked visibly.
const SAVE_BLOCKING_HINTS = new Set(['invalid_input', 'invalid_identity', 'not_owner', 'sporely_requires_read_committed'])

function _saveOutcomeError(outcome) {
  const error = new Error(String(outcome?.message || 'The name could not be saved'))
  error.code = outcome?.code || null
  error.hint = outcome?.hint || null
  error.saveObservationBlocked = SAVE_BLOCKING_HINTS.has(outcome?.hint)
  return error
}

// The owner-wide `save_budget` pause outlives the page (D0 §3.4): it is kept
// in localStorage (and in memory, should storage fail) and nothing is sent to
// save_observation or settle for that owner before it ends. A `taxon_rate`
// pause is kept on the item's marker.
const SAVE_BUDGET_PAUSE_PREFIX = 'sporely-save-budget-pause:'
const _memorySaveBudgetPause = new Map()
// D0 §6: an attempt older than this is never delivered again; it is settled.
const SAVE_ATTEMPT_DEADLINE_MS = 25 * 24 * 3600 * 1000

function _saveBudgetPauseUntil(userId) {
  let stored = 0
  try {
    const until = Number(globalThis.localStorage?.getItem(`${SAVE_BUDGET_PAUSE_PREFIX}${userId}`))
    if (Number.isFinite(until)) stored = until
  } catch {
    stored = 0
  }
  return Math.max(stored, _memorySaveBudgetPause.get(userId) || 0)
}

function _recordSaveBudgetPause(userId, retryAfterSeconds) {
  const until = Date.now() + Math.max(1, Number(retryAfterSeconds) || 1) * 1000
  _memorySaveBudgetPause.set(userId, Math.max(until, _memorySaveBudgetPause.get(userId) || 0))
  try {
    globalThis.localStorage?.setItem(`${SAVE_BUDGET_PAUSE_PREFIX}${userId}`, String(until))
  } catch (error) {
    console.warn('[sync-queue] could not persist the save pause', error?.message || error)
  }
  return until
}

function _savePauseMessage(until) {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000))
  return `Waiting: the save limit was reached. Upload resumes in about ${minutes} min.`
}

// Whether phase 2 must wait; the message to show, or null.
function _activePhase2Pause(userId, phase2) {
  const now = Date.now()
  const ownerUntil = _saveBudgetPauseUntil(userId)
  if (ownerUntil > now) return _savePauseMessage(ownerUntil)
  const itemUntil = Number(phase2?.notBefore) || 0
  if (itemUntil > now) return _savePauseMessage(itemUntil)
  return null
}

// Every 429 an outcome carries: its own, the one a settle met, and the one
// that preceded a settle (saveObservation's `rateLimited`). Each counts.
function _limitedOutcomes(outcome) {
  return [outcome, outcome?.blockedBy, outcome?.rateLimited].filter(candidate => candidate?.kind === 'rate_limited')
}

function _limitedOutcome(outcome) {
  return _limitedOutcomes(outcome)[0] || null
}

// Persist every wait by its scope, keeping the later deadline of each.
async function _recordPhase2Limit(itemId, userId, outcome) {
  let marker = null
  for (const limited of _limitedOutcomes(outcome)) {
    const until = Date.now() + Math.max(1, Number(limited.retryAfterSeconds) || 1) * 1000
    if (limited.reason === 'taxon_rate') {
      marker = await _updateQueueItem(itemId, current => (current?.createMarker?.phase2 ? {
        ...current,
        createMarker: { ...current.createMarker, phase2: { ...current.createMarker.phase2, notBefore: Math.max(until, Number(current.createMarker.phase2.notBefore) || 0) } },
      } : current)).then(updated => updated?.createMarker || null)
    } else {
      _recordSaveBudgetPause(userId, limited.retryAfterSeconds)
    }
  }
  return marker
}

// A settle or save that could not run because the observation is gone or not
// this owner's (D0 §3.6 rule 1): the item is blocked for review, and the rest
// of the queue goes on.
function _missingRemote(outcome) {
  return outcome?.hint === 'not_owner' || outcome?.blockedBy?.hint === 'not_owner'
}

function _missingRemoteError() {
  return _saveOutcomeError({ hint: 'not_owner', code: '42501', message: 'This find is no longer in the cloud' })
}

async function _updateCreatePhase2(itemId, patch, { when = null } = {}) {
  let applied = false
  const updated = await _updateQueueItem(itemId, current => {
    const phase2 = current?.createMarker?.phase2
    if (!phase2 || (when && !when(phase2))) return current
    applied = true
    return { ...current, createMarker: { ...current.createMarker, phase2: { ...phase2, ...patch } } }
  })
  if (when && !applied) return null
  return updated?.createMarker || null
}

// A fresh attempt: a new id, nothing dispatched, its own deadline.
function _freshPhase2Attempt(extra = {}) {
  return { mutationId: newMutationId(), dispatchedAt: null, firstDispatchedAt: null, reused: false, ...extra }
}

/**
 * Freeze this item's create marker (D0 §10 point 1) and persist it before
 * anything is sent. The identity is resolved first: phase 2 sends exactly
 * the frozen target. Returns null when the item is gone or has no committed
 * sync key yet (the marker is never frozen without one).
 */
async function _freezeCreateMarker(item, insertPayload, selection) {
  if (!isSyncKey(insertPayload?.sync_key)) return null
  let identity = null
  if (selection) {
    const target = await _resolveTaxonomyWriteTarget(selection)
    const columns = taxonIdentityPatchForSelection(target)
    if (columns) {
      identity = identityForSave({
        columns,
        sporelyTaxonId: isProvenSporelySelection(target) ? target.sporelyTaxonId : null,
        names: { genus: insertPayload.genus, species: insertPayload.species, common_name: insertPayload.common_name },
      })
    }
  }
  // An item from an older version may have INSERTed its full payload (name
  // included) already; its phase 1 is that payload, and an identity it
  // recorded as written is done.
  const legacyInsert = Boolean(item.remoteObservationId)
    || (Number(item.syncInsertAttemptedAt) > 0 && item.legacyRecoveryPending !== true)
  const marker = buildCreateMarker(insertPayload, {
    identity,
    mutationId: identity ? newMutationId() : undefined,
    legacyInsert,
  })
  if (marker.phase2 && legacyInsert && item.taxonomyIdentityDone === true) marker.phase2.done = true
  const updated = await _updateQueueItem(item.id, current => current ? { ...current, createMarker: current.createMarker || marker } : current)
  return updated?.createMarker || null
}

/**
 * The INSERT's outcome is unknown, or its key already exists: look the row up
 * by owner and sync_key and compare it with the frozen marker (D0 §10 point
 * 3). Returns { id, phase2Done }; throws CreateUncertainError when the lookup
 * found nothing, SyncIdentityConflictError for review, and a plain
 * (retryable) error when the lookup or a settle could not be completed.
 */
async function _adoptCreatedObservation(item, marker, userId, claimedRemoteIds, firstImageSyncKey) {
  const syncKey = marker.phase1.sync_key
  const { data, error } = await supabase
    .from('observations')
    .select('*')
    .eq('user_id', userId)
    .eq('sync_key', syncKey)
    .limit(2)
  if (error) throw error
  const rows = (Array.isArray(data) ? data : [])
    .filter(row => String(row?.user_id || '') === String(userId) && row?.sync_key === syncKey)
  if (!rows.length) throw new CreateUncertainError()
  if (rows.length > 1) throw new Error('Could not read back the existing observation for this upload; it will be retried')
  const row = rows[0]
  if (claimedRemoteIds.has(row.id)) throw new SyncIdentityConflictError('observations', 'claimed')

  const decision = classifyFoundRow(marker, row)
  const fields = decision.action === 'review' ? [...decision.fields] : []
  const coverSet = _fieldsWrittenAfterInsert(row).some(field => field === 'image_key' || field === 'thumb_key')
  if (coverSet && !await _coverIsOwnFirstImage(row, userId, firstImageSyncKey)) fields.push('cover')
  if (fields.length) {
    // A second consumer (no Web Locks) may have adopted this row and moved
    // phase 2 on since this snapshot: its writes are this item's own. Resume
    // from the current item instead of calling them a conflict.
    const current = await _readQueueItem(item.id)
    if (current && (current.remoteObservationId
      || current.createMarker?.phase2?.mutationId !== marker.phase2?.mutationId)) {
      throw new Error('This upload was taken further by another tab; it will resume from there')
    }
    throw new SyncIdentityConflictError('observations', 'content', { fields })
  }

  if (decision.action === 'adopt') return { id: row.id, phase2Done: true }
  if (decision.action === 'adopt_phase2') return { id: row.id, phase2Done: false }

  // settle_phase2: the row holds what phase 2 writes. Phase 2 may have run
  // (its delivery is the only one that can carry this id): settle the id
  // and branch on the original before adopting.
  const pause = _activePhase2Pause(userId, marker.phase2)
  if (pause) throw new Error(pause)
  const settled = await settleSaveAttempt(supabase, row.id, marker.phase2.mutationId)
  await _recordPhase2Limit(item.id, userId, settled)
  if (_missingRemote(settled)) throw _missingRemoteError()
  // A reused id is never settled again: the row already holds phase 2's
  // values, which is all this item asked for (D0 §3.6 rule 3).
  if (settled.reused || settled.blockedBy?.reused) return { id: row.id, phase2Done: true }
  if (settled.kind === 'unknown') throw new Error('The name of this find could not be checked yet; it will be retried')
  if (phase2UnitsState(marker, settled.row) !== 'phase2') {
    throw new SyncIdentityConflictError('observations', 'content', { fields: ['taxon_identity'] })
  }
  return { id: row.id, phase2Done: true }
}

async function _readOwnObservation(observationId) {
  const { data, error } = await supabase.from('observations').select('*').eq('id', observationId).limit(1)
  if (error) throw error
  return Array.isArray(data) ? data[0] || null : null
}

// Whether the row is exactly what an older version of this item left: its
// INSERT's name, assessment and species_guess, with the identity columns its
// former identification RPC wrote (that RPC never wrote the name).
function _rowHoldsLegacyTarget(row, marker, targets) {
  return (Array.isArray(targets) ? targets : []).some(target => {
    const patch = taxonIdentityPatchForSelection(target)
    if (!patch) return false
    return sameColumns({
      ...phase1Image(marker),
      ...patch,
      selected_sporely_taxon_id: isProvenSporelySelection(target) ? target.sporelyTaxonId : null,
    }, row)
  })
}

/**
 * An item an older version INSERTed (with its name) before D1 numbered rows:
 * its row may have been edited since and still read version 1. Phase 2 is
 * sent only once the current row proves the identity units are as that
 * INSERT left them, and then against the row's current version.
 */
async function _verifyLegacyPhase2(itemId, observationId, marker, item) {
  const row = await _readOwnObservation(observationId)
  if (!row) throw _missingRemoteError()
  const sentId = marker.phase2.mutationId
  const state = phase2UnitsState(marker, row)
  if (state === 'phase2' || _rowHoldsLegacyTarget(row, marker, item?.taxonomyWriteTargets)) {
    return _updateCreatePhase2(itemId, { done: true, identityOutcome: 'none' }, { when: current => current.mutationId === sentId })
  }
  // Phase 2 runs automatically only at version 1, and only over the units as
  // the INSERT left them (D0 §10 point 4). Anything else, including those
  // values restored at a later version, is for review.
  if (state !== 'phase1' || Number(row.row_version) !== 1) {
    throw new SyncIdentityConflictError('observations', 'content', { fields: ['taxon_identity'] })
  }
  return _updateCreatePhase2(itemId, { verifiedAt: Date.now() }, { when: current => current.mutationId === sentId })
}

/**
 * Phase 2 (D0 §10 point 4): the frozen identity request against version 1,
 * with its persisted mutation id. A request dispatched by an earlier pass
 * (or older than the attempt deadline) has an unknown outcome and is
 * settled, never sent again (D0 §3.6 rule 2, §6).
 *
 * Returns { marker } when phase 2 is finished, { waiting: message } when it
 * must wait for a 429 pause, { gone: true } when the item was removed.
 * Throws SyncIdentityConflictError for review and a plain error to retry.
 */
async function _runCreatePhase2(itemId, observationId, marker, userId, item = null) {
  for (let round = 0; round < 3; round += 1) {
    let phase2 = marker?.phase2
    if (!phase2) return { gone: true }
    if (phase2.done) return { marker }
    const pause = _activePhase2Pause(userId, phase2)
    if (pause) return { waiting: pause }

    if (phase2.reused) {
      // A reused id is never settled: settle would return another payload's
      // receipt (D0 §3.4). Decide from the current row.
      const row = await _readOwnObservation(observationId)
      if (row && phase2UnitsState(marker, row) === 'phase2') {
        marker = await _updateCreatePhase2(itemId, { done: true, identityOutcome: 'none' })
        return marker ? { marker } : { gone: true }
      }
      throw new SyncIdentityConflictError('observations', 'content', { fields: ['taxon_identity'] })
    }

    if (marker.legacyInsert && !phase2.verifiedAt && !phase2.dispatchedAt) {
      marker = (await _verifyLegacyPhase2(itemId, observationId, marker, item))
        || (await _readQueueItem(itemId))?.createMarker || null
      if (!marker) return { gone: true }
      continue
    }

    const now = Date.now()
    const first = Number(phase2.firstDispatchedAt) || 0
    const outOfDate = first > 0 && (now - first > SAVE_ATTEMPT_DEADLINE_MS || first > now + 60_000)
    let outcome
    if (phase2.dispatchedAt || outOfDate) {
      outcome = await settleSaveAttempt(supabase, observationId, phase2.mutationId)
    } else {
      // Claimed in the same transaction that reads it: another tab or pass
      // that dispatched this attempt first makes this one settle instead.
      const claimed = await _updateCreatePhase2(itemId, { dispatchedAt: now, firstDispatchedAt: first || now }, {
        when: current => !current.dispatchedAt && current.mutationId === phase2.mutationId && !current.done,
      })
      if (!claimed) {
        marker = (await _readQueueItem(itemId))?.createMarker || null
        continue
      }
      marker = claimed
      outcome = await saveObservation(supabase, {
        observationId,
        expectedRowVersion: phase2.expectedRowVersion,
        changes: phase2.changes,
        identity: phase2.identity,
      }, { mutationId: phase2.mutationId })
    }

    // Every answer updates the marker only while it still holds the attempt
    // it answers: a stale answer, for example from a second consumer
    // without Web Locks, reloads the marker instead of replacing a newer
    // attempt.
    const sentId = phase2.mutationId
    const answer = async patch => {
      const updated = await _updateCreatePhase2(itemId, patch, { when: current => current.mutationId === sentId })
      if (updated) return { marker: updated }
      const reloaded = (await _readQueueItem(itemId))?.createMarker || null
      return reloaded ? { marker: reloaded, stale: true } : { gone: true }
    }

    const limited = _limitedOutcome(outcome)
    marker = (await _recordPhase2Limit(itemId, userId, outcome)) || marker
    if (_missingRemote(outcome)) throw _missingRemoteError()

    let next
    switch (outcome.kind) {
      case 'saved':
        next = await answer({ done: true, identityOutcome: outcome.identityOutcome || 'none', releaseId: outcome.releaseId ?? null })
        if (next.gone) return next
        marker = next.marker
        if (next.stale) continue
        return { marker }
      case 'refused': {
        // The concept is not in the active release and there is no provider
        // tuple to fall back on: nothing was written. The chosen name is
        // kept (owner, 2026-12-16): one follow-up save writes it as a plain
        // name, with no concept, so the find arrives named and the taxon can
        // be chosen again on its page. The user is told.
        const refusedIdentity = phase2.identity
        const plain = { action: 'clear', genus: refusedIdentity?.genus ?? null, species: refusedIdentity?.species ?? null, common_name: refusedIdentity?.common_name ?? null }
        const hasName = Boolean(plain.genus || plain.species || plain.common_name)
        if (refusedIdentity?.action !== 'clear' && hasName) {
          // The refused taxon's assessment is withheld (D0 §4.4); the
          // replacement still carries the pair, both NULL.
          next = await answer({
            ..._freshPhase2Attempt(),
            identity: plain,
            changes: { red_list_category: null, red_list_categories_json: null },
            refused: true,
            nameKept: true,
            refusedIdentity,
            releaseId: outcome.releaseId ?? null,
          })
          if (next.gone) return next
          marker = next.marker
          continue
        }
        next = await answer({ done: true, refused: true, nameKept: false, releaseId: outcome.releaseId ?? null })
        if (next.gone) return next
        marker = next.marker
        if (next.stale) continue
        return { marker }
      }
      case 'conflict':
      case 'abandoned': {
        const verdict = reclassifyPhase2(marker, outcome.row)
        if (verdict === 'done') {
          // Another client wrote the identity that was refused here: the
          // find has it, so nothing was refused for the user.
          next = await answer({ done: true, identityOutcome: 'none', ...(rowHoldsRefusedIdentity(marker, outcome.row) ? { refused: false } : {}) })
        } else if (verdict === 'resend' && phase2.expectedRowVersion === 1) {
          // Still version 1, as phase 1 left it: the same request as a new
          // attempt with a fresh id (D0 §3.4), after any 429 that preceded it.
          next = await answer(_freshPhase2Attempt())
          if (next.gone) return next
          marker = next.marker
          continue
        } else {
          throw new SyncIdentityConflictError('observations', 'content', { fields: ['taxon_identity'] })
        }
        if (next.gone) return next
        marker = next.marker
        if (next.stale) continue
        return { marker }
      }
      case 'rate_limited':
        // Definite: nothing was recorded and no delivery is open. The same
        // request is sent again with the same id once the pause is over.
        next = await answer({ dispatchedAt: null })
        if (next.gone) return next
        marker = next.marker
        continue
      case 'unknown': {
        if (outcome.reused || outcome.blockedBy?.reused) {
          // Persisted before anything else, so a later pass never settles it.
          next = await answer({ reused: true })
          if (next.gone) return next
          marker = next.marker
          continue
        }
        // The attempt stays dispatched: the next pass settles it before
        // anything else is sent for this observation.
        if (limited) return { waiting: _activePhase2Pause(userId, marker?.phase2) || _savePauseMessage(Date.now() + 1000) }
        throw new Error('The name of this find was sent but its outcome is not known yet; it will be checked')
      }
      case 'error':
      default:
        // Definite: nothing was recorded. A later attempt gets a fresh id.
        await answer(_freshPhase2Attempt())
        throw _saveOutcomeError(outcome)
    }
  }
  throw new Error('The name of this find kept conflicting; it will be retried')
}

async function _readQueueItem(itemId) {
  const items = await _readQueueItems()
  return (items || []).find(item => item?.id === itemId) || null
}

/**
 * The user's answer to a create-uncertain item: upload it again. The same
 * sync_key is sent, so a row that appears meanwhile is found, never
 * duplicated. An INSERT an older version sent with the name is sent again in
 * the two-phase form; the old payload is kept to recognise a late delivery.
 */
export async function recreateQueuedObservation(queueId) {
  const numId = parseInt(String(queueId).replace('queued-', ''), 10)
  if (!numId) return
  await _updateQueueItem(numId, current => {
    if (!current || current.syncErrorCode !== CREATE_UNCERTAIN_CODE) return current
    let createMarker = current.createMarker
    if (createMarker?.legacyInsert && createMarker.phase2 && !createMarker.phase2.done) {
      const fresh = buildCreateMarker(createMarker.phase1, {
        identity: createMarker.phase2.identity,
        mutationId: createMarker.phase2.mutationId,
      })
      createMarker = {
        ...createMarker,
        legacyInsert: false,
        phase1: fresh.phase1,
        priorPhase1: [...(createMarker.priorPhase1 || []), createMarker.phase1],
      }
    }
    return { ...buildQueueStatusUpdate(current, null), createMarker, syncInsertAttemptedAt: null, legacyRecoveryPending: false }
  })
  notifyQueueChanged()
  // The click may land during a pass that already skipped this item.
  triggerSync({ rerunIfActive: true })
}

async function _persistQueuedObservationIdentifications({
  observationId,
  userId,
  runs,
  debugContext = {},
} = {}) {
  if (!observationId || !userId || !Array.isArray(runs) || !runs.length) return

  for (const run of runs) {
    if (!run || !run.service || !run.requestFingerprint) continue
    if (!['success', 'no_match', 'error', 'stale', 'unavailable'].includes(run.status)) continue

    try {
      if (_isDebugQueueEnabled()) {
        _debugQueue('persisting queued AI identification run', {
          observationId,
          service: run.service,
          status: run.status,
          ...debugContext,
        })
      }

      await saveIdentificationRun({
        observationId,
        userId,
        service: run.service,
        requestFingerprint: run.requestFingerprint,
        imageFingerprint: run.imageFingerprint || '',
        cropFingerprint: run.cropFingerprint || null,
        language: run.language || null,
        modelVersion: run.modelVersion || null,
        status: run.status || 'success',
        results: Array.isArray(run.results) ? run.results : [],
        errorMessage: run.errorMessage || null,
        topPrediction: run.topPrediction || null,
      })
    } catch (error) {
      console.warn('Failed to persist queued AI identification run:', {
        observationId,
        service: run.service,
        status: run.status,
        error: {
          message: error?.message || String(error || 'Unknown error'),
        },
      })
    }
  }
}

async function _runSyncQueue() {
  // QA round 3: navigator.onLine removed as a hard prerequisite (stale-false
  // WebView flag stranded a fully-connected device). Authority: the caller
  // (triggerSync) already gates on canPerformCloudMutation() — i.e. the
  // backend-validated AUTHENTICATED_COMPLETE state — plus the user's sync
  // connection preference below. If the device is actually offline the
  // first remote op fails with a transport error, the item stays queued as
  // 'retrying', and the existing retry/revalidation machinery takes over.
  if (!canSyncOnCurrentConnection()) return
  console.info('[sync] queue pass started')

  // Local-only, no auth dependency: check there is anything queued before
  // touching Supabase auth at all. A native resume while
  // AUTHENTICATED_COMPLETE fires this pass unconditionally, so an empty
  // queue must not cost a session refresh.
  const items = await _readQueueItems()
  if (!items || !items.length) return
  await _ensureQueuedSyncKeys(items)

  // Transport-safe: connectivity may vanish between the capability check and
  // this refresh (stale-COMPLETE race). A thrown "Failed to fetch" here must
  // not reject the sync pass — queued items stay untouched and the next
  // reconnect trigger retries.
  let session
  try {
    session = await getSharedAuthSession({ refresh: true })
  } catch (err) {
    const label = classifySessionRefreshFailure(err)
    console.warn(`Sync pass skipped — session refresh failed (${label}):`, err?.message || err)
    return
  }
  if (!session?.user?.id) return
  const authUserId = _normalizeQueueUserId(session.user.id)

  const pendingCount = items.filter(item => !_isBlockedQueueItem(item)).length
  if (pendingCount) {
    // Fire-and-forget: don't let a pending notification-permission dialog
    // block the sync pass. The service pins the process so the pass survives
    // the screen turning off; a start failure just means foreground-only sync.
    startUploadForegroundService(
      pendingCount === 1 ? 'Uploading observation…' : `Uploading ${pendingCount} observations…`
    )
  }

  // Remote ids already owned by SOME queue item — persisted before this pass
  // or inserted/recovered during it. Recovery may never hand one of these to
  // a different item (multi-item integrity, QA round 2).
  const claimedRemoteIds = new Set(
    items.map(other => other?.remoteObservationId).filter(Boolean)
  )

  for (const item of items) {
    // Mid-pass halt on capability loss (e.g. runtime COMPLETE→CACHED
    // downgrade) — replaces the old stale-prone navigator.onLine check.
    if (!canPerformCloudMutation().allowed) break
    const queueUserId = _queueUserFromItem(item)

    try {
      const queuedImages = _normalizeQueuedImages(item.imageEntries || item.imageBlobs)
      const queueKey = String(item?.queueKey || '').trim() || _queueKeyForUser(queueUserId)
      const observationPayload = item?.obsPayload || {}
      const { databasePayload: queuedDatabasePayload, selection: queuedTaxonomySelection } = takeQueuedTaxonomySelection(observationPayload)
      const queuedAiIdentificationRuns = Array.isArray(observationPayload.aiIdentificationRuns)
        ? observationPayload.aiIdentificationRuns
        : []
      const observationOwnerFieldName = Object.prototype.hasOwnProperty.call(observationPayload, 'user_id')
        ? 'user_id'
        : (Object.prototype.hasOwnProperty.call(observationPayload, 'owner_id')
          ? 'owner_id'
          : (Object.prototype.hasOwnProperty.call(observationPayload, 'created_by') ? 'created_by' : null))
      const observationOwnerValue = observationOwnerFieldName ? observationPayload[observationOwnerFieldName] : null
      const normalizedObservationOwnerValue = _normalizeQueueUserId(observationOwnerValue)
      const action = _isBlockedQueueItem(item)
        ? 'skip'
        : (item.remoteObservationId ? 'upload' : 'insert observation')
      _debugQueue('before processing item', {
        itemId: item.id,
        itemType: observationPayload ? 'observation' : 'unknown',
        authUserId,
        queueUserId,
        queueKey,
        observationOwnerFieldName,
        observationOwnerValue: normalizedObservationOwnerValue || null,
        hasSession: Boolean(session),
        action,
      })

      if (_isBlockedQueueItem(item)) {
        continue
      }

      if (!queueUserId) {
        const reason = 'queued item is missing an auth user id'
        await _markQueueItemBlocked(item.id, reason, {
          syncErrorCode: 'missing_auth_user',
          blockedByUserId: authUserId,
          blockedQueueUserId: null,
        })
        notifyQueueChanged()
        _warnBlockedQueueItemOnce(item.id, { itemId: item.id, authUserId, queueUserId, reason })
        continue
      }

      if (queueUserId !== authUserId) {
        await _markQueueItemBlocked(item.id, BLOCKED_QUEUE_REASON, {
          syncErrorCode: 'auth_user_mismatch',
          blockedByUserId: authUserId,
          blockedQueueUserId: queueUserId,
        })
        notifyQueueChanged()
        _warnBlockedQueueItemOnce(item.id, {
          itemId: item.id,
          authUserId,
          queueUserId,
        })
        continue
      }

      if (normalizedObservationOwnerValue && normalizedObservationOwnerValue !== authUserId) {
        const reason = 'queued observation owner does not match the current auth user'
        await _markQueueItemBlocked(item.id, reason, {
          syncErrorCode: 'auth_user_mismatch',
          blockedByUserId: authUserId,
          blockedQueueUserId: queueUserId,
        })
        notifyQueueChanged()
        console.warn('Skipping queued upload with mismatched observation owner:', {
          itemId: item.id,
          authUserId,
          queueUserId,
          observationOwnerFieldName,
          observationOwnerValue: normalizedObservationOwnerValue,
        })
        continue
      }

      let obsId = item.remoteObservationId || null
      // A row linked by the one-time legacy recovery is never written to:
      // no cover keys and no taxonomy identity; only children are uploaded.
      let observationWriteProtected = item.remoteObservationRecovery === 'legacy'

      // Built before recovery: the legacy lookup compares the cloud row
      // against exactly what this item would insert.
      let repairedPayload = {
        ...queuedDatabasePayload,
        user_id: authUserId,
        visibility: toCloudVisibility(observationPayload.visibility, 'public'),
        ...normalizeObservationGeography(observationPayload),
      }
      delete repairedPayload.owner_id
      delete repairedPayload.created_by
      delete repairedPayload.userId
      delete repairedPayload.queueUserId
      delete repairedPayload.queueKey
      delete repairedPayload.remoteObservationId
      delete repairedPayload.aiIdentificationRuns
      // Web never sends the retired desktop identity.
      delete repairedPayload.desktop_id
      if (repairedPayload.gpsLat !== undefined) {
        repairedPayload.gps_latitude = repairedPayload.gpsLat
        delete repairedPayload.gpsLat
      }
      if (repairedPayload.gpsLon !== undefined) {
        repairedPayload.gps_longitude = repairedPayload.gpsLon
        delete repairedPayload.gpsLon
      }
      if (repairedPayload.gpsAltitude !== undefined) {
        repairedPayload.gps_altitude = repairedPayload.gpsAltitude
        delete repairedPayload.gpsAltitude
      }
      if (repairedPayload.photoGps !== undefined) {
        delete repairedPayload.photoGps
      }
      // Provenance is inserted atomically with the coordinates, or not at
      // all: an incomplete/incompatible pair must never fail the insert.
      sanitizeQueuedLocationProvenance(repairedPayload)

      // Remote recovery ONLY heals a lost insert response: it requires a
      // persisted prior insert attempt (see shouldAttemptRemoteRecovery) and
      // never resolves to a remote id another queue item already claimed.
      // A fresh item goes straight to a fresh insert below.
      if (!obsId && shouldAttemptRemoteRecovery(item)) {
        obsId = await _findRemoteObservationForQueueItem({
          ...item,
          userId: queueUserId,
          obsPayload: {
            ...observationPayload,
            user_id: authUserId,
          },
        }, claimedRemoteIds, repairedPayload, Boolean(queuedTaxonomySelection) || queuedAiIdentificationRuns.length > 0)
        if (obsId) {
          claimedRemoteIds.add(obsId)
          // The disposition is persisted with the link, so every later pass
          // also leaves the matched row unwritten.
          const updatedItem = await _updateQueueItem(item.id, current => current ? {
            ...current,
            remoteObservationId: obsId,
            remoteObservationRecovery: 'legacy',
            syncRecoveredRemoteIdAt: Date.now(),
            legacyRecoveryPending: false,
          } : current)
          if (!updatedItem) continue
          observationWriteProtected = true
        }
      }

      // A pre-key item whose keyless INSERT has an unknown outcome and could
      // not be linked: that INSERT may have landed under no key, so a keyed
      // INSERT could duplicate it. Only the user decides (Upload again).
      if (!obsId && item.legacyRecoveryPending === true && Number(item.syncInsertAttemptedAt) > 0) {
        throw new CreateUncertainError()
      }

      // Legacy recovery never links an item with observation-level data to
      // write; if one is found anyway, fail visibly rather than write or drop it.
      if (observationWriteProtected && queuedAiIdentificationRuns.length) {
        throw new SyncIdentityConflictError('observations', 'legacy-identification')
      }
      if (observationWriteProtected && queuedTaxonomySelection) {
        throw new SyncIdentityConflictError('observations', 'legacy-identity')
      }

      // D0 §10: the create marker freezes both phases before anything is
      // sent; every later pass sends and compares exactly that.
      let marker = item.createMarker || null
      if (!marker && !observationWriteProtected) {
        // No marker without a committed key: a failed key backfill is
        // retried, not mistaken for a removed item.
        if (!isSyncKey(repairedPayload.sync_key)) throw new Error('Queued observation has no sync key yet; it will be retried')
        marker = await _freezeCreateMarker(item, repairedPayload, queuedTaxonomySelection)
        if (!marker) continue
      }

      // 1. Create the observation once (phase 1). The INSERT is never
      // repeated automatically: after an ambiguous failure the row is looked
      // up by its sync_key and compared with the marker.
      if (!obsId) {
        // No POST without a committed key.
        if (!isSyncKey(marker.phase1?.sync_key)) throw new Error('Queued observation has no sync key yet; it will be retried')
        await _setQueueSyncStatus(item.id, 'saving-observation', {
          syncImageCount: queuedImages.length,
        })
        let adopted = null
        // A legacy (pre-key) item whose keyless lookup just found nothing
        // never sent this key: its INSERT is still to come.
        const insertOutcomeUnknown = Number(item.syncInsertAttemptedAt) > 0 && item.legacyRecoveryPending !== true
        if (insertOutcomeUnknown) {
          adopted = await _adoptCreatedObservation(item, marker, authUserId, claimedRemoteIds, queuedImages[0]?.syncKey || null)
        } else {
          // Persist the attempt marker BEFORE the network request: once it
          // is set, the outcome of this INSERT is unknown until an answer
          // proves it, and no later pass repeats it.
          // Claimed in the transaction that reads it: a second tab or pass
          // that saw the same unattempted item sends nothing.
          let claimedInsert = false
          await _updateQueueItem(item.id, current => {
            // A pre-key item's earlier attempt was keyless and was looked up
            // above: its first keyed INSERT is still to come.
            const attempted = Number(current?.syncInsertAttemptedAt) > 0 && current?.legacyRecoveryPending !== true
            if (!current || current.remoteObservationId || attempted || current.syncStage === BLOCKED_QUEUE_STAGE) return current
            claimedInsert = true
            return { ...current, syncInsertAttemptedAt: Date.now(), legacyRecoveryPending: false }
          })
          if (!claimedInsert) continue
          updateUploadForegroundService('Saving observation…')

          _debugQueue('observation insert payload', {
            itemId: item.id,
            authUserId,
            queueUserId,
            observationOwnerFieldName: 'user_id',
            observationOwnerValue: authUserId,
            payloadKeys: Object.keys(marker.phase1).sort(),
          })

          const { data: obsData, error, status } = await supabase.from('observations').insert(marker.phase1).select('id, row_version').single()
          if (error && isSyncKeyConflict(error, 'observations')) {
            // The row with this key exists: an earlier delivery landed.
            adopted = await _adoptCreatedObservation(item, marker, authUserId, claimedRemoteIds, queuedImages[0]?.syncKey || null)
          } else if (error) {
            if (isDefiniteInsertFailure(error, status)) {
              // Nothing was written and no delivery is open: the next pass
              // may send the INSERT again.
              await _updateQueueItem(item.id, current => current ? { ...current, syncInsertAttemptedAt: null } : current)
            }
            throw error
          } else {
            adopted = { id: obsData.id, phase2Done: false }
          }
        }

        obsId = adopted.id
        claimedRemoteIds.add(obsId)
        const updatedItem = await _updateQueueItem(item.id, current => current ? {
          ...current,
          remoteObservationId: obsId,
          ...(adopted.phase2Done && current.createMarker?.phase2
            ? { createMarker: { ...current.createMarker, phase2: { ...current.createMarker.phase2, done: true } } }
            : {}),
        } : current)
        if (!updatedItem) continue
        marker = updatedItem.createMarker || marker
      }

      // Phase 2: the identity, through save_observation at version 1.
      if (marker?.phase2 && !marker.phase2.done) {
        await _setQueueSyncStatus(item.id, 'saving-taxonomy-identity', {
          syncImageCount: queuedImages.length,
        })
        const phase2 = await _runCreatePhase2(item.id, obsId, marker, authUserId, item)
        if (phase2.gone) continue
        if (phase2.waiting) {
          await _setQueueSyncStatus(item.id, 'retrying', { syncErrorMessage: phase2.waiting })
          _scheduleSyncRetry()
          continue
        }
        marker = phase2.marker || marker
      }
      const identityRefused = marker?.phase2?.refused === true
        ? { nameKept: marker.phase2.nameKept === true }
        : null


      // 2. Reconcile against remote state so a stale local queue can heal itself.
      // Old clients persisted reservation-only indexes. Rebuild from verified
      // objects instead of trusting those local completion hints.
      const completedImageIndexes = new Set()
      await _setQueueSyncStatus(item.id, 'reconciling', {
        syncImageCount: queuedImages.length,
      })
      const writeOptions = { writeProtected: observationWriteProtected }
      const remoteState = await _fetchRemoteObservationState(obsId, queuedImages, writeOptions)
      remoteState.completedIndexes.forEach(index => completedImageIndexes.add(index))
      if (completedImageIndexes.size >= queuedImages.length) {
        await _persistQueuedObservationIdentifications({
          observationId: obsId,
          userId: authUserId,
          runs: queuedAiIdentificationRuns,
          debugContext: {
            itemId: item.id,
            stage: 'remote-reconcile',
          },
        })
        await _finalizeSyncedQueueItem(item, obsId, queuedImages, 'remote-reconcile', { ...writeOptions, identityRefused })
        continue
      }
      if (remoteState.completedIndexes.length) {
        await _updateQueueItem(item.id, current => current ? {
          ...current,
          completedImageIndexes: [...completedImageIndexes].sort((a, b) => a - b),
        } : current)
      }

      let uploadPolicy = _cloudPlanCache.get(queueUserId)
      if (!uploadPolicy) {
        uploadPolicy = await fetchCloudPlanProfile(queueUserId)
        _cloudPlanCache.set(queueUserId, uploadPolicy)
      }
      // This queue item is the device-local pending-upload fallback.
      // Keep it on-device and retry later if the worker or R2 upload fails;
      // do not mark the cloud media as synced until the upload is verified.
      for (let i = 0; i < queuedImages.length; i++) {
        if (completedImageIndexes.has(i)) continue

        const image = queuedImages[i]
        await _setQueueSyncStatus(item.id, 'uploading-image', {
          syncImageIndex: i + 1,
          syncImageCount: queuedImages.length,
        })
        updateUploadForegroundService(`Uploading image ${i + 1} of ${queuedImages.length}…`)
        let preparedImage = image
        const preparedUploadMode = image.uploadMeta?.upload_mode || null
        const preparedQualityProfile = image.uploadMeta?.quality_profile || null
        if (isBlob(image.blob) && (
          !image.uploadBlob
          || preparedUploadMode !== uploadPolicy.uploadMode
          || preparedQualityProfile !== uploadPolicy.qualityProfile
        )) {
          const prepared = await prepareImageVariants(image.blob, uploadPolicy)
          preparedImage = {
            ...image,
            uploadBlob: prepared.uploadBlob,
            uploadMeta: prepared.uploadMeta,
            variants: prepared.variants,
          }
          await _persistPreparedQueuedImage(item.id, i, preparedImage)
        }
        queuedImages[i] = preparedImage

        const blobType = preparedImage.uploadBlob?.type || preparedImage.uploadType || ''
        const ext = imageExtensionForMimeType(blobType)
        let remoteReservation = _queuedImageReservation(remoteState.imageRows, image, i)
        if (!remoteReservation && image.reservedImageId) {
          // The saved reservation is not a live row of this observation:
          // verify it before any upload (tombstone or other parent fails
          // visibly; a hard-deleted row is reserved again with the same key).
          remoteReservation = await _verifyMissingQueuedReservation(item.id, i, image.reservedImageId, obsId, authUserId)
        }
        let path = remoteReservation?.storage_path || buildObservationImageStoragePath({
          userId: authUserId,
          observationId: obsId,
          sortOrder: i,
          extension: ext,
        })

        // Only a verified live row of this observation is ever uploaded to.
        let reservedImageId = remoteReservation?.id || null
        if (!reservedImageId) {
          // No POST without a committed key: the retry repeats it unchanged.
          if (!isSyncKey(image.syncKey)) throw new Error('Queued image has no sync key yet; it will be retried')
          const reservedRow = await reserveObservationImage({
            observation_id: obsId,
            user_id: authUserId,
            sync_key: image.syncKey,
            storage_path: path,
            image_type: 'field',
            sort_order: i,
            aiCropRect: image.aiCropRect,
            aiCropSourceW: image.aiCropSourceW,
            aiCropSourceH: image.aiCropSourceH,
            aiCropIsCustom: image.aiCropIsCustom === true,
            ...preparedImage.uploadMeta,
            storage_exif_safe: preparedImage.uploadMeta?.storage_exif_safe === true,
            ingestMethod: image.ingestMethod,
          })
          reservedImageId = reservedRow.id
          // An adopted row keeps its own reserved key: upload to that object.
          if (reservedRow.storage_path) path = reservedRow.storage_path
          // Persist so retry reuses the same row. If the existing slot is a
          // raw Blob (legacy queue shape), serialize preparedImage first —
          // spreading a Blob yields {} and would silently lose the bytes.
          const serializedForReserve = await _serializeQueuedImageForStorage(preparedImage)
          await _updateQueueItem(item.id, current => {
            if (!current) return current
            const entries = [...(current.imageEntries || current.imageBlobs || [])]
            const base = isBlob(entries[i]) ? serializedForReserve : (entries[i] || {})
            entries[i] = { ...base, reservedImageId }
            return { ...current, imageEntries: entries }
          })
        }
        // Final confirmation finds this image's row by its cloud id.
        queuedImages[i] = { ...preparedImage, reservedImageId }
        // A refused or failed upload keeps the bytes and the reserved row: the
        // next try uploads to the same row and key.
        await uploadPreparedObservationImageVariants(preparedImage, path, {
          uploadPolicy,
          uploadOrigin: 'web',
          userId: authUserId,
          observationId: obsId,
          imageId: reservedImageId,
        })
        // The cover is only filled while empty, never replaced: the condition
        // is part of each UPDATE, so a cover set elsewhere at any time
        // (including during this upload) is left as it is. A cover already
        // complete when read needs no UPDATE at all.
        if (!observationWriteProtected && !remoteState.coverComplete) {
          await syncObservationMediaKeys(obsId, path, { sortOrder: i, fillOnly: true })
        }

        completedImageIndexes.add(i)
        await _updateQueueItem(item.id, current => current ? {
          ...current,
          remoteObservationId: obsId,
          completedImageIndexes: [...completedImageIndexes].sort((a, b) => a - b),
          syncImageIndex: i + 1,
          syncImageCount: queuedImages.length,
        } : current)
      }

      await _persistQueuedObservationIdentifications({
        observationId: obsId,
        userId: authUserId,
        runs: queuedAiIdentificationRuns,
        debugContext: {
          itemId: item.id,
        },
      })

      // 3. Confirm remote DB/image state, then purge from the offline queue.
      await _finalizeSyncedQueueItem(item, obsId, queuedImages, 'local-sync', { ...writeOptions, identityRefused })
    } catch (err) {
      const message = String(err?.message || err || 'Upload failed')
      const unrecoverable = /authenticated user id|missing authenticated user|different signed-in user|missing an auth user id|owner does not match|violates row-level security/i.test(message)
      const classified = classifyQueueSyncError(err)
      if (classified.isBlocked) {
        await _markQueueItemBlocked(item.id, classified.blockedReason || message, {
          syncErrorMessage: classified.syncErrorMessage || message,
          blockedReason: classified.blockedReason || message,
          syncBlockedReason: classified.blockedReason || message,
          syncErrorCode: classified.syncErrorCode || null,
          blockedByUserId: authUserId,
          blockedQueueUserId: queueUserId,
        })
        notifyQueueChanged()
      } else if (unrecoverable) {
        console.warn('Background sync skipped for queue item', item.id, message)
        await _markQueueItemBlocked(item.id, message, {
          syncErrorMessage: message,
          blockedReason: message,
          syncBlockedReason: message,
          blockedByUserId: authUserId,
          blockedQueueUserId: queueUserId,
        })
        notifyQueueChanged()
      } else {
        console.error('Background sync failed for queue item', item.id, err)
      }
      if (classified.isRetryable && !unrecoverable) {
        await _setQueueSyncStatus(item.id, 'retrying', {
          syncErrorMessage: message,
        })
        _scheduleSyncRetry()
        break // Network or RLS failure — halt processing to avoid looping errors
      }
    }
  }
}

let _syncRerunRequested = false

// One queue consumer at a time across tabs and WebViews, where the Web Locks
// API exists: a pass that finds another tab consuming the queue does nothing.
// The claims in IndexedDB cover engines without it.
function _runSyncQueueExclusive() {
  const locks = globalThis.navigator?.locks
  if (typeof locks?.request !== 'function') return _runSyncQueue()
  return locks.request('sporely-sync-queue', { ifAvailable: true }, lock => {
    if (lock) return _runSyncQueue()
    // Another tab is consuming a snapshot that may predate this tab's work:
    // come back rather than lose this wake-up.
    _scheduleSyncRetry()
    return null
  })
}

export async function triggerSync({ rerunIfActive = false } = {}) {
  if (isSyncing) {
    // A rearmed item (Upload again) must not wait for an unrelated trigger.
    if (rerunIfActive) _syncRerunRequested = true
    return _currentSyncPromise
  }

  // Stage B2b: refuse to consume queued work when the capability model
  // says a live authenticated session isn't available. This preserves
  // queued observations across CACHED / REAUTH_REQUIRED — they are NOT
  // marked failed and their per-item retry state is untouched. When the
  // auth state transitions back to COMPLETE, the existing reconnect
  // triggers (`online`, `focus`, `visibilitychange:visible`) will call
  // triggerSync() again and pick up where we left off.
  if (!canPerformCloudMutation().allowed) {
    debugImagePipeline('trigger sync deferred — capability denied')
    return null
  }

  debugImagePipeline('trigger sync requested')
  isSyncing = true
  _currentSyncPromise = _trackQueueOperation(_runSyncQueueExclusive())
    .finally(() => {
      isSyncing = false
      _currentSyncPromise = null
      _settleUploadKeepalive()
      if (_syncRerunRequested) {
        _syncRerunRequested = false
        globalThis.setTimeout?.(() => { void triggerSync() }, 0)
      }
    })
  return _currentSyncPromise
}

function _settleUploadKeepalive() {
  // A scheduled retry means the pass ended on a retryable error. Keep the
  // foreground service alive so the retry can fire with the screen off, but
  // only for a bounded number of cycles — after that, syncing resumes the
  // next time the app is foregrounded.
  if (_retryTimer && _keepaliveRetryCycles < KEEPALIVE_MAX_RETRY_CYCLES) {
    _keepaliveRetryCycles += 1
    updateUploadForegroundService('Waiting to retry upload…')
    return
  }
  _keepaliveRetryCycles = 0
  stopUploadForegroundService()
}

async function _drainQueueForBackgroundTask() {
  const active = [..._activeQueueOperations]
  if (active.length) {
    await Promise.allSettled(active)
  }
  await triggerSync()
}

export async function requestBackgroundSync() {
  if (!isNativeApp()) {
    await triggerSync()
    return
  }
  if (_backgroundTaskRegistered) return
  _backgroundTaskRegistered = true

  try {
    await BackgroundTask.beforeExit(async (data) => {
      const activeId = data?.taskId
      try {
        await _drainQueueForBackgroundTask()
      } catch (error) {
        console.warn('Background sync task failed:', error)
      } finally {
        try {
          if (activeId) {
            BackgroundTask.finish({ taskId: activeId })
          }
        } catch (finishError) {
          console.warn('Background task finish failed:', finishError)
        }
      }
    })
  } catch (error) {
    _backgroundTaskRegistered = false
    console.warn('Background task registration failed:', error)
  }
}

// Boot logic: Listen for connection restoral, and also check when the file is first evaluated.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener(CLOUD_UPLOAD_POLICY_CHANGED_EVENT, () => {
    _cloudPlanCache.clear()
  })
  window.addEventListener('online', triggerSync)
  window.addEventListener('focus', triggerSync)
  window.addEventListener('pageshow', triggerSync)
  onConnectionTypeChange(triggerSync)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') triggerSync()
    else if (!isNativeApp()) triggerSync()
  })
  setTimeout(() => {
    triggerSync()
    if (isNativeApp()) {
      requestBackgroundSync()
    }
  }, 1000)
}
