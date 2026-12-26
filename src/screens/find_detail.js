import { supabase } from '../supabase.js'
import { formatDate, formatTime, getIntlLocale, getLocale, getTaxonomyLanguage, t } from '../i18n.js'
import { state } from '../state.js'
import { navigate, goBack } from '../router.js'
import { showToast } from '../toast.js'
import { searchTaxa, formatDisplayName, splitScientificName } from '../artsorakel.js'
import {
  buildIdentifyFingerprint,
  debugPhotoId,
  getAvailableIdentifyServices,
  getIdentifyTopProbability,
  _renderServiceIcon,
  loadObservationIdentifications,
  renderIdentifyResultRows,
  renderIdentifyRedlistSummary,
  getPredictionRedlistCategory,
  getPredictionRedlistCategoriesMap,
  saveIdentificationRun,
  markRequestedServicesRunning,
  shouldRunServiceFromTab,
  wireIdentifyRunButtonPressFeedback,
  ID_SERVICE_ARTSORAKEL,
  ID_SERVICE_INATURALIST,
  normalizeIdentifyService,
} from '../ai-identification.js'
import { fetchCommentAuthorMap, getCommentAuthor } from '../comments.js'
import { deleteObservationMedia, verifyWorkerObjectExists, downloadObservationImageBlob, resolveMediaSources, updateObservationImageCrop, prepareImageVariants, uploadPreparedObservationImageVariants, reserveObservationImage, syncObservationMediaKeys, imageExtensionForBlob, buildObservationImageStoragePath, fetchObservationImageRows, getVariantPath } from '../images.js'
import { bindProtectedMedia, releaseProtectedMediaWithin } from '../protected-media.js'
import { getMediaUploadBaseUrl } from '../images.js'
import { classifyDraftAge, invalidateFindsCardImages, loadFinds, openFinds, restoreFindsAfterDetailReturn } from './finds.js'
import { openPhotoViewer } from '../photo-viewer.js'
import { createScaleBarElement, pickScaleBar, renderScaleBar, umPerLoadedPixel } from '../scale-bar.js'
import { imageHtml, wireImageFallback } from '../image-helpers.js'
import { openAiCropEditor } from '../ai-crop-editor.js'
import { createImageCropMeta, normalizeAiCropRect, shouldShowAiCropOverlay } from '../image_crop.js'
import { esc as _esc } from '../esc.js'
import { getArtsorakelMaxEdge, getDefaultVisibility, getPhotoIdMode, resolvePhotoIdServices, setLastSyncAt, getUseSystemCamera, NATIVE_CAMERA_JPEG_QUALITY } from '../settings.js'
import { normalizeVisibility, observationUsesPrivacySlot, toCloudVisibility } from '../visibility.js'
import { getIdentifyNoMatchMessage, runIdentifyForBlobs, runIdentifyForMediaKeys } from '../identify.js'
import { loadInaturalistSession } from '../inaturalist.js'
import { refreshHome } from './home.js'
import { requireCloudMutation, canPerformCloudMutation } from '../capabilities.js'
import { loadPeopleSocialState } from './people.js'
import { buildGpsMetaHtml } from './review.js'
import { lookupCoordinateKey, lookupReverseLocation } from '../location-lookup.js'
import { fetchCloudPlanProfile } from '../cloud-plan.js'
import { isAndroidNativeApp } from '../camera-actions.js'
import { playIrisShutter } from '../iris-shutter.js'
import { NativeCamera, isPickerCancel, pickImagesWithNativePhotoPicker, nativePickedPhotoToFile } from './import-helpers.js'
import { setCaptureCompleteHandler } from './capture.js'
import { debugImagePipeline } from '../image-pipeline-debug.js'
import { prepareImageBlobForUpload } from '../image_crop.js'
import { INGEST_METHOD, isBlob, normalizeCoordinatePair } from '../observation-shapes.js'
import { focusObservationOnMapScreen, openMapLocationPickerScreen } from '../map-loader.js'
import { LOCATION_SOURCE, LOCATION_STATUS } from '../location-provenance.js'
import { identityForSave, newMutationId, saveObservation, settleSaveAttempt } from '../save-observation.js'
import { planDetailConflictMerge } from '../detail-save-conflict.js'
import { buildExternalMapUrl, MAP_LINK_SERVICES } from '../map-links.js'
import { confirmPublishIfNeeded, loadExistingObservationFacts } from '../publish-notice.js'
import {
  OBSERVATION_AI_SELECTION_GROUP,
  OBSERVATION_PRIVACY_GROUP,
  OBSERVATION_RED_LIST_GROUP,
  diffObservationScalars,
} from '../observation-scalar-diff.js'
import {
  TAXON_IDENTITY_COLUMNS,
  externalTaxonomySelectionForCandidate,
  isProvenSporelySelection,
  resolveExternalTaxonomySelection,
  taxonIdentityPatchForSelection,
  taxonomySelectionForTaxon,
} from '../taxonomy-v2.js'

let currentObs    = null
let selectedTaxon = null
let currentObsIsOwner = false
let returnScreenOverride = null
let hideCancelOverride = false
let detailLocationSuggestions = []
let detailLocationLookupKey = ''
let detailLocationAutoApplied = ''
let detailLocationLookup = null
let detailImageRows = []
let detailImageSources = []
let detailAiSources = []
let detailAuthorProfile = null
let detailFriendship = null
let detailFollowState = { user: false, observation: false, taxon: false, genus: false }
let detailPrivacySlotCount = null
let detailLoadGeneration = 0
let detailSporeSummaries = { available: false, rows: [] }
let detailSporeMosaic = null
const detailAiState = {
  running: false,
  runningByService: {},
  activeService: null,
  availability: {},
  resultsByService: {},
  cachedRows: [],
  selectedService: null,
  selectedPrediction: null,
  selectedPredictionByService: {},
  selectedProbabilityByService: {},
  currentFingerprint: '',
  requestedFingerprint: '',
  currentFingerprintByService: {},
  requestedFingerprintByService: {},
  localInputsChanged: false,
  stale: false,
}

let detailThumbCropObserver = null
let detailThumbCropFrameUpdates = new WeakMap()
let detailImageCropDirty = false

function _clearDetailThumbCropObserver() {
  detailThumbCropObserver?.disconnect()
  detailThumbCropObserver = null
  detailThumbCropFrameUpdates = new WeakMap()
}

function _findDetailGalleryItemByImageId(imageId) {
  const targetId = String(imageId || '').trim()
  if (!targetId) return null
  return Array.from(document.querySelectorAll('#detail-gallery .detail-gallery-item-wrap'))
    .find(item => String(item?.dataset?.imageId || '').trim() === targetId) || null
}

function _renderDetailThumbCropFrame(item, img, rect) {
  const normalized = normalizeAiCropRect(rect)
  if (!item || !img || !normalized) return null

  const frame = document.createElement('div')
  frame.className = 'ai-crop-frame ai-crop-frame--thumb'
  frame.setAttribute('aria-hidden', 'true')
  item.appendChild(frame)

  const update = () => {
    if (!item.isConnected || !img.isConnected) return

    const itemRect = item.getBoundingClientRect()
    const imgRect = img.getBoundingClientRect()
    if (!itemRect.width || !itemRect.height || !imgRect.width || !imgRect.height) return

    const left = imgRect.left - itemRect.left + imgRect.width * normalized.x1
    const top = imgRect.top - itemRect.top + imgRect.height * normalized.y1
    const width = imgRect.width * (normalized.x2 - normalized.x1)
    const height = imgRect.height * (normalized.y2 - normalized.y1)

    frame.style.left = `${left}px`
    frame.style.top = `${top}px`
    frame.style.width = `${width}px`
    frame.style.height = `${height}px`
  }

  detailThumbCropFrameUpdates.set(item, update)
  item.__detailThumbCropUpdate = update
  if (typeof ResizeObserver !== 'undefined') {
    if (!detailThumbCropObserver) {
      detailThumbCropObserver = new ResizeObserver(entries => {
        for (const entry of entries) {
          detailThumbCropFrameUpdates.get(entry.target)?.()
        }
      })
    }
    detailThumbCropObserver.observe(item)
  }

  const scheduleUpdate = () => requestAnimationFrame(update)
  img.addEventListener('load', scheduleUpdate, { once: true })
  scheduleUpdate()

  return frame
}

function _syncDetailThumbCropOverlay(item, row) {
  if (!item || !row) return
  const img = item.querySelector('.detail-gallery-img')
  if (!img) return

  item.querySelectorAll('.ai-crop-frame--thumb').forEach(node => node.remove())
  detailThumbCropFrameUpdates.delete(item)
  delete item.__detailThumbCropUpdate

  const rect = normalizeAiCropRect({
    x1: row.ai_crop_x1,
    y1: row.ai_crop_y1,
    x2: row.ai_crop_x2,
    y2: row.ai_crop_y2,
  })
  if (!shouldShowAiCropOverlay(rect, row.ai_crop_is_custom === true)) return

  _renderDetailThumbCropFrame(item, img, rect)
  requestAnimationFrame(() => item.__detailThumbCropUpdate?.())
}

function _hasStoredAiResult(result = null) {
  return ['success', 'no_match', 'error', 'stale', 'unavailable'].includes(result?.status)
    || (Array.isArray(result?.predictions) && result.predictions.length > 0)
}

function _hasAiRunResult(result = null) {
  return ['success', 'no_match', 'error', 'unavailable', 'stale'].includes(result?.status)
}

function _tf(key, fallback) {
  const value = t(key)
  return value && value !== key ? value : fallback
}

function _detailAiRunDisabledTitle() {
  return _tf('detail.onlyOwnerRunAiId', 'Only the owner can run AI Photo ID')
}

function _canViewDetailAiResult(service, result = null) {
  void service
  return _hasStoredAiResult(result)
    || result?.status === 'running'
}

function _canRunDetailAiService(service, result = null) {
  const normalizedService = normalizeIdentifyService(service)
  return currentObsIsOwner
    && Boolean(detailAiState.availability?.[normalizedService]?.available)
    && !detailAiState.running
    && !detailAiState.runningByService?.[normalizedService]
    && shouldRunServiceFromTab(result)
}

function _detailAiNormalizeText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

function _detailAiObservationScientificName(obs = currentObs) {
  return _detailAiNormalizeText([obs?.genus, obs?.species].filter(Boolean).join(' '))
}

function _buildShareFilenameStem(obs) {
  const sci = [obs?.genus, obs?.species].filter(Boolean).join(' ').trim()
    || obs?.ai_selected_scientific_name
    || obs?.common_name
    || ''
  const date = _shareObservationDate(obs)
  const name = _shareFilenameSlug(sci) || 'sporely'
  return date ? `${name}-${date}` : name
}

function _shareObservationDate(obs) {
  const raw = obs?.date || obs?.captured_at || obs?.created_at
  if (!raw) return ''
  const dt = new Date(raw)
  if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10)
  return String(raw).slice(0, 10)
}

function _shareFilenameSlug(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
}

function _detailAiObservationCommonName(obs = currentObs) {
  return _detailAiNormalizeText(obs?.common_name || '')
}

function _detailAiPredictionMatchesObservation(prediction = {}, obs = currentObs) {
  const obsScientificName = _detailAiObservationScientificName(obs)
  const obsCommonName = _detailAiObservationCommonName(obs)
  const predictionScientificName = _detailAiNormalizeText(prediction?.scientificName || '')
  const predictionCommonName = _detailAiNormalizeText(prediction?.vernacularName || '')
  const predictionTaxonId = _detailAiNormalizeText(prediction?.taxonId || '')
  const selectedTaxonId = _detailAiNormalizeText(obs?.ai_selected_taxon_id || '')
  const selectedScientificName = _detailAiNormalizeText(obs?.ai_selected_scientific_name || '')

  if (selectedTaxonId && predictionTaxonId && selectedTaxonId === predictionTaxonId) {
    return true
  }
  if (selectedScientificName && predictionScientificName && selectedScientificName === predictionScientificName) {
    return true
  }
  if (obsScientificName && predictionScientificName && obsScientificName === predictionScientificName) {
    return true
  }
  if (obsCommonName && predictionCommonName && obsCommonName === predictionCommonName) {
    return true
  }
  return false
}

function _detailAiPredictionsEquivalent(left = null, right = null) {
  if (!left || !right) return false
  const leftTaxonId = _detailAiNormalizeText(left?.taxonId || '')
  const rightTaxonId = _detailAiNormalizeText(right?.taxonId || '')
  const leftScientificName = _detailAiNormalizeText(left?.scientificName || '')
  const rightScientificName = _detailAiNormalizeText(right?.scientificName || '')
  return (
    (leftTaxonId && rightTaxonId && leftTaxonId === rightTaxonId)
    || (leftScientificName && rightScientificName && leftScientificName === rightScientificName)
  )
}

function _detailAiPredictionMatchRank(prediction = {}, service = null, obs = currentObs) {
  const normalizedService = normalizeIdentifyService(service || prediction?.service)
  const obsScientificName = _detailAiObservationScientificName(obs)
  const obsCommonName = _detailAiObservationCommonName(obs)
  const predictionScientificName = _detailAiNormalizeText(prediction?.scientificName || '')
  const predictionCommonName = _detailAiNormalizeText(prediction?.vernacularName || '')
  const predictionTaxonId = _detailAiNormalizeText(prediction?.taxonId || '')
  const selectedTaxonId = _detailAiNormalizeText(obs?.ai_selected_taxon_id || '')
  const selectedScientificName = _detailAiNormalizeText(obs?.ai_selected_scientific_name || '')
  const selectedService = normalizeIdentifyService(obs?.ai_selected_service || '')
  const probability = Number(prediction?.probability ?? 0)

  if (selectedService && selectedService === normalizedService) return 5000 + probability
  if (selectedTaxonId && predictionTaxonId && selectedTaxonId === predictionTaxonId) return 4000 + probability
  if (selectedScientificName && predictionScientificName && selectedScientificName === predictionScientificName) return 3000 + probability
  if (obsScientificName && predictionScientificName && obsScientificName === predictionScientificName) return 2000 + probability
  if (obsCommonName && predictionCommonName && obsCommonName === predictionCommonName) return 1000 + probability
  if (probability > 0) return probability
  return 0
}

function _detailAiPredictionProbability(prediction = null, fallback = null) {
  if (!prediction) return Number.isFinite(Number(fallback)) ? Number(fallback) : null
  const value = Number(prediction?.probability ?? fallback)
  return Number.isFinite(value) ? value : null
}

function _detailAiHasProbability(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
}

function _detailAiCropMetaFromRow(row = {}) {
  const normalizeNumber = value => {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return {
    aiCropRect: normalizeAiCropRect({
      x1: row.ai_crop_x1,
      y1: row.ai_crop_y1,
      x2: row.ai_crop_x2,
      y2: row.ai_crop_y2,
    }),
    aiCropSourceW: normalizeNumber(row.ai_crop_source_w),
    aiCropSourceH: normalizeNumber(row.ai_crop_source_h),
    aiCropIsCustom: row.ai_crop_is_custom === true,
  }
}

function _detailAiCropMetaFromEdit(meta = {}) {
  const normalizeNumber = value => {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return {
    aiCropRect: normalizeAiCropRect(meta.aiCropRect),
    aiCropSourceW: normalizeNumber(meta.aiCropSourceW),
    aiCropSourceH: normalizeNumber(meta.aiCropSourceH),
    aiCropIsCustom: meta.aiCropIsCustom === true,
  }
}

function _detailAiCropMetaEquals(left = null, right = null) {
  const leftRect = normalizeAiCropRect(left?.aiCropRect)
  const rightRect = normalizeAiCropRect(right?.aiCropRect)
  return (
    leftRect?.x1 === rightRect?.x1
    && leftRect?.y1 === rightRect?.y1
    && leftRect?.x2 === rightRect?.x2
    && leftRect?.y2 === rightRect?.y2
    && (left?.aiCropSourceW ?? null) === (right?.aiCropSourceW ?? null)
    && (left?.aiCropSourceH ?? null) === (right?.aiCropSourceH ?? null)
    && (left?.aiCropIsCustom === true) === (right?.aiCropIsCustom === true)
  )
}

function _detailAiCropInputEquals(left = null, right = null) {
  const leftRect = normalizeAiCropRect(left?.aiCropRect)
  const rightRect = normalizeAiCropRect(right?.aiCropRect)
  return (
    leftRect?.x1 === rightRect?.x1
    && leftRect?.y1 === rightRect?.y1
    && leftRect?.x2 === rightRect?.x2
    && leftRect?.y2 === rightRect?.y2
    && (left?.aiCropSourceW ?? null) === (right?.aiCropSourceW ?? null)
    && (left?.aiCropSourceH ?? null) === (right?.aiCropSourceH ?? null)
  )
}

function _detailAiCropMetaMap(rows = detailImageRows) {
  return new Map((Array.isArray(rows) ? rows : []).map(row => [String(row?.id || ''), _detailAiCropMetaFromRow(row)]))
}

function _detailAiCropMetaMapChanged(originalMap = new Map(), rows = detailImageRows) {
  const currentMap = _detailAiCropMetaMap(rows)
  if (originalMap.size !== currentMap.size) return true
  for (const [id, originalMeta] of originalMap.entries()) {
    const currentMeta = currentMap.get(id)
    if (!currentMeta || !_detailAiCropMetaEquals(originalMeta, currentMeta)) {
      return true
    }
  }
  return false
}

function _detailAiCropInputMapChanged(originalMap = new Map(), rows = detailImageRows) {
  const currentMap = _detailAiCropMetaMap(rows)
  if (originalMap.size !== currentMap.size) return true
  for (const [id, originalMeta] of originalMap.entries()) {
    const currentMeta = currentMap.get(id)
    if (!currentMeta || !_detailAiCropInputEquals(originalMeta, currentMeta)) {
      return true
    }
  }
  return false
}

function _detailAiFingerprintText(value = '') {
  return String(value ?? '').trim()
}

function _detailAiFingerprintFromValue(value = {}) {
  if (typeof value === 'string') {
    return {
      requestFingerprint: _detailAiFingerprintText(value),
      imageFingerprint: '',
      cropFingerprint: '',
    }
  }
  return {
    requestFingerprint: _detailAiFingerprintText(value?.requestFingerprint ?? value?.request_fingerprint ?? ''),
    imageFingerprint: _detailAiFingerprintText(value?.imageFingerprint ?? value?.image_fingerprint ?? ''),
    cropFingerprint: _detailAiFingerprintText(value?.cropFingerprint ?? value?.crop_fingerprint ?? ''),
  }
}

function _detailAiCachedRowTimestamp(row = {}) {
  const rawTimestamp = row?.created_at || row?.updated_at || row?.createdAt || row?.updatedAt || ''
  const parsedTimestamp = Date.parse(rawTimestamp)
  return Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0
}

function _detailAiSortRowsNewestFirst(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .filter(Boolean)
    .slice()
    .sort((left, right) => {
      const timeDelta = _detailAiCachedRowTimestamp(right) - _detailAiCachedRowTimestamp(left)
      if (timeDelta !== 0) return timeDelta
      return String(right?.id || '').localeCompare(String(left?.id || ''))
    })
}

function _detailAiCachedRowMatchesInputs(row = {}, currentFingerprint = {}) {
  const current = _detailAiFingerprintFromValue(currentFingerprint)
  const rowImageFingerprint = _detailAiFingerprintText(row?.image_fingerprint || '')
  const rowCropFingerprint = _detailAiFingerprintText(row?.crop_fingerprint || '')
  if (!current.imageFingerprint || !current.cropFingerprint || !rowImageFingerprint || !rowCropFingerprint) {
    return false
  }
  return rowImageFingerprint === current.imageFingerprint
    && rowCropFingerprint === current.cropFingerprint
}

function _detailAiCachedRowHasInputChange(row = {}, currentFingerprint = {}) {
  const current = _detailAiFingerprintFromValue(currentFingerprint)
  const rowImageFingerprint = _detailAiFingerprintText(row?.image_fingerprint || '')
  const rowCropFingerprint = _detailAiFingerprintText(row?.crop_fingerprint || '')
  const imageChanged = Boolean(rowImageFingerprint && current.imageFingerprint && rowImageFingerprint !== current.imageFingerprint)
  const cropChanged = Boolean(rowCropFingerprint && current.cropFingerprint && rowCropFingerprint !== current.cropFingerprint)
  return imageChanged || cropChanged
}

function _detailAiCachedResultStatus(row = {}, currentFingerprint = {}) {
  const results = Array.isArray(row?.results) ? row.results : []
  const baseStatus = row?.status || (results.length ? 'success' : 'no_match')
  if (_detailAiCachedRowHasInputChange(row, currentFingerprint)) {
    return 'stale'
  }
  if (baseStatus !== 'stale') return baseStatus
  if (row?.error_message) return 'error'
  if (results.length) return 'success'
  return 'no_match'
}

function _detailAiSelectCachedRowForService(rows = [], currentFingerprint = {}) {
  const sortedRows = _detailAiSortRowsNewestFirst(rows)
  const current = _detailAiFingerprintFromValue(currentFingerprint)
  if (current.requestFingerprint) {
    const exactMatch = sortedRows.find(item => _detailAiFingerprintFromValue(item).requestFingerprint === current.requestFingerprint)
    if (exactMatch) return exactMatch
  }
  const inputMatch = sortedRows.find(item => _detailAiCachedRowMatchesInputs(item, current))
  if (inputMatch) return inputMatch
  return sortedRows[0] || null
}

function _detailAiSelectionStateFromResults(resultsByService = {}, obs = currentObs) {
  const explicitSelectedService = obs?.ai_selected_service
    ? normalizeIdentifyService(obs.ai_selected_service)
    : null
  const explicitSelectedProbability = Number(obs?.ai_selected_probability)
  const selectedResult = explicitSelectedService
    ? resultsByService?.[explicitSelectedService] || null
    : null
  const explicitPrediction = selectedResult
    ? (Array.isArray(selectedResult?.predictions) ? selectedResult.predictions : [])
      .find(prediction => _detailAiPredictionMatchesObservation(prediction, obs))
    : null
  return {
    selectedService: explicitSelectedService,
    selectedPrediction: explicitPrediction || null,
    selectedPredictionByService: explicitPrediction && explicitSelectedService
      ? { [explicitSelectedService]: explicitPrediction }
      : {},
    selectedProbabilityByService: explicitSelectedService && Number.isFinite(explicitSelectedProbability)
      ? { [explicitSelectedService]: explicitSelectedProbability }
      : {},
  }
}

export function getDetailDraftExplanationLines(obs = currentObs, now = Date.now()) {
  if (obs?.is_draft !== true) return []

  const lines = [t('detail.draftOnlyVisible') || 'Only visible to you.']
  const visibility = normalizeVisibility(obs.visibility, 'public')
  if (visibility === 'friends') {
    lines.push(t('detail.draftWillBeFriends') || 'Will be visible to friends when published.')
  } else if (visibility === 'private') {
    lines.push(t('detail.draftWillBePrivate') || 'Private when published.')
  } else {
    lines.push(t('detail.draftWillBePublic') || 'Will be public when published.')
  }

  const ageState = classifyDraftAge(obs, now)
  if (ageState === 'old') {
    lines.push(t('detail.oldDraft') || 'Old draft - review when ready.')
  } else if (ageState === 'stale') {
    lines.push(t('detail.staleDraft') || 'Stale draft - publish, keep as draft, or delete when ready.')
  }

  return lines
}

const DETAIL_SELECT = 'id, user_id, date, created_at, captured_at, genus, species, common_name, ai_selected_service, ai_selected_taxon_id, ai_selected_scientific_name, ai_selected_probability, ai_selected_at, red_list_category, red_list_categories_json, location, habitat, notes, uncertain, gps_latitude, gps_longitude, gps_altitude, gps_accuracy, visibility, is_draft, location_precision, selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, taxon_identity_namespace, taxon_identity_external_id, taxon_identity_raw_external_id, row_version'
const DETAIL_VIEW_SELECT = 'id, user_id, date, created_at, captured_at, genus, species, common_name, ai_selected_service, ai_selected_taxon_id, ai_selected_scientific_name, ai_selected_probability, ai_selected_at, red_list_category, red_list_categories_json, location, habitat, notes, uncertain, gps_latitude, gps_longitude, visibility, is_draft, location_precision, selected_sporely_taxon_id, taxon_identity_state, taxon_identity_source_system, taxon_identity_namespace, taxon_identity_external_id, taxon_identity_raw_external_id'
const DETAIL_VIEW_SELECT_LEGACY = 'id, user_id, date, created_at, captured_at, genus, species, common_name, location, habitat, notes, uncertain, gps_latitude, gps_longitude, visibility'
const DETAIL_AI_SELECTION_FIELDS = [
  'ai_selected_service',
  'ai_selected_taxon_id',
  'ai_selected_scientific_name',
  'ai_selected_probability',
  'ai_selected_at',
]
const DETAIL_AI_SELECTION_TAXON_FIELDS = [
  'genus',
  'species',
  'common_name',
]
const DETAIL_AI_SELECTION_REDLIST_FIELDS = [
  'red_list_category',
  'red_list_categories_json',
]
// Taxonomy-v2 closeout Stage 2 Part B. `selected_sporely_taxon_id` is read
// (written only through save_observation's identity unit) so the client can
// tell a resolved identity from a preserved-but-unresolved one. The non-owner
// detail views may still lack the provenance columns, so their reads degrade
// gracefully.
const DETAIL_TAXON_IDENTITY_FIELDS = [
  'selected_sporely_taxon_id',
  ...TAXON_IDENTITY_COLUMNS,
]
const DETAIL_IMAGE_SELECT_WITH_CUSTOM = 'id, storage_path, sort_order, image_type, ai_crop_x1, ai_crop_y1, ai_crop_x2, ai_crop_y2, ai_crop_source_w, ai_crop_source_h, ai_crop_is_custom, scale_microns_per_pixel, source_width, source_height'
const DETAIL_IMAGE_SELECT_WITHOUT_CUSTOM = 'id, storage_path, sort_order, image_type, ai_crop_x1, ai_crop_y1, ai_crop_x2, ai_crop_y2, ai_crop_source_w, ai_crop_source_h, scale_microns_per_pixel, source_width, source_height'
const DETAIL_IMAGE_SELECT_BASE = 'id, storage_path, sort_order'
const DETAIL_UNAVAILABLE_SECTION_IDS = [
  'detail-author',
  'detail-social-row',
  'detail-gallery',
  'detail-form',
  'comments-section',
  'detail-footer',
  'detail-readonly-note',
]

function _setDetailUnavailableSectionVisibility(visible) {
  const nextDisplay = visible ? '' : 'none'
  for (const id of DETAIL_UNAVAILABLE_SECTION_IDS) {
    const el = document.getElementById(id)
    if (!el) continue
    el.style.display = nextDisplay
  }
}

export function _renderDetailUnavailableState(message = 'Observation not found or not visible.', detail = 'This observation may be private, deleted, or no longer shared with you.') {
  _setDetailUnavailableSectionVisibility(false)

  const commonEl = document.getElementById('detail-title-common')
  const latinEl = document.getElementById('detail-title-latin')
  const noteEl = document.getElementById('detail-readonly-note')
  if (commonEl) commonEl.textContent = message
  if (latinEl) {
    latinEl.textContent = detail
    latinEl.style.display = detail ? 'block' : 'none'
  }
  // The explanation is shown once, under the title; the read-only note stays
  // hidden with the other sections.
  if (noteEl) {
    noteEl.textContent = ''
    noteEl.style.display = 'none'
  }

  const dateEl = document.getElementById('detail-date')
  const timeEl = document.getElementById('detail-time')
  const timeVal = document.getElementById('detail-time-val')
  if (dateEl) dateEl.textContent = '—'
  if (timeEl) timeEl.style.display = 'none'
  if (timeVal) timeVal.textContent = ''
}

// A query/schema/DB error is distinct from "no visible row". Rendering it
// with the privacy-tinted "not visible" copy would mislead the user into
// thinking a friend revoked access when the failure is actually a schema
// mismatch, network glitch or PostgREST fault. Show a neutral load-error
// message instead — no DB details are leaked to the UI; those are logged
// via console.warn upstream.
export function _renderDetailLoadErrorState() {
  _renderDetailUnavailableState(
    t('detail.couldNotLoadObservation') || 'Could not load observation',
    t('detail.loadErrorRetryHint') || 'Something went wrong while loading this observation. Please try again later.',
  )
}

function _clearDetailUnavailableState() {
  _setDetailUnavailableSectionVisibility(true)
  const noteEl = document.getElementById('detail-readonly-note')
  if (noteEl) {
    noteEl.textContent = ''
    noteEl.style.display = 'none'
  }
}

function _normalizeDetailImageRows(rows = []) {
  return (rows || []).map(row => ({
    ...row,
    image_type: row.image_type || 'field',
    ai_crop_x1: row.ai_crop_x1 ?? null,
    ai_crop_y1: row.ai_crop_y1 ?? null,
    ai_crop_x2: row.ai_crop_x2 ?? null,
    ai_crop_y2: row.ai_crop_y2 ?? null,
    ai_crop_source_w: row.ai_crop_source_w ?? null,
    ai_crop_source_h: row.ai_crop_source_h ?? null,
    ai_crop_is_custom: row.ai_crop_is_custom === true,
  }))
}

function _isPhase7ColumnError(error) {
  const message = String(error?.message || '').toLowerCase()
  return !!error && (message.includes('is_draft') || message.includes('location_precision'))
}

function _isMissingObservationColumnError(error, columnNames = []) {
  const message = String(error?.message || error?.details || error?.hint || '').toLowerCase()
  if (!message) return false
  return (Array.isArray(columnNames) ? columnNames : []).some(column => message.includes(`'${String(column).toLowerCase()}'`) || message.includes(String(column).toLowerCase()))
}

// PostgREST reports missing view columns with code 42703. Older
// production databases may still ship a detail read view definition
// that predates the red-list projection, so the non-owner detail
// reads carry a two-stage compatibility retry:
//   1. 42703 for red_list_category / red_list_categories_json →
//      retry dropping ONLY those two fields.
//   2. If phase-7 (is_draft / location_precision) or AI-selection
//      columns are still absent, drop to the legacy select.
// Permission errors, invalid IDs, network errors, and unrelated
// missing columns are NOT retried and are surfaced verbatim so the
// caller can classify them as query errors instead of "not visible".
function _isMissingRedListColumnError(error) {
  if (!error) return false
  if (String(error.code || '') !== '42703') return false
  return _isMissingObservationColumnError(error, DETAIL_AI_SELECTION_REDLIST_FIELDS)
}

function _stripFieldsFromSelect(select = '', fields = []) {
  const dropSet = new Set(Array.from(fields, field => String(field).toLowerCase()))
  return String(select || '')
    .split(',')
    .map(field => field.trim())
    .filter(field => field && !dropSet.has(field.toLowerCase()))
    .join(', ')
}

function _stripRedListFieldsFromViewSelect(select = '') {
  return _stripFieldsFromSelect(select, DETAIL_AI_SELECTION_REDLIST_FIELDS)
}

function _stripTaxonIdentityFieldsFromSelect(select = '') {
  return _stripFieldsFromSelect(select, DETAIL_TAXON_IDENTITY_FIELDS)
}

// `selected_sporely_taxon_id` is matched only on the exact missing-column
// shapes: `_isMissingObservationColumnError` does a bare substring match, and
// the column also appears in unrelated messages (the write guard names it).
// Without this, a read view that lacks only this column (0.7.13 against the
// pre-20260930181144 detail views) fails with a fatal 42703.
const MISSING_SELECTED_TAXON_COLUMN_RE = /\bcolumn (?:[a-z0-9_]+\.)?selected_sporely_taxon_id does not exist\b/

function _isMissingSelectedTaxonColumnError(error) {
  if (!error || String(error.code || '') !== '42703') return false
  const message = String(error.message || '').toLowerCase()
  return MISSING_SELECTED_TAXON_COLUMN_RE.test(message)
}

function _isMissingTaxonIdentityColumnError(error) {
  return _isMissingObservationColumnError(error, TAXON_IDENTITY_COLUMNS)
    || _isMissingSelectedTaxonColumnError(error)
}

// Generic compatibility retry usable against any non-owner read view
// (community_view, friend_view, ...) whose deployed projection may
// briefly lag the frontend contract.
async function _loadDetailViewWithCompatibility(makeQuery, viewSelect, viewLegacySelect) {
  // 1) Full select including red_list_*, ai_selected_* AND the Stage 2
  //    taxon-identity provenance columns.
  const primary = await makeQuery(viewSelect)
  if (primary.data || !primary.error) {
    // Success or benign no-row: no compatibility retry needed.
    return primary
  }
  // 1b) 42703 for the taxon-identity columns: their migration may not be
  //     deployed yet. Drop only those and continue through the existing
  //     fallback ladder with the resulting select.
  if (_isMissingTaxonIdentityColumnError(primary.error)) {
    const noIdentitySelect = _stripTaxonIdentityFieldsFromSelect(viewSelect)
    if (noIdentitySelect && noIdentitySelect !== viewSelect) {
      return _loadDetailViewWithCompatibility(makeQuery, noIdentitySelect, viewLegacySelect)
    }
  }
  // 2) 42703 for red_list_*: retry dropping ONLY those two fields.
  if (_isMissingRedListColumnError(primary.error)) {
    const noRedlistSelect = _stripRedListFieldsFromViewSelect(viewSelect)
    if (noRedlistSelect && noRedlistSelect !== viewSelect) {
      const retry = await makeQuery(noRedlistSelect)
      if (retry.data || !retry.error) return retry
      // Fall through into the phase-7 / AI legacy fallback below.
      if (
        _isPhase7ColumnError(retry.error)
        || _isMissingObservationColumnError(retry.error, DETAIL_AI_SELECTION_FIELDS)
      ) {
        return makeQuery(viewLegacySelect)
      }
      return retry
    }
  }
  // 3) Existing phase-7 / AI legacy fallback for very old schemas.
  //    Also handles the case where an older deployment lacks both
  //    the AI-selection columns AND the red-list columns (older
  //    friend view before 20260805120000).
  if (
    _isPhase7ColumnError(primary.error)
    || _isMissingObservationColumnError(primary.error, DETAIL_AI_SELECTION_FIELDS)
  ) {
    return makeQuery(viewLegacySelect)
  }
  // 4) Unrelated error: surface it verbatim so the caller can
  //    classify it as a query error rather than "not visible".
  return primary
}

export async function loadDetailObservation(obsId, options = {}) {
  const client = options.client || supabase
  const detailSelect = options.detailSelect || DETAIL_SELECT
  const detailViewSelect = options.detailViewSelect || DETAIL_VIEW_SELECT
  const detailViewLegacySelect = options.detailViewLegacySelect || DETAIL_VIEW_SELECT_LEGACY

  const buildMakeQuery = table => columns => client
    .from(table)
    .select(columns)
    .eq('id', obsId)
    .maybeSingle()

  try {
    // 1) Owner path: raw table under RLS. Never surfaces the friend
    //    or public rows to a non-owner because of the raw-table
    //    lockdown (20260803120000).
    // Sync-integrity D2: the production schema is required (row_version is
    // the version a save is checked against), so there is no column-missing
    // fallback on the owner read.
    const baseRes = await buildMakeQuery('observations')(detailSelect)
    if (baseRes.data) {
      return {
        observation: baseRes.data,
        source: 'observations',
        error: null,
        outcome: 'observation',
      }
    }

    // 2) Community view: public visibility only. This is the
    //    correct surface for a non-owner viewing a friend's PUBLIC
    //    observation. It intentionally does NOT expose friends-only
    //    rows — those go through observations_friend_view below.
    const communityRes = await _loadDetailViewWithCompatibility(
      buildMakeQuery('observations_community_view'),
      detailViewSelect,
      detailViewLegacySelect,
    )
    if (communityRes.data) {
      return {
        observation: communityRes.data,
        source: 'observations_community_view',
        error: null,
        outcome: 'observation',
      }
    }
    // Community view had a genuine query/schema error — surface it
    // as an error outcome; do NOT fall through to the friend view.
    // That guarantees we never mask a broken community-view read
    // behind a friend-view lookup (which would also produce a row
    // for public observations authored by a friend, hiding the
    // underlying fault).
    if (communityRes.error) {
      return {
        observation: null,
        source: null,
        error: communityRes.error,
        outcome: 'error',
      }
    }

    // 3) Friend view: accepted-friend surface. Only consulted when
    //    the community view returned a clean no-row result. Reserved
    //    for friends-only observations authored by an accepted
    //    friend; the view itself enforces the friendship check.
    const friendRes = await _loadDetailViewWithCompatibility(
      buildMakeQuery('observations_friend_view'),
      detailViewSelect,
      detailViewLegacySelect,
    )
    if (friendRes.data) {
      return {
        observation: friendRes.data,
        source: 'observations_friend_view',
        error: null,
        outcome: 'observation',
      }
    }
    if (friendRes.error) {
      return {
        observation: null,
        source: null,
        error: friendRes.error,
        outcome: 'error',
      }
    }

    // All three surfaces returned no row without error. If the base
    // table had a benign non-throwing error (unlikely but possible),
    // surface that; otherwise this is a genuine "no visible row".
    if (baseRes.error) {
      return {
        observation: null,
        source: null,
        error: baseRes.error,
        outcome: 'error',
      }
    }
    return {
      observation: null,
      source: null,
      error: null,
      outcome: 'no-row',
    }
  } catch (error) {
    return {
      observation: null,
      source: null,
      error,
      outcome: 'error',
    }
  }
}

async function _loadDetailObservationImages(obsId) {
  const rows = await fetchObservationImageRows([obsId], {
    selectFields: DETAIL_IMAGE_SELECT_WITH_CUSTOM,
  })
  if (rows.length) return _normalizeDetailImageRows(rows)

  const withoutCustomRows = await fetchObservationImageRows([obsId], {
    selectFields: DETAIL_IMAGE_SELECT_WITHOUT_CUSTOM,
  })
  if (withoutCustomRows.length) {
    return _normalizeDetailImageRows(withoutCustomRows).map(row => ({
      ...row,
      ai_crop_is_custom: false,
    }))
  }

  const baseRows = await fetchObservationImageRows([obsId], {
    selectFields: DETAIL_IMAGE_SELECT_BASE,
  })
  if (baseRows.length) {
    return _normalizeDetailImageRows(baseRows).map(row => ({
      ...row,
      image_type: 'field',
      ai_crop_x1: null,
      ai_crop_y1: null,
      ai_crop_x2: null,
      ai_crop_y2: null,
      ai_crop_source_w: null,
      ai_crop_source_h: null,
      ai_crop_is_custom: false,
    }))
  }

  return []
}

const DETAIL_SPORE_SUMMARY_SELECT = [
  'n_spores',
  'n_paired',
  'n_length',
  'length_p05_um',
  'length_p95_um',
  'width_p05_um',
  'width_p95_um',
  'q_p05',
  'q_p95',
  'computed_at',
].join(', ')

// Structured per-observation spore statistics, written by the desktop app into
// public.observation_spore_summaries. Owners read their own rows directly, which
// also covers drafts; everyone else goes through the SECURITY DEFINER RPC so the
// observation's visibility and separate spore-data visibility gates apply.
export async function loadObservationSporeSummaries({ client = supabase, observationId, isOwner }) {
  const numericId = Number(observationId)
  if (!Number.isFinite(numericId) || numericId <= 0) return { available: false, rows: [] }
  try {
    const { data, error } = isOwner
      ? await client
          .from('observation_spore_summaries')
          .select(DETAIL_SPORE_SUMMARY_SELECT)
          .eq('observation_id', numericId)
      : await client.rpc('get_public_observation_spore_summaries', {
          p_observation_ids: [numericId],
        })
    if (error) {
      console.warn('Optional spore statistics are unavailable:', {
        observationId,
        code: error?.code || null,
      })
      return { available: false, rows: [] }
    }
    return { available: true, rows: Array.isArray(data) ? data : [] }
  } catch (error) {
    console.warn('Optional spore statistics could not be loaded:', {
      observationId,
      message: error?.message || String(error),
    })
    return { available: false, rows: [] }
  }
}

// The latest authorized spore mosaic, from the mobile microscopy presentation
// contract. The RPC applies the owner / non-draft / visibility / spore-data
// visibility gates and returns NULL sporeMosaic when the caller may not see it,
// so this loader adds no gating of its own. The URL is the Worker's /mm/
// delivery route, which re-authorizes every fetch.
const _MOSAIC_URL_PATH_RE = /^\/mm\/[1-9][0-9]*$/

function _positiveInteger(value) {
  const numeric = _finiteMeasurement(value)
  return numeric !== null && numeric > 0 ? Math.round(numeric) : null
}

export function normalizeSporeMosaicPresentation(mosaic, workerBaseUrl = getMediaUploadBaseUrl() || 'https://upload.sporely.no') {
  if (!mosaic || typeof mosaic !== 'object') return null
  const rawUrl = String(mosaic.mosaicMediaUrl || '').trim()
  if (!rawUrl) return null
  let parsed
  try {
    parsed = new URL(rawUrl)
    const worker = new URL(workerBaseUrl)
    if (parsed.origin !== worker.origin || parsed.username || parsed.password) return null
  } catch {
    return null
  }
  // The URL receives the session bearer token, so only the Worker's mosaic
  // delivery shape is accepted.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (!_MOSAIC_URL_PATH_RE.test(parsed.pathname) || !/^[1-9][0-9]*$/.test(parsed.searchParams.get('v') || '')) return null
  // Mosaic tiles share one common crop, so the atlas has a uniform
  // calibration: commonCropWidthUm across tileWidthPx atlas pixels.
  const cropWidthUm = _finiteMeasurement(mosaic.commonCropWidthUm)
  const tileWidthPx = _positiveInteger(mosaic.tileWidthPx)
  return {
    mosaicId: _positiveInteger(mosaic.mosaicId),
    url: parsed.toString(),
    width: _positiveInteger(mosaic.width),
    height: _positiveInteger(mosaic.height),
    umPerPixel: cropWidthUm > 0 && tileWidthPx ? cropWidthUm / tileWidthPx : null,
  }
}

export async function loadObservationSporeMosaic({ client = supabase, observationId }) {
  const numericId = Number(observationId)
  if (!Number.isFinite(numericId) || numericId <= 0) return null
  try {
    const { data, error } = await client.rpc('get_observation_microscopy_presentations', {
      p_observation_ids: [numericId],
    })
    if (error) {
      console.warn('Optional spore mosaic is unavailable:', {
        observationId,
        code: error?.code || null,
      })
      return null
    }
    const row = (Array.isArray(data) ? data : [])
      .find(candidate => Number(candidate?.observationId) === numericId)
    return normalizeSporeMosaicPresentation(row?.sporeMosaic)
  } catch (error) {
    console.warn('Optional spore mosaic could not be loaded:', {
      observationId,
      message: error?.message || String(error),
    })
    return null
  }
}

// Absent measurements must stay absent: Number(null) and Number('') are 0, which
// would print a real-looking 0.0 µm range for an unmeasured width.
function _finiteMeasurement(value) {
  if (value === null || value === undefined || value === '') return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

// One summary row per measurement context (dried KOH DIC vs fresh water
// brightfield, …). Percentiles from different preparations are not comparable,
// so the tagline shows the best-supported single context rather than an average
// across incomparable ranges.
export function pickSporeSummaryRow(rows) {
  const usable = (rows || []).filter(row => (
    _finiteMeasurement(row?.length_p05_um) !== null
    && _finiteMeasurement(row?.length_p95_um) !== null
  ))
  if (!usable.length) return null
  return usable.reduce((best, row) => {
    const rank = candidate => [
      _finiteMeasurement(candidate?.n_paired) || 0,
      _finiteMeasurement(candidate?.n_spores) || 0,
      String(candidate?.computed_at || ''),
    ]
    const [bestPaired, bestSpores, bestComputedAt] = rank(best)
    const [rowPaired, rowSpores, rowComputedAt] = rank(row)
    if (rowPaired !== bestPaired) return rowPaired > bestPaired ? row : best
    if (rowSpores !== bestSpores) return rowSpores > bestSpores ? row : best
    return rowComputedAt > bestComputedAt ? row : best
  })
}

function _formatSporeRange(low, high) {
  const lowValue = _finiteMeasurement(low)
  const highValue = _finiteMeasurement(high)
  if (lowValue === null || highValue === null) return ''
  const format = new Intl.NumberFormat(getIntlLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })
  return `${format.format(lowValue)}–${format.format(highValue)}`
}

// Literature notation, length × width, matching the desktop app's short spore
// line: the 5th–95th percentile spread, never min–max.
export function formatSporeStatsShort(row) {
  const length = _formatSporeRange(row?.length_p05_um, row?.length_p95_um)
  if (!length) return ''
  const width = _formatSporeRange(row?.width_p05_um, row?.width_p95_um)
  const q = _formatSporeRange(row?.q_p05, row?.q_p95)
  const count = _finiteMeasurement(row?.n_spores) || _finiteMeasurement(row?.n_length)
  const parts = [`${width ? `${length} × ${width}` : length} µm`]
  if (q) parts.push(`Q = ${q}`)
  if (count) parts.push(`n = ${Math.round(count)}`)
  return parts.join(' · ')
}

export function sporeStatsPresentation(sporeSummaries) {
  if (!sporeSummaries?.available) return null
  return formatSporeStatsShort(pickSporeSummaryRow(sporeSummaries.rows)) || null
}

function _renderSporeStats() {
  const rowEl = document.getElementById('detail-spore-stats')
  const labelEl = document.getElementById('detail-spore-stats-label')
  const valueEl = document.getElementById('detail-spore-stats-val')
  if (!rowEl || !valueEl) return
  if (labelEl) labelEl.textContent = t('detail.sporeStats')
  const presentation = sporeStatsPresentation(detailSporeSummaries)
  rowEl.style.display = presentation ? 'flex' : 'none'
  if (!presentation) {
    valueEl.textContent = ''
    return
  }
  valueEl.textContent = presentation
}

// The spore mosaic is shown as the last image of the gallery, ahead of the
// add card, once its protected media has loaded.
export function _renderSporeMosaic(mosaic = detailSporeMosaic) {
  const gallery = document.getElementById('detail-gallery')
  if (!gallery) return
  const existing = gallery.querySelector('.detail-gallery-mosaic-wrap')
  const existingImg = existing?.querySelector('img')
  if (existingImg && mosaic && existingImg.dataset.mosaicUrl === mosaic.url
      && existingImg.dataset.protectedMediaState !== 'unavailable') return
  if (existing) {
    releaseProtectedMediaWithin(existing)
    existing.remove()
  }
  if (!mosaic) return

  const container = document.createElement('div')
  container.className = 'detail-gallery-item-wrap detail-gallery-mosaic-wrap'
  container.style.display = 'none'
  const img = document.createElement('img')
  img.className = 'detail-gallery-img detail-gallery-mosaic-img'
  img.alt = t('detail.sporeMosaic')
  img.decoding = 'async'
  img.dataset.mosaicUrl = mosaic.url
  img.dataset.filenameSuffix = 'spore-mosaic'
  _reserveDetailThumbSize(img, mosaic.width, mosaic.height)
  img.addEventListener('click', () => {
    if (img.dataset.fullSrc) _openDetailGalleryViewer(img)
  })
  container.appendChild(img)
  _attachDetailGalleryScaleBar(container, img, {
    umPerSourcePx: mosaic.umPerPixel,
    sourceWidthPx: mosaic.width,
  })
  const addCard = gallery.querySelector('.gallery-add-placeholder')?.closest('.detail-gallery-item-wrap')
  if (addCard) gallery.insertBefore(container, addCard)
  else gallery.appendChild(container)
  bindProtectedMedia(img, mosaic.url, {
    onLoad: objectUrl => {
      if (gallery.querySelector('.detail-gallery-mosaic-img') !== img) return
      img.dataset.fullSrc = objectUrl
      img.style.cursor = 'pointer'
      container.style.display = ''
    },
  })
}

async function _refreshSporeStats(observationId, generation = detailLoadGeneration) {
  const result = await loadObservationSporeSummaries({
    client: supabase,
    observationId,
    isOwner: currentObsIsOwner,
  })
  if (generation !== detailLoadGeneration || String(currentObs?.id) !== String(observationId)) return
  detailSporeSummaries = result
  _renderSporeStats()
}

async function _refreshSporeMosaic(observationId, generation = detailLoadGeneration) {
  const mosaic = await loadObservationSporeMosaic({ client: supabase, observationId })
  if (generation !== detailLoadGeneration || String(currentObs?.id) !== String(observationId)) return
  detailSporeMosaic = mosaic
  _renderSporeMosaic()
}

// A genus: initial capital, then letters or hyphens. Rejects `***`, numeric
// codes and punctuation noise.
const _GENUS_TOKEN = /^[A-Z][A-Za-zÀ-ÿ-]+$/
// A specific epithet, including the group/infraspecific qualifiers
// `splitScientificName` deliberately keeps attached (`conica coll.`,
// `pseudoconica`). Must start with a letter.
const _EPITHET_TOKEN = /^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.\- ]*$/

/**
 * Split a provider scientific name into the columns an observation stores.
 *
 * Taxonomy-v2 closeout Stage 2 Part B. `splitScientificName` returns
 * `[null, null]` for a single token, which used to mean a genus-only provider
 * result (`Entoloma`, `Inocybe`) was stored ONLY in
 * `ai_selected_scientific_name` — AI history, which the display classifier
 * rightly ignores — so a freshly identified observation still rendered as
 * unidentified. A genus is a valid identification level (the desktop client
 * has always treated it as one), so a lone capitalised token is kept as the
 * genus.
 *
 * Anything that is neither a binomial nor a plausible genus token yields
 * `[null, null]`, and the callers below then refuse to overwrite existing
 * values with those nulls.
 */
export function providerNameToIdentificationColumns(scientificName) {
  const [genus, species] = splitScientificName(scientificName || '')
  if (genus || species) {
    // `splitScientificName` only splits on whitespace — it does not validate.
    // `'*** Utdatert versjon ***'` parses to `['***', 'Utdatert']`, so a
    // deprecated record that slipped through a filter would be written as an
    // identification of genus `***`. Stage 2 Part B requires that a candidate
    // "rejected as deprecated" not overwrite the identification either, so the
    // tokens are validated before they are believed.
    if (!_GENUS_TOKEN.test(String(genus || '')) || !_EPITHET_TOKEN.test(String(species || ''))) {
      return [null, null]
    }
    return [genus, species]
  }
  const value = String(scientificName || '').trim()
  if (!value || /\s/.test(value)) return [null, null]
  if (!_GENUS_TOKEN.test(value)) return [null, null]
  return [value, null]
}

/**
 * Whether a PROVIDER candidate is accepted as the observation's identification.
 *
 * Name acceptance and identity acceptance are ONE decision. A provider
 * candidate has no authoritative identity — its only claim to being the
 * identification is its name — so if the name is not usable, the candidate is
 * not the identification at all and its identifier must NOT be applied.
 *
 * An earlier draft split the two: `applyIdentificationCoherently` correctly
 * declined to overwrite `Amanita muscaria` with an unusable candidate, but the
 * identity transition then ran anyway, so the row kept A's name while binding
 * (or clearing to) B's identity — a name and an identity belonging to
 * different taxa.
 *
 * A rejected candidate is still recorded as provider HISTORY through the
 * `ai_selected_*` columns. That is where an unaccepted suggestion belongs.
 *
 * A native Sporely selection is deliberately NOT subject to this gate: it
 * carries proven identity, which IS the identification, and the three name
 * columns are a best-effort projection of it.
 */
export function providerCandidateIsAcceptedAsIdentification(scientificName) {
  const [genus] = providerNameToIdentificationColumns(scientificName)
  return genus !== null && genus !== undefined && String(genus).trim() !== ''
}

/**
 * Whether the AI-selection save path should run an identity transition.
 *
 * Exported so the COUPLING is the unit under test, not just the predicate:
 * the finding this closes was entirely in the call site, which applied the
 * candidate's identity even when the patch had deliberately kept the existing
 * name.
 */
export function aiSelectionWarrantsIdentityTransition(selectedPrediction) {
  if (!selectedPrediction) return false
  return providerCandidateIsAcceptedAsIdentification(selectedPrediction.scientificName)
}

/**
 * Whether the ordinary Save path should run an identity transition.
 *
 * `null` selection is an explicit clear and DOES warrant one. A native
 * selection carries proven identity and always warrants one. A provider
 * candidate warrants one only if its name was accepted.
 */
export function saveSelectionWarrantsIdentityTransition(selectedTaxon, identificationChanged) {
  if (!identificationChanged) return false
  if (!selectedTaxon) return true
  if (selectedTaxon.providerCandidate !== true) return true
  return providerCandidateIsAcceptedAsIdentification(selectedTaxon.scientificName)
}

/**
 * Apply proposed identification columns as ONE coherent unit.
 *
 * An identification is not three independent fields. Taxonomy-v2 closeout
 * Stage 2 Part B's rule is "a candidate that fails to parse, or is rejected as
 * deprecated, must not overwrite an existing identification" — it is NOT
 * "fill the gaps in the new taxon from the old one".
 *
 * An earlier draft merged field by field, which manufactured taxa that do not
 * exist: an observation identified as `Amanita muscaria` / `Fly agaric`, plus a
 * provider result named only `Entoloma`, produced
 * `Entoloma muscaria` / `Fly agaric`. A missing component must never be
 * inherited from a different taxon.
 *
 * So there are exactly two outcomes:
 *
 *   * the proposal carries a usable scientific name (a genus at minimum) — it
 *     REPLACES genus, species and common_name together, including writing null
 *     for the components this taxon does not have. That matches the behaviour
 *     before Stage 2 for the usable-name case;
 *   * the proposal carries no usable name — none of the three fields is
 *     touched, so the existing identification survives intact.
 *
 * Used by both detail save paths, and by native picker selections as well as
 * provider candidates.
 */
export function applyIdentificationCoherently(patch, proposed, existingObs = null) {
  const hasUsableName = proposed.genus !== null && proposed.genus !== undefined
    && String(proposed.genus).trim() !== ''
  if (!hasUsableName) {
    const existing = existingObs || {}
    const existingIdentified = DETAIL_AI_SELECTION_TAXON_FIELDS.some(field => {
      const value = existing[field]
      return value !== null && value !== undefined && String(value).trim() !== ''
    })
    if (existingIdentified) {
      // Nothing usable to store and something worth protecting: leave the
      // identification completely alone.
      for (const field of DETAIL_AI_SELECTION_TAXON_FIELDS) delete patch[field]
      return patch
    }
    // Nothing to protect either — record the explicit "no identification" so a
    // first-time selection still writes a definite state.
    for (const field of DETAIL_AI_SELECTION_TAXON_FIELDS) patch[field] = null
    return patch
  }
  for (const field of DETAIL_AI_SELECTION_TAXON_FIELDS) {
    const value = proposed[field]
    patch[field] = value === undefined || value === '' ? null : value
  }
  return patch
}


export function buildDetailAiSelectionPatch(selectionState = {}, existingObs = null) {
  const selectedPrediction = selectionState.selectedPrediction || null
  const selectedService = normalizeIdentifyService(
    selectionState.selectedService || selectedPrediction?.service || '',
  )

  if (!selectedPrediction || !selectedService) return null

  const [genus, species] = providerNameToIdentificationColumns(
    selectedPrediction?.scientificName,
  )
  const commonName = selectedPrediction?.vernacularName || null
  const redListCategory = getPredictionRedlistCategory(selectedPrediction) || null
  const redListCategoriesMap = getPredictionRedlistCategoriesMap(selectedPrediction)

  const patch = {
    ai_selected_service: selectedService,
    ai_selected_taxon_id: selectedPrediction?.taxonId || null,
    ai_selected_scientific_name: selectedPrediction?.scientificName || null,
    ai_selected_probability: _detailAiPredictionProbability(selectedPrediction),
    ai_selected_at: new Date().toISOString(),
    genus,
    species,
    common_name: commonName,
    red_list_category: redListCategory,
    red_list_categories_json: redListCategoriesMap,
  }

  // Taxonomy-v2 closeout Stage 2 Part B: a candidate that cannot be parsed
  // must never clear an existing identification. This patch used to be
  // applied unconditionally, so one malformed or unexpectedly-shaped provider
  // candidate wrote null `genus`, null `species` and null `common_name` over
  // a perfectly good identification — exactly the "renders as unidentified"
  // condition.
  return applyIdentificationCoherently(
    patch,
    { genus, species, common_name: commonName },
    existingObs,
  )
}


/** The identity unit of a row, as the server compares it (D0 §4.4). */
function _detailIdentityUnit(row = {}) {
  const value = key => (row[key] === undefined ? null : row[key])
  return {
    genus: value('genus'),
    species: value('species'),
    common_name: value('common_name'),
    selected_sporely_taxon_id: row.selected_sporely_taxon_id == null ? null : Number(row.selected_sporely_taxon_id),
    taxon_identity_state: value('taxon_identity_state'),
    taxon_identity_source_system: value('taxon_identity_source_system'),
    taxon_identity_namespace: value('taxon_identity_namespace'),
    taxon_identity_external_id: value('taxon_identity_external_id'),
    taxon_identity_raw_external_id: value('taxon_identity_raw_external_id'),
  }
}

/**
 * Sync-integrity D2: the `p_identity` for an accepted identification, or null
 * when it would not change the row's identity unit. The bound concept, its
 * provenance and the accepted name travel as one unit inside the one
 * `save_observation` call, so they cannot end up describing different taxa.
 * A selection is offered to the resolver first; a failed resolution keeps the
 * provider's identifier (unresolved), never discards it.
 */
async function _detailIdentityForSave(selection, names, obs = currentObs) {
  const resolved = await _resolveSelectionForIdentification(selection)
  const identity = identityForSave({
    columns: taxonIdentityPatchForSelection(resolved),
    sporelyTaxonId: isProvenSporelySelection(resolved) ? resolved.sporelyTaxonId : null,
    names,
  })
  const requested = _detailIdentityUnit({
    genus: identity.genus,
    species: identity.species,
    common_name: identity.common_name,
    selected_sporely_taxon_id: identity.action === 'set_sporely' ? identity.sporely_taxon_id : null,
    taxon_identity_state: identity.action === 'set_sporely' ? 'sporely_v2'
      : identity.action === 'set_external_unresolved' ? 'external_unresolved' : null,
    taxon_identity_source_system: identity.provider?.source_system ?? null,
    taxon_identity_namespace: identity.provider?.namespace ?? null,
    taxon_identity_external_id: identity.provider?.external_id ?? null,
    taxon_identity_raw_external_id: identity.provider?.raw_external_id ?? null,
  })
  const current = _detailIdentityUnit(obs || {})
  return JSON.stringify(requested) === JSON.stringify(current) ? null : identity
}

/** The accepted name a save proposes: the patch's name, else the row's. */
function _detailNamesForSave(patch, obs = currentObs) {
  const source = _patchCarriesName(patch) ? patch : (obs || {})
  return { genus: source.genus ?? null, species: source.species ?? null, common_name: source.common_name ?? null }
}

/**
 * The scalar changes that go with an identity: an identity that replaces the
 * taxon carries the AI selection it came with and the whole assessment pair
 * (D0 §4.4), null where the save proposes none.
 */
function _withIdentityDependentColumns(changes, proposed) {
  const out = _withTaxonDependentColumns(changes, proposed)
  for (const column of OBSERVATION_RED_LIST_GROUP) {
    if (!Object.prototype.hasOwnProperty.call(out, column)) out[column] = null
  }
  return out
}

function _withoutNameColumns(patch) {
  const out = { ...(patch || {}) }
  for (const field of DETAIL_AI_SELECTION_TAXON_FIELDS) delete out[field]
  return out
}

/** Whether a patch actually carries accepted-name columns to write. */
function _patchCarriesName(patch) {
  return DETAIL_AI_SELECTION_TAXON_FIELDS.some(field => field in (patch || {}))
}

/** Offer a preserved external identifier to the resolver before binding. */
async function _resolveSelectionForIdentification(selection) {
  if (!selection || isProvenSporelySelection(selection)) return selection || null
  try {
    return await resolveExternalTaxonomySelection(selection)
  } catch (error) {
    // A failed resolution ATTEMPT is a state, not grounds to discard the
    // provider's identifier.
    console.warn('[detail] external taxonomy resolution threw; keeping unresolved', error)
    return selection
  }
}

// ── Sync-integrity D2: one save_observation call per detail save ─────────

// Save pauses after a 429 (D0 §3.4): a `save_budget` pause is owner-wide, a
// `taxon_rate` pause belongs to one observation.
let detailSaveBudgetPause = null            // { userId, until }
const detailTaxonRatePause = new Map()      // observation id -> until
// Attempts whose outcome is unknown, per owner and observation. Each is
// settled before anything new is sent for that observation (D0 §3.4, §3.6).
const detailPendingAttempts = new Map()     // `${userId}:${observationId}` -> mutation id
// The same ids in localStorage, written before each dispatch: a reload
// while a save is in flight still settles it before the next save.
const DETAIL_PENDING_PREFIX = 'sporely-detail-pending-save:'

function _getDetailPending(key) {
  if (detailPendingAttempts.has(key)) return detailPendingAttempts.get(key)
  try {
    return globalThis.localStorage?.getItem(`${DETAIL_PENDING_PREFIX}${key}`) || null
  } catch {
    return null
  }
}

function _setDetailPending(key, mutationId) {
  detailPendingAttempts.set(key, mutationId)
  try {
    globalThis.localStorage?.setItem(`${DETAIL_PENDING_PREFIX}${key}`, mutationId)
  } catch (error) {
    console.warn('[detail] could not persist the pending save', error?.message || error)
  }
}

function _deleteDetailPending(key) {
  detailPendingAttempts.delete(key)
  try {
    globalThis.localStorage?.removeItem(`${DETAIL_PENDING_PREFIX}${key}`)
  } catch {
    // Settled already; a stale entry is settled again harmlessly.
  }
}

/** The observation a save is for, captured before the save's first await. */
function _detailSaveTarget(obs = currentObs) {
  return { id: obs?.id, rowVersion: obs?.row_version, userId: state.user?.id || null }
}

/** Whether a save's answer still belongs to the observation on the page. */
function _detailStillShowing(target) {
  return Boolean(currentObs) && String(currentObs.id) === String(target.id)
}

function _pendingKey(target) {
  return `${target.userId}:${target.id}`
}

function _recordDetailSavePause(target, outcome) {
  // Every 429 the outcome carries, including one a settle followed; each
  // scope keeps its later deadline.
  for (const limited of [outcome, outcome?.blockedBy, outcome?.rateLimited]) {
    if (limited?.kind !== 'rate_limited') continue
    const until = Date.now() + (limited.retryAfterSeconds || 1) * 1000
    if (limited.reason === 'taxon_rate') {
      detailTaxonRatePause.set(String(target.id), Math.max(until, detailTaxonRatePause.get(String(target.id)) || 0))
    } else if (!(detailSaveBudgetPause?.userId === target.userId && detailSaveBudgetPause.until > until)) {
      detailSaveBudgetPause = { userId: target.userId, until }
    }
  }
}

function _activeDetailSavePause(target) {
  const now = Date.now()
  if (detailSaveBudgetPause && detailSaveBudgetPause.userId === target.userId && now < detailSaveBudgetPause.until) {
    return { kind: 'rate_limited', reason: 'save_budget', retryAfterSeconds: Math.ceil((detailSaveBudgetPause.until - now) / 1000) }
  }
  const taxonUntil = detailTaxonRatePause.get(String(target.id)) || 0
  if (now < taxonUntil) {
    return { kind: 'rate_limited', reason: 'taxon_rate', retryAfterSeconds: Math.ceil((taxonUntil - now) / 1000) }
  }
  return null
}

/**
 * Settle the unknown attempt for `target`, if there is one. Returns null when
 * there is nothing to settle or it ended without moving the row, the settle
 * outcome when it is still unknown, or a `conflict` with the current row when
 * the observation moved meanwhile (the attempt landed, or another writer).
 */
async function _settleDetailPending(target) {
  const key = _pendingKey(target)
  const mutationId = _getDetailPending(key)
  if (!mutationId) return null
  const settled = await settleSaveAttempt(supabase, target.id, mutationId)
  if (settled.kind === 'unknown') {
    _recordDetailSavePause(target, settled)
    // A reused id is never settled again (D0 §3.4): the row decides.
    if (settled.blockedBy?.reused) _deleteDetailPending(key)
    return settled
  }
  _deleteDetailPending(key)
  if (settled.row && Number(settled.row.row_version) !== Number(target.rowVersion)) {
    return { kind: 'conflict', reason: 'settled', row: settled.row }
  }
  return null
}

/**
 * Send one save for `target` (captured before the caller's first await)
 * against the version the page held then. Returns the save-observation
 * outcome; a pending unknown attempt is settled first.
 */
async function _sendDetailSave(target, { changes = {}, identity = null, location = null } = {}) {
  const paused = _activeDetailSavePause(target)
  if (paused) return paused
  const pending = await _settleDetailPending(target)
  if (pending) return pending
  const key = _pendingKey(target)
  const mutationId = newMutationId()
  _setDetailPending(key, mutationId)
  let outcome
  try {
    outcome = await saveObservation(supabase, {
      observationId: target.id,
      expectedRowVersion: target.rowVersion,
      changes,
      identity,
      location,
    }, { mutationId })
  } catch (error) {
    // Thrown before any request (invalid arguments): nothing was sent.
    _deleteDetailPending(key)
    return { kind: 'error', code: null, hint: null, message: String(error?.message || error) }
  }
  if (outcome.kind !== 'unknown' || outcome.reused) _deleteDetailPending(key)
  _recordDetailSavePause(target, outcome)
  return outcome
}

/** The toast for an outcome that saved nothing, or null for saved/conflict. */
function _detailSaveProblemMessage(outcome) {
  switch (outcome?.kind) {
    case 'saved':
    case 'conflict':
      return null
    case 'rate_limited':
      return t('detail.saveRateLimited', { minutes: Math.max(1, Math.ceil((outcome.retryAfterSeconds || 1) / 60)) })
    case 'refused':
      return t('detail.saveTaxonRefused')
    case 'abandoned':
      return t('detail.saveNotApplied')
    case 'unknown':
      return t('detail.saveUnknown')
    default:
      if (outcome?.hint === 'sporely_privacy_quota') return t('detail.savePrivacyQuota')
      if (outcome?.hint === 'sporely_upgrade_required') return t('detail.saveUpgradeRequired')
      if (outcome?.hint === 'sporely_account_suspended') return t('detail.saveAccountSuspended')
      return t('detail.saveFailed', { message: outcome?.message || 'Unknown error' })
  }
}

const DETAIL_CONFLICT_COLUMNS = ['taxon', 'location', 'habitat', 'notes', 'uncertain', 'visibility', 'is_draft', 'location_precision']

/** The identity unit as one comparable value: a label alone hides a change. */
function _detailTaxonKey(row) {
  return JSON.stringify(_detailIdentityUnit(row || {}))
}

/** A row in the form's representation, `taxon` being its identity unit. */
function _detailFormFromRow(row) {
  const form = detailSaveBaseline(row || {})
  form.taxon = _detailTaxonKey(row)
  return form
}

/**
 * What the form holds now, in the same representation, relative to `obs`
 * (the row the form shows). A taxon the user typed or picked is a change of
 * its own whatever its label.
 */
function _detailLiveForm(obs) {
  const byId = id => document.getElementById(id)
  const text = id => String(byId(id)?.value || '').trim() || null
  const typed = String(byId('detail-taxon-input')?.value || '').trim()
  const shown = formatDisplayName(obs?.genus || '', obs?.species || '', obs?.common_name || '').trim()
  return {
    location: text('detail-location'),
    habitat: text('detail-habitat'),
    notes: text('detail-notes'),
    uncertain: !!byId('detail-uncertain')?.checked,
    visibility: toCloudVisibility(document.querySelector('input[name="detail-vis"]:checked')?.value || 'public'),
    is_draft: byId('detail-draft')?.checked !== false,
    location_precision: detailLocationPrecisionForSave(obs?.location_precision, byId('detail-obscured')?.checked),
    taxon: selectedTaxon || typed !== shown ? `typed:${typed}` : _detailTaxonKey(obs),
  }
}

/** Put the server's value into one form control. */
function _setDetailFormControl(column, row) {
  const byId = id => document.getElementById(id)
  switch (column) {
    case 'taxon':
      selectedTaxon = null
      if (byId('detail-taxon-input')) {
        byId('detail-taxon-input').value = formatDisplayName(row?.genus || '', row?.species || '', row?.common_name || '').trim()
      }
      break
    case 'location':
    case 'habitat':
    case 'notes':
      if (byId(`detail-${column}`)) byId(`detail-${column}`).value = row[column] || ''
      break
    case 'uncertain':
      if (byId('detail-uncertain')) byId('detail-uncertain').checked = !!row.uncertain
      break
    case 'visibility': {
      const vis = normalizeVisibility(row.visibility, 'public')
      document.querySelectorAll('input[name="detail-vis"]').forEach(radio => {
        radio.checked = radio.value === vis
        radio.closest?.('.scope-tab')?.classList.toggle('active', radio.checked)
      })
      break
    }
    case 'is_draft':
      if (byId('detail-draft')) byId('detail-draft').checked = row.is_draft !== false
      break
    case 'location_precision':
      if (byId('detail-obscured')) byId('detail-obscured').checked = detailPrecisionIsObscured(row.location_precision)
      break
    default:
  }
}

function _renderDetailCoords() {
  const coordsEl = document.getElementById('detail-coords')
  if (coordsEl) {
    coordsEl.innerHTML = buildGpsMetaHtml({
      lat: currentObs.gps_latitude,
      lon: currentObs.gps_longitude,
      altitude: currentObs.gps_altitude,
      accuracy: currentObs.gps_accuracy,
    })
    coordsEl.style.display = currentObs.gps_latitude ? 'block' : 'none'
  }
  _syncDetailLocationActions()
}

/**
 * Adopt a newer row into the page. Every control the user has not changed
 * (judged against the row the form showed, using the controls as they are
 * now) takes the row's value, so the next Save cannot echo an older value
 * back; the user's own changes stay. Returns the columns both sides changed.
 */
function _reconcileDetailForm(row) {
  const before = currentObs
  const live = _detailLiveForm(before)
  currentObs = { ...currentObs, ...(row || {}) }
  const { adopt, conflicts } = planDetailConflictMerge({
    edited: _detailFormFromRow(before),
    proposed: live,
    server: _detailFormFromRow(currentObs),
    columns: DETAIL_CONFLICT_COLUMNS,
  })
  for (const column of adopt) _setDetailFormControl(column, currentObs)
  _renderDetailCoords()
  return conflicts
}

/**
 * A conflict (or an ended attempt that left a newer row): adopt the row,
 * keep the user's edits and name the fields both sides changed. Nothing is
 * resent; the next Save is an explicit choice.
 */
function _applyDetailConflict(row, { message = null } = {}) {
  const conflicts = _reconcileDetailForm(row)
  showToast(message || (conflicts.length
    ? t('detail.saveConflictFields', { fields: conflicts.map(column => t(`detail.conflictField.${column}`)).join(', ') })
    : t('detail.saveConflictUpdated')))
  return conflicts
}

/** Apply a saved outcome's row; a replayed or settled row may be newer. */
function _adoptDetailSavedRow(outcome) {
  if (outcome.replayed || outcome.settled) {
    _reconcileDetailForm(outcome.row)
  } else {
    currentObs = { ...currentObs, ...(outcome.row || {}) }
  }
}

async function _persistDetailAiSelection(selectionState = {}) {
  if (!currentObs?.id || !state.user?.id || !currentObsIsOwner) return null

  const patch = buildDetailAiSelectionPatch(selectionState, currentObs)
  if (!patch) return null
  // The observation and version this selection replaces, taken before any
  // await: the user may open another find meanwhile.
  const target = _detailSaveTarget()
  const editBaseline = { ...currentObs }

  // A candidate whose name was not usable keeps the EXISTING identification
  // (`patch` has no name columns then), so applying its identity would pair
  // one taxon's name with another's identity: no identity operation, and
  // none of its assessment either (that describes the candidate's taxon,
  // not the stored one). Only the five AI-history columns record the pick.
  const accepted = aiSelectionWarrantsIdentityTransition(selectionState.selectedPrediction)
  const identity = accepted
    ? await _detailIdentityForSave(
      externalTaxonomySelectionForCandidate(selectionState.selectedPrediction),
      _detailNamesForSave(patch, editBaseline),
      editBaseline,
    )
    : null

  const proposed = _withoutNameColumns(patch)
  if (!accepted) for (const column of OBSERVATION_RED_LIST_GROUP) delete proposed[column]
  let changes = diffObservationScalars(editBaseline, proposed)
  if (identity) changes = _withIdentityDependentColumns(changes, proposed)
  if (!identity && !Object.keys(changes).length) {
    if (_detailStillShowing(target)) {
      _renderDetailAiTabs()
      _renderDetailAiResults()
    }
    return null
  }

  const outcome = await _sendDetailSave(target, { changes, identity })
  // An answer for a find the page no longer shows changes nothing on screen;
  // that find is read afresh when it is opened again.
  if (!_detailStillShowing(target)) return outcome.kind === 'saved' ? changes : null
  if (outcome.kind === 'saved') {
    _adoptDetailSavedRow(outcome)
    _renderDetailAiTabs()
    _renderDetailAiResults()
    return changes
  }
  if ((outcome.kind === 'conflict' || outcome.kind === 'abandoned') && outcome.row) {
    _applyDetailConflict(outcome.row)
    _renderDetailAiTabs()
    _renderDetailAiResults()
    return null
  }
  const error = new Error(_detailSaveProblemMessage(outcome))
  error.code = outcome.code || null
  error.hint = outcome.hint || null
  throw error
}

async function _persistDetailImageCrops() {
  if (!detailImageCropDirty) return null
  if (!currentObs?.id || !state.user?.id || !currentObsIsOwner) return null

  const settled = await Promise.allSettled(detailImageRows.map(async row => {
    if (!row?.id) return
    await updateObservationImageCrop(row.id, {
      aiCropRect: normalizeAiCropRect({
        x1: row.ai_crop_x1,
        y1: row.ai_crop_y1,
        x2: row.ai_crop_x2,
        y2: row.ai_crop_y2,
      }),
      aiCropSourceW: row.ai_crop_source_w ?? null,
      aiCropSourceH: row.ai_crop_source_h ?? null,
      aiCropIsCustom: row.ai_crop_is_custom === true,
    })
  }))
  const rejected = settled.find(item => item.status === 'rejected')
  if (rejected) {
    console.warn('Failed to persist detail image crops:', rejected.reason)
    return rejected.reason
  }
  detailImageCropDirty = false
  // Crops change what the card thumbnails render, so the list cannot reconcile
  // around these cards either.
  invalidateFindsCardImages(currentObs.id)
  return null
}

export function initFindDetail() {
  const backBtn = document.getElementById('detail-back')
  backBtn.addEventListener('click', _goBack)
  document.getElementById('detail-cancel-btn').addEventListener('click', _goBack)
  document.getElementById('detail-save-btn').addEventListener('click', _save)
  document.getElementById('detail-delete-btn').addEventListener('click', _delete)

  const input    = document.getElementById('detail-taxon-input')
  const dropdown = document.getElementById('detail-taxon-dropdown')
  let debounce

  input.addEventListener('input', () => {
    selectedTaxon = null
    _setDetailHeader({
      fallbackName: input.value.trim() || t('detail.unknownSpecies'),
      uncertain: document.getElementById('detail-uncertain')?.checked,
    })
    clearTimeout(debounce)
    debounce = setTimeout(() => _searchTaxon(input.value.trim(), dropdown), 280)
  })
  input.addEventListener('blur', () => {
    setTimeout(() => { dropdown.style.display = 'none' }, 200)
  })

  const locationInput = document.getElementById('detail-location')
  if (locationInput) {
    locationInput.addEventListener('focus', () => _renderDetailLocationDropdown(true))
    locationInput.addEventListener('click', () => _renderDetailLocationDropdown(true))
    locationInput.addEventListener('input', () => {
      _renderDetailLocationDropdown(document.activeElement === locationInput)
    })
    locationInput.addEventListener('blur', () => {
      setTimeout(() => _renderDetailLocationDropdown(false), 160)
    })
  }

  _initDetailLocationActions()

  const runBtn = document.querySelector('[data-identify-run-button]')
  if (runBtn) {
    wireIdentifyRunButtonPressFeedback(runBtn)
    runBtn.addEventListener('click', () => _runDetailAiComparison())
  }
  document.querySelectorAll('[data-identify-service-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      if (!_detailAiTabIsActivatable(tab)) return
      _setDetailAiActiveService(normalizeIdentifyService(tab.dataset.identifyServiceTab))
    })
  })
  const aiTabList = document.getElementById('detail-ai-service-tabs')
  if (aiTabList) {
    aiTabList.addEventListener('keydown', event => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (!step) return
      const tabs = Array.from(aiTabList.querySelectorAll('[data-identify-service-tab]'))
      const currentTab = event.target?.closest?.('[data-identify-service-tab]') || null
      const currentIndex = currentTab ? tabs.indexOf(currentTab) : -1
      if (currentIndex < 0) return
      const nextTab = tabs[(currentIndex + step + tabs.length) % tabs.length]
      if (!nextTab || nextTab === currentTab || !_detailAiTabIsActivatable(nextTab)) return
      event.preventDefault()
      _setDetailAiActiveService(normalizeIdentifyService(nextTab.dataset.identifyServiceTab))
      nextTab.focus()
    })
  }
  document.getElementById('detail-author')?.addEventListener('click', () => {
    void _openAuthorFinds()
  })
  document.getElementById('detail-friend-btn')?.addEventListener('click', _sendFriendRequestFromDetail)
  document.querySelectorAll('input[name="detail-vis"], input[name="detail-location-precision"], #detail-draft').forEach(input => {
    input.addEventListener('change', () => {
      if (input.name === 'detail-vis' && input.checked) {
        const group = input.closest('.scope-tabs')
        if (group) {
          group.querySelectorAll('.scope-tab').forEach(tab => tab.classList.remove('active'))
          input.closest('.scope-tab').classList.add('active')
        }
      }
      _renderPrivacySlotNote()
    })
  })
  const obscuredInput = document.getElementById('detail-obscured')
  if (obscuredInput) obscuredInput.addEventListener('change', _renderPrivacySlotNote)
  document.getElementById('detail-uncertain').addEventListener('change', () => {
    if (!currentObs) return
    const value = document.getElementById('detail-taxon-input').value.trim()
    _setDetailHeader({
      commonName: selectedTaxon?.vernacularName || currentObs.common_name || '',
      genus: selectedTaxon?.genus || currentObs.genus || '',
      species: selectedTaxon?.specificEpithet || currentObs.species || '',
      fallbackName: value || t('detail.unknownSpecies'),
      uncertain: document.getElementById('detail-uncertain')?.checked,
    })
  })

  const commentInput = document.getElementById('comment-input')
  document.getElementById('comment-send-btn').addEventListener('click', _sendComment)
  commentInput.addEventListener('input', _syncDetailCommentComposer)
  commentInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') _sendComment()
  })
  _initMentions(commentInput)
  _syncDetailCommentComposer()
}

export async function openFindDetail(obsId, options = {}) {
  const loadGeneration = ++detailLoadGeneration
  try {
    await _loadFindDetail(obsId, options, loadGeneration)
  } finally {
    // A failed load must never leave the page hidden behind the spinner.
    if (loadGeneration === detailLoadGeneration) _setDetailLoading(false)
  }
}

async function _loadFindDetail(obsId, options, loadGeneration) {
  currentObs    = null
  selectedTaxon = null
  currentObsIsOwner = false
  returnScreenOverride = options.returnScreen || null
  hideCancelOverride = !!options.hideCancel
  detailAiState.running = false
  detailAiState.activeService = null
  detailAiState.availability = {}
  detailAiState.resultsByService = {}
  detailAiState.cachedRows = []
  detailAiState.selectedService = null
  detailAiState.selectedPrediction = null
  detailAiState.selectedPredictionByService = {}
  detailAiState.selectedProbabilityByService = {}
  detailAiState.currentFingerprint = ''
  detailAiState.requestedFingerprint = ''
  detailAiState.currentFingerprintByService = {}
  detailAiState.requestedFingerprintByService = {}
  detailAiState.localInputsChanged = false
  detailAiState.stale = false
  detailImageCropDirty = false
  detailLocationLookup = null
  detailSporeSummaries = { available: false, rows: [] }
  detailSporeMosaic = null
  _renderSporeMosaic()
  _renderSporeStats()
  _syncDetailRedlistSummary()
  _clearDetailFullImages()

  // Update back button label — state.currentScreen is still the previous screen at this point
  const prevLabel = {
    home: t('detail.backHome'),
    finds: t('detail.backFinds'),
    map: t('detail.backMap'),
  }[returnScreenOverride || state.currentScreen] || t('detail.backGeneric')
  const backLabel = document.getElementById('detail-back-label')
  if (backLabel) backLabel.textContent = prevLabel

  _resetForm()
  _clearDetailUnavailableState()
  const cancelBtn = document.getElementById('detail-cancel-btn')
  if (cancelBtn) cancelBtn.style.display = hideCancelOverride ? 'none' : ''
  // Nothing from the previous find may show while this one loads, and the
  // page is revealed in one pass so sections do not shift as data arrives.
  _setDetailLoading(true)
  navigate('find-detail')

  // Requests keyed only by the observation id start together; RLS and the
  // views still decide what the caller may see.
  const imagePromise = _loadDetailObservationImages(obsId).catch(error => {
    console.warn('Failed to load detail images:', error)
    return []
  })
  const aiRowsPromise = loadObservationIdentifications(obsId).catch(error => {
    console.warn('Failed to load cached AI rows:', error)
    return []
  })
  const mosaicPromise = loadObservationSporeMosaic({ client: supabase, observationId: obsId })

  const { observation: obs, error, outcome } = await loadDetailObservation(obsId, {
    client: supabase,
  })
  if (loadGeneration !== detailLoadGeneration) return
  if (outcome === 'error' || !obs) _setDetailLoading(false)

  if (outcome === 'error') {
    // Log full PostgREST diagnostics for triage but never surface DB
    // internals to the UI. The user sees a neutral load-error state;
    // "not visible" implies a privacy state that may not be true.
    console.warn('Failed to load observation detail:', {
      observationId: obsId,
      error: {
        code: error?.code || null,
        message: error?.message || '',
        details: error?.details || '',
        hint: error?.hint || '',
      },
    })
    showToast(t('detail.couldNotLoadObservation'))
    _renderDetailLoadErrorState()
    return
  }

  if (!obs) {
    // Genuine "no visible row": both the owner table and the community
    // view returned no row, without any query error. This is the ONLY
    // path that renders the privacy-tinted unavailable state.
    _renderDetailUnavailableState()
    return
  }

  currentObs = obs
  currentObsIsOwner = obs.user_id === state.user?.id
  // The RPC can finish before the observation. Keep its result until the
  // observation has been accepted, then apply the usual stale-load guard.
  // Before the gallery is built the result is only stored; the build renders
  // it once, so the protected mosaic is fetched a single time.
  let galleryBuilt = false
  void mosaicPromise.then(mosaic => {
    if (loadGeneration !== detailLoadGeneration || String(currentObs?.id) !== String(obsId)) return
    detailSporeMosaic = mosaic
    if (galleryBuilt) _renderSporeMosaic()
  })
  const sporeSummariesPromise = loadObservationSporeSummaries({
    client: supabase,
    observationId: obsId,
    isOwner: currentObsIsOwner,
  })
  const [imgData, sporeSummaries, aiRows] = await Promise.all([
    imagePromise,
    sporeSummariesPromise,
    aiRowsPromise,
    _loadDetailAuthorAndSocial(),
  ])
  if (loadGeneration !== detailLoadGeneration || String(currentObs?.id) !== String(obsId)) return
  detailSporeSummaries = sporeSummaries

  _applyOwnershipMode(currentObsIsOwner)
  _renderDetailAuthorAndSocial()

  const displayName = formatDisplayName(obs.genus || '', obs.species || '', obs.common_name)
  _setDetailHeader({
    commonName: obs.common_name || '',
    genus: obs.genus || '',
    species: obs.species || '',
    fallbackName: displayName.trim() || t('detail.unknownSpecies'),
    uncertain: !!obs.uncertain,
  })
  document.getElementById('detail-taxon-input').value = displayName.trim()

  document.getElementById('detail-location').value = obs.location || ''
  _startDetailLocationLookup(obs)

  document.getElementById('detail-habitat').value     = obs.habitat   || ''
  document.getElementById('detail-notes').value       = obs.notes     || ''
  document.getElementById('detail-uncertain').checked = !!obs.uncertain

  document.getElementById('detail-date').textContent = obs.date
    ? formatDate(obs.date, { day: 'numeric', month: 'short', year: 'numeric' })
    : '—'

  // Show capture time from EXIF if available
  const timeEl  = document.getElementById('detail-time')
  const timeVal = document.getElementById('detail-time-val')
  if (obs.captured_at) {
    const t = new Date(obs.captured_at)
    timeVal.textContent = formatTime(t, { hour: '2-digit', minute: '2-digit' })
    timeEl.style.display = 'inline'
  } else {
    timeEl.style.display = 'none'
  }

  const coordsEl = document.getElementById('detail-coords');
  if (coordsEl) {
    coordsEl.innerHTML = buildGpsMetaHtml({
      lat: obs.gps_latitude,
      lon: obs.gps_longitude,
      altitude: obs.gps_altitude,
      accuracy: obs.gps_accuracy,
    })
    coordsEl.style.display = obs.gps_latitude ? 'block' : 'none'
  }
  _syncDetailLocationActions()

  // Set visibility radio
  const vis = normalizeVisibility(obs.visibility, 'public')
  const visRadio = document.querySelector(`input[name="detail-vis"][value="${vis}"]`)
  if (visRadio) {
    visRadio.checked = true
    document.querySelectorAll('input[name="detail-vis"]').forEach(r => {
      r.closest('.scope-tab').classList.toggle('active', r.checked)
    })
  }
  const draftInput = document.getElementById('detail-draft')
  if (draftInput) draftInput.checked = obs.is_draft !== false
  const obscuredInput = document.getElementById('detail-obscured')
  if (obscuredInput) obscuredInput.checked = detailPrecisionIsObscured(obs.location_precision)
  detailPrivacySlotCount = null
  _renderPrivacySlotNote()
  _loadPrivacySlotCount()

  const gallery = document.getElementById('detail-gallery')
  _clearDetailThumbCropObserver()
  gallery.innerHTML = ''
  detailImageRows = []
  detailImageSources = []
  detailAiSources = []

  let topRow = document.getElementById('detail-top-row');
  let introEl = document.querySelector('.detail-intro');
  if (!topRow && introEl) {
    topRow = document.createElement('div');
    topRow.id = 'detail-top-row';
    topRow.className = 'detail-top-row';
    introEl.parentNode.insertBefore(topRow, introEl);
  }

  let actionBar = document.getElementById('detail-action-bar');
  if (!actionBar) {
    actionBar = document.createElement('div');
    actionBar.id = 'detail-action-bar';
    actionBar.className = 'detail-action-bar';
    const gallery = document.getElementById('detail-gallery');
    if (gallery && gallery.parentNode) {
      gallery.parentNode.insertBefore(actionBar, gallery);
    }
  }

  let bannerEl = document.getElementById('detail-status-banner');
  if (!bannerEl) {
    bannerEl = document.createElement('div');
    bannerEl.id = 'detail-status-banner';
  }
  if (bannerEl.parentNode) {
    bannerEl.parentNode.removeChild(bannerEl);
  }

  bannerEl.innerHTML = '';
  let showBanner = false;

  if (obs.is_draft) {
    const draftStack = document.createElement('div')
    draftStack.className = 'detail-draft-stack'

    const tag = document.createElement('span')
    tag.className = 'detail-status-tag tag-draft'
    tag.textContent = t('detail.draft') || 'Draft'
    draftStack.appendChild(tag)

    const draftCopy = document.createElement('div')
    draftCopy.className = 'detail-draft-copy'
    const ageState = classifyDraftAge(obs)
    const detailLines = getDetailDraftExplanationLines(obs)
    detailLines.forEach((line, index) => {
      const lineEl = document.createElement('span')
      lineEl.textContent = line
      lineEl.className = 'detail-draft-copy-line'
      if (index === 2 && ageState === 'old') {
        lineEl.classList.add('detail-draft-copy-line--old')
      } else if (index === 2 && ageState === 'stale') {
        lineEl.classList.add('detail-draft-copy-line--stale')
      }
      draftCopy.appendChild(lineEl)
    })

    draftStack.appendChild(draftCopy)
    bannerEl.appendChild(draftStack)
    showBanner = true
  }
  if (obs.location_precision === 'fuzzed') {
    const tag = document.createElement('span');
    tag.className = 'detail-status-tag tag-obscured';
    tag.textContent = t('locationPrecision.fuzzed') || 'Obscured';
    bannerEl.appendChild(tag);
    showBanner = true;
  }
  if (normalizeVisibility(obs.visibility, 'public') === 'private') {
    const tag = document.createElement('span');
    tag.className = 'detail-status-tag tag-private';
    tag.textContent = t('visibility.private') || 'Private';
    bannerEl.appendChild(tag);
    showBanner = true;
  }

  bannerEl.style.display = showBanner ? 'flex' : 'none';
  if (topRow && bannerEl.parentNode !== topRow) {
    topRow.appendChild(bannerEl);
  }

  if (imgData?.length) {
    const originalSources = imgData.map(row => resolveMediaSources([row], {
      variant: 'original',
      allowAuthorizedUrl: true,
    })[0])
    const displaySources = imgData.map(row => resolveMediaSources([row], {
      variant: 'medium',
      allowAuthorizedUrl: true,
    })[0])
    const aiSources = displaySources
    detailImageRows = [...imgData]
    detailImageSources = [...originalSources]
    detailAiSources = [...aiSources]

    displaySources.forEach((source, index) => {
      _appendDetailGalleryImage(imgData[index], source, aiSources[index] || null, {
        index,
        originalSource: originalSources[index] || null,
      })
    })
  }

  _renderSporeStats()
  galleryBuilt = true
  _renderSporeMosaic()

  if (currentObsIsOwner) {
    const addCardContainer = document.createElement('div')
    addCardContainer.className = 'detail-gallery-item-wrap'
    addCardContainer.innerHTML = `
      <div class="gallery-add-placeholder">
        <div class="gallery-add-title">${t('import.addImage') || 'Add Image'}</div>
        <div class="gallery-add-btn-wrap">
          <button class="gallery-add-btn gallery-add-btn-cam" type="button" aria-label="Add from camera">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h3l1.6-2h4.8L16 6h3a2 2 0 0 1 2 2v9a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="3.5"/></svg>
            <span>${t('import.camera') || 'Camera'}</span>
          </button>
          <button class="gallery-add-btn gallery-add-btn-file" type="button" aria-label="Add from file">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <span>${t('import.upload') || 'Upload'}</span>
          </button>
        </div>
      </div>
    `
    gallery.appendChild(addCardContainer)
    addCardContainer.querySelector('.gallery-add-btn-cam').addEventListener('click', () => _openCameraForDetail())
    addCardContainer.querySelector('.gallery-add-btn-file').addEventListener('click', () => _openPickerForDetail())
  }

  _applyDetailAiCachedRows(aiRows)
  _setDetailLoading(false)
  gallery.scrollLeft = 0

  void _refreshDetailAiAvailability(loadGeneration)
  // Load comments async (don't await)
  _loadComments(obsId)
}

function _setDetailLoading(loading) {
  const body = document.querySelector('#screen-find-detail .review-body')
  if (!body) return
  body.classList.toggle('is-detail-loading', !!loading)
  body.setAttribute('aria-busy', loading ? 'true' : 'false')
}

function _mediaSourceUrl(source) {
  return source?.primaryUrl || source?.fallbackUrl || ''
}

// The thumbnail's width is fixed before it loads, so neighbours never shift
// as images arrive. Unknown dimensions take a 4:3 frame; object-fit: cover
// fills it.
function _reserveDetailThumbSize(img, width, height) {
  const w = Number(width)
  const h = Number(height)
  img.style.aspectRatio = w > 0 && h > 0 ? `${w} / ${h}` : '4 / 3'
}

function _createCacheableDetailThumb(source) {
  if (!source?.key || typeof document === 'undefined') return null
  const template = document.createElement('template')
  template.innerHTML = imageHtml(source, 'detail-gallery-img', '')
  const img = template.content.firstElementChild
  return img?.tagName === 'IMG' && img.dataset.mediaCache === '1' ? img : null
}

// Worker media is served no-store, so without a cache every viewer visit
// re-downloads the original. Full images are kept for the session as object
// URLs owned by the protected-media loader, which revokes them on sign-out.
const DETAIL_FULL_IMAGE_CACHE_LIMIT = 12
const detailFullImages = new Map()

function _detailFullLoaderUrl(source) {
  const url = source?.protectedUrl || _mediaSourceUrl(source)
  const workerBase = getMediaUploadBaseUrl() || 'https://upload.sporely.no'
  try {
    return url && new URL(url).origin === new URL(workerBase).origin ? url : ''
  } catch {
    return ''
  }
}

function _loadDetailFullImage(url) {
  if (!url || typeof document === 'undefined') return Promise.resolve(null)
  const hit = detailFullImages.get(url)
  if (hit && (!hit.objectUrl || hit.holder.getAttribute('src') === hit.objectUrl)) {
    detailFullImages.delete(url)
    detailFullImages.set(url, hit)
    return hit.promise
  }
  if (hit) _releaseDetailFullImage(url)
  const holder = document.createElement('img')
  const entry = { holder, objectUrl: null, promise: null }
  entry.promise = bindProtectedMedia(holder, url).then(objectUrl => {
    if (!objectUrl) {
      if (detailFullImages.get(url) === entry) _releaseDetailFullImage(url)
      return null
    }
    entry.objectUrl = objectUrl
    return objectUrl
  }, () => {
    if (detailFullImages.get(url) === entry) _releaseDetailFullImage(url)
    return null
  })
  detailFullImages.set(url, entry)
  while (detailFullImages.size > DETAIL_FULL_IMAGE_CACHE_LIMIT) {
    _releaseDetailFullImage(detailFullImages.keys().next().value)
  }
  return entry.promise
}

function _releaseDetailFullImage(url) {
  const entry = detailFullImages.get(url)
  if (!entry) return
  detailFullImages.delete(url)
  releaseProtectedMediaWithin(entry.holder)
}

function _clearDetailFullImages() {
  for (const url of [...detailFullImages.keys()]) _releaseDetailFullImage(url)
}

function _openDetailGalleryViewer(img) {
  const gallery = document.getElementById('detail-gallery')
  if (!gallery) return
  const galleryImgs = Array.from(gallery.querySelectorAll('.detail-gallery-img'))
    .filter(i => i.dataset.fullLoaderUrl || i.dataset.fullSrc || i.src)
  const currentIndex = galleryImgs.indexOf(img)
  const stem = _buildShareFilenameStem(currentObs)
  openPhotoViewer(galleryImgs.map((i, idx) => ({
    src: i.dataset.fullSrc || i.src,
    previewSrc: i.currentSrc || i.src,
    resolveSrc: i.dataset.fullLoaderUrl ? () => _loadDetailFullImage(i.dataset.fullLoaderUrl) : null,
    fallbackSrc: i.src,
    storagePath: i.dataset.storagePath || '',
    filenameStem: i.dataset.filenameSuffix
      ? `${stem}-${i.dataset.filenameSuffix}`
      : (galleryImgs.length > 1 ? `${stem}-${idx + 1}` : stem),
    scale: i.dataset.scaleUmPerPx
      ? { umPerSourcePx: Number(i.dataset.scaleUmPerPx), sourceWidthPx: Number(i.dataset.scaleSourceWidth) || null }
      : null,
  })), Math.max(0, currentIndex))
}

// Calibrated images get a scale bar in the bottom-right corner. The
// thumbnail is object-fit: cover, so its on-screen µm/px follows the cover
// factor of whichever variant has loaded.
function _attachDetailGalleryScaleBar(container, img, { umPerSourcePx, sourceWidthPx }) {
  const umPerPx = Number(umPerSourcePx)
  if (!(umPerPx > 0) || !Number.isFinite(umPerPx)) return
  img.dataset.scaleUmPerPx = String(umPerPx)
  const sourceWidth = Number(sourceWidthPx)
  if (sourceWidth > 0) img.dataset.scaleSourceWidth = String(sourceWidth)
  const bar = createScaleBarElement('detail-gallery-scale-bar')
  container.appendChild(bar)
  const update = () => {
    const umPerImagePx = umPerLoadedPixel({
      umPerSourcePx: umPerPx,
      sourceWidthPx: sourceWidth,
      loadedWidthPx: img.naturalWidth,
    })
    const boxW = img.clientWidth
    const boxH = img.clientHeight
    if (!umPerImagePx || !boxW || !boxH || !img.naturalHeight) {
      renderScaleBar(bar, null)
      return
    }
    const cover = Math.max(boxW / img.naturalWidth, boxH / img.naturalHeight)
    renderScaleBar(bar, pickScaleBar(umPerImagePx / cover, boxW))
  }
  img.addEventListener('load', update)
  if (img.complete) requestAnimationFrame(update)
}

function _appendDetailGalleryImage(row, source, aiSource, options = {}) {
  const originalSource = options.originalSource || source
  const displayUrl = _mediaSourceUrl(source) || _mediaSourceUrl(originalSource)
  const protectedUrl = originalSource?.protectedUrl || source?.protectedUrl || ''
  if (!row || (!displayUrl && !protectedUrl)) return null
  const gallery = document.getElementById('detail-gallery')
  if (!gallery) return null

  const index = Number.isInteger(options.index) ? options.index : detailImageRows.length
  const isMicroscope = (row?.image_type || 'field') === 'microscope'
  const container = document.createElement('div')
  container.className = 'detail-gallery-item-wrap'
  container.dataset.imageId = row.id || ''

  // Thumbnails go through the same cache-first loader as the finds list, so
  // they come from the persisted thumb cache on revisits. The full image is
  // only fetched when the viewer opens.
  const cacheable = _createCacheableDetailThumb(source)
  const img = cacheable || document.createElement('img')
  if (!cacheable) {
    img.className = 'detail-gallery-img'
    if (displayUrl) img.src = displayUrl
    img.loading = 'lazy'
    img.alt = ''
  }
  _reserveDetailThumbSize(img, row.source_width, row.source_height)
  img.dataset.storagePath = row.storage_path || ''
  img.dataset.fullSrc = _mediaSourceUrl(originalSource) || displayUrl || ''
  img.dataset.fullLoaderUrl = _detailFullLoaderUrl(originalSource)
  img.dataset.aiSrc = _mediaSourceUrl(aiSource) || displayUrl || ''
  img.dataset.aiFallback = _mediaSourceUrl(originalSource) || _mediaSourceUrl(source) || displayUrl || ''
  img.dataset.aiCropX1 = row.ai_crop_x1 ?? ''
  img.dataset.aiCropY1 = row.ai_crop_y1 ?? ''
  img.dataset.aiCropX2 = row.ai_crop_x2 ?? ''
  img.dataset.aiCropY2 = row.ai_crop_y2 ?? ''
  img.dataset.aiCropSourceW = row.ai_crop_source_w ?? ''
  img.dataset.aiCropSourceH = row.ai_crop_source_h ?? ''
  img.dataset.aiCropIsCustom = row.ai_crop_is_custom === true ? 'true' : ''
  const fallbackSources = [...new Set([
    source.fallbackUrl,
  ].filter(url => url && url !== source.primaryUrl))]
  if (!cacheable && fallbackSources.length) {
    const onError = () => {
      const nextUrl = fallbackSources.shift()
      if (!nextUrl) return
      img.dataset.fallbackApplied = 'true'
      img.src = nextUrl
      if (!fallbackSources.length) {
        img.removeEventListener('error', onError)
      }
    }
    img.addEventListener('error', onError)
  }

  img.style.cursor = 'pointer'
  img.addEventListener('click', () => _openDetailGalleryViewer(img))
  container.appendChild(img)
  if (isMicroscope) {
    _attachDetailGalleryScaleBar(container, img, {
      umPerSourcePx: row.scale_microns_per_pixel,
      sourceWidthPx: row.source_width,
    })
  }
  if (cacheable) wireImageFallback(container)
  else if (source?.protectedUrl) bindProtectedMedia(img, source.protectedUrl)
  _syncDetailThumbCropOverlay(container, row)

  if (currentObsIsOwner) {
    if (!isMicroscope) {
      const cropBtn = document.createElement('button')
      cropBtn.className = 'detail-overlay-btn detail-overlay-crop'
      cropBtn.textContent = 'AI crop'
      cropBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        const startIndex = detailImageRows.findIndex(r => String(r.id) === String(row.id))
        const originalCropMetaById = _detailAiCropMetaMap()
        openAiCropEditor({
          title: t('crop.editorTitle'),
          startIndex: Math.max(0, startIndex),
          images: detailImageRows.map((r, i) => ({
            url: _mediaSourceUrl(detailImageSources[i]) || _mediaSourceUrl(detailAiSources[i]) || '',
            aiCropRect: normalizeAiCropRect({
              x1: r.ai_crop_x1, y1: r.ai_crop_y1,
              x2: r.ai_crop_x2, y2: r.ai_crop_y2,
            }),
            aiCropSourceW: r.ai_crop_source_w ?? null,
            aiCropSourceH: r.ai_crop_source_h ?? null,
            aiCropIsCustom: r.ai_crop_is_custom === true,
          })),
          onChange: (idx, meta) => {
            const r = detailImageRows[idx]
            if (!r) return
            const nextMeta = _detailAiCropMetaFromEdit(meta)
            const currentMeta = _detailAiCropMetaFromRow(r)
            if (_detailAiCropMetaEquals(currentMeta, nextMeta)) return

            r.ai_crop_x1 = nextMeta.aiCropRect?.x1 ?? null
            r.ai_crop_y1 = nextMeta.aiCropRect?.y1 ?? null
            r.ai_crop_x2 = nextMeta.aiCropRect?.x2 ?? null
            r.ai_crop_y2 = nextMeta.aiCropRect?.y2 ?? null
            r.ai_crop_source_w = nextMeta.aiCropSourceW ?? null
            r.ai_crop_source_h = nextMeta.aiCropSourceH ?? null
            r.ai_crop_is_custom = nextMeta.aiCropIsCustom === true
            detailImageCropDirty = _detailAiCropMetaMapChanged(originalCropMetaById)
            const item = _findDetailGalleryItemByImageId(r.id)
            if (item) {
              const img = item.querySelector('.detail-gallery-img')
              if (img) {
                img.dataset.aiCropX1 = r.ai_crop_x1 ?? ''
                img.dataset.aiCropY1 = r.ai_crop_y1 ?? ''
                img.dataset.aiCropX2 = r.ai_crop_x2 ?? ''
                img.dataset.aiCropY2 = r.ai_crop_y2 ?? ''
                img.dataset.aiCropSourceW = r.ai_crop_source_w ?? ''
                img.dataset.aiCropSourceH = r.ai_crop_source_h ?? ''
                img.dataset.aiCropIsCustom = r.ai_crop_is_custom === true ? 'true' : ''
              }
              _syncDetailThumbCropOverlay(item, r)
            }
          },
          onClose: async committed => {
            if (!committed) return
            if (!_detailAiCropMetaMapChanged(originalCropMetaById)) {
              detailImageCropDirty = false
              return
            }
            const aiCropChanged = _detailAiCropInputMapChanged(originalCropMetaById)
            if (aiCropChanged) {
              _markDetailAiStale()
            }
            const cropError = await _persistDetailImageCrops()
            if (cropError) {
              showToast(t('detail.saveFailed', { message: String(cropError?.message || cropError || 'Unknown error') }))
              return
            }
          },
        })
      })
      container.appendChild(cropBtn)
    }

    const delBtn = document.createElement('button')
    delBtn.className = 'detail-overlay-btn detail-overlay-delete'
    delBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z"/><path d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z"/></svg>'
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      return _deleteDetailImage(row, container, delBtn)
    })
    container.appendChild(delBtn)
  }

  // The spore mosaic and the add card stay after the observation's images.
  const trailing = gallery.querySelector('.detail-gallery-mosaic-wrap')
    || gallery.querySelector('.gallery-add-placeholder')?.closest('.detail-gallery-item-wrap')
  if (trailing && !options.appendAfterAddCard) gallery.insertBefore(container, trailing)
  else gallery.appendChild(container)

  if (!options.skipStateInsert && !detailImageRows.some(r => String(r.id) === String(row.id))) {
    detailImageRows.splice(index, 0, row)
    detailImageSources.splice(index, 0, originalSource)
    detailAiSources.splice(index, 0, aiSource)
  }
  return container
}

async function _deleteDetailImage(row, container, delBtn) {
  const observationId = currentObs.id
  const generation = detailLoadGeneration
  const isCurrent = () => generation === detailLoadGeneration && String(currentObs?.id) === String(observationId)
  delBtn.disabled = true
  try {
    const plan = await planDetailImageDeletion({ client: supabase, observationId, imageId: row.id })
    if (!isCurrent()) return
    if (!confirm(t(plan.keepMeasurements ? 'detail.confirmDeletePicture' : 'detail.confirmDeleteImage'))) {
      delBtn.disabled = false
      return
    }
    if (plan.keepMeasurements) {
      await releaseDetailImagePicture({ client: supabase, observationId, imageId: row.id, plan })
    } else {
      await deleteDetailImageRecord({ client: supabase, observationId, imageId: row.id })
    }
    invalidateFindsCardImages(observationId)
    if (!isCurrent()) return
    _removeDetailImageTile(row, container)
    _refreshSporeStats(observationId, generation)
    _refreshSporeMosaic(observationId, generation)
    _markDetailAiStale()
  } catch (err) {
    console.error('Failed to delete image:', err)
    let message = err.message
    if (err.kind === 'unfinished') invalidateFindsCardImages(observationId)
    if ((err.kind === 'changed' || err.kind === 'gone')
        && await _reloadDetailImageTile(row, container, observationId, isCurrent) === 'gone') {
      message = t('detail.deleteImageGone')
      invalidateFindsCardImages(observationId)
    }
    showToast(message)
    delBtn.disabled = false
  }
}

function _removeDetailImageTile(row, container) {
  const rowIndex = detailImageRows.findIndex(r => String(r.id) === String(row.id))
  if (rowIndex >= 0) {
    detailImageRows.splice(rowIndex, 1)
    detailImageSources.splice(rowIndex, 1)
    detailAiSources.splice(rowIndex, 1)
  }
  container.remove()
  return rowIndex
}

// The server refused because the row differs from the one just read. Shows the
// row as it is now; a row that is deleted or has no picture loses its tile.
async function _reloadDetailImageTile(row, container, observationId, isCurrent) {
  const { data, error } = await supabase
    .from('observation_images')
    .select('storage_path')
    .eq('id', row.id)
    .eq('observation_id', observationId)
    .is('deleted_at', null)
    .maybeSingle()
  if (error) return 'unknown'
  if (!data?.storage_path) {
    if (isCurrent()) _removeDetailImageTile(row, container)
    return 'gone'
  }
  const fresh = (await _loadDetailObservationImages(observationId))
    .find(candidate => String(candidate.id) === String(row.id))
  if (!fresh || !isCurrent()) return 'live'
  const [originalSource] = resolveMediaSources([fresh], { variant: 'original', allowAuthorizedUrl: true })
  const [displaySource] = resolveMediaSources([fresh], { variant: 'medium', allowAuthorizedUrl: true })
  const next = container.nextSibling
  const index = _removeDetailImageTile(row, container)
  const replacement = _appendDetailGalleryImage(fresh, displaySource, displaySource, { index, originalSource })
  if (replacement && next) next.parentNode.insertBefore(replacement, next)
  return 'live'
}

function _detailImageDeleteError(kind, messageKey, cause, params) {
  return Object.assign(new Error(t(messageKey, params), { cause }), { kind })
}

// Same rule as the server's metadata_microscope_parent_is_public and the
// desktop's public spore anchor: both dimensions and a public spore type
// (public.is_public_microscopy_measurement_type).
function _isPublicSporeMeasurement(measurement) {
  const type = String(measurement.measurement_type ?? '').trim().toLowerCase()
  return measurement.length_um != null && measurement.width_um != null
    && ['', 'manual', 'spore', 'spores'].includes(type)
}

/**
 * Decides from the database, at click time, what deleting a photo means. A
 * microscope photo with measurements loses only its picture; every other
 * photo is soft-deleted. Throws when any read fails, so a photo whose
 * measurements are unknown is never deleted.
 */
export async function planDetailImageDeletion({ client = supabase, observationId, imageId }) {
  const read = async query => {
    const { data, error } = await query
    if (error) throw _detailImageDeleteError('read', 'detail.deleteImageCheckFailed', error)
    return data
  }
  const image = await read(client
    .from('observation_images')
    .select('id, user_id, image_type, storage_path, original_storage_path')
    .eq('id', imageId)
    .eq('observation_id', observationId)
    .maybeSingle())
  if (!image) throw _detailImageDeleteError('gone', 'detail.deleteImageGone')
  if (image.image_type !== 'microscope') return { keepMeasurements: false }

  const measurements = await read(client
    .from('spore_measurements')
    .select('measurement_type, length_um, width_um')
    .eq('image_id', imageId)
    .eq('user_id', image.user_id))
  if (!measurements.length) return { keepMeasurements: false }

  const observation = await read(client
    .from('observations')
    .select('spore_data_visibility')
    .eq('id', observationId)
    .maybeSingle())
  if (!observation) throw _detailImageDeleteError('read', 'detail.deleteImageCheckFailed')
  // NULL reads as public, as on the desktop. The purpose is intent only: the
  // server checks the observation itself before it shows anything.
  const isPublic = (observation.spore_data_visibility ?? 'public') === 'public'
    && measurements.some(_isPublicSporeMeasurement)
  return {
    keepMeasurements: true,
    storagePath: image.storage_path,
    originalPath: image.original_storage_path,
    purpose: isPublic ? 'public_microscopy' : 'owner_sync',
  }
}

const DETAIL_DELETE_ATTEMPTS = 3
const DETAIL_DELETE_RETRY_MS = 500

async function _retryDetailDelete(run, wait) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= DETAIL_DELETE_ATTEMPTS) throw error
      await wait(DETAIL_DELETE_RETRY_MS)
    }
  }
}

// Picture releases that are not finished, by image id, for this page session.
// The same release id with the same expected keys makes the server repeat its
// stored answer, so a lost reply or a failed file deletion can be finished.
const pendingPictureReleases = new Map()

/**
 * Deletes only the picture of a measured photo: the row, its measurements and
 * its mosaic spores stay (release_observation_image_bytes). Only the keys the
 * server returns are deleted from storage.
 */
export async function releaseDetailImagePicture({
  client = supabase,
  observationId,
  imageId,
  plan,
  deleteMedia = deleteObservationMedia,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const pendingKey = String(imageId)
  const earlier = pendingPictureReleases.get(pendingKey)
  // A picture (or original) uploaded since the earlier attempt needs a release of its own:
  // the server would only repeat its answer about the old one.
  const sameKeys = plan.storagePath === earlier?.storagePath && plan.originalPath === earlier?.originalPath
  const pending = !plan.storagePath || sameKeys ? earlier : undefined
  // An earlier release that landed has already emptied the row's keys.
  const expected = !plan.storagePath && pending ? pending : plan
  const release = {
    id: pending?.id || crypto.randomUUID(),
    storagePath: expected.storagePath,
    originalPath: expected.originalPath,
  }
  pendingPictureReleases.set(pendingKey, release)

  let answer
  try {
    answer = await _retryDetailDelete(async () => {
      const { data, error } = await client.rpc('release_observation_image_bytes', {
        p_release_id: release.id,
        p_image_id: imageId,
        p_expected_storage_path: release.storagePath,
        p_expected_original: release.originalPath,
        p_metadata_purpose: plan.purpose,
      })
      if (error) throw error
      return data
    }, wait)
  } catch (error) {
    throw _detailImageDeleteError('unconfirmed', 'detail.deleteImageUnconfirmed', error)
  }

  if (answer?.status !== 'released') {
    // A refusal stores nothing on the server, so the id is not needed again.
    pendingPictureReleases.delete(pendingKey)
    const status = String(answer?.status || 'unknown')
    if (status === 'row_changed') throw _detailImageDeleteError('changed', 'detail.deleteImageChanged')
    if (status === 'not_found' || status === 'deleted') throw _detailImageDeleteError('gone', 'detail.deleteImageGone')
    throw _detailImageDeleteError('refused', 'detail.deleteImageRefused', undefined, { reason: status })
  }

  // The picture is detached. A failing file deletion must not keep the
  // observation without a cover, so both steps run before either is reported.
  const [files, cover] = await Promise.allSettled([
    _retryDetailDelete(() => deleteMedia([], { standalonePaths: answer.delete_keys }), wait),
    _setDetailCoverToFirstPicture(client, observationId),
  ])
  const failed = [files, cover].find(result => result.status === 'rejected')
  if (failed) throw _detailImageDeleteError('unfinished', 'detail.deleteImageUnfinished', failed.reason)
  pendingPictureReleases.delete(pendingKey)
}

export async function deleteDetailImageRecord({ client = supabase, observationId, imageId }) {
  const { error: deleteError } = await client
    .from('observation_images')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', imageId)
    .eq('observation_id', observationId)
  if (deleteError) throw deleteError

  await _setDetailCoverToFirstPicture(client, observationId)
}

// A live row can have no picture (its measurements are kept without it); such
// a row is never the cover.
async function _setDetailCoverToFirstPicture(client, observationId) {
  const { data: remaining, error: inventoryError } = await client
    .from('observation_images')
    .select('storage_path')
    .eq('observation_id', observationId)
    .is('deleted_at', null)
    .not('storage_path', 'is', null)
    .order('sort_order', { ascending: true })
    .limit(1)
  if (inventoryError) throw inventoryError

  const imageKey = remaining?.[0]?.storage_path || null
  const { error: coverError } = await client.from('observations')
    .update({ image_key: imageKey, thumb_key: imageKey ? getVariantPath(imageKey, 'thumb') : null })
    .eq('id', observationId)
  if (coverError) throw coverError
}

function _storagePathExtension(storagePath) {
  const value = String(storagePath || '').trim()
  const name = value.split('/').pop() || value
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : ''
}

const detailImageReadWarnings = new Set()

function _isFetchableDetailImageUrl(url) {
  const text = String(url || '').trim()
  if (!text) return false
  if (text.startsWith('blob:') || text.startsWith('data:')) return true

  try {
    const parsed = new URL(text, globalThis.location?.href || 'https://example.invalid')
    if (globalThis.location?.origin && parsed.origin === globalThis.location.origin) return true
    return parsed.pathname.includes('/storage/v1/object/sign/')
  } catch (_) {
    return false
  }
}

function _detailIdentifyFallbackUrls(img) {
  return [
    img?.dataset?.aiFallback || '',
    img?.dataset?.aiSrc || '',
    img?.dataset?.fullSrc || '',
    img?.src || '',
  ].filter(_isFetchableDetailImageUrl)
}

function _warnDetailImageReadFailure(details = {}) {
  const key = [
    details.observationId || '',
    details.storagePath || '',
  ].join('|')
  if (detailImageReadWarnings.has(key)) return
  detailImageReadWarnings.add(key)
  console.warn('Detail image read failed:', details)
}

function _isDetailAiDebugFlagEnabled(flag) {
  try {
    return globalThis.localStorage?.getItem(flag) === 'true'
  } catch (_) {
    return false
  }
}

function _isDetailAiCacheBypassEnabled() {
  return _isDetailAiDebugFlagEnabled('sporely-debug-ai-bypass-cache')
}

function _isDetailAiNoSaveEnabled() {
  return _isDetailAiDebugFlagEnabled('sporely-debug-ai-no-save')
}

function _detailIdentifyGps(obs = currentObs) {
  const lat = Number(obs?.gps_latitude)
  const lon = Number(obs?.gps_longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
  if (Math.abs(lat) < 0.000001 && Math.abs(lon) < 0.000001) return null
  return { lat, lon }
}

function _detailIdentifyObservedOn(obs = currentObs) {
  if (obs?.date) return String(obs.date).trim() || null
  const capturedAt = obs?.captured_at ? new Date(obs.captured_at) : null
  if (!capturedAt || Number.isNaN(capturedAt.getTime())) return null
  return `${capturedAt.getFullYear()}-${String(capturedAt.getMonth() + 1).padStart(2, '0')}-${String(capturedAt.getDate()).padStart(2, '0')}`
}

function _readDetailAiCropMeta(source = {}, index = null) {
  const readNumber = value => {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  const dataset = source?.dataset || {}
  const row = Number.isInteger(index) ? detailImageRows[index] : null
  const rowCropRect = row ? normalizeAiCropRect({
    x1: row.ai_crop_x1,
    y1: row.ai_crop_y1,
    x2: row.ai_crop_x2,
    y2: row.ai_crop_y2,
  }) : null
  const datasetCropRect = normalizeAiCropRect({
    x1: source?.aiCropRect?.x1 ?? source?.cropRect?.x1 ?? dataset.aiCropX1,
    y1: source?.aiCropRect?.y1 ?? source?.cropRect?.y1 ?? dataset.aiCropY1,
    x2: source?.aiCropRect?.x2 ?? source?.cropRect?.x2 ?? dataset.aiCropX2,
    y2: source?.aiCropRect?.y2 ?? source?.cropRect?.y2 ?? dataset.aiCropY2,
  })
  return {
    cropRect: rowCropRect || datasetCropRect,
    cropSourceW: readNumber(row?.ai_crop_source_w ?? source?.aiCropSourceW ?? source?.cropSourceW ?? dataset.aiCropSourceW),
    cropSourceH: readNumber(row?.ai_crop_source_h ?? source?.aiCropSourceH ?? source?.cropSourceH ?? dataset.aiCropSourceH),
    cropIsCustom: row?.ai_crop_is_custom === true
      || source?.aiCropIsCustom === true
      || dataset.aiCropIsCustom === 'true',
  }
}

async function _loadDetailIdentifyBlob(img, variant = 'medium') {
  const storagePath = img?.dataset?.storagePath || ''
  const fallbackUrls = _detailIdentifyFallbackUrls(img)
  if (!storagePath && img?.dataset?.fullLoaderUrl) {
    const fullImage = await _loadDetailFullImage(img.dataset.fullLoaderUrl)
    if (fullImage) fallbackUrls.unshift(fullImage)
  }
  const viewerMode = currentObs?.user_id === state.user?.id ? 'owner' : 'viewer'

  let lastError = null
  try {
    if (storagePath) {
      const blob = await downloadObservationImageBlob(storagePath, {
        variant,
        allowWorkerDownload: viewerMode === 'owner',
      })
      if (isBlob(blob)) {
        return {
          blob,
          usedFallbackUrl: false,
          sourceMode: 'blob',
          storagePathExtension: _storagePathExtension(storagePath),
          requestedVariant: variant,
        }
      }
      throw new Error('Image download returned invalid data')
    }
  } catch (storageError) {
    lastError = storageError
  }

  for (const url of [...new Set(fallbackUrls)]) {
    try {
      const resp = await fetch(url)
      if (!resp.ok) throw new Error(`Image fetch failed: ${resp.status}`)
      const contentType = String(resp.headers.get('content-type') || '').trim().toLowerCase()
      if (contentType && !contentType.startsWith('image/')) {
        throw new Error(`Non-image response (${contentType})`)
      }
      const blob = await resp.blob()
      if (!isBlob(blob)) throw new Error('Image fetch returned invalid data')
      return {
        blob,
        usedFallbackUrl: true,
        sourceMode: 'fallback-url',
        storagePathExtension: _storagePathExtension(storagePath),
        requestedVariant: variant,
      }
    } catch (error) {
      lastError = error
    }
  }

  _warnDetailImageReadFailure({
    observationId: currentObs?.id || null,
    storagePath,
    variant,
    viewerMode,
    sourceType: fallbackUrls.length ? 'fallback-url' : 'storage',
    fallbackUrlCount: fallbackUrls.length,
    error: {
      code: lastError?.code || null,
      message: lastError?.message || '',
      details: lastError?.details || '',
      hint: lastError?.hint || '',
    },
  })
  throw new Error(`Could not read this image for identification${lastError?.message ? `: ${lastError.message}` : ''}`)
}

function _isArtsorakelBlobFallbackError(error) {
  const message = String(error?.message || error || '').toLowerCase()
  return message.includes('artsdata ai 500')
    || (message.includes('artsdata ai') && message.includes('500'))
    || (message.includes('endpoint') && message.includes('status=500'))
    || (message.includes('status 500') && message.includes('artsorakel'))
}

function getDetailIdentifySources() {
  // The spore mosaic is a derived presentation, not an identification input.
  const galleryImgs = Array.from(document.querySelectorAll('#detail-gallery img:not(.detail-gallery-mosaic-img)'))
  const hasStoredSources = detailImageRows.length > 0 || detailImageSources.length > 0 || detailAiSources.length > 0
  if (galleryImgs.length || !hasStoredSources) {
    return { galleryImgs, hasStoredSources }
  }

  const pseudoImgs = detailImageRows.map((row, index) => {
    const originalSource = detailImageSources[index] || null
    const aiSource = detailAiSources[index] || null
    return {
      dataset: {
        storagePath: row.storage_path || '',
        aiFallback: originalSource?.fallbackUrl || originalSource?.primaryUrl || '',
        aiSrc: aiSource?.primaryUrl || '',
        fullSrc: originalSource?.primaryUrl || '',
        aiCropX1: row.ai_crop_x1 ?? '',
        aiCropY1: row.ai_crop_y1 ?? '',
        aiCropX2: row.ai_crop_x2 ?? '',
        aiCropY2: row.ai_crop_y2 ?? '',
        aiCropSourceW: row.ai_crop_source_w ?? '',
        aiCropSourceH: row.ai_crop_source_h ?? '',
        aiCropIsCustom: row.ai_crop_is_custom === true ? 'true' : '',
      },
      src: aiSource?.primaryUrl || originalSource?.primaryUrl || '',
      aiCropRect: normalizeAiCropRect({
        x1: row.ai_crop_x1,
        y1: row.ai_crop_y1,
        x2: row.ai_crop_x2,
        y2: row.ai_crop_y2,
      }),
      aiCropSourceW: row.ai_crop_source_w ?? null,
      aiCropSourceH: row.ai_crop_source_h ?? null,
      aiCropIsCustom: row.ai_crop_is_custom === true,
    }
  })

  return {
    galleryImgs: pseudoImgs,
    hasStoredSources,
  }
}

export async function prepareDetailIdentifyInputs(galleryImgs, variant = 'original') {
  const options = typeof variant === 'string'
    ? { variant }
    : (variant || {})
  const chosenVariant = options.variant || 'original'
  const maxEdge = Math.max(1, Number(options.maxEdge || getArtsorakelMaxEdge()) || getArtsorakelMaxEdge())

  return await Promise.all((galleryImgs || []).map(async (img, index) => {
    try {
      const result = await _loadDetailIdentifyBlob(img, chosenVariant)
      if (!isBlob(result.blob)) return null
      const cropMeta = _readDetailAiCropMeta(img, index)
      const gps = _detailIdentifyGps()
      const prepared = await prepareImageBlobForUpload(result.blob, {
        cropRect: cropMeta.cropRect,
        maxEdge,
        forceJpeg: true,
      })
      const finalDebugWidth = prepared.targetWidth ?? prepared.sourceWidth ?? null
      const finalDebugHeight = prepared.targetHeight ?? prepared.sourceHeight ?? null
      return {
        ...result,
        blob: prepared.blob,
        originalBlob: result.blob,
        sourceBlob: result.blob,
        debugPreviewUrl: String(
          img?.dataset?.aiSrc
          || img?.dataset?.fullSrc
          || img?.src
          || '',
        ).trim(),
        cropRect: cropMeta.cropRect,
        cropSourceW: cropMeta.cropSourceW,
        cropSourceH: cropMeta.cropSourceH,
        lat: gps?.lat ?? null,
        lon: gps?.lon ?? null,
        observedOn: _detailIdentifyObservedOn(),
        wasCropped: !!cropMeta.cropRect,
        preparedMeta: prepared,
        preprocessed: true,
        debug: {
          blobType: prepared.outputType || prepared.blob?.type || '',
          blobSize: prepared.outputSize || prepared.blob?.size || 0,
          width: finalDebugWidth,
          height: finalDebugHeight,
          sourceWidth: prepared.sourceWidth ?? null,
          sourceHeight: prepared.sourceHeight ?? null,
        },
      }
    } catch (error) {
      return {
        blob: null,
        error,
        usedFallbackUrl: false,
        sourceMode: 'failed',
        storagePathExtension: _storagePathExtension(img?.dataset?.storagePath || ''),
        requestedVariant: chosenVariant,
        debug: { blobType: '', blobSize: 0, width: null, height: null },
      }
    }
  }))
}

export async function runDetailIdentify(service, galleryImgs, options = {}) {
  const normalizedService = normalizeIdentifyService(service)
  const identifyInputs = Array.isArray(options.identifyInputs)
    && normalizedService !== ID_SERVICE_ARTSORAKEL
    ? options.identifyInputs
    : await prepareDetailIdentifyInputs(galleryImgs, {
        variant: normalizedService === ID_SERVICE_ARTSORAKEL
          ? 'original'
          : (options.variant || 'original'),
        maxEdge: options.maxEdge || getArtsorakelMaxEdge(),
      })
  const blobs = identifyInputs
    .filter(item => isBlob(item?.blob))
  const mediaKeys = (galleryImgs || [])
    .map(img => img?.dataset?.storagePath || '')
    .filter(Boolean)

  const language = options.language || getTaxonomyLanguage()
  const identifyBlobs = options.identifyBlobs || runIdentifyForBlobs
  const identifyMediaKeys = options.identifyMediaKeys || runIdentifyForMediaKeys

  const detailGps = _detailIdentifyGps()
  const detailLat = options.lat ?? detailGps?.lat ?? null
  const detailLon = options.lon ?? detailGps?.lon ?? null

  if (blobs.length) {
    try {
      const identifyOptions = service === ID_SERVICE_ARTSORAKEL
        ? {
            tolerateFailures: true,
            maxEdge: getArtsorakelMaxEdge(),
            screen: 'detail',
            latitude: detailLat,
            longitude: detailLon,
          }
        : {
            tolerateFailures: true,
            screen: 'detail',
            lat: detailLat,
            lon: detailLon,
            observedOn: _detailIdentifyObservedOn(),
          }
      return await identifyBlobs(identifyInputs, service, language, identifyOptions)
    } catch (error) {
      if (service === ID_SERVICE_ARTSORAKEL && mediaKeys.length && _isArtsorakelBlobFallbackError(error)) {
        return identifyMediaKeys(mediaKeys, service, language, {
          variant: options.variant || 'original',
          screen: 'detail',
          latitude: detailLat,
          longitude: detailLon,
        })
      }
      throw error
    }
  }

  if (mediaKeys.length && service === ID_SERVICE_ARTSORAKEL) {
    return identifyMediaKeys(mediaKeys, service, language, {
      variant: options.variant || 'original',
      screen: 'detail',
      latitude: detailLat,
      longitude: detailLon,
    })
  }

  if (service === ID_SERVICE_ARTSORAKEL) {
    throw new Error('Could not load observation images for Artsorakel')
  }
  throw new Error('Could not load observation images for iNaturalist')
}

function _detailImageFingerprint(service = ID_SERVICE_ARTSORAKEL) {
  return buildIdentifyFingerprint({
    service,
    observationId: currentObs?.id || null,
    language: getTaxonomyLanguage(),
    preprocessVersion: 2,
    images: detailImageRows.map((row, index) => ({
      id: row.id || `detail-${index}`,
      mediaKey: row.storage_path || null,
      cropRect: normalizeAiCropRect({
        x1: row.ai_crop_x1,
        y1: row.ai_crop_y1,
        x2: row.ai_crop_x2,
        y2: row.ai_crop_y2,
      }),
      cropSourceW: row.ai_crop_source_w ?? null,
      cropSourceH: row.ai_crop_source_h ?? null,
      sourceType: 'media',
    })),
  })
}

function _detailAiTabState(service) {
  const result = detailAiState.resultsByService[service] || null
  const availability = detailAiState.availability?.[service] || null
  const running = !!detailAiState.runningByService?.[service]
  const canView = _canViewDetailAiResult(service, result)
  const canRun = _canRunDetailAiService(service, result)
  const selectedPrediction = detailAiState.selectedPredictionByService?.[service] || null
  const selectedProbability = detailAiState.selectedProbabilityByService?.[service]
  const topProbability = getIdentifyTopProbability(result)
  const displayProbability = _detailAiHasProbability(topProbability)
    ? Number(topProbability)
    : _detailAiHasProbability(selectedProbability)
      ? Number(selectedProbability)
      : _detailAiHasProbability(selectedPrediction?.probability)
        ? Number(selectedPrediction.probability)
        : null
  return {
    service,
    active: detailAiState.activeService === service,
    isUsedForCurrentId: detailAiState.selectedService === service,
    available: availability?.available ?? false,
    reason: availability?.reason || '',
    status: running ? 'running' : (result?.status || 'idle'),
    errorMessage: result?.errorMessage || '',
    topProbability,
    topPrediction: result?.topPrediction || null,
    selectedPrediction,
    selectedProbability,
    displayProbability,
    showCheckmark: detailAiState.selectedService === service && ['success', 'stale'].includes(result?.status || 'idle'),
    hasStored: _hasStoredAiResult(result),
    hasRunResult: _hasAiRunResult(result),
    canView,
    canRun,
    isDisabled: !canView && !canRun,
  }
}

function _detailAiSelectedRedlistPrediction() {
  const selectedService = normalizeIdentifyService(detailAiState.selectedService || detailAiState.activeService || '')
  if (!selectedService) {
    return detailAiState.selectedPrediction || null
  }
  return (
    detailAiState.selectedPredictionByService?.[selectedService]
    || detailAiState.selectedPrediction
    || null
  )
}

function _syncDetailRedlistSummary() {
  const host = document.getElementById('detail-redlist-summary')
  if (!host) return
  const html = renderIdentifyRedlistSummary(_detailAiSelectedRedlistPrediction())
  host.innerHTML = html
  host.style.display = html ? '' : 'none'
}

function _detailPhotoIdLookup() {
  return detailLocationLookup || null
}

function _resolveDetailPhotoIdServices(availability = {}, options = {}) {
  const lookup = _detailPhotoIdLookup()
  return resolvePhotoIdServices({
    mode: getPhotoIdMode(),
    countryCode: lookup?.country_code || null,
    countryName: lookup?.country_name || null,
    locale: getLocale(),
    inaturalistAvailable: availability?.[ID_SERVICE_INATURALIST]?.available ?? false,
    comparisonRequested: !!options.comparisonRequested,
  })
}

function _detailAiServiceIconHtml(state) {
  return _renderServiceIcon(state)
}

function _buildDetailAiCachedResult(row, currentFingerprint = {}) {
  if (!row) return null
  const service = normalizeIdentifyService(row.service)
  const current = _detailAiFingerprintFromValue(currentFingerprint)
  const rowFingerprint = _detailAiFingerprintText(row.request_fingerprint || row.requestFingerprint || '')
  const topProbability = getIdentifyTopProbability({
    topProbability: row.top_probability ?? null,
    topPrediction: row.results?.[0] || null,
    predictions: row.results || [],
  })
  const result = {
    service,
    status: _detailAiCachedResultStatus(row, current),
    predictions: Array.isArray(row.results) ? row.results : [],
    topPrediction: row.results?.[0] ? {
      ...row.results[0],
      confidenceText: `${Math.round(Number(topProbability ?? 0) * 100)}%`,
    } : null,
    topProbability,
    topScientificName: row.top_scientific_name || row.results?.[0]?.scientificName || null,
    topVernacularName: row.top_vernacular_name || row.results?.[0]?.vernacularName || null,
    topTaxonId: row.top_taxon_id || row.results?.[0]?.taxonId || null,
    errorMessage: row.error_message || '',
    request_fingerprint: rowFingerprint,
    image_fingerprint: _detailAiFingerprintText(row.image_fingerprint || row.imageFingerprint || ''),
    crop_fingerprint: _detailAiFingerprintText(row.crop_fingerprint || row.cropFingerprint || ''),
  }
  return result
}

function _buildDetailAiCachedResults(rows = [], currentFingerprintByService = {}) {
  const byService = {}
  for (const service of [ID_SERVICE_ARTSORAKEL, ID_SERVICE_INATURALIST]) {
    const serviceRows = (Array.isArray(rows) ? rows : [])
      .filter(item => normalizeIdentifyService(item.service) === service)
    const row = _detailAiSelectCachedRowForService(serviceRows, currentFingerprintByService[service])
    const result = _buildDetailAiCachedResult(row, currentFingerprintByService[service])
    if (result) byService[service] = result
  }
  return byService
}

// A provider tab can only be switched to when there is something to show in
// the panel. Shared by pointer activation and arrow-key navigation so both
// agree on which tabs are reachable.
function _detailAiTabIsActivatable(tab) {
  if (!tab || tab.disabled) return false
  const service = normalizeIdentifyService(tab.dataset.identifyServiceTab)
  const serviceState = detailAiState.resultsByService?.[service] || null
  return _hasStoredAiResult(serviceState) || serviceState?.status === 'running'
}

function _renderDetailAiTabs() {
  const photoIdServices = _resolveDetailPhotoIdServices(detailAiState.availability)
  const runBtn = document.querySelector('[data-identify-run-button]')
  if (runBtn) {
    const runDisabled = detailAiState.running || !currentObsIsOwner
    runBtn.disabled = runDisabled
    runBtn.setAttribute('aria-disabled', String(runDisabled))
    runBtn.classList.toggle('is-running', detailAiState.running)
    if (detailAiState.running) {
      runBtn.classList.remove('is-pressed')
    }
    const runLabel = runBtn.querySelector('[data-identify-run-label]')
    if (runLabel) {
      runLabel.textContent = detailAiState.running ? 'Loading...' : _tf('review.aiId', 'AI Photo ID')
    }
    if (!currentObsIsOwner) {
      const runTitle = _detailAiRunDisabledTitle()
      runBtn.title = runTitle
      runBtn.setAttribute('aria-label', runTitle)
    } else {
      runBtn.removeAttribute('title')
      runBtn.setAttribute('aria-label', _tf('review.aiId', 'AI Photo ID'))
    }
  }
  document.querySelectorAll('[data-identify-service-tab]').forEach(tab => {
    const service = normalizeIdentifyService(tab.dataset.identifyServiceTab)
    const state = _detailAiTabState(service)
    tab.classList.toggle('is-active', state.active)
    tab.classList.toggle('is-used', state.isUsedForCurrentId)
    tab.classList.toggle('is-disabled', state.isDisabled)
    tab.classList.toggle('is-running', state.status === 'running')
    tab.classList.toggle('has-results', state.status === 'success' || state.status === 'no_match' || state.status === 'stale')
    tab.classList.toggle('has-error', state.status === 'error')
    tab.disabled = state.isDisabled
    tab.setAttribute('aria-disabled', String(state.isDisabled))
    // Roving tabindex: only the find-detail tablist is a real ARIA tablist.
    if (tab.closest('#detail-ai-service-tabs')) {
      tab.setAttribute('aria-selected', String(state.active))
      tab.tabIndex = state.active ? 0 : -1
    }
    const icon = tab.querySelector('.ai-id-service-tab-icon, .ai-id-dot')
    if (icon) {
      icon.outerHTML = _detailAiServiceIconHtml(state)
    } else {
      const label = tab.querySelector('.ai-id-service-tab-label')
      const iconHtml = _detailAiServiceIconHtml(state)
      if (label) {
        label.insertAdjacentHTML('beforebegin', iconHtml)
      } else {
        tab.insertAdjacentHTML('afterbegin', iconHtml)
      }
    }
    const score = tab.querySelector('.ai-id-service-tab-score')
    if (score) {
      const probability = state.displayProbability
      score.textContent = _detailAiHasProbability(probability)
        ? `${Math.round(Number(probability) * 100)}%`
        : ''
      score.style.display = score.textContent ? '' : 'none'
    }
  })
}

function _renderDetailAiResults() {
  const resultsEl = document.getElementById('detail-ai-results')
  try {
    if (!resultsEl) return
    const activeService = normalizeIdentifyService(detailAiState.activeService)
    const result = detailAiState.resultsByService[activeService] || null
    const showLocalStaleWarning = Boolean(detailAiState.localInputsChanged || detailAiState.stale)
    resultsEl.dataset.identifyService = activeService
    // One panel serves both tabs, so point its label at whichever tab owns it.
    const activeTabId = document.querySelector(`#detail-ai-service-tabs [data-identify-service-tab="${activeService}"]`)?.id
    if (activeTabId) resultsEl.setAttribute('aria-labelledby', activeTabId)
    const staleNote = document.querySelector('[data-identify-stale-note]')
    if (staleNote) staleNote.style.display = showLocalStaleWarning ? '' : 'none'
    if (detailAiState.runningByService?.[activeService]) {
      resultsEl.innerHTML = `<div class="ai-results-empty">${t('common.loading')}</div>`
      resultsEl.style.display = ''
      return
    }
    if (result?.status === 'running') {
      resultsEl.innerHTML = `<div class="ai-results-empty">${t('common.loading')}</div>`
      resultsEl.style.display = ''
      return
    }
    const nonOwnerEmptyMessage = _tf('detail.noStoredAiResults', 'No stored AI results are available for this observation.')
    if (!result || result?.status === 'idle') {
      const isReadOnlyViewer = Boolean(currentObs?.id) && !currentObsIsOwner
      resultsEl.innerHTML = `<div class="ai-results-empty">${isReadOnlyViewer ? nonOwnerEmptyMessage : _tf('review.runAiIdPrompt', 'Run AI Photo ID to get suggestions.')}</div>`
      resultsEl.style.display = ''
      return
    }
    if (!result?.predictions?.length) {
      if (showLocalStaleWarning && result?.status === 'stale') {
        resultsEl.innerHTML = `<div class="ai-results-empty">${t('review.resultsOutdated') || 'Results outdated'}</div>`
        resultsEl.style.display = ''
        return
      }
      if (result?.status === 'unavailable') {
        resultsEl.innerHTML = `<div class="ai-results-empty">${_esc(detailAiState.availability?.[activeService]?.reason || result.errorMessage || (t('settings.inaturalistLoginMissing') || 'Unavailable'))}</div>`
        resultsEl.style.display = ''
        return
      }
      if (result?.status === 'error' || (result?.status === 'stale' && result.errorMessage)) {
        resultsEl.innerHTML = `<div class="ai-results-empty">${_esc(result.errorMessage || (t('common.errorPrefix', { message: t('common.unknown') }) || 'Error'))}</div>`
        resultsEl.style.display = ''
        return
      }
      if (result?.status === 'no_match') {
        resultsEl.innerHTML = `<div class="ai-results-empty">${getIdentifyNoMatchMessage(activeService)}</div>`
        resultsEl.style.display = ''
        return
      }
      const emptyMessage = currentObs?.id && !currentObsIsOwner
        ? nonOwnerEmptyMessage
        : (t('review.noMatch') || 'No match')
      resultsEl.innerHTML = `<div class="ai-results-empty">${emptyMessage}</div>`
      resultsEl.style.display = ''
      return
    }

    resultsEl.innerHTML = renderIdentifyResultRows(activeService, result.predictions)
    resultsEl.style.display = ''
    const selectedPrediction = detailAiState.selectedService === activeService
      ? (detailAiState.selectedPredictionByService?.[activeService] || detailAiState.selectedPrediction || null)
      : null
    resultsEl.querySelectorAll('[data-identify-result]').forEach(el => {
      const row = el.closest?.('.ai-result-row') || el.parentElement?.closest?.('.ai-result-row') || null
      const prediction = JSON.parse(el.dataset.identifyResult)
      const isSelected = Boolean(_detailAiPredictionsEquivalent(prediction, selectedPrediction))
      el.classList.toggle('is-selected', isSelected)
      el.classList.toggle('is-readonly', Boolean(currentObs?.id) && !currentObsIsOwner)
      row?.classList.toggle('is-selected', isSelected)
      if (isSelected) {
        el.setAttribute('aria-current', 'true')
      } else {
        el.removeAttribute('aria-current')
      }
      el.addEventListener('click', () => {
        if (Boolean(currentObs?.id) && !currentObsIsOwner) return
        const clickedPrediction = JSON.parse(el.dataset.identifyResult)
        const [genus, specificEpithet] = providerNameToIdentificationColumns(
          clickedPrediction.scientificName,
        )
        selectedTaxon = {
          genus,
          specificEpithet,
          vernacularName: clickedPrediction.vernacularName || null,
          displayName: clickedPrediction.displayName,
          // Taxonomy-v2 closeout Stage 2 Part B: carry the provider's own
          // identifier and name. Without them `taxonomySelectionForTaxon`
          // saw nothing to preserve, returned null, and the ordinary Save
          // path then sent `p_sporely_taxon_id: null` — clearing whatever
          // identity the observation already had.
          taxonId: clickedPrediction.taxonId || null,
          scientificName: clickedPrediction.scientificName || null,
          providerCandidate: true,
        }
        detailAiState.selectedService = activeService
        detailAiState.selectedPrediction = clickedPrediction
        detailAiState.selectedPredictionByService = {
          ...(detailAiState.selectedPredictionByService || {}),
          [activeService]: clickedPrediction,
        }
        detailAiState.selectedProbabilityByService = {
          ...(detailAiState.selectedProbabilityByService || {}),
          [activeService]: _detailAiPredictionProbability(clickedPrediction),
        }
        document.getElementById('detail-taxon-input').value = clickedPrediction.displayName
        _setDetailHeader({
          commonName: selectedTaxon.vernacularName || '',
          genus: selectedTaxon.genus || '',
          species: selectedTaxon.specificEpithet || '',
          fallbackName: clickedPrediction.displayName || t('detail.unknownSpecies'),
          uncertain: document.getElementById('detail-uncertain')?.checked,
        })
        _renderDetailAiTabs()
        _renderDetailAiResults()
      })
    })
  } finally {
    _syncDetailRedlistSummary()
  }
}

function _applyDetailAiServiceResult(service, result = {}) {
  const normalizedService = normalizeIdentifyService(service)
  detailAiState.resultsByService = {
    ...(detailAiState.resultsByService || {}),
    [normalizedService]: {
      service: normalizedService,
      status: result.status || 'idle',
      predictions: Array.isArray(result.predictions) ? result.predictions : [],
      topPrediction: result.topPrediction || null,
      topProbability: result.topProbability ?? null,
      topScientificName: result.topScientificName || null,
      topVernacularName: result.topVernacularName || null,
      topTaxonId: result.topTaxonId || null,
      errorMessage: result.errorMessage || '',
      available: result.available ?? detailAiState.availability?.[normalizedService]?.available ?? false,
      reason: result.reason || detailAiState.availability?.[normalizedService]?.reason || '',
      request_fingerprint: result.request_fingerprint || '',
    },
  }
  _renderDetailAiTabs()
  _renderDetailAiResults()
}

function _setDetailAiActiveService(service) {
  detailAiState.activeService = normalizeIdentifyService(service)
  _renderDetailAiTabs()
  _renderDetailAiResults()
}

function _markDetailAiStale() {
  detailAiState.stale = true
  detailAiState.localInputsChanged = true
  _renderDetailAiTabs()
  _renderDetailAiResults()
}

function _applyDetailAiCachedRows(rows = []) {
  if (!currentObs?.id) return
  const fingerprints = {
    [ID_SERVICE_ARTSORAKEL]: _detailImageFingerprint(ID_SERVICE_ARTSORAKEL),
    [ID_SERVICE_INATURALIST]: _detailImageFingerprint(ID_SERVICE_INATURALIST),
  }
  detailAiState.currentFingerprintByService = fingerprints
  detailAiState.currentFingerprint = detailAiState.currentFingerprintByService[ID_SERVICE_ARTSORAKEL]?.requestFingerprint || ''
  detailAiState.requestedFingerprintByService = { ...fingerprints }
  detailAiState.requestedFingerprint = detailAiState.currentFingerprint
  detailAiState.cachedRows = rows
  detailAiState.resultsByService = _buildDetailAiCachedResults(rows, detailAiState.currentFingerprintByService)
  const selectionState = _detailAiSelectionStateFromResults(detailAiState.resultsByService, currentObs)
  detailAiState.selectedService = selectionState.selectedService
  detailAiState.selectedPrediction = selectionState.selectedPrediction
  detailAiState.selectedPredictionByService = selectionState.selectedPredictionByService
  detailAiState.selectedProbabilityByService = selectionState.selectedProbabilityByService
  detailAiState.stale = false
  detailAiState.localInputsChanged = false

  const configuredPrimaryService = _resolveDetailPhotoIdServices({}).primary
  const firstStoredService = [ID_SERVICE_ARTSORAKEL, ID_SERVICE_INATURALIST]
    .find(service => _hasStoredAiResult(detailAiState.resultsByService?.[service]))
    || null
  detailAiState.activeService = detailAiState.selectedService
    || firstStoredService
    || detailAiState.activeService
    || configuredPrimaryService

  if (import.meta.env?.DEV || _isDetailAiDebugFlagEnabled('sporely-debug-ai-id')) {
    console.debug('[detail-ai cache load]', {
      observationId: currentObs?.id,
      ownerId: currentObs?.user_id,
      viewerId: state.user?.id,
      currentObsIsOwner,
      rowCount: rows.length,
      rows: rows.map(r => ({
        service: r.service,
        status: r.status,
        top_probability: r.top_probability,
        resultCount: Array.isArray(r.results) ? r.results.length : null,
        request_fingerprint: r.request_fingerprint,
      })),
      resultsByService: Object.fromEntries(
        Object.entries(detailAiState.resultsByService || {}).map(([service, result]) => [
          service,
          {
            status: result?.status,
            topProbability: result?.topProbability,
            predictionCount: result?.predictions?.length || 0,
          },
        ]),
      ),
    })
  }

  _renderDetailAiTabs()
  _renderDetailAiResults()
}

async function _refreshDetailAiAvailability(generation = detailLoadGeneration) {
  try {
    const mediaKeys = detailImageRows.map(row => row.storage_path || '').filter(Boolean)
    const hasDetailImages = detailImageRows.length > 0
    const inaturalistSession = await loadInaturalistSession()
    const availabilityList = await getAvailableIdentifyServices({
      mediaKeys,
      inaturalistSession,
    })
    if (generation !== detailLoadGeneration) return
    const inatLoggedIn = Boolean(inaturalistSession?.connected && (inaturalistSession?.api_token || inaturalistSession?.apiToken))
    const inatReason = inatLoggedIn
      ? (hasDetailImages ? '' : _tf('detail.noPhotoToIdentify', 'No usable photo available for iNaturalist.'))
      : _tf('settings.inaturalistLoginMissing', 'Please log in to iNaturalist first.')
    detailAiState.availability = Object.fromEntries(availabilityList.map(item => [item.service, item]))
    if (!currentObsIsOwner) {
      // Non-owners get no storage keys (20261001195524) and cannot run AI;
      // keep stored Artsorakel results visible whenever the find has images.
      detailAiState.availability[ID_SERVICE_ARTSORAKEL] = {
        ...(detailAiState.availability[ID_SERVICE_ARTSORAKEL] || {}),
        service: ID_SERVICE_ARTSORAKEL,
        available: hasDetailImages,
        disabled: !hasDetailImages,
        reason: hasDetailImages ? '' : _tf('detail.noPhotoToIdentify', 'No images available.'),
      }
    }
    detailAiState.availability[ID_SERVICE_INATURALIST] = {
      ...(detailAiState.availability[ID_SERVICE_INATURALIST] || {}),
      service: ID_SERVICE_INATURALIST,
      available: Boolean(inatLoggedIn && hasDetailImages),
      disabled: !Boolean(inatLoggedIn && hasDetailImages),
      reason: inatReason,
    }
  } catch (error) {
    console.warn('Failed to load detail AI availability:', error)
  }
  if (generation !== detailLoadGeneration) return

  _renderDetailAiTabs()
  _renderDetailAiResults()
}

async function _runDetailAiComparison(serviceOverride = null) {
  if (!currentObsIsOwner) return
  const overrideService = typeof serviceOverride === 'string'
    ? normalizeIdentifyService(serviceOverride)
    : null
  const sources = getDetailIdentifySources()
  const galleryImgs = sources.galleryImgs
  if (!galleryImgs.length && !sources.hasStoredSources) {
    showToast(t('detail.noPhotoToIdentify'))
    return
  }
  if (detailAiState.running) return

  const identifyInputs = await prepareDetailIdentifyInputs(galleryImgs, { variant: 'original', maxEdge: getArtsorakelMaxEdge() })
  const usableBlobs = identifyInputs
    .filter(item => isBlob(item?.blob))
  const mediaKeys = galleryImgs
    .map(img => img?.dataset?.storagePath || '')
    .filter(Boolean)
  const hasInatBlob = usableBlobs.length > 0
  const inaturalistSession = await loadInaturalistSession()
  const availabilityList = await getAvailableIdentifyServices({
    mediaKeys,
    inaturalistSession,
  })
  const inatLoggedIn = Boolean(inaturalistSession?.connected && (inaturalistSession?.api_token || inaturalistSession?.apiToken))
  const inatReason = inatLoggedIn
    ? (hasInatBlob ? '' : (t('detail.noPhotoToIdentify') || 'No usable photo available for iNaturalist.'))
    : (t('settings.inaturalistLoginMissing') || 'Please log in to iNaturalist first.')
  const availability = Object.fromEntries(availabilityList.map(item => [item.service, item]))
  availability[ID_SERVICE_INATURALIST] = {
    ...(availability[ID_SERVICE_INATURALIST] || {}),
    service: ID_SERVICE_INATURALIST,
    available: Boolean(inatLoggedIn && hasInatBlob),
    disabled: !Boolean(inatLoggedIn && hasInatBlob),
    reason: inatReason,
  }
  const resolution = _resolveDetailPhotoIdServices(availability, {
    comparisonRequested: !overrideService,
  })
  const lookup = _detailPhotoIdLookup()
  const requestedServices = overrideService
    ? [overrideService]
    : resolution.run
  const primaryService = overrideService
    ? requestedServices[0]
    : (requestedServices[0] || resolution.primary)
  if (_isDetailAiCacheBypassEnabled()) {
    console.debug('[photo-id] bypassing cached identification')
  }
  debugPhotoId('detail comparison', {
    storedPhotoIdMode: getPhotoIdMode(),
    localStoragePhotoIdMode: globalThis.localStorage?.getItem('sporely-photo-id-mode'),
    legacyDefaultIdService: globalThis.localStorage?.getItem('sporely-default-id-service'),
    inaturalistSessionConnected: Boolean(inaturalistSession?.connected),
    inaturalistHasApiToken: Boolean(inaturalistSession?.api_token || inaturalistSession?.apiToken),
    availability,
    photoIdServices: resolution,
    resolvedServices: resolution,
    requestedServices,
    mode: resolution.mode,
    countryCode: resolution.countryCode,
    countryName: lookup?.country_name || null,
    locale: resolution.locale,
  })
  detailAiState.running = true
  detailAiState.stale = false
  detailAiState.availability = availability
  detailAiState.runningByService = Object.fromEntries(
    [ID_SERVICE_ARTSORAKEL, ID_SERVICE_INATURALIST].map(service => [
      service,
      Boolean(availability[service]?.available && requestedServices.includes(service)),
    ]),
  )
  detailAiState.resultsByService = markRequestedServicesRunning(detailAiState.resultsByService, availability, requestedServices)
  detailAiState.activeService = primaryService
  detailAiState.selectedPrediction = null
  detailAiState.selectedPredictionByService = {}

  if (!requestedServices.length) {
    const noRunReason = availability?.[primaryService]?.reason || _tf('detail.noPhotoToIdentify', 'No photo is available for identification.')
    showToast(noRunReason)
    detailAiState.running = false
    detailAiState.runningByService = {}
    _renderDetailAiTabs()
    _renderDetailAiResults()
    return
  }

  detailAiState.localInputsChanged = false
  _renderDetailAiTabs()
  _renderDetailAiResults()

  try {
    await _persistDetailImageCrops()
    const serviceFingerprints = {
      [ID_SERVICE_ARTSORAKEL]: _detailImageFingerprint(ID_SERVICE_ARTSORAKEL),
      [ID_SERVICE_INATURALIST]: _detailImageFingerprint(ID_SERVICE_INATURALIST),
    }
    detailAiState.currentFingerprintByService = serviceFingerprints
    detailAiState.currentFingerprint = detailAiState.currentFingerprintByService[ID_SERVICE_ARTSORAKEL]?.requestFingerprint || ''
    detailAiState.requestedFingerprintByService = { ...serviceFingerprints }
    detailAiState.requestedFingerprint = detailAiState.currentFingerprint
    const tasks = requestedServices.map(service => {
      const serviceAvailability = availability[service]
      if (!serviceAvailability?.available) {
        detailAiState.runningByService = {
          ...(detailAiState.runningByService || {}),
          [service]: false,
        }
        const unavailableResult = {
          service,
          status: 'unavailable',
          predictions: [],
          errorMessage: serviceAvailability?.reason || '',
          available: false,
          reason: serviceAvailability?.reason || '',
        }
        _applyDetailAiServiceResult(service, unavailableResult)
        return Promise.resolve(unavailableResult)
      }

      return _runDetailServiceComparison(service, galleryImgs, {
        identifyInputs,
      }).then(result => {
        detailAiState.runningByService = {
          ...(detailAiState.runningByService || {}),
          [service]: false,
        }
        _applyDetailAiServiceResult(service, result)
        return result
      }).catch(error => {
        detailAiState.runningByService = {
          ...(detailAiState.runningByService || {}),
          [service]: false,
        }
        const failureResult = {
          service,
          status: 'error',
          predictions: [],
          errorMessage: String(error?.message || error || 'Unknown error'),
        }
        _applyDetailAiServiceResult(service, failureResult)
        return failureResult
      })
    })

    const settled = await Promise.allSettled(tasks)
    const resultsByService = {}
    requestedServices.forEach((service, index) => {
      const item = settled[index]
      if (item.status === 'fulfilled') {
        resultsByService[service] = item.value
      } else {
        resultsByService[service] = {
          service,
          status: 'error',
          predictions: [],
          errorMessage: String(item.reason?.message || item.reason || 'Unknown error'),
        }
      }
    })
    detailAiState.resultsByService = {
      ...(detailAiState.resultsByService || {}),
      ...resultsByService,
    }
    detailAiState.activeService = primaryService
    detailAiState.stale = false
    const selectionState = _detailAiSelectionStateFromResults(detailAiState.resultsByService, currentObs)
    detailAiState.selectedService = selectionState.selectedService
    detailAiState.selectedPrediction = selectionState.selectedPrediction
    detailAiState.selectedPredictionByService = selectionState.selectedPredictionByService
    detailAiState.selectedProbabilityByService = selectionState.selectedProbabilityByService
    _renderDetailAiTabs()
    _renderDetailAiResults()

    if (!_isDetailAiNoSaveEnabled()) {
      const saveTasks = requestedServices.map(service => {
        const result = detailAiState.resultsByService?.[service]
        if (!currentObs?.id || !state.user?.id || !result?.service || result.status === 'idle') {
          return Promise.resolve(null)
        }
        const serviceFingerprint = serviceFingerprints[result.service] || _detailImageFingerprint(result.service)
        return saveIdentificationRun({
          observationId: currentObs.id,
          userId: state.user.id,
          service: result.service,
          requestFingerprint: serviceFingerprint.requestFingerprint,
          imageFingerprint: serviceFingerprint.imageFingerprint,
          cropFingerprint: serviceFingerprint.cropFingerprint,
          language: getTaxonomyLanguage(),
          results: result.predictions || [],
          status: result.status,
          errorMessage: result.errorMessage || null,
          topPrediction: result.topPrediction || null,
        })
      })
      if (selectionState.selectedPrediction) {
        saveTasks.push(_persistDetailAiSelection(selectionState).catch(error => {
          console.warn('Failed to persist detail AI selection:', error)
          // Sync-integrity D2: the save's answer already says what happened
          // (a refusal, the save pause, an unknown outcome); show it.
          showToast(String(error?.message || error || 'Unknown error'))
          return null
        }))
      }
      await Promise.allSettled(saveTasks)
    }
  } catch (error) {
    console.error('Identification detail error:', error)
    showToast(t('common.errorPrefix', { message: String(error?.message || error || 'Unknown error') }))
  } finally {
    detailAiState.running = false
    detailAiState.runningByService = {}
    detailAiState.stale = false
    detailAiState.localInputsChanged = false
    _renderDetailAiTabs()
    _renderDetailAiResults()
  }
}

async function _runDetailServiceComparison(service, galleryImgs, options = {}) {
  const result = await runDetailIdentify(service, galleryImgs, {
    variant: 'original',
    identifyInputs: options.identifyInputs,
    lat: _detailIdentifyGps()?.lat ?? null,
    lon: _detailIdentifyGps()?.lon ?? null,
    observedOn: _detailIdentifyObservedOn(),
  })
  return {
    service,
    status: Array.isArray(result) && result.length ? 'success' : 'no_match',
    predictions: result || [],
    topPrediction: result?.[0] || null,
    topProbability: result?.[0]?.probability ?? null,
  }
}

// `options.reloadFinds` marks a return that actually changed the observation
// set (save, delete), for which Finds must re-fetch authoritatively. A plain
// back/cancel leaves the list untouched, so it re-enters the already-loaded
// pages instead of resetting paging to page 1 — which is what used to clamp
// scroll restoration to the same fixed position past page 1
// (finds-smooth-pagination plan §2, Stage 2 scope note).
async function _goBack(event, options = {}) {
  if (event?.preventDefault) event.preventDefault()
  let findsNeedsReload = options.reloadFinds === true
  if (detailImageCropDirty) {
    const cropError = await _persistDetailImageCrops()
    if (cropError) {
      showToast(t('detail.saveFailed', { message: String(cropError?.message || cropError || 'Unknown error') }))
      return
    }
    // Crops changed the card thumbnails: the list must be re-fetched.
    findsNeedsReload = true
  }
  if (returnScreenOverride) {
    const target = returnScreenOverride
    returnScreenOverride = null
    if (target === 'finds') {
      openFinds('mine', { resetSearch: true })
      return
    }
    navigate(target)
    return
  }
  const prev = goBack()
  if (prev === 'finds') {
    if (findsNeedsReload) loadFinds()
    else restoreFindsAfterDetailReturn()
  }
}

function _resetForm() {
  _clearDetailUnavailableState()
  currentObsIsOwner = false
  document.getElementById('detail-taxon-input').value = ''
  document.getElementById('detail-taxon-dropdown').style.display = 'none'
  document.getElementById('detail-location').value    = ''
  detailLocationSuggestions = []
  detailLocationLookupKey = ''
  detailLocationAutoApplied = ''
  detailLocationLookup = null
  _renderDetailLocationDropdown(false)
  document.getElementById('detail-habitat').value     = ''
  const coordsEl = document.getElementById('detail-coords')
  if (coordsEl) { coordsEl.innerHTML = ''; coordsEl.style.display = 'none' }
  const locationActions = document.getElementById('detail-location-actions')
  if (locationActions) locationActions.style.display = 'none'
  _closeDetailLocationMenu()
  document.getElementById('detail-notes').value       = ''
  document.getElementById('detail-uncertain').checked = false
  _setDetailHeader({ fallbackName: t('detail.unknownSpecies') })
  detailAuthorProfile = null
  detailFriendship = null
  detailFollowState = { user: false, observation: false, taxon: false, genus: false }
  detailPrivacySlotCount = null
  _renderDetailAuthorAndSocial()
  document.getElementById('detail-date').textContent  = '—'
  const timeEl = document.getElementById('detail-time')
  const timeVal = document.getElementById('detail-time-val')
  if (timeEl) timeEl.style.display = 'none'
  if (timeVal) timeVal.textContent = ''
  document.getElementById('detail-gallery').innerHTML = ''
  const aiResults = document.getElementById('detail-ai-results')
  if (aiResults) { aiResults.style.display = 'none'; aiResults.innerHTML = '' }
  const staleNote = document.querySelector('[data-identify-stale-note]')
  if (staleNote) staleNote.style.display = 'none'
  const cancelBtn = document.getElementById('detail-cancel-btn')
  if (cancelBtn) cancelBtn.style.display = ''
  detailAiState.running = false
  detailAiState.activeService = null
  detailAiState.availability = {}
  detailAiState.resultsByService = {}
  detailAiState.cachedRows = []
  detailAiState.selectedService = null
  detailAiState.selectedPrediction = null
  detailAiState.selectedPredictionByService = {}
  detailAiState.selectedProbabilityByService = {}
  detailAiState.currentFingerprint = ''
  detailAiState.requestedFingerprint = ''
  detailAiState.localInputsChanged = false
  detailAiState.stale = false
  detailImageCropDirty = false

  // Reset visibility to default
  const r = document.querySelector(`input[name="detail-vis"][value="${normalizeVisibility(getDefaultVisibility(), 'public')}"]`)
  if (r) {
    r.checked = true
    document.querySelectorAll('input[name="detail-vis"]').forEach(radio => {
      radio.closest('.scope-tab').classList.toggle('active', radio.checked)
    })
  }
  const draftInput = document.getElementById('detail-draft')
  if (draftInput) draftInput.checked = true
  const obscuredInput = document.getElementById('detail-obscured')
  if (obscuredInput) obscuredInput.checked = false
  _renderPrivacySlotNote()

  // Clear comments
  const commentsList = document.getElementById('comments-list')
  if (commentsList) commentsList.innerHTML = ''
  const commentInput = document.getElementById('comment-input')
  if (commentInput) commentInput.value = ''
  _syncDetailCommentComposer()
  _applyOwnershipMode(false)
}

function _startDetailLocationLookup(obs) {
  const lat = Number(obs?.gps_latitude)
  const lon = Number(obs?.gps_longitude)
  const lookupKey = lookupCoordinateKey(lat, lon)
  detailLocationSuggestions = []
  detailLocationLookupKey = lookupKey
  detailLocationAutoApplied = ''
  detailLocationLookup = null
  _renderDetailLocationDropdown(false)
  if (!lookupKey) return

  lookupReverseLocation(lat, lon, {
    onUpdate: updated => _applyDetailLocationLookup(lookupKey, updated),
  })
    .then(result => _applyDetailLocationLookup(lookupKey, result))
    .catch(() => {})
}

function _applyDetailLocationLookup(lookupKey, result) {
  if (lookupKey !== detailLocationLookupKey) return
  detailLocationLookup = result || null
  detailLocationSuggestions = result?.suggestions || []
  const first = detailLocationSuggestions[0] || ''
  const input = document.getElementById('detail-location')
  if (input && first && (!input.value.trim() || input.value.trim() === detailLocationAutoApplied)) {
    input.value = first
    detailLocationAutoApplied = first
  }
  _renderDetailLocationDropdown(document.activeElement === input)
}

function _renderDetailLocationDropdown(show) {
  const dropdown = document.getElementById('detail-location-dropdown')
  const input = document.getElementById('detail-location')
  if (!dropdown || !input) return
  if (!show || !currentObsIsOwner || !detailLocationSuggestions.length) {
    dropdown.style.display = 'none'
    dropdown.innerHTML = ''
    return
  }

  dropdown.innerHTML = detailLocationSuggestions
    .map((name, index) => `<li data-index="${index}">${_esc(name)}</li>`)
    .join('')
  dropdown.style.display = 'block'
  dropdown.querySelectorAll('li').forEach((item, index) => {
    const handleSelect = event => {
      event.preventDefault()
      event.stopPropagation()
      const name = detailLocationSuggestions[index] || ''
      input.value = name
      detailLocationAutoApplied = name
      dropdown.style.display = 'none'
    }
    item.addEventListener('mousedown', handleSelect)
    item.addEventListener('touchstart', handleSelect, { passive: false })
  })
}

// ── Location actions: view on map, edit the point, open in an external map ────

/**
 * Which location action a Find offers: `'edit'` once it has usable
 * coordinates, `'set'` when it has none at all.
 *
 * @param {object|null} obs
 * @returns {'edit' | 'set'}
 */
export function detailLocationActionMode(obs) {
  return normalizeCoordinatePair(obs?.gps_latitude, obs?.gps_longitude) ? 'edit' : 'set'
}

/**
 * The `observations` patch for a hand-placed location, or `null` for a
 * coordinate the app would refuse to render anyway.
 *
 * Accuracy and altitude both described the old position and neither can be
 * recovered for the new one: OpenStreetMap's reverse geocoder carries no
 * elevation, and the app has no other elevation source. Clearing them is
 * honest; carrying them over would attach a precise-looking "± 4 m, 109 m ASL"
 * to a point the user placed by eye somewhere else entirely.
 *
 * @param {unknown} lat
 * @param {unknown} lon
 * @returns {{ gps_latitude: number, gps_longitude: number, gps_accuracy: null, gps_altitude: null } | null}
 */
export function buildDetailLocationPatch(lat, lon) {
  const coords = normalizeCoordinatePair(lat, lon)
  if (!coords) return null
  return {
    gps_latitude: coords.lat,
    gps_longitude: coords.lon,
    gps_accuracy: null,
    gps_altitude: null,
  }
}

/**
 * The aware `set_observation_location` request for a hand-placed point.
 * @param {string|number} observationId
 * @param {{ gps_latitude: number, gps_longitude: number }} patch from buildDetailLocationPatch
 * @param {string} userId owner (used only by the pre-migration fallback filter)
 */
/** The D0 §5.1 `set_point` for a hand-placed point. */
export function buildDetailSetPointOperation(patch) {
  return {
    op: 'set_point',
    latitude: patch.gps_latitude,
    longitude: patch.gps_longitude,
    altitude: null,
    accuracy: null,
    source: LOCATION_SOURCE.MANUAL,
    status: LOCATION_STATUS.ACQUIRED,
  }
}

function _detailLocationCoords(obs = currentObs) {
  return normalizeCoordinatePair(obs?.gps_latitude, obs?.gps_longitude)
}

function _closeDetailLocationMenu() {
  const menu = document.getElementById('detail-location-open-menu')
  const btn = document.getElementById('detail-location-open-btn')
  if (menu) menu.style.display = 'none'
  if (btn) btn.setAttribute('aria-expanded', 'false')
}

function _syncDetailLocationActions(isOwner = currentObsIsOwner) {
  const row = document.getElementById('detail-location-actions')
  if (!row) return

  const coords = _detailLocationCoords()
  const mode = detailLocationActionMode(currentObs)
  // Only the owner can move a Find; everyone else gets the read-only actions,
  // and a Find with neither coordinates nor an owner viewing it has none.
  const showEdit = isOwner && !!currentObs
  const showCoordActions = !!coords
  const visible = showEdit || showCoordActions

  row.style.display = visible ? 'flex' : 'none'
  _closeDetailLocationMenu()
  if (!visible) return

  const mapBtn = document.getElementById('detail-map-btn')
  if (mapBtn) {
    mapBtn.style.display = showCoordActions ? '' : 'none'
    mapBtn.textContent = t('detail.showOnMap')
  }

  const editBtn = document.getElementById('detail-edit-location-btn')
  if (editBtn) {
    editBtn.style.display = showEdit ? '' : 'none'
    editBtn.textContent = mode === 'edit' ? t('detail.editLocation') : t('detail.setLocation')
  }

  const openWrap = document.getElementById('detail-location-open-wrap')
  if (openWrap) openWrap.style.display = showCoordActions ? '' : 'none'
  const openLabel = document.getElementById('detail-location-open-label')
  if (openLabel) openLabel.textContent = t('detail.openIn')
}

function _openFindOnMap() {
  const coords = _detailLocationCoords()
  if (!currentObs || !coords) return
  _closeDetailLocationMenu()
  void focusObservationOnMapScreen({
    id: currentObs.id,
    lat: coords.lat,
    lon: coords.lon,
    ownerId: currentObs.user_id || null,
  })
}

function _openDetailLocationPicker() {
  if (!currentObs || !currentObsIsOwner) {
    if (currentObs) showToast(t('detail.onlyOwnerEdit'))
    return
  }
  if (!requireCloudMutation({ showToast }).allowed) return

  _closeDetailLocationMenu()
  const coords = _detailLocationCoords()
  const observationId = currentObs.id
  void openMapLocationPickerScreen({
    lat: coords?.lat,
    lon: coords?.lon,
    // Runs only when the user confirms in the picker; panning away and
    // cancelling never reaches this.
    onSave: picked => { void _persistDetailLocation(observationId, picked) },
  })
}

async function _persistDetailLocation(observationId, picked) {
  // The detail screen is still mounted behind the map, but guard anyway: the
  // picker is asynchronous and the user could have opened another Find.
  if (!currentObs || String(currentObs.id) !== String(observationId)) return
  if (!currentObsIsOwner) return

  const patch = buildDetailLocationPatch(picked?.lat, picked?.lon)
  if (!patch) {
    showToast(t('detail.locationSaveFailed', { message: t('detail.locationInvalid') }))
    return
  }

  // A hand-placed point is manual/acquired: one `set_point` in a
  // save_observation call writes the coordinates with their provenance, and
  // the server clears the old place's country and region (sync-integrity D2).
  const target = _detailSaveTarget()
  const outcome = await _sendDetailSave(target, { location: buildDetailSetPointOperation(patch) })
  if (!_detailStillShowing(target)) return
  if ((outcome.kind === 'conflict' || outcome.kind === 'abandoned') && outcome.row) {
    // The picker has closed: the point was not saved, and the page now shows
    // the newer row (its coordinates included). Placing it again is the
    // user's choice.
    _applyDetailConflict(outcome.row, { message: t('detail.locationConflict') })
    return
  }
  if (outcome.kind !== 'saved') {
    const message = _detailSaveProblemMessage(outcome)
    showToast(outcome.kind === 'error' && !outcome.hint
      ? t('detail.locationSaveFailed', { message: outcome.message })
      : message)
    return
  }

  _adoptDetailSavedRow(outcome)
  _renderDetailCoords()
  // The place name suggestions belonged to the old point. Re-running the
  // lookup replaces an auto-applied name and leaves a hand-typed one alone.
  _startDetailLocationLookup(currentObs)
  setLastSyncAt()
  showToast(t('detail.locationSaved'))
}

function _openDetailLocationInService(service) {
  const coords = _detailLocationCoords()
  if (!coords) return
  const url = buildExternalMapUrl(service, {
    lat: coords.lat,
    lon: coords.lon,
    isOwner: currentObsIsOwner,
    locationPrecision: currentObs?.location_precision,
  })
  if (!url) return
  _closeDetailLocationMenu()
  window.open(url, '_blank', 'noopener')
}

function _initDetailLocationActions() {
  document.getElementById('detail-map-btn')?.addEventListener('click', _openFindOnMap)
  document.getElementById('detail-edit-location-btn')?.addEventListener('click', _openDetailLocationPicker)

  const openBtn = document.getElementById('detail-location-open-btn')
  const openWrap = document.getElementById('detail-location-open-wrap')
  const menu = document.getElementById('detail-location-open-menu')
  if (openBtn && menu) {
    openBtn.addEventListener('click', event => {
      event.stopPropagation()
      const isOpening = menu.style.display === 'none'
      menu.style.display = isOpening ? 'block' : 'none'
      openBtn.setAttribute('aria-expanded', String(isOpening))
      if (!isOpening) return
      const closeMenu = ev => {
        if (openWrap?.contains(ev.target)) return
        _closeDetailLocationMenu()
        document.removeEventListener('click', closeMenu)
      }
      setTimeout(() => document.addEventListener('click', closeMenu), 0)
    })
  }
  MAP_LINK_SERVICES.forEach(service => {
    menu?.querySelector(`[data-map-service="${service}"]`)
      ?.addEventListener('click', event => {
        event.stopPropagation()
        _openDetailLocationInService(service)
      })
  })
}

function _currentDetailUsesPrivacySlot() {
  const visibility = document.querySelector('input[name="detail-vis"]:checked')?.value || 'public'
  const precision = detailLocationPrecisionForSave(currentObs?.location_precision, document.getElementById('detail-obscured')?.checked)
  const isDraft = document.getElementById('detail-draft')?.checked !== false
  return observationUsesPrivacySlot({
    is_draft: isDraft,
    visibility,
    location_precision: precision,
  })
}

function _renderPrivacySlotNote() {
  const note = document.getElementById('detail-privacy-slot-note')
  if (!note) return

  const draftPill = document.getElementById('detail-draft-pill')
  const isDraft = document.getElementById('detail-draft')?.checked !== false
  if (draftPill) draftPill.textContent = isDraft ? t('detail.draft') : (t('detail.published') || t('detail.ready'))

  const isPro = state.cloudPlan?.qualityProfile === 'high' || state.cloudPlan?.cloudPlan === 'pro'
  const currentText = _currentDetailUsesPrivacySlot()
    ? t('privacySlots.currentUses')
    : t('privacySlots.currentFree')

  if (isPro) {
    note.textContent = `${t('privacySlots.pro')} ${currentText}`
    return
  }

  const usageText = Number.isFinite(detailPrivacySlotCount)
    ? t('privacySlots.used', { used: detailPrivacySlotCount, limit: 20 })
    : t('privacySlots.usedUnknown')
  note.textContent = `${usageText} ${currentText}`
}

async function _loadPrivacySlotCount() {
  if (!state.user?.id) return
  const { data, error } = await supabase.rpc('non_public_observation_count', {
    profile_id: state.user.id,
  })
  if (error) {
    detailPrivacySlotCount = null
    _renderPrivacySlotNote()
    return
  }
  const count = Number(data)
  detailPrivacySlotCount = Number.isFinite(count) ? count : null
  _renderPrivacySlotNote()
}

function _profileLabel(profile, fallback = t('common.unknown')) {
  if (profile?.username) return `@${profile.username}`
  if (profile?.display_name) return profile.display_name
  return fallback
}

function _profileInitial(profile, fallback = '?') {
  const source = profile?.username || profile?.display_name || fallback
  return String(source).replace(/^@/, '').trim().charAt(0).toUpperCase() || '?'
}

function _detailAuthorFallbackLabel(userId = '') {
  const shortId = String(userId || '').trim().replace(/-/g, '').slice(0, 8)
  return shortId ? `User ${shortId}` : 'User'
}

async function _loadDetailAuthorAndSocial(options = {}) {
  const observation = currentObs
  const generation = detailLoadGeneration
  const preserveAuthorProfile = options.preserveAuthorProfile === true
  const preserveFriendship = options.preserveFriendship === true
  const preserveFollowState = options.preserveFollowState === true
  const previousAuthorProfile = detailAuthorProfile
  const previousFriendship = detailFriendship
  const previousFollowState = { ...detailFollowState }

  if (!preserveAuthorProfile) detailAuthorProfile = null
  if (!preserveFriendship) detailFriendship = null
  if (!preserveFollowState) detailFollowState = { user: false, observation: false, taxon: false, genus: false }

  if (!currentObs?.user_id) {
    _renderDetailAuthorAndSocial()
    _syncDetailCommentComposer()
    return
  }

  const isOwner = currentObs.user_id === state.user?.id
  const canQuerySocial = Boolean(state.user?.id)
  const profilePromise = supabase
    .from('public_profiles')
    .select('id, username, display_name, avatar_url')
    .eq('id', currentObs.user_id)
    .maybeSingle()

  const friendshipPromise = isOwner || !canQuerySocial ? Promise.resolve({ data: [] }) : supabase
    .from('friendships')
    .select('id, requester_id, addressee_id, status')
    .or(`and(requester_id.eq.${state.user.id},addressee_id.eq.${currentObs.user_id}),and(requester_id.eq.${currentObs.user_id},addressee_id.eq.${state.user.id})`)
    .limit(1)

  const taxonFollow = _taxonFollowTarget(currentObs)
  const genusTarget = _hasRealTaxonValue(currentObs.genus) ? String(currentObs.genus || '').trim() : ''
  const followTargets = [currentObs.user_id, currentObs.id, taxonFollow?.targetId, genusTarget].filter(Boolean)
  const followsPromise = isOwner || !canQuerySocial ? Promise.resolve({ data: [] }) : supabase
    .from('follows')
    .select('target_type, target_id')
    .eq('user_id', state.user.id)
    .in('target_type', ['user', 'observation', 'species', 'genus'])
    .in('target_id', followTargets)

  const [profileRes, friendshipRes, followsRes] = await Promise.all([profilePromise, friendshipPromise, followsPromise])
  if (generation !== detailLoadGeneration || currentObs !== observation) return

  if (!profileRes.error) {
    detailAuthorProfile = profileRes.data || null
  } else if (preserveAuthorProfile && previousAuthorProfile) {
    detailAuthorProfile = previousAuthorProfile
  }

  if (!friendshipRes.error) {
    detailFriendship = friendshipRes.data?.[0] || null
  } else if (preserveFriendship) {
    detailFriendship = previousFriendship
  }

  if (!followsRes.error) {
    const nextFollowState = { user: false, observation: false, taxon: false, genus: false }
    for (const row of followsRes.data || []) {
      if (row.target_type === 'user' && String(row.target_id) === String(currentObs.user_id)) nextFollowState.user = true
      if (row.target_type === 'observation' && String(row.target_id) === String(currentObs.id)) nextFollowState.observation = true
      if (taxonFollow && row.target_type === taxonFollow.targetType && String(row.target_id).toLowerCase() === String(taxonFollow.targetId).toLowerCase()) nextFollowState.taxon = true
      if (genusTarget && row.target_type === 'genus' && String(row.target_id).toLowerCase() === genusTarget.toLowerCase()) nextFollowState.genus = true
    }
    detailFollowState = nextFollowState
  } else if (preserveFollowState) {
    detailFollowState = previousFollowState
  }

  _renderDetailAuthorAndSocial()
  _syncDetailCommentComposer()
}

function _renderDetailAuthorAndSocial() {
  const authorBtn = document.getElementById('detail-author')
  const authorName = document.getElementById('detail-author-name')
  const authorAvatar = document.getElementById('detail-author-avatar')
  const isOwner = currentObs?.user_id === state.user?.id
  const taxonFollow = _taxonFollowTarget(currentObs)
  const genusAvailable = _hasRealTaxonValue(currentObs?.genus)
  const speciesAvailable = taxonFollow && taxonFollow.targetType === 'species'
  const topRow = document.getElementById('detail-top-row')

  if (authorBtn && currentObs?.user_id) {
    const authorFallback = _detailAuthorFallbackLabel(currentObs.user_id)
    const handle = isOwner ? t('common.you') : _profileLabel(detailAuthorProfile, authorFallback)
    const fullName = isOwner ? '' : (detailAuthorProfile?.display_name || '')
    const showName = fullName && fullName !== detailAuthorProfile?.username
    authorBtn.style.display = 'flex'
    if (authorName) {
      authorName.innerHTML = `<span class="author-handle">${_esc(handle)}</span>${showName ? `<span class="author-role">${_esc(fullName)}</span>` : ''}`
    }
    if (authorAvatar) {
      const avatarUrl = detailAuthorProfile?.avatar_url || ''
      authorAvatar.innerHTML = avatarUrl
        ? `<img src="${_esc(avatarUrl)}" alt="" loading="lazy" decoding="async">`
        : _esc(_profileInitial(detailAuthorProfile, handle))
    }
    if (topRow && authorBtn.parentNode !== topRow) {
      topRow.insertBefore(authorBtn, topRow.firstChild)
    }
  } else if (authorBtn) {
    authorBtn.style.display = 'none'
  }

  let actionBar = document.getElementById('detail-action-bar');
  if (actionBar) {
    const hideActionBar = isOwner || !currentObs?.user_id
    actionBar.classList.toggle('is-hidden', hideActionBar)
    if (hideActionBar) {
      actionBar.style.display = 'none';
    } else {
      actionBar.style.display = 'flex';
      
      const status = detailFriendship?.status || ''
      const accepted = status === 'accepted'
      const pending = status === 'pending'
      
      let friendText = accepted ? 'Friends' : (pending ? 'Pending' : 'Add Friend');
      let followText = '';
      let followAction = '';
      let isFollowActive = false;

      const genusFollowActive = detailFollowState.genus || (detailFollowState.taxon && taxonFollow && taxonFollow.targetType === 'genus')
      if (detailFollowState.user) {
         followText = 'Following User';
         followAction = 'user';
         isFollowActive = true;
      } else if (detailFollowState.observation) {
         followText = 'Following Observation';
         followAction = 'observation';
         isFollowActive = true;
      } else if (detailFollowState.taxon && speciesAvailable) {
         followText = 'Following Species';
         followAction = 'taxon';
         isFollowActive = true;
      } else if (genusFollowActive && genusAvailable) {
         followText = 'Following Genus';
         followAction = 'genus';
         isFollowActive = true;
      }
      
      let followHtml
      if (isFollowActive) {
        followHtml = `
          <button id="new-follow-btn" class="action-btn active" data-action="${followAction}">
            <svg class="follow-btn-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            <span>${followText}</span>
          </button>
        `;
      } else {
        followHtml = `
          <div class="follow-dropdown-wrap" id="follow-dropdown-wrap">
            <button id="new-follow-btn" class="action-btn follow-inactive">
              <svg class="follow-btn-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"></polygon></svg>
              <span>Follow</span>
              <svg class="follow-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </button>
            <div class="follow-menu" id="follow-menu" style="display: none;">
              <button class="follow-menu-item" data-action="user">
                <span class="follow-menu-title">Follow User</span>
                <span class="follow-menu-sub">${_esc(_profileLabel(detailAuthorProfile, _detailAuthorFallbackLabel(currentObs.user_id)))}</span>
              </button>
              <div class="follow-menu-div"></div>
              <button class="follow-menu-item" data-action="observation">
                <span class="follow-menu-title">Follow Observation</span>
                <span class="follow-menu-sub">#${_esc(String(currentObs.id || '').trim())}</span>
              </button>
              ${speciesAvailable || genusAvailable ? '<div class="follow-menu-div"></div>' : ''}
              ${speciesAvailable ? `
              <button class="follow-menu-item" data-action="taxon">
                <span class="follow-menu-title">Follow Species</span>
                <span class="follow-menu-sub">${_esc(taxonFollow.targetId)}</span>
              </button>
              ${genusAvailable ? '<div class="follow-menu-div"></div>' : ''}
              ` : ''}
              ${genusAvailable ? `
              <button class="follow-menu-item" data-action="genus">
                <span class="follow-menu-title">Follow Genus</span>
                <span class="follow-menu-sub">${_esc(currentObs.genus)}</span>
              </button>
              ` : ''}
            </div>
          </div>
        `;
      }

      actionBar.innerHTML = `
        <button id="new-friend-btn" class="action-btn" ${accepted || pending ? 'disabled' : ''}>
          <svg class="friend-btn-icon ${accepted ? 'is-friend' : ''}" width="20" height="20" viewBox="0 0 24 24" fill="${accepted ? 'var(--red)' : 'none'}" stroke="${accepted ? 'var(--red)' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
          <span>${friendText}</span>
        </button>
        ${followHtml}
      `;
      
      document.getElementById('new-friend-btn').addEventListener('click', _sendFriendRequestFromDetail);
      
      const followBtn = document.getElementById('new-follow-btn');
      
      if (isFollowActive) {
        followBtn.addEventListener('click', () => {
          _toggleFollowSpecific(followBtn.dataset.action);
        });
      } else {
        const followWrap = document.getElementById('follow-dropdown-wrap');
        const followMenu = document.getElementById('follow-menu');
        
        followBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const isOpening = followMenu.style.display === 'none';
          followMenu.style.display = isOpening ? 'block' : 'none';
          followBtn.classList.toggle('menu-open', isOpening);
          
          if (isOpening) {
            const closeMenu = (ev) => {
              if (!followWrap.contains(ev.target)) {
                followMenu.style.display = 'none';
                followBtn.classList.remove('menu-open');
                document.removeEventListener('click', closeMenu);
              }
            };
            setTimeout(() => document.addEventListener('click', closeMenu), 0);
          }
        });
        
        followMenu.querySelectorAll('.follow-menu-item').forEach(item => {
          item.addEventListener('click', (e) => {
            e.stopPropagation();
            followMenu.style.display = 'none';
            followBtn.classList.remove('menu-open');
            const action = item.dataset.action;
            _toggleFollowSpecific(action);
          });
        });
      }
    }
  }
}

function _taxonFollowTarget(obs) {
  const genus = String(obs?.genus || '').trim()
  const species = String(obs?.species || '').trim()
  if (_hasRealTaxonValue(genus) && _hasRealTaxonValue(species)) return { targetType: 'species', targetId: `${genus} ${species}` }
  if (_hasRealTaxonValue(genus)) return { targetType: 'genus', targetId: genus }
  return null
}

async function _openAuthorFinds() {
  if (!currentObs?.user_id || currentObs.user_id === state.user?.id) return
  const userId = currentObs.user_id
  const [profileRes, statsRes, relationshipMap] = await Promise.all([
    detailAuthorProfile
      ? Promise.resolve({ data: detailAuthorProfile })
      : supabase
        .from('public_profiles')
        .select('id, username, display_name, avatar_url, bio')
        .eq('id', userId)
        .maybeSingle(),
    supabase.rpc('get_person_stats', { p_user_id: userId }),
    loadPeopleSocialState([userId]),
  ])

  const profile = profileRes?.data || detailAuthorProfile || null
  const statsRow = Array.isArray(statsRes?.data) ? (statsRes.data[0] || null) : (statsRes?.data || null)
  await openFinds('user', {
    userId,
    username: profile?.username || null,
    displayName: profile?.display_name || null,
    avatarUrl: profile?.avatar_url || '',
    bio: profile?.bio || null,
    finds: statsRow?.public_find_count !== undefined ? Number(statsRow.public_find_count) : currentObs?.finds,
    species: statsRow?.public_species_count !== undefined ? Number(statsRow.public_species_count) : currentObs?.species,
    spores: statsRow?.public_spore_count !== undefined ? Number(statsRow.public_spore_count) : currentObs?.spores,
    relationship: relationshipMap?.[userId] || {
      friendStatus: detailFriendship?.status || null,
      following: detailFollowState.user === true,
    },
    summaryLoaded: true,
    summaryComplete: true,
    resetSearch: true,
    resetFilters: true,
  })
}

function _isUnknownTaxonValue(value) {
  const normalized = String(value || '').trim().replace(/\s+/g, ' ').toLowerCase()
  if (!normalized) return true

  const unknownLabels = new Set([
    '?',
    'unknown',
    'unknown species',
    'unknown genus',
    'unknown taxon',
    'unknown organism',
    'sp',
    'sp.',
    'spp',
    'spp.',
  ])
  const translatedUnknown = String(t('detail.unknownSpecies') || '').trim().replace(/\s+/g, ' ').toLowerCase()
  if (translatedUnknown) unknownLabels.add(translatedUnknown)

  return normalized.startsWith('?')
    || normalized.startsWith('unknown ')
    || unknownLabels.has(normalized)
}

function _hasRealTaxonValue(value) {
  return ! _isUnknownTaxonValue(value)
}

function _isDuplicateSocialWriteError(error) {
  const code = String(error?.code || '')
  const status = Number(error?.status || error?.statusCode || 0)
  const message = String(error?.message || error?.details || error?.hint || '').toLowerCase()
  return code === '23505'
    || status === 409
    || message.includes('duplicate')
    || message.includes('conflict')
}

async function _sendFriendRequestFromDetail() {
  if (!currentObs?.user_id || !state.user?.id || currentObs.user_id === state.user.id) return
  const btn = document.getElementById('new-friend-btn') || document.getElementById('detail-friend-btn')
  if (btn) btn.disabled = true
  try {
    const { data, error } = await supabase
      .from('friendships')
      .insert({ requester_id: state.user.id, addressee_id: currentObs.user_id, status: 'pending' })
      .select('id, requester_id, addressee_id, status')
      .single()

    if (error && !_isDuplicateSocialWriteError(error)) {
      console.warn('Friend request failed:', error)
      showToast(t('social.friendFailed'))
      return
    }

    if (error) {
      console.warn('Friend request already exists; treating as success:', error)
    }

    showToast(t('social.friendRequestSent') || 'Friend request sent')
    detailFriendship = data || detailFriendship || { status: 'pending' }
    await _loadDetailAuthorAndSocial({ preserveAuthorProfile: true, preserveFriendship: true, preserveFollowState: true })
  } catch (error) {
    console.warn('Friend request failed:', error)
    showToast(t('social.friendFailed'))
  } finally {
    if (btn) btn.disabled = false
    _syncDetailCommentComposer()
  }
}

async function _toggleFollowSpecific(kind) {
  if (!currentObs || !state.user?.id || currentObs.user_id === state.user.id) return
  let targetType
  let targetId
  let key

  if (kind === 'genus') {
    if (!_hasRealTaxonValue(currentObs.genus)) return
    targetType = 'genus'
    targetId = String(currentObs.genus || '').trim()
    key = 'genus'
  } else if (kind === 'taxon') {
    const tf = _taxonFollowTarget(currentObs)
    if (!tf) return
    targetType = tf.targetType
    targetId = tf.targetId
    key = 'taxon'
  } else if (kind === 'user') {
    targetType = 'user'
    targetId = currentObs.user_id
    key = 'user'
  } else if (kind === 'observation') {
    targetType = 'observation'
    targetId = currentObs.id
    key = 'observation'
  } else {
    return
  }

  if (!targetId) return;

  const currentlyFollowing = !!detailFollowState[key];
  const btn = document.getElementById('new-follow-btn');
  if (btn) btn.disabled = true

  try {
    if (currentlyFollowing) {
      const { error } = await supabase
        .from('follows')
        .delete()
        .eq('user_id', state.user.id)
        .eq('target_type', targetType)
        .eq('target_id', targetId)
      if (error) throw error
    } else {
      const { error } = await supabase
        .from('follows')
        .upsert({
          user_id: state.user.id,
          target_type: targetType,
          target_id: targetId,
        }, {
          onConflict: 'user_id,target_type,target_id',
        })
      if (error && !_isDuplicateSocialWriteError(error)) throw error
      if (error) {
        console.warn('Follow already existed; treating as success:', error)
      }
    }

    await _loadDetailAuthorAndSocial({
      preserveAuthorProfile: true,
      preserveFriendship: true,
      preserveFollowState: true,
    })
  } catch (error) {
    console.warn('Follow toggle failed:', {
      kind,
      targetType,
      targetId,
      error: {
        code: error?.code || null,
        message: error?.message || '',
        details: error?.details || '',
        hint: error?.hint || '',
      },
    })
    showToast(t('social.followFailed'))
  } finally {
    if (btn) btn.disabled = false
  }
}

function _applyOwnershipMode(isOwner) {
  const readonlyNote = document.getElementById('detail-readonly-note')
  const saveBtn = document.getElementById('detail-save-btn')
  const deleteBtn = document.getElementById('detail-delete-btn')
  const aiRunBtn = document.querySelector('[data-identify-run-button]')
  const aiTabs = Array.from(document.querySelectorAll('[data-identify-service-tab]'))
  const taxonInput = document.getElementById('detail-taxon-input')
  const locationInput = document.getElementById('detail-location')
  const habitatInput = document.getElementById('detail-habitat')
  const notesInput = document.getElementById('detail-notes')
  const uncertainInput = document.getElementById('detail-uncertain')

  if (readonlyNote) {
    readonlyNote.style.display = 'none'
  }
  if (saveBtn) saveBtn.style.display = isOwner ? '' : 'none'
  if (deleteBtn) deleteBtn.style.display = isOwner ? '' : 'none'
  if (aiRunBtn) {
    aiRunBtn.disabled = !isOwner
    aiRunBtn.setAttribute('aria-disabled', String(!isOwner))
    if (!isOwner) {
      const runTitle = _detailAiRunDisabledTitle()
      aiRunBtn.title = runTitle
      aiRunBtn.setAttribute('aria-label', runTitle)
    } else {
      aiRunBtn.removeAttribute('title')
      aiRunBtn.setAttribute('aria-label', _tf('review.aiId', 'AI Photo ID'))
    }
  }
  aiTabs.forEach(tab => {
    tab.disabled = false
    tab.setAttribute('aria-disabled', 'false')
  })
  if (taxonInput) taxonInput.disabled = !isOwner
  if (locationInput) locationInput.readOnly = !isOwner
  if (habitatInput) habitatInput.readOnly = !isOwner
  if (notesInput) notesInput.readOnly = !isOwner
  if (uncertainInput) uncertainInput.disabled = !isOwner
  const draftInput = document.getElementById('detail-draft')
  if (draftInput) draftInput.disabled = !isOwner

  const currentLocationBtn = document.getElementById('detail-current-location-btn')
  if (currentLocationBtn) currentLocationBtn.style.display = 'none'
  _syncDetailLocationActions(isOwner)

  document.querySelectorAll('input[name="detail-vis"]').forEach(radio => {
    radio.disabled = !isOwner
    const sharingField = radio.closest('.detail-field')
    if (sharingField) sharingField.style.display = isOwner ? '' : 'none'
  })
  const obscuredInput = document.getElementById('detail-obscured')
  if (obscuredInput) obscuredInput.disabled = !isOwner
  _renderPrivacySlotNote()

  let modContainer = document.getElementById('detail-mod-container')
  if (!isOwner) {
    if (!modContainer) {
      modContainer = document.createElement('div')
      modContainer.id = 'detail-mod-container'
      modContainer.style.marginTop = '24px'
      modContainer.style.paddingTop = '16px'
      modContainer.style.borderTop = '1px solid var(--border-dim)'
      modContainer.style.display = 'flex'
      modContainer.style.gap = '10px'
      
      const blockBtn = document.createElement('button')
      blockBtn.id = 'detail-block-btn'
      blockBtn.className = 'btn-secondary btn-sm'
      blockBtn.style.flex = '1'
      blockBtn.style.color = 'var(--red)'
      blockBtn.textContent = t('detail.blockUser') || 'Block user'
      blockBtn.addEventListener('click', _blockObservationAuthor)
      
      const reportBtn = document.createElement('button')
      reportBtn.id = 'detail-report-btn'
      reportBtn.className = 'btn-secondary btn-sm'
      reportBtn.style.flex = '1'
      reportBtn.style.color = 'var(--amber)'
      reportBtn.textContent = t('detail.reportPost') || 'Report post'
      reportBtn.addEventListener('click', _reportObservation)
      
      modContainer.appendChild(reportBtn)
      modContainer.appendChild(blockBtn)
      
      const body = document.querySelector('#screen-find-detail .review-body')
      if (body) body.appendChild(modContainer)
    }
    modContainer.style.display = 'flex'
  } else {
    if (modContainer) modContainer.style.display = 'none'
  }
}

async function _searchTaxon(q, dropdown) {
  if (q.length < 2) { dropdown.style.display = 'none'; return }

  // Stage B2b: check capability at the UI layer so offline users see an
  // inline hint instead of a hidden dropdown that could look like "no
  // matches" for the query they just typed. The currently-selected taxon
  // (in `selectedTaxon` / the detail header) is not touched.
  const cap = canPerformCloudMutation()
  if (!cap.allowed) {
    dropdown.innerHTML = `<li class="taxon-dropdown-offline" aria-disabled="true" style="opacity:0.7;pointer-events:none;font-style:italic">${cap.message}</li>`
    dropdown.style.display = 'block'
    return
  }

  const results = await searchTaxa(q, getTaxonomyLanguage())
  if (!results.length) { dropdown.style.display = 'none'; return }

  dropdown.innerHTML = results.map(r =>
    `<li data-taxon='${JSON.stringify(r).replace(/'/g, '&#39;')}'>
      ${r.displayName}
      <span class="taxon-family">${r.family || ''}</span>
    </li>`
  ).join('')
  dropdown.style.display = 'block'

  dropdown.querySelectorAll('li').forEach(li => {
    li.addEventListener('mousedown', () => {
      selectedTaxon = JSON.parse(li.dataset.taxon)
      document.getElementById('detail-taxon-input').value = selectedTaxon.displayName
      _setDetailHeader({
        commonName: selectedTaxon.vernacularName || '',
        genus: selectedTaxon.genus || '',
        species: selectedTaxon.specificEpithet || '',
        fallbackName: selectedTaxon.displayName || t('detail.unknownSpecies'),
        uncertain: document.getElementById('detail-uncertain')?.checked,
      })
      dropdown.style.display = 'none'
    })
  })
}

function _setDetailHeader({ commonName = '', genus = '', species = '', fallbackName = t('detail.unknownSpecies'), uncertain = false }) {
  const commonEl = document.getElementById('detail-title-common')
  const latinEl = document.getElementById('detail-title-latin')
  if (!commonEl || !latinEl) return

  const latinName = [genus, species].filter(Boolean).join(' ').trim()
  const primaryName = String(commonName || '').trim() || String(fallbackName || '').trim() || t('detail.unknownSpecies')
  const markedPrimary = uncertain ? `? ${primaryName.replace(/^\?\s*/, '')}` : primaryName.replace(/^\?\s*/, '')
  const markedLatin = uncertain ? `? ${latinName.replace(/^\?\s*/, '')}` : latinName.replace(/^\?\s*/, '')

  commonEl.innerHTML = _esc(markedPrimary)
  const draftBadgeEl = document.getElementById('detail-draft-badge')
  if (draftBadgeEl) {
    draftBadgeEl.style.display = 'none'
  }
  if (latinName && latinName.toLowerCase() !== primaryName.toLowerCase()) {
    latinEl.textContent = markedLatin
    latinEl.style.display = 'block'
  } else {
    latinEl.textContent = ''
    latinEl.style.display = 'none'
  }
}

let detailPublishNoticeOptions = {}

// The obscured checkbox can only express exact vs not exact. The server also
// has 'region' and 'hidden' (less than fuzzed). Those show as obscured and are
// kept on save while the box stays checked; only unchecking writes 'exact',
// and checking an exact observation writes 'fuzzed'.
const DETAIL_OBSCURED_PRECISIONS = new Set(['fuzzed', 'region', 'hidden'])
export function detailPrecisionIsObscured(precision) {
  return DETAIL_OBSCURED_PRECISIONS.has(precision)
}
export function detailLocationPrecisionForSave(storedPrecision, obscuredChecked) {
  if (!obscuredChecked) return 'exact'
  return detailPrecisionIsObscured(storedPrecision) ? storedPrecision : 'fuzzed'
}

// The form controls `_save` reads, each mapped from a stored value exactly as
// the page shows it and `_save` would write it back. An untouched control then
// compares equal to its stored value, even where the control cannot represent
// it (a null `uncertain`, a cloud `draft` visibility, a null precision).
const DETAIL_FORM_SCALARS_FROM_OBSERVATION = {
  // Single-line inputs drop line breaks from the value they are given.
  location: obs => String(obs.location || '').replace(/[\r\n]/g, '').trim() || null,
  habitat: obs => String(obs.habitat || '').replace(/[\r\n]/g, '').trim() || null,
  notes: obs => String(obs.notes || '').trim() || null,
  uncertain: obs => !!obs.uncertain,
  visibility: obs => toCloudVisibility(normalizeVisibility(obs.visibility, 'public')),
  is_draft: obs => obs.is_draft !== false,
  location_precision: obs => detailLocationPrecisionForSave(
    obs.location_precision, detailPrecisionIsObscured(obs.location_precision),
  ),
}

/**
 * The baseline a detail save diffs against (sync-integrity B1): the observation
 * as loaded or last saved on this page, with each form control's column in the
 * form's own representation. A column the page did not load stays absent, so
 * the diff keeps writing it as before.
 */
export function detailSaveBaseline(obs) {
  const source = obs || {}
  const baseline = { ...source }
  for (const [column, fromObservation] of Object.entries(DETAIL_FORM_SCALARS_FROM_OBSERVATION)) {
    if (Object.prototype.hasOwnProperty.call(source, column)) baseline[column] = fromObservation(source)
  }
  return baseline
}

function _pickColumns(source, columns) {
  const picked = {}
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(source || {}, column)) picked[column] = source[column]
  }
  return picked
}

/** Whether `proposed` changes any of `columns` against `baseline`. */
function _changesAny(baseline, proposed, columns) {
  return Object.keys(diffObservationScalars(baseline, _pickColumns(proposed, columns))).length > 0
}

/**
 * The AI-selection and Red List columns follow the name: when a save changes
 * the name, the values it proposes for them are sent even where they equal the
 * loaded ones, so a cleared or replaced assessment is never left beside a
 * different name written by someone else since the page loaded.
 */
function _withTaxonDependentColumns(changes, proposed) {
  const out = { ...changes }
  for (const column of [...OBSERVATION_AI_SELECTION_GROUP, ...OBSERVATION_RED_LIST_GROUP]) {
    if (Object.prototype.hasOwnProperty.call(proposed || {}, column)) out[column] = proposed[column]
  }
  return out
}

/**
 * The privacy columns as the server holds them now, for the publish notice: a
 * privacy change writes the whole triple, so the notice must judge the
 * transition the server will actually make, not the one from the row as
 * loaded. Falls back to the loaded values when the read fails.
 */
async function _loadDetailPrivacyState(obs) {
  const loaded = _pickColumns(
    { visibility: obs?.visibility, is_draft: obs?.is_draft, location_precision: obs?.location_precision },
    OBSERVATION_PRIVACY_GROUP,
  )
  try {
    const { data, error } = await supabase
      .from('observations')
      .select(OBSERVATION_PRIVACY_GROUP.join(', '))
      .eq('id', obs.id)
      .eq('user_id', state.user.id)
      .maybeSingle()
    if (error || !data) return loaded
    return { ...loaded, ..._pickColumns(data, OBSERVATION_PRIVACY_GROUP) }
  } catch {
    return loaded
  }
}

export function __setDetailPublishTestState({ obs = null, isOwner = true, publishNoticeOptions = {}, taxon = null, aiPrediction = null } = {}) {
  currentObs = obs
  currentObsIsOwner = isOwner
  selectedTaxon = taxon
  detailAiState.selectedPrediction = aiPrediction
  detailAiState.selectedService = aiPrediction?.service || null
  detailPublishNoticeOptions = publishNoticeOptions
  detailSaveBudgetPause = null
  detailTaxonRatePause.clear()
  detailPendingAttempts.clear()
}

/** Show another observation, as opening a different find does. */
export function __showDetailObservationForTests(obs) {
  currentObs = obs
}

export function __persistDetailLocationForTests(observationId, picked) {
  return _persistDetailLocation(observationId, picked)
}

export function __appendDetailImageForTests(row) {
  const [source] = resolveMediaSources([row], { variant: 'medium' })
  return _appendDetailGalleryImage(row, source, source)
}

export function __getDetailImageRowsForTests() {
  return detailImageRows
}

export function __saveDetailForTests() {
  return _save()
}

export function __persistDetailAiSelectionForTests(selectionState) {
  return _persistDetailAiSelection(selectionState)
}

export function __getDetailObservationForTests() {
  return currentObs
}

function _restoreDetailPublishControls(obs) {
  const draftInput = document.getElementById('detail-draft')
  if (draftInput) draftInput.checked = obs.is_draft !== false
  const obscuredInput = document.getElementById('detail-obscured')
  if (obscuredInput) obscuredInput.checked = detailPrecisionIsObscured(obs.location_precision)
  const visibility = normalizeVisibility(obs.visibility, 'public')
  document.querySelectorAll('input[name="detail-vis"]').forEach(radio => {
    radio.checked = radio.value === visibility
    radio.closest('.scope-tab')?.classList.toggle('active', radio.checked)
  })
  _renderPrivacySlotNote()
}

async function _save() {
  if (!currentObs) return
  if (!currentObsIsOwner) {
    showToast(t('detail.onlyOwnerEdit'))
    return
  }

  const btn = document.getElementById('detail-save-btn')
  btn.disabled = true
  try {
    await _saveDetail()
  } finally {
    btn.disabled = false
  }
}

async function _saveDetail() {
  // Sync-integrity D2: the observation, its version and the row the form
  // shows, taken before any await (the publish notice, the resolver).
  const target = _detailSaveTarget()
  const openedRow = currentObs

  // Sync-integrity B1: the form's scalar values. The AI-selection and Red List
  // columns are no longer copied in from `currentObs`: echoing the row as
  // loaded reverted any desktop change that landed while the page was open.
  // They are added below only by the branches that change them.
  const patch = {
    location:   document.getElementById('detail-location').value.trim()  || null,
    habitat:    document.getElementById('detail-habitat').value.trim()   || null,
    notes:      document.getElementById('detail-notes').value.trim()     || null,
    uncertain:  document.getElementById('detail-uncertain').checked,
    visibility: toCloudVisibility(document.querySelector('input[name="detail-vis"]:checked')?.value || 'public'),
    is_draft: document.getElementById('detail-draft')?.checked !== false,
    location_precision: detailLocationPrecisionForSave(openedRow.location_precision, document.getElementById('detail-obscured')?.checked),
  }
  // The version the user edited, as the form showed it.
  const editBaseline = detailSaveBaseline(openedRow)

  const taxonInputValue = document.getElementById('detail-taxon-input').value.trim()
  const currentDisplayName = formatDisplayName(
    openedRow.genus || '',
    openedRow.species || '',
    openedRow.common_name || '',
  ).trim()
  const selectedPrediction = detailAiState.selectedPrediction || detailAiState.selectedPredictionByService?.[detailAiState.selectedService] || null

  if (selectedTaxon) {
    // Taxonomy-v2 closeout Stage 2 Part B: the same preservation rule the
    // AI-selection patch uses. These three assignments used to be
    // unconditional `|| null`, so clicking a provider candidate whose name
    // does not parse and then pressing Save erased an existing
    // identification — a second, independent route to the same defect.
    applyIdentificationCoherently(
      patch,
      {
        genus: selectedTaxon.genus || null,
        species: selectedTaxon.specificEpithet || null,
        common_name: selectedTaxon.vernacularName || null,
      },
      openedRow,
    )
    // Sync-integrity D2: the AI suggestion and its assessment describe the
    // provider candidate the user clicked. A name picked from the taxon
    // search is not that candidate, so it carries no AI suggestion and no
    // assessment (both cleared), never a stale prediction's.
    const prediction = selectedTaxon.providerCandidate ? selectedPrediction : null
    patch.ai_selected_service = prediction ? (detailAiState.selectedService || prediction.service || null) : null
    patch.ai_selected_taxon_id = prediction?.taxonId || null
    patch.ai_selected_scientific_name = prediction?.scientificName || null
    patch.ai_selected_probability = prediction
      ? (detailAiState.selectedService
        ? detailAiState.selectedProbabilityByService?.[detailAiState.selectedService] ?? prediction.probability ?? null
        : prediction.probability ?? null)
      : null
    patch.ai_selected_at = prediction ? new Date().toISOString() : null
    patch.red_list_category = prediction ? (getPredictionRedlistCategory(prediction) || null) : null
    patch.red_list_categories_json = prediction ? getPredictionRedlistCategoriesMap(prediction) : null
  } else if (taxonInputValue !== currentDisplayName) {
    patch.genus       = null
    patch.species     = taxonInputValue || null
    patch.common_name = null
    patch.ai_selected_service = null
    patch.ai_selected_taxon_id = null
    patch.ai_selected_scientific_name = null
    patch.ai_selected_probability = null
    patch.ai_selected_at = null
    patch.red_list_category = null
    patch.red_list_categories_json = null
  }

  // Taxonomy-v2 closeout Stage 2 Part B: the identification — bound concept,
  // provenance and accepted name — is applied as ONE atomic change before the
  // rest of the observation patch. Earlier drafts sequenced these writes and
  // tried to compensate on failure; compensation is itself a write that can
  // fail, so the split was only ever narrowed, never closed.
  //
  // Name and identity remain one acceptance decision: a provider candidate
  // whose name is unusable is not the identification, so neither its name nor
  // its identity is applied. A native selection carries proven identity and is
  // always accepted. Manual free text is an explicit clear of both.
  const identificationChanged = Boolean(selectedTaxon) || taxonInputValue !== currentDisplayName
  const identityWarranted = saveSelectionWarrantsIdentityTransition(
    selectedTaxon, identificationChanged,
  )

  // Publish notice: shown before anything is written whenever this save makes
  // the observation public and not a draft. Cancel writes nothing and puts
  // the draft/visibility controls back to the saved state.
  // Sync-integrity B1: a save that changes no privacy control writes no
  // privacy column, so it cannot publish. One that does writes the whole
  // triple, judged against the server's current values.
  let publishConfirmed = true
  if (_changesAny(editBaseline, patch, OBSERVATION_PRIVACY_GROUP)) {
    publishConfirmed = await confirmPublishIfNeeded(
      await _loadDetailPrivacyState(openedRow),
      patch,
      { when: 'save', ...detailPublishNoticeOptions, loadFacts: () => loadExistingObservationFacts({
        client: supabase,
        observationId: target.id,
        userId: target.userId,
      }) },
    )
  }
  if (!publishConfirmed) {
    if (_detailStillShowing(target)) _restoreDetailPublishControls(currentObs)
    return
  }

  // Sync-integrity D2: ONE save_observation call, checked against the version
  // the page holds. It carries the scalar columns that differ from the version
  // the user edited (B1), and, when the identification changed, the identity
  // unit (concept, provenance and accepted name) with its dependent AI and
  // assessment columns. A save that changes nothing sends nothing.
  let identity = null
  try {
    if (identityWarranted) {
      identity = await _detailIdentityForSave(
        taxonomySelectionForTaxon(selectedTaxon),
        _detailNamesForSave(patch, openedRow),
        openedRow,
      )
    }
  } catch (identityError) {
    showToast(t('detail.saveFailed', {
      message: String(identityError?.message || identityError || 'Unknown error'),
    }))
    return
  }
  const proposed = _withoutNameColumns(patch)
  let changes = diffObservationScalars(editBaseline, proposed)
  if (identity) changes = _withIdentityDependentColumns(changes, proposed)

  // With nothing to send, an earlier attempt of unknown outcome may still
  // land: it is settled before the page reports the find as saved.
  const outcome = identity || Object.keys(changes).length
    ? await _sendDetailSave(target, { changes, identity })
    : await _settleDetailPending(target)
  if (!_detailStillShowing(target)) return
  if (outcome && outcome.kind !== 'saved') {
    if ((outcome.kind === 'conflict' || outcome.kind === 'abandoned') && outcome.row) {
      _applyDetailConflict(outcome.row)
    } else {
      showToast(_detailSaveProblemMessage(outcome))
    }
    return
  }
  if (outcome) _adoptDetailSavedRow(outcome)
  if (outcome?.identityOutcome === 'enrichment_refused') {
    // The other fields were saved; the name and provenance were not (the
    // find's taxon is not in the active release). Stay on the page so the
    // user sees what was refused.
    showToast(t('detail.saveNameNotChanged'))
    return
  }

  if (detailImageCropDirty) {
    const cropError = await _persistDetailImageCrops()
    if (cropError) {
      showToast(t('detail.saveFailed', { message: String(cropError?.message || cropError || 'Unknown error') }))
      return
    }
  }

  setLastSyncAt()
  showToast(t('detail.saved'))
  _loadPrivacySlotCount()
  _goBack(null, { reloadFinds: true })
}

async function _delete() {
  if (!currentObs) return
  if (!currentObsIsOwner) {
    showToast(t('detail.onlyOwnerDelete'))
    return
  }
  if (!confirm(t('detail.deleteConfirm'))) return

  const btn = document.getElementById('detail-delete-btn')
  btn.disabled = true

  try {
    // Delete storage images first
    const { data: imgData, error: imageInventoryError } = await supabase
      .from('observation_images')
      .select('storage_path, original_storage_path')
      .eq('observation_id', currentObs.id)
    if (imageInventoryError) throw imageInventoryError

    const { data: mosaicData, error: mosaicInventoryError } = await supabase
      .from('spore_measurement_mosaics')
      .select('storage_key')
      .eq('observation_id', currentObs.id)
      .eq('user_id', state.user.id)
    if (mosaicInventoryError) throw mosaicInventoryError

    if (imgData?.length || mosaicData?.length) {
      await deleteObservationMedia(imgData, {
        standalonePaths: (mosaicData || []).map(row => row.storage_key),
      })
    }

    const { error } = await supabase
      .from('observations')
      .delete()
      .eq('id', currentObs.id)
      .eq('user_id', state.user.id)

    if (error) { showToast(t('detail.deleteFailed', { message: error.message })); return }

    setLastSyncAt()
    showToast(t('detail.deleted'))
    _goBack(null, { reloadFinds: true })
  } catch (error) {
    showToast(t('detail.deleteFailed', { message: error.message }))
  } finally {
    btn.disabled = false
  }
}

async function _blockObservationAuthor() {
  if (!currentObs || !state.user) return
  // Stage B2b: user_blocks INSERT — cloud mutation.
  if (!requireCloudMutation({ showToast }).allowed) return
  if (!confirm(t('detail.blockUserConfirm') || 'Block this user? You will no longer see their posts and comments.')) return

  const btn = document.getElementById('detail-block-btn')
  if (btn) btn.disabled = true
  
  const { error } = await supabase.from('user_blocks').insert({
    blocker_id: state.user.id,
    blocked_id: currentObs.user_id
  })
  
  if (error && error.code !== '23505') {
    showToast((t('detail.blockFailed') || 'Failed to block user: ') + error.message)
    if (btn) btn.disabled = false
    return
  }
  
  showToast(t('detail.userBlocked') || 'User blocked.')
  await loadFinds()
  await refreshHome()
  _goBack()
}

async function _reportObservation() {
  if (!currentObs || !state.user) return
  // Stage B2b: reports INSERT — cloud mutation.
  if (!requireCloudMutation({ showToast }).allowed) return
  const reason = prompt(t('detail.reportReason') || 'Why are you reporting this post? (e.g. spam, inappropriate)')
  if (!reason) return
  
  const btn = document.getElementById('detail-report-btn')
  if (btn) btn.disabled = true
  
  const { error } = await supabase.from('reports').insert({
    reporter_id: state.user.id,
    reported_user_id: currentObs.user_id,
    observation_id: currentObs.id,
    reason: reason.trim(),
    status: 'pending'
  })
  
  if (error) {
    showToast((t('detail.reportFailed') || 'Failed to report: ') + error.message)
    if (btn) btn.disabled = false
    return
  }
  
  showToast(t('detail.postReported') || 'Post reported to admins.')
  _goBack()
}

async function _loadComments(obsId) {
  const list = document.getElementById('comments-list')
  if (!list) return
  list.innerHTML = `<div style="color:var(--text-dim);font-size:12px;padding:8px 0">${t('common.loading')}</div>`

  const { data, error } = await supabase
    .from('comments_community_view')
    .select('id, body, created_at, user_id')
    .eq('observation_id', obsId)
    .order('created_at', { ascending: true })

  if (error) {
    console.warn('Comment load failed:', error.message)
    list.innerHTML = `<div style="color:var(--text-dim);font-size:12px;padding:8px 0">${t('comments.couldNotLoad')}</div>`
    return
  }

  const visibleComments = data || []

  if (!visibleComments?.length) {
    list.innerHTML = `<div style="color:var(--text-dim);font-size:12px;padding:8px 0">${t('comments.none')}</div>`
    return
  }

  const authorMap = await fetchCommentAuthorMap(visibleComments, state.user)

  list.innerHTML = visibleComments.map(c => {
    const { name, initial } = getCommentAuthor(authorMap[c.user_id])
    const date = formatDate(c.created_at, { day: 'numeric', month: 'short' })
    const isMe = c.user_id === state.user?.id
    const modHtml = !isMe ? `
      <div style="margin-left:auto; display:flex; gap:8px;">
        <button class="comment-report-btn" data-uid="${c.user_id}" data-cid="${c.id}" style="background:none; border:none; color:var(--amber); font-size:11px; cursor:pointer;">Report</button>
        <button class="comment-block-btn" data-uid="${c.user_id}" style="background:none; border:none; color:var(--red); font-size:11px; cursor:pointer;">Block</button>
      </div>
    ` : ''

    return `<div class="comment-row">
      <div class="comment-avatar">${_esc(initial)}</div>
      <div class="comment-body-wrap">
        <div class="comment-meta">
          <span class="comment-author">${_esc(name)}</span>
          <span class="comment-date">${date}</span>
          ${modHtml}
        </div>
        <div class="comment-text">${_esc(c.body)}</div>
      </div>
    </div>`
  }).join('')

  list.querySelectorAll('.comment-report-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!requireCloudMutation({ showToast }).allowed) return
      const reason = prompt(t('comments.reportReason') || 'Why are you reporting this comment?')
      if (!reason) return
      const uid = btn.dataset.uid
      const cid = btn.dataset.cid
      const { error } = await supabase.from('reports').insert({
        reporter_id: state.user.id,
        reported_user_id: uid,
        comment_id: cid,
        observation_id: obsId,
        reason: reason.trim(),
        status: 'pending'
      })
      if (error) {
        showToast((t('comments.reportFailed') || 'Failed to report: ') + error.message)
        return
      }
      showToast(t('comments.commentReported') || 'Comment reported.')
    })
  })

  list.querySelectorAll('.comment-block-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!requireCloudMutation({ showToast }).allowed) return
      if (!confirm(t('comments.blockConfirm') || 'Block this user?')) return
      const uid = btn.dataset.uid
      const { error } = await supabase.from('user_blocks').insert({
        blocker_id: state.user.id,
        blocked_id: uid
      })
      if (error && error.code !== '23505') {
        showToast((t('comments.blockFailed') || 'Failed to block: ') + error.message)
        return
      }
      showToast(t('comments.userBlocked') || 'User blocked.')
      _loadComments(obsId)
      loadFinds()
      refreshHome()
    })
  })
}

function _initMentions(input) {
  const container = input.parentElement
  const dropdown = document.createElement('ul')
  dropdown.className = 'mention-dropdown'
  dropdown.style.display = 'none'
  container.style.position = 'relative'
  container.appendChild(dropdown)

  let mentionStart = -1
  let mentionDebounce = null

  input.addEventListener('input', () => {
    const val = input.value
    const caret = input.selectionStart
    const textBefore = val.slice(0, caret)
    const match = textBefore.match(/@(\w*)$/)
    if (match) {
      mentionStart = textBefore.lastIndexOf('@')
      const query = match[1]
      clearTimeout(mentionDebounce)
      mentionDebounce = setTimeout(() => _searchMentions(query, dropdown, input, mentionStart), 200)
    } else {
      mentionStart = -1
      dropdown.style.display = 'none'
      dropdown.innerHTML = ''
    }
  })

  input.addEventListener('blur', () => {
    setTimeout(() => { dropdown.style.display = 'none' }, 200)
  })
}

async function _searchMentions(query, dropdown, input, mentionStart) {
  if (query.length < 1) { dropdown.style.display = 'none'; return }
  const { data } = await supabase
    .from('public_profiles')
    .select('id, username, display_name')
    .ilike('username', `${query}%`)
    .limit(5)
  if (!data?.length) { dropdown.style.display = 'none'; return }

  dropdown.innerHTML = data.map((u, i) =>
    `<li data-idx="${i}" data-username="${_esc(u.username)}">@${_esc(u.username)}${u.display_name ? ` · ${_esc(u.display_name)}` : ''}</li>`
  ).join('')
  dropdown.style.display = 'block'
  dropdown._users = data

  dropdown.querySelectorAll('li').forEach(li => {
    li.addEventListener('mousedown', e => {
      e.preventDefault()
      const username = li.dataset.username
      const before = input.value.slice(0, mentionStart)
      const after = input.value.slice(input.selectionStart)
      input.value = before + '@' + username + ' ' + after
      dropdown.style.display = 'none'
      input.focus()
    })
  })
}

function _detailCommentCanPost(obs = currentObs) {
  if (!state.user?.id || !obs?.id) return false
  if (obs.user_id === state.user.id) return true
  const visibility = normalizeVisibility(obs.visibility, 'public')
  if (visibility === 'public') return true
  if (visibility === 'friends') return detailFriendship?.status === 'accepted'
  return false
}

function _detailCommentPermissionMessage(obs = currentObs) {
  const visibility = normalizeVisibility(obs?.visibility, 'public')
  if (!state.user?.id) return 'Sign in to comment.'
  if (obs?.user_id === state.user.id) return ''
  if (visibility === 'friends') {
    return 'Only accepted friends can comment on friends-only observations.'
  }
  if (visibility === 'private') {
    return 'Comments are disabled for private observations.'
  }
  return 'Comments are not available for this observation.'
}

function _syncDetailCommentComposer() {
  const input = document.getElementById('comment-input')
  const btn = document.getElementById('comment-send-btn')
  const row = input?.closest('.comment-input-row')
  if (!input || !btn || !row) return

  const note = document.getElementById('comment-permission-note')
  if (!currentObs?.id) {
    input.disabled = true
    btn.disabled = true
    btn.title = ''
    input.title = ''
    if (note) note.remove()
    return
  }

  const canComment = _detailCommentCanPost()
  const hasText = Boolean(String(input.value || '').trim())
  input.disabled = !canComment
  btn.disabled = !canComment || !hasText
  btn.title = canComment ? '' : _detailCommentPermissionMessage()
  input.title = canComment ? '' : _detailCommentPermissionMessage()

  let noteEl = note
  const permissionMessage = _detailCommentPermissionMessage()
  if (canComment) {
    if (noteEl) noteEl.remove()
    return
  }

  if (!noteEl) {
    noteEl = document.createElement('div')
    noteEl.id = 'comment-permission-note'
    noteEl.style.marginTop = '6px'
    noteEl.style.fontSize = '12px'
    noteEl.style.lineHeight = '1.4'
    noteEl.style.color = 'var(--text-dim)'
    row.insertAdjacentElement('afterend', noteEl)
  }
  noteEl.textContent = permissionMessage
}

async function _sendComment() {
  const input = document.getElementById('comment-input')
  const body = String(input?.value || '').trim()
  const btn = document.getElementById('comment-send-btn')
  if (!body || !currentObs || !_detailCommentCanPost()) return
  // Stage B2b: comments are an authenticated INSERT. Gate before dispatch
  // so we do not persist a doomed request; local draft text stays in the
  // input for the user to resend on reconnect.
  if (!requireCloudMutation({ showToast }).allowed) return
  if (btn) btn.disabled = true

  try {
    // Extract @mentions and look up user IDs
    const mentionedUsernames = [...body.matchAll(/@(\w+)/g)].map(m => m[1])
    let mentionedUserIds = []
    if (mentionedUsernames.length) {
      const { data: profiles } = await supabase
        .from('public_profiles')
        .select('id, username')
        .in('username', mentionedUsernames)
      mentionedUserIds = (profiles || []).map(p => p.id)
    }

    let { error } = await supabase.from('comments').insert({
      observation_id: currentObs.id,
      user_id: state.user.id,
      body,
      mentioned_user_ids: mentionedUserIds.length ? mentionedUserIds : null,
    })
    if (error && _isMissingObservationColumnError(error, ['mentioned_user_ids'])) {
      ;({ error } = await supabase.from('comments').insert({
        observation_id: currentObs.id,
        user_id: state.user.id,
        body,
      }))
    }
    if (error) {
      const message = String(error?.message || error || 'Unknown error')
      console.warn('Comment insert failed:', {
        observationId: currentObs.id,
        visibility: currentObs.visibility || '',
        viewerMode: currentObs.user_id === state.user?.id ? 'owner' : 'viewer',
        error: {
          code: error?.code || null,
          message: error?.message || '',
          details: error?.details || '',
          hint: error?.hint || '',
        },
      })
      showToast(t('comments.postFailed', { message }))
      return
    }
    input.value = ''
    showToast(t('comments.posted'))
    _syncDetailCommentComposer()
    _loadComments(currentObs.id)
  } catch (error) {
    const message = String(error?.message || error || 'Unknown error')
    console.warn('Comment insert failed:', {
      observationId: currentObs.id,
      visibility: currentObs.visibility || '',
      viewerMode: currentObs.user_id === state.user?.id ? 'owner' : 'viewer',
      error: {
        code: error?.code || null,
        message: error?.message || '',
        details: error?.details || '',
        hint: error?.hint || '',
      },
    })
    showToast(t('comments.postFailed', { message }))
  } finally {
    if (btn) btn.disabled = false
  }
}

async function _openCameraForDetail() {
  if (isAndroidNativeApp()) {
    try {
      const screenPath = 'find_detail:add-photo'
      if (getUseSystemCamera()) {
        const captureSource = 'system camera'
        playIrisShutter({ mode: 'quick' })
        const result = await NativeCamera.openSystemCamera()
        const photos = Array.isArray(result?.photos) ? result.photos : []
        if (!photos.length) return

        _setProgress(0, photos.length, t('import.readingFiles'))
        const files = []
        for (let i = 0; i < photos.length; i++) {
          _setProgress(i, photos.length, t('import.importingFile', { current: i + 1, total: photos.length }))
          files.push(await nativePickedPhotoToFile(photos[i], i, { captureSource, screenPath }))
        }
        await _addPhotosToObservation(files, INGEST_METHOD.SYSTEM_CAMERA)
        return
      }

      const captureSource = 'Sporely native camera'
      const gps = state.location.fix && Number.isFinite(state.location.fix.lat) && Number.isFinite(state.location.fix.lon)
        ? { latitude: state.location.fix.lat, longitude: state.location.fix.lon, altitude: state.location.fix.altitude, accuracy: state.location.fix.accuracy }
        : null
      const options = { jpegQuality: NATIVE_CAMERA_JPEG_QUALITY }
      if (gps) options.gps = gps
      debugImagePipeline('android native camera capture requested', {
        screenPath,
        captureSource,
        gps,
      })
      playIrisShutter({ mode: 'quick' })
      const result = await NativeCamera.capturePhotos(options)
      const photos = Array.isArray(result?.photos) ? result.photos : []
      debugImagePipeline('android native camera capture returned', {
        screenPath,
        captureSource,
        photoCount: photos.length,
        nativeResult: result?.debug || result?.metadata || null,
        photoMeta: photos.map(photo => ({
          name: photo?.name || null,
          mimeType: photo?.mimeType || null,
          format: photo?.format || null,
          size: photo?.size || null,
        })),
      })
      if (!photos.length) return

      _setProgress(0, photos.length, t('import.readingFiles'))
      const files = []
      for (let i = 0; i < photos.length; i++) {
        _setProgress(i, photos.length, t('import.importingFile', { current: i + 1, total: photos.length }))
        files.push(await nativePickedPhotoToFile(photos[i], i, { captureSource, screenPath }))
      }
      debugImagePipeline('android native files ready for observation upload', {
        screenPath,
        captureSource,
        fileCount: files.length,
        fileSizes: files.map(file => file?.size || 0),
      })
      await _addPhotosToObservation(files, INGEST_METHOD.SPORELY_CAMERA)
    } catch (err) {
      if (isPickerCancel(err)) return
      showToast(`Sporely Cam: ${err?.message || err}`)
      _hideProgress()
    }
  } else {
    const detailObsId = currentObs?.id
    setCaptureCompleteHandler(async photos => {
      navigate('find-detail')
      try {
        const files = []
        // Built in the same pass as `files` so a skipped photo cannot shift
        // the method of the photos after it.
        const ingestMethods = []
        for (let i = 0; i < photos.length; i++) {
          const photo = photos[i]
          const blob = photo?.blob || await photo?.blobPromise
          if (!blob) continue
          files.push(new File(
            [blob],
            `sporely-capture-${i + 1}.${imageExtensionForBlob(blob)}`,
            { type: blob.type || 'image/jpeg', lastModified: photo?.ts?.getTime?.() || Date.now() }
          ))
          ingestMethods.push(photo?.ingestMethod ?? null)
        }
        if (files.length) {
          await _addPhotosToObservation(files, ingestMethods)
        }
      } finally {
        if (detailObsId) await openFindDetail(detailObsId)
      }
    })
    navigate('capture')
  }
}

async function _openPickerForDetail() {
  if (isAndroidNativeApp()) {
    try {
      const screenPath = 'find_detail:add-photo'
      const captureSource = 'native picker/import'
      const result = await pickImagesWithNativePhotoPicker()
      const photos = Array.isArray(result?.photos) ? result.photos : []
      if (!photos.length) return
      debugImagePipeline('android native picker returned', {
        screenPath,
        captureSource,
        photoCount: photos.length,
        photoMeta: photos.map(photo => ({
          name: photo?.name || null,
          mimeType: photo?.mimeType || null,
          format: photo?.format || null,
          size: photo?.size || null,
        })),
      })
      _setProgress(0, photos.length, t('import.readingFiles'))
      const files = []
      for (let i = 0; i < photos.length; i++) {
        _setProgress(i, photos.length, t('import.importingFile', { current: i + 1, total: photos.length }))
        files.push(await nativePickedPhotoToFile(photos[i], i, { captureSource, screenPath }))
      }
      debugImagePipeline('android native files ready for observation upload', {
        screenPath,
        captureSource,
        fileCount: files.length,
        fileSizes: files.map(file => file?.size || 0),
      })
      await _addPhotosToObservation(files, INGEST_METHOD.NATIVE_PICKER)
      return
    } catch (err) {
      if (isPickerCancel(err)) return
      console.warn('Native image picker failed:', err)
      showToast(t('profile.uploadFailed', { message: String(err?.message || err || 'Unknown error') }))
      _hideProgress()
    }
  }

  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.accept = 'image/*'
  if (/android/i.test(navigator.userAgent)) {
    input.accept = '.jpg,.jpeg,.png,.webp,.avif,.heic,.heif,image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif'
  }
  input.onchange = async (e) => {
    const files = Array.from(e.target.files || [])
    if (!files.length) return
    await _addPhotosToObservation(files, INGEST_METHOD.WEB_FILE_PICKER)
  }
  input.click()
}

// Where added photos go, from the live rows with the highest sort order first.
// A row without a picture keeps its sort order but gives no cover.
export function addedPhotoPlacement(existingImages) {
  const rows = existingImages || []
  return {
    nextSortOrder: rows.length ? (rows[0].sort_order || 0) + 1 : 0,
    needsCover: !rows.some(row => row.storage_path),
  }
}

// `ingestMethod` is one method for the whole selection, or an array aligned
// with `files` when the photos came from different entry points.
async function _addPhotosToObservation(files, ingestMethod = INGEST_METHOD.UNKNOWN) {
  if (!currentObs || !files.length) return

  const obsId = currentObs.id
  const userId = String(state.user?.id || '').trim()
  if (!userId) {
    showToast(t('review.notSignedIn'))
    return
  }
  if (currentObs.user_id && currentObs.user_id !== userId) {
    showToast(t('detail.onlyOwnerEdit'))
    return
  }

  _setProgress(0, files.length, `Adding ${files.length} photo(s)...`)
  const saveBtn = document.getElementById('detail-save-btn')
  if (saveBtn) saveBtn.disabled = true

  try {
    const { data: existingImages } = await supabase
      .from('observation_images')
      .select('sort_order, storage_path')
      .eq('observation_id', obsId)
      .is('deleted_at', null)
      .order('sort_order', { ascending: false })

    const { nextSortOrder, needsCover } = addedPhotoPlacement(existingImages)

    const uploadPolicy = await fetchCloudPlanProfile(userId)

    for (let i = 0; i < files.length; i++) {
      _setProgress(i, files.length, `Uploading ${i + 1} of ${files.length}...`)
      const file = files[i]
      const sortOrder = nextSortOrder + i

      const preparedImage = await prepareImageVariants(file, uploadPolicy)
      const cropMeta = await createImageCropMeta(preparedImage.uploadBlob, { preseed: true })
      const storagePath = buildObservationImageStoragePath({
        userId,
        observationId: obsId,
        sortOrder,
        extension: imageExtensionForBlob(preparedImage.uploadBlob),
      })
      const reservedRow = await reserveObservationImage({
        observation_id: obsId,
        user_id: userId,
        storage_path: storagePath,
        image_type: 'field',
        sort_order: sortOrder,
        ...preparedImage.uploadMeta,
        storage_exif_safe: preparedImage.uploadMeta?.storage_exif_safe === true,
        ...cropMeta,
        ingestMethod: Array.isArray(ingestMethod) ? ingestMethod[i] : ingestMethod,
      })
      try {
        await uploadPreparedObservationImageVariants(preparedImage, storagePath, {
          uploadPolicy,
          userId,
          observationId: obsId,
          imageId: reservedRow.id,
        })
      } catch (err) {
        if (String(err?.message || '').includes('Worker upload failed (4')) {
          // Definite server rejection (4xx) — clean up any bytes already written
          // (full was written before thumb failed, or neither was written — both
          // cases are safe because deleteObservationMedia is 404-tolerant) then
          // remove the reserved row so the next add-photo attempt starts fresh.
          await deleteObservationMedia([storagePath]).catch(() => {})
          await supabase.from('observation_images').delete().eq('id', reservedRow.id).catch(() => {})
        } else {
          // Ambiguous failure (network error, 5xx): the worker may or may not have
          // accepted the bytes. Verify via HEAD request so we can make a real decision.
          //
          // err.variant tells us which upload was in-flight:
          //   'full'  — full was ambiguous; thumb never started.
          //   'thumb' — full confirmed (err.completedVariants includes 'full'); thumb ambiguous.
          //
          // To declare "landed" ALL expected objects must be explicitly present (true).
          // If any probe returns explicitly false (media_not_found) AND all others are
          // confirmed present → treat as partial upload: clean up bytes + row.
          // If any probe throws (unknown) → retain row conservatively.
          const failedVariant = err.variant || 'full'
          const thumbPath = err.thumbPath || getVariantPath(storagePath, 'thumb')

          // Determine which paths need probing.
          // completedVariants contains variants whose PUT got a 2xx before this error.
          const completedVariants = Array.isArray(err.completedVariants) ? err.completedVariants : []
          const pathsToProbe = []
          // The ambiguous (failed) variant always needs probing.
          const ambiguousPath = failedVariant === 'thumb' ? thumbPath : storagePath
          pathsToProbe.push({ path: ambiguousPath, variant: failedVariant })
          // For full ambiguous failure, thumb never started — only probe full.
          // For thumb ambiguous failure, full completed (2xx) but we still re-verify it
          // to make the "all present" determination conservative.
          if (failedVariant === 'thumb' && completedVariants.includes('full')) {
            pathsToProbe.push({ path: storagePath, variant: 'full' })
          }

          const probeResults = {}
          let probeThrew = false
          for (const { path, variant: probeVariant } of pathsToProbe) {
            try {
              probeResults[probeVariant] = await verifyWorkerObjectExists(path)
            } catch (_verifyErr) {
              probeThrew = true
              probeResults[probeVariant] = null
            }
          }

          // "All landed" = every probed path returned true.
          const allLanded = !probeThrew && pathsToProbe.every(({ variant: v }) => probeResults[v] === true)
          // "Definitively absent" = at least one probe returned false AND none threw.
          const anyDefinitelyAbsent = !probeThrew && pathsToProbe.some(({ variant: v }) => probeResults[v] === false)

          if (allLanded) {
            // Upload succeeded despite the network error — retain the row.
            // Fall through and re-throw so the caller still sees the error.
          } else if (anyDefinitelyAbsent) {
            // At least one object is definitively absent. Clean up any present bytes
            // and remove the reserved row.
            const pathsToDelete = pathsToProbe
              .filter(({ variant: v }) => probeResults[v] === true)
              .map(({ path }) => path)
            if (pathsToDelete.length > 0) {
              await deleteObservationMedia(pathsToDelete).catch(() => {})
            }
            await supabase.from('observation_images').delete().eq('id', reservedRow.id).catch(() => {})
          }
          // probeThrew or all probes null → retain row conservatively.
        }
        throw err
      }

      if (sortOrder === 0 || (i === 0 && needsCover)) {
        await syncObservationMediaKeys(obsId, storagePath, { sortOrder: 0 })
      }

      const [originalSource] = await resolveMediaSources([storagePath], { variant: 'original' })
      const [displaySource] = await resolveMediaSources([storagePath], { variant: 'medium' })
      _appendDetailGalleryImage(reservedRow, displaySource, displaySource, { originalSource })
      // Per photo, not once at the end: a later photo failing must not leave
      // the finds card painting the pre-add thumbnail for the ones that landed.
      invalidateFindsCardImages(obsId)
    }

    showToast(`${files.length} photo(s) added.`)
    _markDetailAiStale()
  } catch (err) {
    console.error('Failed to add photos to observation:', err)
    showToast(t('profile.uploadFailed', { message: String(err?.message || err || 'Unknown error') }))
  } finally {
    _hideProgress()
    if (saveBtn) saveBtn.disabled = false
  }
}

function _setProgress(done, total, label) {
  const overlay = document.getElementById('import-progress')
  if (!overlay) return
  overlay.style.display = 'flex'
  const pct = total > 0 ? Math.round((done / total) * 100) : 0
  document.getElementById('import-progress-fill').style.width = pct + '%'
  document.getElementById('import-progress-label').textContent = label || t('import.processing')
}

function _hideProgress() {
  const overlay = document.getElementById('import-progress')
  if (overlay) overlay.style.display = 'none'
}

export {
  _canRunDetailAiService,
  _canViewDetailAiResult,
  _buildDetailAiCachedResult,
  _buildDetailAiCachedResults,
  _hasAiRunResult,
  _hasStoredAiResult,
  _detailAiCropInputMapChanged,
  _detailAiCropMetaMapChanged,
  detailAiState,
  _setDetailAiActiveService,
  _renderDetailAiTabs,
  _renderDetailAiResults,
}
