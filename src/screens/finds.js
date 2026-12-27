import { supabase } from '../supabase.js'
import { formatDate, formatTime, getLocale, t, tp } from '../i18n.js'
import { state } from '../state.js'
import { navigate } from '../router.js'
import { showToast } from '../toast.js'
import { fetchFirstImages, fetchCardImages } from '../images.js'
import { formatScientificName } from '../artsorakel.js'
import {
  loadObservationRedlistSummaries,
  renderIdentifyRedlistBadge,
} from '../ai-identification.js'
import {
  QUEUE_EVENT,
  IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE,
  PRIVACY_SLOT_LIMIT_USER_MESSAGE,
  deleteQueuedObservation,
  getQueuedObservations,
  hasActiveSyncPass,
  isImageTooLargeForPlanError,
  isPrivacySlotLimitError,
  recreateQueuedObservation,
  triggerSync,
} from '../sync-queue.js'
import { openFindDetail } from './find_detail.js'
import { imageHtml, wireImageFallback } from '../image-helpers.js'
import { openPreferredCamera } from '../camera-actions.js'
import { normalizeObservationVisibility } from '../visibility.js'
import { buildPeopleCard, loadPeopleSocialState, wireAvatarFallback, wirePeopleCardActions } from './people.js'
import { AUTH_STATE, getAuthState } from '../auth-state.js'
import { beginReauthentication } from '../reauth.js'
import { currentAccountGeneration } from '../account-transition.js'
import { isObservationUnidentified } from '../observation-identity.js'

// Field-offline UX (Stage C polish): when the app is revealed with a cached
// identity but no authoritative session for this launch, Finds must NOT run
// a remote loader that can never complete. See src/capabilities.js and
// PLAN-startup.md § field-offline UX + reconnect polish.
function _findsAuthMode() {
  const s = getAuthState()?.state
  if (s === AUTH_STATE.AUTHENTICATED_CACHED) return 'cached'
  if (s === AUTH_STATE.AUTHENTICATED_REAUTH_REQUIRED) return 'reauth'
  return 'online'
}
function _isOfflineFindsMode() {
  const m = _findsAuthMode()
  return m === 'cached' || m === 'reauth'
}


const _cache = {}   // scope → last successfully committed observations
const _cacheIdentity = {}
const FINDS_REVALIDATE_STALE_MS = 60_000
let _lastFindsWakeupAt = 0
let _findsWakeupPending = false
let _profileMap = {}
// User IDs already asked for in this profile-cache generation, whether or not
// a public profile row came back. Prevents re-requesting a user with no
// public profile on every page; reset together with `_profileMap`.
let _profileMapRequested = new Set()
let _pendingScrollRestore = null
const FINDS_PAGE_SIZE = 20
// Plan §3.1: prefetch the next page roughly one viewport ahead. The
// IntersectionObserver root margin is the plan's recommended starting value
// and is explicitly tunable after device QA. Environments without
// IntersectionObserver fall back to a viewport-derived scroll threshold; both
// are resolved through `_findsPrefetchDistancePx` so no value is duplicated.
const FINDS_PREFETCH_ROOT_MARGIN_PX = 1000
const FINDS_PREFETCH_FALLBACK_MIN_PX = 800
const FINDS_PREFETCH_FALLBACK_VIEWPORTS = 1.25
// Plan §3.1.1: the inline "Loading more finds…" line is shown only while the
// user is actually waiting at the loaded boundary — the end of the list is
// within this many pixels of the viewport bottom — never for a prefetch that
// lands before they arrive.
const FINDS_BOUNDARY_WAIT_PX = 64
const FINDS_SENTINEL_CLASS = 'finds-bottom-sentinel'
const FINDS_SENTINEL_LOADING_CLASS = 'finds-bottom-sentinel--loading'
const FINDS_SENTINEL_DONE_CLASS = 'finds-bottom-sentinel--done'
const FINDS_SEARCH_DEBOUNCE_MS = 250
const PULL_REFRESH_THRESHOLD = 72
const PULL_REFRESH_MAX = 112
const PULL_REFRESH_TOUCH_SLOP = 10
const FINDS_STATUS_STORAGE_KEY = 'sporely-finds-status'
const LEGACY_FINDS_DRAFT_ONLY_STORAGE_KEY = 'sporely-finds-draft-only'
const FINDS_STATUS_VALUES = new Set(['all', 'drafts', 'published'])
const FINDS_SORT_VALUES = new Set(['date', 'species'])
const FINDS_MINE_SCOPE_VALUES = new Set(['all', 'private', 'friends', 'public'])
const FINDS_FEED_SCOPE_VALUES = new Set(['all', 'followed', 'friends'])
const DRAFT_OLD_MS = 90 * 24 * 60 * 60 * 1000
const DRAFT_STALE_MS = 180 * 24 * 60 * 60 * 1000
let _pullTracking = false
let _pullStartX = 0
let _pullStartY = 0
let _pullDistance = 0
let _isRefreshing = false
let _queuedRefreshTimer = null
let _findsSearchDebounceTimer = null
let _findsDropdownOpenKey = null
let _loadFindsSeq = 0
let _findsRenderPromise = Promise.resolve(false)
// Serializes a whole load-more operation (fetch → enrich → append), which
// outlives the paging state's own `loadingMore` fetch guard. See
// _maybeLoadMoreFinds.
let _findsLoadMoreInFlight = false
// True only while a load-more is in flight AND the user has reached the loaded
// boundary (plan §3.1.1). Drives the inline sentinel indicator; cleared in
// `_maybeLoadMoreFinds`'s finally so it can never outlive the request.
let _findsWaitingAtBoundary = false
// Plan §3.1: one IntersectionObserver on the stable bottom sentinel. Created
// lazily against `#screen-finds`; `undefined` override means "use the
// platform constructor", `null` forces the scroll fallback (test seam).
let _findsPrefetchObserver = null
let _findsObservedSentinel = null
let _findsIntersectionObserverOverride = undefined
// Background enrichment tasks (red-list badges) still running; a test seam
// awaits them so late-arriving badges can be asserted deterministically.
const _findsBackgroundEnrichment = new Set()
// Describes the list currently committed to the DOM by a full render, so an
// incremental page append (plan §2.2) can tell whether it may extend that
// exact list or must fall back to a full render. Cleared at the start of
// every `_applyFilter()` and re-established only when a grouped render
// actually commits, so any empty/offline/loading/tiles state — or a render
// discarded by the guard — leaves it null and forces the safe path.
let _renderedFindsView = null
// Observations whose card thumbnails no longer match the database — photos
// added or deleted in the detail screen, crops persisted. A reconcile leaves
// every surviving card's DOM untouched (that is the point: no thumbnail
// flicker while typing a search), so without this the list keeps painting the
// pre-edit photo and count badge even after `loadFinds()` re-fetched the rows.
// Ids recorded here force the next render of a list containing them onto the
// full-render path, which re-fetches card images.
const _staleFindsImageIds = new Set()
let _findsInitialRenderLoadSeq = 0
let _findsTargetCardLoadedUserId = null
let _findsTargetCardLoadingUserId = null
let _findsTargetCardLoadPromise = null
const _findsPaging = {
  mine: _createPagingState(),
  feed: _createPagingState(),
  friends: _createPagingState(),
  public: _createPagingState(),
  user: _createPagingState(),
}

const MINE_SELECT = 'id, user_id, date, created_at, captured_at, genus, species, common_name, location, notes, uncertain, visibility, gps_latitude, gps_longitude, source_type, is_draft, location_precision, spore_statistics'
const MINE_SELECT_LEGACY = 'id, user_id, date, created_at, captured_at, genus, species, common_name, location, notes, uncertain, visibility, gps_latitude, gps_longitude, source_type, spore_statistics'
const FEED_SELECT = 'id, user_id, date, created_at, genus, species, common_name, location, notes, uncertain, visibility, gps_latitude, gps_longitude, is_draft, location_precision'
const FEED_SELECT_LEGACY = 'id, user_id, date, created_at, genus, species, common_name, location, notes, uncertain, visibility, gps_latitude, gps_longitude'
const OBSERVATION_SCOPES = new Set(['mine', 'feed', 'friends', 'public'])
const FINDS_PRIMARY_SCOPES = new Set(['mine', 'feed'])
const FINDS_MINE_SCOPES = new Set(['private', 'friends', 'public'])
const FINDS_FEED_SCOPES = new Set(['species', 'friends', 'public'])

export function createFindsRenderGuard() {
  let sequence = 0
  return {
    begin() {
      sequence += 1
      return sequence
    },
    invalidate() {
      sequence += 1
    },
    isCurrent(renderSequence) {
      return renderSequence === sequence
    },
  }
}

const _findsRenderGuard = createFindsRenderGuard()

function _createPagingState(searchKey = null) {
  return {
    nextOffset: 0,
    hasMore: true,
    loadingMore: false,
    // Only a successful authoritative first page initializes this generation.
    initialized: false,
    error: null,
    completedAt: 0,
    // The normalized search query this paging state's offset/cache are valid
    // for (plan §1.3). A fresh paging state is always tagged with the query
    // it was reset for, so a page fetched for one query can never be treated
    // as belonging to another once the visible query moves on.
    searchKey,
  }
}

function _pagingScopeKey(scope) {
  const normalized = String(scope || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(_findsPaging, normalized) ? normalized : 'mine'
}

function _getPagingState(scope) {
  const key = _pagingScopeKey(scope)
  if (!_findsPaging[key]) _findsPaging[key] = _createPagingState()
  return _findsPaging[key]
}

function _resetPagingState(scope, searchKey = null) {
  const key = _pagingScopeKey(scope)
  _findsPaging[key] = _createPagingState(searchKey)
  return _findsPaging[key]
}

function _pageRange(offset) {
  const from = Math.max(0, Number(offset) || 0)
  return { from, to: from + FINDS_PAGE_SIZE - 1 }
}

// Exported for tests (device-QA regression: remote-vs-remote likely-same
// collapse hid all but the last of several queued-offline observations).
export function _mergeFindsItems(scope, existingItems, incomingItems) {
  return _mergeFindsItemsWithDelta(scope, existingItems, incomingItems).merged
}

// The cached list order MUST mirror `_orderedFindsQuery` — `date` desc,
// `created_at` desc, `id` desc — because that is the order the server pages
// rows in. The merge previously sorted by `captured_at` first, a column the
// server does not order by at all (and which `FEED_SELECT` does not even
// fetch). The two orderings disagree whenever capture time and upload time
// disagree, which meant a page-2 row could legitimately sort above a page-1
// row: pagination boundaries did not match the visible list, and same-date
// rows were no longer contiguous, so the date grouping merged non-adjacent
// rows into one earlier group. Mirroring the server order fixes both, and is
// what lets a page be incorporated positionally instead of destructively.
//
// Postgres orders DESC with NULLS FIRST, so a row without a `date` sorts
// first here too. Queued/local rows have no `created_at` yet and fall back to
// their queue timestamp.
function _findsOrderTimestamp(obs) {
  const raw = obs?.created_at || obs?._queuedAt || obs?.captured_at || obs?.date || 0
  const ts = new Date(raw).getTime()
  return Number.isFinite(ts) ? ts : 0
}

// Exported as a test seam: the incremental append path's correctness depends
// on this comparator agreeing with the server's page order.
export function compareFindsListOrder(first, second) {
  const firstDate = String(first?.date || '')
  const secondDate = String(second?.date || '')
  if (firstDate !== secondDate) {
    if (!firstDate) return -1
    if (!secondDate) return 1
    return firstDate < secondDate ? 1 : -1
  }
  const timeOrder = _findsOrderTimestamp(second) - _findsOrderTimestamp(first)
  if (timeOrder) return timeOrder
  // Final tie-breaker, mirroring `.order('id', { ascending: false })`.
  // Observation ids are numeric, so compare them numerically when both are —
  // a plain string compare would order '9' above '10' and disagree with the
  // server for rows tied on both date and created_at.
  const firstId = String(first?.id ?? '')
  const secondId = String(second?.id ?? '')
  if (firstId === secondId) return 0
  const firstNum = Number(firstId)
  const secondNum = Number(secondId)
  if (firstId !== '' && secondId !== '' && Number.isFinite(firstNum) && Number.isFinite(secondNum)) {
    if (firstNum !== secondNum) return secondNum - firstNum
  }
  return firstId < secondId ? 1 : -1
}

// Stage 2 page-load return contract (plan §2.3): the merge already knows which
// incoming rows survived dedup, so the render layer must not have to
// rediscover the delta by diffing the full cache. `added` holds exactly the
// newly merged observations (deduped rows are not "added"); `appendedAtEnd`
// reports whether they happened to land as a contiguous suffix. The render
// layer does NOT depend on that being true — it inserts each new card at its
// own position — but it stays part of the contract because it is the
// difference between an ordinary tail append and an interleaved page.
export function _mergeFindsItemsWithDelta(scope, existingItems, incomingItems) {
  const merged = [...(existingItems || [])]
  const added = []
  const seenIds = new Set(merged.map(item => String(item?.id || '').trim()).filter(Boolean))
  for (const item of incomingItems || []) {
    if (!item) continue
    const itemId = String(item.id || '').trim()
    if (itemId && seenIds.has(itemId)) continue
    // Likely-same dedup exists ONLY to avoid showing a queued (pending)
    // card next to its just-synced remote row. It must never compare two
    // remote rows against each other: multiple offline captures share
    // date / empty taxon / null GPS and land within the 15-minute window,
    // so remote-vs-remote matching collapsed distinct observations into one
    // visible card (device QA: only the LAST of three queued finds shown).
    if (scope === 'mine' && merged.some(existing =>
      (existing?._pendingSync === true || item?._pendingSync === true)
      && _observationsLikelySame(existing, item))) continue
    merged.push(item)
    added.push(item)
    if (itemId) seenIds.add(itemId)
  }
  merged.sort(compareFindsListOrder)
  const addedSet = new Set(added)
  const suffix = merged.slice(merged.length - added.length)
  const appendedAtEnd = added.length === 0
    || (suffix.length === added.length && suffix.every(item => addedSet.has(item)))
  return { merged, added, appendedAtEnd }
}

function _findsCacheIdentity(scope) {
  // Search can narrow the committed rows locally; account/target/source cannot.
  return JSON.stringify([state.user?.id, scope === 'user' ? state.findsTargetUserId : null,
    scope === 'user' ? null : _findsSecondaryScope(scope),
    scope === 'mine' ? state.findsStatusFilter : null])
}

function _setFindsCache(scope, items) {
  _cacheIdentity[_pagingScopeKey(scope)] = _findsCacheIdentity(scope)
  _cache[_pagingScopeKey(scope)] = Array.isArray(items) ? items : []
}

// Test seams: expose the module-private cache/paging state read-only so
// regressions can assert on actual resulting row IDs and paging offsets
// (plan §1.6 correction) instead of only on query-builder call counts.
export function _getFindsCacheForTests(scope) {
  return _cache[_pagingScopeKey(scope)] || []
}

export function _getFindsPagingStateForTests(scope) {
  return _getPagingState(scope)
}

export function _getFindsProfileMapForTests() {
  return _profileMap
}

// Awaits every background (non-blocking) enrichment task currently running,
// so a test can assert on late-arriving red-list badges deterministically.
export function _awaitFindsBackgroundEnrichmentForTests() {
  return Promise.all([..._findsBackgroundEnrichment])
}

function _resetFindsProfileCache() {
  _profileMap = {}
  _profileMapRequested = new Set()
}

// The bottom sentinel is a single stable element that always closes a grouped
// list (plan §3.1): new cards are inserted before it, the prefetch observer
// watches it, and the footer states below are expressed as modifier classes
// plus text on that one node rather than by adding/removing elements
// (plan §3.1.1: one slot, no competing status element).
function _findsSentinelState(scope) {
  const paging = _getPagingState(scope)
  if (!paging.initialized) return { modifier: '', text: '' }
  if (_findsLoadMoreInFlight && _findsWaitingAtBoundary) {
    return { modifier: FINDS_SENTINEL_LOADING_CLASS, text: t('finds.loadingMore') }
  }
  if (!paging.hasMore && (_cache[_pagingScopeKey(scope)] || []).length) {
    return { modifier: FINDS_SENTINEL_DONE_CLASS, text: 'No more finds' }
  }
  return { modifier: '', text: '' }
}

function _findsFooterHtml(scope) {
  const { modifier, text } = _findsSentinelState(scope)
  return `<div class="${FINDS_SENTINEL_CLASS}${modifier ? ` ${modifier}` : ''}">${_esc(text)}</div>`
}

function _normalizeScope(scope) {
  if (scope === 'community') return 'public'
  return OBSERVATION_SCOPES.has(scope) ? scope : 'mine'
}

function _normalizeFindsSort(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'species') return 'species'
  return FINDS_SORT_VALUES.has(raw) ? raw : 'date'
}

export function normalizeFindsSort(value) {
  return _normalizeFindsSort(value)
}

export function getFindsSortOptions() {
  return [
    { value: 'date', label: t('finds.sortDate') || 'Date' },
    { value: 'species', label: t('finds.sortSpecies') || 'Species' },
  ]
}

function _findsStatusOptions() {
  return [
    { value: 'all', label: t('scope.all') || 'All' },
    { value: 'drafts', label: t('finds.drafts') || 'Drafts' },
    { value: 'published', label: t('finds.published') || 'Published' },
  ]
}

function _normalizeFindsPrimaryScope(scope) {
  const raw = String(scope || '').trim().toLowerCase()
  return FINDS_PRIMARY_SCOPES.has(raw) ? raw : 'feed'
}

function _normalizeFindsMineScope(scope) {
  const raw = String(scope || '').trim().toLowerCase()
  if (raw === 'species' || raw === 'followed') return 'public'
  return FINDS_MINE_SCOPE_VALUES.has(raw) ? raw : 'public'
}

function _normalizeFindsFeedScope(scope) {
  const raw = String(scope || '').trim().toLowerCase()
  if (raw === 'species') return 'followed'
  if (raw === 'public') return 'all'
  return FINDS_FEED_SCOPE_VALUES.has(raw) ? raw : 'all'
}

function _findsPrimaryScope() {
  return _normalizeFindsPrimaryScope(state.findsScopePrimary)
}

function _findsSecondaryScope(primary = _findsPrimaryScope()) {
  return primary === 'feed'
    ? _normalizeFindsFeedScope(state.findsFeedScope)
    : _normalizeFindsMineScope(state.findsMineScope)
}

function _normalizeSecondaryScopeForPrimary(primary, scope, fallback = '') {
  const normalized = String(scope || '').trim().toLowerCase()
  if (primary === 'feed') {
    const candidate = normalized === 'public' || normalized === 'species' || FINDS_FEED_SCOPE_VALUES.has(normalized)
      ? normalized
      : fallback
    return _normalizeFindsFeedScope(candidate || 'all')
  }
  return _normalizeFindsMineScope(FINDS_MINE_SCOPE_VALUES.has(normalized) ? normalized : (fallback || 'public'))
}

function _currentScope() {
  return state.findsTargetUserId ? 'user' : _findsPrimaryScope()
}

function _findsScopeOptionLabel(primary, scope) {
  const normalizedPrimary = _normalizeFindsPrimaryScope(primary)
  const normalizedScope = normalizedPrimary === 'feed'
    ? _normalizeFindsFeedScope(scope)
    : _normalizeFindsMineScope(scope)

  if (normalizedScope === 'all') {
    return t('scope.all') || 'All'
  }
  if (normalizedScope === 'followed') {
    return t('scope.followed') || 'Followed'
  }
  if (normalizedScope === 'friends') {
    return t('scope.friends') || 'Friends'
  }
  if (normalizedScope === 'public') {
    return t('scope.community') || 'Public'
  }
  if (normalizedScope === 'private') {
    return t('visibility.private') || 'Private'
  }
  return t('scope.all') || 'All'
}

export function getFindsScopeOptions(primary = _findsPrimaryScope()) {
  const normalizedPrimary = _normalizeFindsPrimaryScope(primary)
  const values = normalizedPrimary === 'feed'
    ? ['all', 'followed', 'friends']
    : ['all', 'private', 'friends', 'public']
  return values.map(value => ({ value, label: _findsScopeOptionLabel(normalizedPrimary, value) }))
}

export function getFindsEffectiveStatusFilter(primaryScope = _findsPrimaryScope(), statusFilter = state.findsStatusFilter) {
  return _normalizeFindsPrimaryScope(primaryScope) === 'feed'
    ? 'published'
    : _normalizeFindsStatusFilter(statusFilter)
}

export function isFeedPublicObservation(obs = {}, currentUserId = '') {
  const ownerId = String(obs?.user_id || '')
  const viewerId = String(currentUserId || '')
  return obs?.is_draft !== true
    && normalizeObservationVisibility(obs?.visibility) === 'public'
    && (!viewerId || ownerId !== viewerId)
}

function _ensureFeedSourcePagingBundle(feedPaging) {
  const target = feedPaging && typeof feedPaging === 'object' ? feedPaging : {}
  if (!target.sourcePaging || typeof target.sourcePaging !== 'object') {
    target.sourcePaging = _createFeedAllPagingState()
  }
  return target.sourcePaging
}

export function getFindsFeedSourcePagingState(feedPaging = {}, scope = 'all') {
  const rawScope = String(scope || '').trim().toLowerCase()
  const normalizedScope = _normalizeFindsFeedScope(scope)
  const bundle = _ensureFeedSourcePagingBundle(feedPaging)
  if (rawScope === 'public') return bundle.public
  if (normalizedScope === 'all') return bundle
  if (!bundle[normalizedScope]) bundle[normalizedScope] = _createPagingState()
  return bundle[normalizedScope]
}

export function shouldHideFindsStatusControl(currentScope = _currentScope()) {
  return String(currentScope || '').trim().toLowerCase() === 'user'
}

export function isFindsStatusControlDisabled(primaryScope = _findsPrimaryScope()) {
  return _normalizeFindsPrimaryScope(primaryScope) === 'feed'
}

function _findsScopeToastMessage(primary, scope) {
  const normalizedPrimary = _normalizeFindsPrimaryScope(primary)
  const normalizedScope = normalizedPrimary === 'feed'
    ? _normalizeFindsFeedScope(scope)
    : _normalizeFindsMineScope(scope)

  if (normalizedPrimary === 'feed') {
    switch (normalizedScope) {
      case 'all': return t('finds.toast.feedAll')
      case 'followed': return t('finds.toast.feedFollowed')
      case 'friends': return t('finds.toast.feedFriends')
      default: return t('finds.toast.feedAll')
    }
  }

  switch (normalizedScope) {
    case 'all': return t('finds.toast.mineAll')
    case 'private': return t('finds.toast.minePrivate')
    case 'friends': return t('finds.toast.mineFriends')
    case 'public': return t('finds.toast.minePublic')
    default: return t('finds.toast.mineAll')
  }
}

function _showFindsScopeHint() {
  showToast(_findsScopeToastMessage(_findsPrimaryScope(), _findsSecondaryScope()))
}

function _showFindsStatusHint(status) {
  const normalized = _normalizeFindsStatusFilter(status)
  const message = normalized === 'drafts'
    ? t('finds.toast.statusDrafts')
    : normalized === 'published'
      ? t('finds.toast.statusPublished')
      : t('finds.toast.statusAll')
  showToast(message)
}

function _showFindsSortHint(sort) {
  const normalized = _normalizeFindsSort(sort)
  showToast(normalized === 'species'
    ? t('finds.toast.sortSpecies')
    : t('finds.toast.sortDate'))
}

function _findsDropdownIds(key) {
  return {
    control: `finds-${key}-control`,
    button: `finds-${key}-button`,
    prefix: `finds-${key}-button-prefix`,
    value: `finds-${key}-button-value`,
    menu: `finds-${key}-menu`,
  }
}

function _findsDropdownCurrentValue(key) {
  const primary = _findsPrimaryScope()
  if (key === 'scope') return _findsSecondaryScope(primary)
  if (key === 'status') return getFindsEffectiveStatusFilter(primary, state.findsStatusFilter)
  if (key === 'sort') return _findsSort()
  return ''
}

function _findsDropdownOptions(key) {
  const primary = _findsPrimaryScope()
  if (key === 'scope') return getFindsScopeOptions(primary)
  if (key === 'status') return _findsStatusOptions()
  if (key === 'sort') return getFindsSortOptions()
  return []
}

function _findsDropdownShouldHide(key) {
  if (key === 'scope') return _currentScope() === 'user'
  if (key === 'status') return shouldHideFindsStatusControl(_currentScope())
  return false
}

function _findsDropdownShouldDisable(key) {
  // Field-offline: the scope/status/sort dropdowns act on the remote
  // dataset that cannot load in cached/reauth mode — and the visibility
  // 'scope' filter could hide the queued cards that ARE the primary offline
  // content. Disable all three (Mine/Feed tabs, view toggle and search stay
  // usable — they operate on local content). Re-enabled automatically on
  // the next loadFinds() after the state returns to COMPLETE.
  if (_isOfflineFindsMode()) return true
  if (key === 'status') return isFindsStatusControlDisabled(_findsPrimaryScope())
  return false
}

function _renderFindsDropdownControl(key) {
  const ids = _findsDropdownIds(key)
  const control = document.getElementById(ids.control)
  const button = document.getElementById(ids.button)
  const prefixEl = document.getElementById(ids.prefix)
  const valueEl = document.getElementById(ids.value)
  const menu = document.getElementById(ids.menu)
  if (!control || !button || !prefixEl || !valueEl || !menu) return

  const hidden = _findsDropdownShouldHide(key)
  control.hidden = hidden
  if (hidden) {
    if (_findsDropdownOpenKey === key) _findsDropdownOpenKey = null
    control.classList.remove('is-open')
    control.classList.remove('is-disabled')
    button.setAttribute('aria-expanded', 'false')
    button.disabled = true
    button.setAttribute('aria-disabled', 'true')
    menu.hidden = true
    return
  }

  const options = _findsDropdownOptions(key)
  const currentValue = _findsDropdownCurrentValue(key)
  const currentOption = options.find(option => option.value === currentValue) || options[0] || null
  const disabled = _findsDropdownShouldDisable(key)
  const isOpen = !disabled && _findsDropdownOpenKey === key
  prefixEl.textContent = key === 'scope'
    ? t('finds.scope') || 'Scope'
    : key === 'status'
      ? t('finds.status') || 'Status'
      : t('finds.sort') || 'Sort'
  valueEl.textContent = currentOption?.label || ''
  button.disabled = disabled
  button.setAttribute('aria-disabled', disabled ? 'true' : 'false')
  button.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
  control.classList.toggle('is-open', isOpen)
  control.classList.toggle('is-disabled', disabled)
  if (disabled && _findsDropdownOpenKey === key) _findsDropdownOpenKey = null
  menu.hidden = !isOpen

  menu.innerHTML = options.map(option => {
    const active = option.value === currentValue
    return `
      <button type="button" class="finds-dropdown-menu-item${active ? ' is-active' : ''}" data-finds-dropdown-value="${_esc(option.value)}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}">
        <span class="finds-dropdown-menu-item-label">${_esc(option.label)}</span>
        <span class="finds-dropdown-menu-item-check" aria-hidden="true"></span>
      </button>
    `
  }).join('')

  menu.querySelectorAll('[data-finds-dropdown-value]').forEach(item => {
    item.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      _selectFindsDropdownValue(key, item.dataset.findsDropdownValue)
    })
  })
}

function _syncFindsDropdownControls() {
  _renderFindsDropdownControl('scope')
  _renderFindsDropdownControl('status')
  _renderFindsDropdownControl('sort')
}

globalThis.__syncFindsDropdownControls = _syncFindsDropdownControls

function _closeFindsDropdowns() {
  _findsDropdownOpenKey = null
  _syncFindsDropdownControls()
}

function _toggleFindsDropdown(key) {
  if (_findsDropdownShouldHide(key) || _findsDropdownShouldDisable(key)) return
  _findsDropdownOpenKey = _findsDropdownOpenKey === key ? null : key
  _syncFindsDropdownControls()
}

export function _selectFindsDropdownValue(key, value) {
  if (!key) return

  if (key === 'scope') {
    _setFindsSecondaryScope(value)
    _closeFindsDropdowns()
    _showFindsScopeHint()
    if (_findsPrimaryScope() === 'feed') {
      void loadFinds()
    } else {
      _applyFilter()
      requestFindsRefresh(0)
    }
    return
  }

  if (key === 'status') {
    _setFindsStatusFilter(value, { persist: true })
    _closeFindsDropdowns()
    _showFindsStatusHint(value)
    _applyFilter()
    if (_findsPrimaryScope() === 'mine') requestFindsRefresh(0)
    return
  }

  if (key === 'sort') {
    _setFindsSort(value)
    _closeFindsDropdowns()
    _applyFilter()
  }
}

function _bindFindsDropdownDismiss() {
  if (document.body?.dataset?.findsDropdownDismissBound === 'true') return
  if (document.body) document.body.dataset.findsDropdownDismissBound = 'true'

  document.addEventListener('click', event => {
    if (event.target.closest('.finds-status-control')) return
    _closeFindsDropdowns()
  })

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') _closeFindsDropdowns()
  })
}

function _setFindsPrimaryScope(primary, options = {}) {
  const nextPrimary = _normalizeFindsPrimaryScope(primary)
  const previousPrimary = _findsPrimaryScope()
  const previousSecondary = _findsSecondaryScope(previousPrimary)
  state.findsScopePrimary = nextPrimary
  const preservedSecondary = options.secondaryScope !== undefined
    ? options.secondaryScope
    : previousSecondary
  if (nextPrimary === 'feed') {
    state.findsFeedScope = _normalizeSecondaryScopeForPrimary('feed', preservedSecondary, state.findsFeedScope || 'all')
  } else {
    state.findsMineScope = _normalizeSecondaryScopeForPrimary('mine', preservedSecondary, state.findsMineScope || 'public')
  }
}

function _setFindsSecondaryScope(scope, options = {}) {
  const primary = _findsPrimaryScope()
  const normalized = String(scope || '').trim().toLowerCase()
  if (primary === 'feed') {
    state.findsFeedScope = _normalizeSecondaryScopeForPrimary('feed', normalized, state.findsFeedScope || 'all')
  } else {
    state.findsMineScope = _normalizeSecondaryScopeForPrimary('mine', normalized, state.findsMineScope || 'public')
  }
  if (options.notify !== false) _showFindsScopeHint()
}

function _setFindsSort(sort, options = {}) {
  const normalized = _normalizeFindsSort(sort)
  state.findsSort = normalized
  state.findsGroupBySpecies = normalized === 'species'
  if (options.notify !== false) _showFindsSortHint(normalized)
}

function _findsSort() {
  return _normalizeFindsSort(state.findsSort || (state.findsGroupBySpecies ? 'species' : 'date'))
}

export function classifyDraftAge(obs = {}, now = Date.now()) {
  if (obs?.is_draft !== true) return 'published'
  const sourceValue = obs?.created_at || obs?.date || ''
  const timestamp = Date.parse(sourceValue)
  if (!Number.isFinite(timestamp)) return 'active'
  const age = Number(now) - timestamp
  if (!Number.isFinite(age) || age < 0) return 'active'
  if (age >= DRAFT_STALE_MS) return 'stale'
  if (age >= DRAFT_OLD_MS) return 'old'
  return 'active'
}

function _normalizeFindsTargetUsername(value, userId = '') {
  const raw = String(value || '').trim().replace(/^@+/, '')
  if (!raw) return null

  const shortId = String(userId || '').trim().replace(/-/g, '').slice(0, 8).toLowerCase()
  const normalized = raw.toLowerCase()
  if (normalized === 'user') return null
  if (shortId && normalized === `user ${shortId}`) return null

  return raw
}

function _normalizeFindsTargetDisplayName(value, userId = '', username = '') {
  const raw = String(value || '').trim()
  if (!raw) return null

  const shortId = String(userId || '').trim().replace(/-/g, '').slice(0, 8).toLowerCase()
  const normalized = raw.replace(/^@+/, '').trim().toLowerCase()
  if (normalized === 'user') return null
  if (shortId && normalized === `user ${shortId}`) return null

  const normalizedUsername = String(username || '').trim().replace(/^@+/, '').toLowerCase()
  if (normalizedUsername && normalized === normalizedUsername) return null

  return raw
}

function _normalizeFindsTargetBio(value) {
  const raw = String(value || '').trim()
  return raw || null
}

function _normalizeFindsTargetAvatarUrl(value) {
  const raw = String(value || '').trim()
  return /^https?:\/\//i.test(raw) ? raw : ''
}

function _normalizeFindsStatusFilter(value) {
  const raw = String(value || '').trim().toLowerCase()
  return FINDS_STATUS_VALUES.has(raw) ? raw : 'all'
}

function _loadStatusFilterPreference() {
  try {
    const raw = globalThis.localStorage?.getItem(FINDS_STATUS_STORAGE_KEY)
    const normalized = _normalizeFindsStatusFilter(raw)
    if (normalized !== 'all' || raw === 'all') return normalized

    const legacy = globalThis.localStorage?.getItem(LEGACY_FINDS_DRAFT_ONLY_STORAGE_KEY)
    if (legacy === 'true') return 'drafts'
    if (legacy === 'false') return 'all'
    return 'all'
  } catch (_) {
    return 'all'
  }
}

function _saveStatusFilterPreference(status) {
  try {
    globalThis.localStorage?.setItem(FINDS_STATUS_STORAGE_KEY, _normalizeFindsStatusFilter(status))
  } catch (_) {}
}

export function isPublicVisibleObservation(obs, viewerId = state.user?.id) {
  const visibility = normalizeObservationVisibility(obs?.visibility)
  if (obs?.is_draft === true) return false
  if (visibility !== 'public') return false
  return String(obs?.user_id || '') !== String(viewerId || '')
}

export function matchesFindsStatus(obs, status = 'all') {
  const normalized = _normalizeFindsStatusFilter(status)
  if (normalized === 'drafts') return obs?.is_draft === true
  if (normalized === 'published') return obs?.is_draft !== true
  return true
}

function _formatFindsDateTime(value) {
  if (value == null || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return `${formatDate(date, { day: 'numeric', month: 'short', year: 'numeric' })} · ${formatTime(date, { hour: '2-digit', minute: '2-digit' })}`
}

export function formatFindsDateTimeLabel(obs = {}) {
  for (const value of [obs?.captured_at, obs?.created_at]) {
    const label = _formatFindsDateTime(value)
    if (label) return label
  }
  // Non-owner views intentionally hide timestamps but retain the observation
  // date. Keep that calendar date independent of the viewer's time zone and
  // do not invent a capture time from a missing timestamp.
  const dateOnly = typeof obs?.date === 'string' ? obs.date : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return null
  const date = new Date(`${dateOnly}T12:00:00`)
  if (Number.isNaN(date.getTime())
      || date.getFullYear() !== Number(dateOnly.slice(0, 4))
      || date.getMonth() + 1 !== Number(dateOnly.slice(5, 7))
      || date.getDate() !== Number(dateOnly.slice(8, 10))) return null
  return formatDate(date, { day: 'numeric', month: 'short', year: 'numeric' })
}

function _findsCardMetaLeadHtml(obs = {}, loc = '') {
  if (obs._pendingSync) {
    return `<span class="find-card-loc-text">${_esc(_pendingStatusText(obs))}</span>`
  }

  const locationLabel = String(loc || '').trim()
  const dateTimeLabel = formatFindsDateTimeLabel(obs)
  const segments = []

  if (locationLabel) {
    segments.push(`<span class="find-card-meta-item"><svg class="find-card-meta-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg><span class="find-card-loc-text">${_esc(locationLabel)}</span></span>`)
  }

  if (dateTimeLabel) {
    segments.push(`<span class="find-card-meta-item"><svg class="find-card-meta-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><span class="find-card-loc-text">${_esc(dateTimeLabel)}</span></span>`)
  }

  return segments.length ? `<span class="find-card-meta">${segments.join('')}</span>` : ''
}

function _composeFindsTargetPerson(source = {}) {
  const userId = String(source.userId || state.findsTargetUserId || '').trim()
  if (!userId) return null

  const username = _normalizeFindsTargetUsername(
    source.username !== undefined ? source.username : state.findsTargetUsername,
    userId
  )
  const displayName = _normalizeFindsTargetDisplayName(
    source.displayName !== undefined ? source.displayName : state.findsTargetDisplayName,
    userId,
    username
  )
  const avatarUrl = _normalizeFindsTargetAvatarUrl(
    source.avatarUrl !== undefined ? source.avatarUrl : state.findsTargetAvatarUrl
  )
  const bio = _normalizeFindsTargetBio(
    source.bio !== undefined ? source.bio : state.findsTargetBio
  )
  const finds = Number(source.finds !== undefined ? source.finds : state.findsTargetFinds)
  const species = Number(source.species !== undefined ? source.species : state.findsTargetSpecies)
  const spores = Number(source.spores !== undefined ? source.spores : state.findsTargetSpores)
  const relationshipSource = source.relationship !== undefined
    ? source.relationship
    : state.findsTargetRelationship
  const relationship = relationshipSource && typeof relationshipSource === 'object'
    ? {
        friendStatus: relationshipSource.friendStatus || null,
        following: relationshipSource.following === true,
      }
    : null

  return {
    user_id: userId,
    username,
    display_name: displayName,
    avatar_url: avatarUrl,
    bio,
    finds: Number.isFinite(finds) ? finds : 0,
    species: Number.isFinite(species) ? species : 0,
    spores: Number.isFinite(spores) ? spores : 0,
    relationship,
  }
}

function _findsTargetPreviewData() {
  if (!state.findsTargetSummaryLoaded) return null
  return _composeFindsTargetPerson()
}

function _renderFindsTargetCard(root, person) {
  if (!root) return
  root.innerHTML = person
    ? buildPeopleCard(person)
    : `<div class="people-empty" style="padding: 8px 0;">${_esc(t('common.loading'))}</div>`
  if (person) {
    wireAvatarFallback(root)
    wirePeopleCardActions(root)
  }
}

async function _loadFindsTargetCard(userId) {
  const targetUserId = String(userId || '').trim()
  const root = document.getElementById('finds-user-card-root')
  if (!targetUserId || !root) return
  if (state.findsTargetSummaryComplete && _findsTargetCardLoadedUserId === targetUserId) return
  if (_findsTargetCardLoadingUserId === targetUserId && _findsTargetCardLoadPromise) return _findsTargetCardLoadPromise

  _findsTargetCardLoadingUserId = targetUserId
  const loadPromise = (async () => {
    const [profileRes, statsRes, relationshipMap] = await Promise.all([
      supabase
        .from('public_profiles')
        .select('id, username, display_name, avatar_url, bio')
        .eq('id', targetUserId)
        .maybeSingle(),
      supabase.rpc('get_person_stats', { p_user_id: targetUserId }),
      loadPeopleSocialState([targetUserId]),
    ])

    if (_currentScope() !== 'user' || String(state.findsTargetUserId || '') !== targetUserId) return

    const profile = profileRes?.data || null
    const statsRow = Array.isArray(statsRes?.data) ? (statsRes.data[0] || null) : (statsRes?.data || null)
    const signedAvatarUrl = profile?.avatar_url && /^https?:\/\//i.test(String(profile.avatar_url))
      ? String(profile.avatar_url)
      : ''
    const signedStateAvatarUrl = state.findsTargetAvatarUrl && /^https?:\/\//i.test(String(state.findsTargetAvatarUrl))
      ? String(state.findsTargetAvatarUrl)
      : ''
    const avatarUrl = signedAvatarUrl || signedStateAvatarUrl || ''

    let person = _composeFindsTargetPerson({
      userId: targetUserId,
      username: profile?.username !== undefined ? profile.username : state.findsTargetUsername,
      displayName: profile?.display_name !== undefined ? profile.display_name : state.findsTargetDisplayName,
      avatarUrl,
      bio: profile?.bio !== undefined ? profile.bio : state.findsTargetBio,
      finds: statsRow?.public_find_count !== undefined ? Number(statsRow.public_find_count) : state.findsTargetFinds,
      species: statsRow?.public_species_count !== undefined ? Number(statsRow.public_species_count) : state.findsTargetSpecies,
      spores: statsRow?.public_spore_count !== undefined ? Number(statsRow.public_spore_count) : state.findsTargetSpores,
      relationship: state.findsTargetRelationship,
    })

    if (!person) {
      person = _composeFindsTargetPerson()
    }

    if (!person) return
    person.relationship = relationshipMap?.[targetUserId] || { friendStatus: null, following: false }

    state.findsTargetUsername = person.username
    state.findsTargetDisplayName = person.display_name
    state.findsTargetAvatarUrl = person.avatar_url
    state.findsTargetBio = person.bio
    state.findsTargetFinds = person.finds
    state.findsTargetSpecies = person.species
    state.findsTargetSpores = person.spores
    state.findsTargetSummaryLoaded = true
    state.findsTargetSummaryComplete = true
    _findsTargetCardLoadedUserId = targetUserId
    _renderFindsTargetCard(root, person)
  })().catch(error => {
    if (import.meta.env?.DEV) {
      console.warn('[finds-user-card] could not hydrate target user', {
        userId: targetUserId,
        error,
      })
    }
    const fallback = _composeFindsTargetPerson()
    if (fallback && _currentScope() === 'user' && String(state.findsTargetUserId || '') === targetUserId) {
      _renderFindsTargetCard(root, fallback)
    }
  }).finally(() => {
    if (_findsTargetCardLoadingUserId === targetUserId) _findsTargetCardLoadingUserId = null
    if (_findsTargetCardLoadPromise === loadPromise) _findsTargetCardLoadPromise = null
  })

  _findsTargetCardLoadPromise = loadPromise
  return loadPromise
}

function _isPhase7ColumnError(error) {
  const message = String(error?.message || '').toLowerCase()
  return !!error && (message.includes('is_draft') || message.includes('location_precision'))
}

async function _withPhase7Fallback(makeQuery, columns, legacyColumns) {
  const result = await makeQuery(columns)
  if (_isPhase7ColumnError(result.error)) return makeQuery(legacyColumns)
  return result
}

function _formatFingerprintCoord(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return ''
  return num.toFixed(5)
}

function _normalizeObservationText(value) {
  return String(value || '').trim().toLowerCase()
}

function _observationMatchKey(obs) {
  if (!obs) return ''
  return [
    obs.user_id || '',
    obs.source_type || '',
    obs.date || '',
    obs.genus || '',
    obs.species || '',
    obs.common_name || '',
    normalizeObservationVisibility(obs.visibility),
    _formatFingerprintCoord(obs.gps_latitude),
    _formatFingerprintCoord(obs.gps_longitude),
  ].join('|')
}

function _observationTimeMs(obs) {
  const raw = obs?.captured_at || obs?.created_at || obs?._queuedAt || obs?.date || 0
  const ms = new Date(raw).getTime()
  return Number.isFinite(ms) ? ms : 0
}

function _observationsLikelySame(queuedObs, syncedObs) {
  if (!queuedObs || !syncedObs) return false
  if (queuedObs._remoteObservationId && String(queuedObs._remoteObservationId) === String(syncedObs.id)) return true
  
  if (_observationMatchKey(queuedObs) !== _observationMatchKey(syncedObs)) return false

  const queuedLocation = _normalizeObservationText(queuedObs.location)
  const syncedLocation = _normalizeObservationText(syncedObs.location)
  if (queuedLocation && syncedLocation && queuedLocation !== syncedLocation) return false

  const queuedNotes = _normalizeObservationText(queuedObs.notes)
  const syncedNotes = _normalizeObservationText(syncedObs.notes)
  if (queuedNotes && syncedNotes && queuedNotes !== syncedNotes) return false

  const queuedTime = _observationTimeMs(queuedObs)
  const syncedTime = _observationTimeMs(syncedObs)
  if (!queuedTime || !syncedTime) return true

  return Math.abs(queuedTime - syncedTime) <= 15 * 60 * 1000
}

function _setRefreshIndicator(distance = 0, stateName = 'idle') {
  const wrap = document.getElementById('finds-refresh')
  const label = document.getElementById('finds-refresh-label')
  if (!wrap || !label) return

  wrap.style.height = distance > 0 ? `${Math.round(distance)}px` : '0px'
  wrap.dataset.state = stateName
  label.textContent = t(
    stateName === 'refreshing'
      ? 'finds.refreshing'
      : stateName === 'ready'
        ? 'finds.releaseToRefresh'
        : 'finds.pullToRefresh'
  )
}

// Manual recovery signal (QA round 3): a pull-to-refresh while the app is in
// a cached/reauth state previously did nothing (the offline shell re-rendered
// and triggerSync was capability-denied). It now asks main.js for a
// connectivity revalidation through this event — the SAME deduped,
// capability-gated pipeline as every other reconnect trigger. It cannot
// bypass auth gates: if the device is genuinely offline the revalidation
// fails and the offline queue view simply remains; if it succeeds, the
// CACHED→COMPLETE transition itself refreshes Finds and drains the queue.
export const CONNECTIVITY_REVALIDATION_REQUEST_EVENT = 'sporely-connectivity-revalidation-request'

function _requestManualConnectivityRevalidation(reason) {
  try {
    // force: true — an explicit user pull may retry immediately even if a
    // recent automatic watchdog attempt failed (bypasses only the attempt
    // throttle; the auth gates and single-flight guard still apply). The
    // probe goes DIRECTLY to the backend — no Network.getStatus/onLine
    // prerequisite.
    window.dispatchEvent(new CustomEvent(CONNECTIVITY_REVALIDATION_REQUEST_EVENT, { detail: { reason, force: true } }))
  } catch (err) {
    console.warn('manual connectivity revalidation dispatch failed:', err)
  }
}

async function _refreshFindsFeed() {
  if (_isRefreshing) return
  _isRefreshing = true
  _setRefreshIndicator(56, 'refreshing')
  try {
    if (_isOfflineFindsMode()) {
      _requestManualConnectivityRevalidation('finds-pull-refresh')
    }
    try {
      await loadFinds()
    } catch (error) {
      console.warn('Finds refresh load failed:', error)
    }
  } finally {
    void triggerSync().catch(error => {
      console.warn('Background sync during finds refresh failed:', error)
    })
    _isRefreshing = false
    _pullDistance = 0
    _setRefreshIndicator(0, 'idle')
  }
}

function _bindPullToRefresh() {
  const screen = document.getElementById('screen-finds')
  if (!screen || screen.dataset.pullRefreshBound === 'true') return
  screen.dataset.pullRefreshBound = 'true'

  screen.addEventListener('touchstart', event => {
    if (_isRefreshing) return
    if (event.touches.length !== 1) return
    if (screen.scrollTop > 0) return
    if (event.target.closest('input, textarea, select, button, a, label')) return
    if (event.target.closest('.finds-header, .scope-tabs, .finds-topbar, .finds-refresh')) return

    _pullTracking = true
    _pullStartX = event.touches[0].clientX
    _pullStartY = event.touches[0].clientY
    _pullDistance = 0
  }, { passive: true })

  screen.addEventListener('touchmove', event => {
    if (!_pullTracking || _isRefreshing) return
    if (screen.scrollTop > 0) {
      _pullTracking = false
      _pullDistance = 0
      _setRefreshIndicator(0, 'idle')
      return
    }

    const deltaX = event.touches[0].clientX - _pullStartX
    const deltaY = event.touches[0].clientY - _pullStartY
    if (Math.abs(deltaX) > Math.abs(deltaY)) {
      _pullTracking = false
      _pullDistance = 0
      _setRefreshIndicator(0, 'idle')
      return
    }
    if (deltaY <= 0) {
      _pullDistance = 0
      _setRefreshIndicator(0, 'idle')
      return
    }
    if (deltaY < PULL_REFRESH_TOUCH_SLOP) return

    event.preventDefault()
    _pullDistance = Math.min(PULL_REFRESH_MAX, deltaY * 0.5)
    _setRefreshIndicator(
      _pullDistance,
      _pullDistance >= PULL_REFRESH_THRESHOLD ? 'ready' : 'idle'
    )
  }, { passive: false })

  function _finishPull() {
    if (!_pullTracking) return
    _pullTracking = false
    if (_pullDistance >= PULL_REFRESH_THRESHOLD) {
      void _refreshFindsFeed()
      return
    }
    _pullDistance = 0
    _setRefreshIndicator(0, 'idle')
  }

  screen.addEventListener('touchend', _finishPull)
  screen.addEventListener('touchcancel', _finishPull)
}

function _bindInfiniteScroll() {
  const screen = document.getElementById('screen-finds')
  if (!screen || screen.dataset.infiniteScrollBound === 'true') return
  screen.dataset.infiniteScrollBound = 'true'

  _ensureFindsPrefetchObserver(screen)

  let scheduled = false
  const checkBottom = () => {
    scheduled = false
    _handleFindsScroll()
  }

  screen.addEventListener('scroll', () => {
    if (scheduled) return
    scheduled = true
    window.requestAnimationFrame(checkBottom)
  }, { passive: true })
}

// ── Prefetch geometry and observer (plan §3.1) ────────────────────────────────

function _findsIntersectionObserverCtor() {
  if (_findsIntersectionObserverOverride !== undefined) return _findsIntersectionObserverOverride
  return typeof globalThis.IntersectionObserver === 'function' ? globalThis.IntersectionObserver : null
}

function _findsPrefetchObserverAvailable() {
  return _findsIntersectionObserverCtor() !== null
}

// Test seam: inject a stub IntersectionObserver constructor (`null` forces the
// scroll fallback, `undefined` restores the platform lookup). Any observer
// built against a previous document is dropped.
export function _setFindsIntersectionObserverForTests(ctor) {
  _findsIntersectionObserverOverride = ctor
  _findsPrefetchObserver?.disconnect?.()
  _findsPrefetchObserver = null
  _findsObservedSentinel = null
}

function _findsDistanceFromBottom(scroller) {
  const scrollHeight = Number(scroller?.scrollHeight) || 0
  const scrollTop = Number(scroller?.scrollTop) || 0
  const clientHeight = Number(scroller?.clientHeight) || 0
  return scrollHeight - (scrollTop + clientHeight)
}

// The single source of the prefetch lead distance. With IntersectionObserver
// it is the observer's root margin; without it, a viewport-derived threshold
// (`max(800px, 1.25 × viewport)`) replaces the old fixed 240 px. Exported as a
// test seam.
export function _findsPrefetchDistancePx(scroller, { hasObserver = _findsPrefetchObserverAvailable() } = {}) {
  if (hasObserver) return FINDS_PREFETCH_ROOT_MARGIN_PX
  const clientHeight = Number(scroller?.clientHeight) || 0
  return Math.max(FINDS_PREFETCH_FALLBACK_MIN_PX, FINDS_PREFETCH_FALLBACK_VIEWPORTS * clientHeight)
}

// Exported as a test seam.
export function _findsShouldPrefetch(scroller, options = {}) {
  return _findsDistanceFromBottom(scroller) <= _findsPrefetchDistancePx(scroller, options)
}

function _findsUserAtBoundary(scroller) {
  return _findsDistanceFromBottom(scroller) <= FINDS_BOUNDARY_WAIT_PX
}

function _ensureFindsPrefetchObserver(scroller) {
  if (_findsPrefetchObserver) return _findsPrefetchObserver
  const Observer = _findsIntersectionObserverCtor()
  if (!Observer || !scroller) return null
  _findsPrefetchObserver = new Observer(entries => {
    // A notification is only meaningful for the sentinel currently in the
    // list and the paging generation it was issued in. Both are captured here
    // and re-validated inside `_maybeLoadMoreFinds` after it has waited for
    // pending renders, so a report from a replaced sentinel, or one that sat
    // across a query/scope reset, can never bypass the geometry gate for a
    // context it was not observing.
    const sentinel = _findsObservedSentinel
    if (!sentinel) return
    if (!(entries || []).some(entry => entry?.isIntersecting && entry.target === sentinel)) return
    void _maybeLoadMoreFinds({ fromObserver: true, observerSentinel: sentinel, observerLoadSeq: _loadFindsSeq })
  }, {
    root: scroller,
    rootMargin: `${FINDS_PREFETCH_ROOT_MARGIN_PX}px 0px`,
    threshold: 0,
  })
  return _findsPrefetchObserver
}

// Point the observer at whatever sentinel the list currently holds. A full
// render replaces the node (`list.innerHTML = …`), an incremental append keeps
// it; either way this is idempotent and cheap, so it runs after every render
// commit. Exported as a test seam.
export function _syncFindsSentinelObserver() {
  const doc = globalThis.document
  if (!doc?.getElementById) return false
  const scroller = doc.getElementById('screen-finds')
  const observer = _ensureFindsPrefetchObserver(scroller)
  if (!observer) return false
  const list = doc.getElementById('finds-list')
  const sentinel = list?.querySelector?.(`.${FINDS_SENTINEL_CLASS}`) || null
  if (sentinel === _findsObservedSentinel) return true
  if (_findsObservedSentinel) observer.unobserve(_findsObservedSentinel)
  _findsObservedSentinel = sentinel
  if (sentinel) observer.observe(sentinel)
  return true
}

// IntersectionObserver reports *changes*: if the sentinel is still inside the
// root margin after an append (a short page, a compact view), no new callback
// would ever arrive. Re-observing queues a fresh initial notification with the
// sentinel's current state, which is exactly the "request another page only if
// the viewport still requires it" check plan §3.2 asks for.
function _rearmFindsSentinelObserver() {
  if (!_findsPrefetchObserver || !_findsObservedSentinel) return false
  _findsPrefetchObserver.unobserve(_findsObservedSentinel)
  _findsPrefetchObserver.observe(_findsObservedSentinel)
  return true
}

// The rAF-throttled scroll handler body. With an observer available it only
// maintains the boundary indicator (and, as a safety net, asks for a page when
// the user is at the very end); without one it is the prefetch trigger.
// Exported as a test seam.
export function _handleFindsScroll() {
  const scroller = document.getElementById('screen-finds')
  if (!scroller) return
  const atBoundary = _findsUserAtBoundary(scroller)
  // Both directions: the indicator follows the user while the request is in
  // flight — on when they reach the boundary, off again if they scroll back
  // up past it — rather than latching until the page lands.
  if (_findsLoadMoreInFlight) _setFindsLoadingMoreIndicator(atBoundary)
  if (!_findsPrefetchObserverAvailable() || atBoundary) void _maybeLoadMoreFinds()
}

function _setFindsLoadingMoreIndicator(visible) {
  if (_findsWaitingAtBoundary === visible) return
  _findsWaitingAtBoundary = visible
  const list = globalThis.document?.getElementById?.('finds-list')
  if (list) _updateFindsFooter(list, _currentScope(), { insert: false })
}

// ── Init (once at boot) ───────────────────────────────────────────────────────

export function initFinds() {
  state.findsStatusFilter = _loadStatusFilterPreference()
  _syncScopeControls()
  _syncStatusSelect()
  _syncSortSelect()
  _bindFindsDropdownDismiss()
  if (screen.orientation && screen.orientation.lock) {
    screen.orientation.lock('portrait').catch(() => {});
  }
  _bindPullToRefresh()
  _bindInfiniteScroll()
  document.getElementById('finds-fab')
    .addEventListener('click', openPreferredCamera)

  // The reauth note (and its button) is re-created by every list re-render,
  // so bind the recovery action by delegation on the stable list container.
  document.getElementById('finds-list')?.addEventListener('click', e => {
    if (e.target?.closest?.('#finds-retry-btn')) requestFindsRefresh(0)
    if (e.target?.closest?.('#finds-reauth-btn')) {
      beginReauthentication(state.user?.email || '')
    }
  })

  // Search bar
  const searchBtn   = document.getElementById('finds-search-btn')
  const searchBar   = document.getElementById('finds-search-bar')
  const searchInput = document.getElementById('finds-search-input')
  const clearBtn    = document.getElementById('finds-search-clear')

  searchBtn.addEventListener('click', () => {
    const open = searchBar.classList.toggle('open')
    if (open) {
      if (state.searchQuery) searchInput.value = state.searchQuery
      searchInput.focus()
    } else {
      searchInput.value = ''
      state.searchQuery = ''
      _applyFilter()
      _cancelFindsSearchDebounce()
      void _reloadFindsForSearch()
    }
  })

  searchInput.addEventListener('input', () => {
    _handleFindsSearchInput(searchInput.value)
  })

  clearBtn.addEventListener('click', () => {
    searchInput.value = ''
    state.searchQuery = ''
    _applyFilter()
    _cancelFindsSearchDebounce()
    void _reloadFindsForSearch()
    searchInput.focus()
  })

  // View toggle
  document.getElementById('finds-view-cards').addEventListener('click', () => {
    _setFindsView('cards')
  })
  document.getElementById('finds-view-two').addEventListener('click', () => {
    _setFindsView('two')
  })
  document.getElementById('finds-view-three').addEventListener('click', () => {
    _setFindsView('three')
  })
  document.getElementById('finds-scope-button')?.addEventListener('click', event => {
    event.preventDefault()
    _toggleFindsDropdown('scope')
  })
  document.getElementById('finds-status-button')?.addEventListener('click', event => {
    event.preventDefault()
    _toggleFindsDropdown('status')
  })
  document.getElementById('finds-sort-button')?.addEventListener('click', event => {
    event.preventDefault()
    _toggleFindsDropdown('sort')
  })

  document.getElementById('finds-user-back')?.addEventListener('click', () => {
    openFinds('mine', { resetSearch: true, resetFilters: true })
  })

  // Scope tabs
  document.querySelectorAll('#finds-scope-primary-tabs .scope-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      _setFindsPrimaryScope(btn.dataset.scope)
      _syncScopeControls()
      _showFindsScopeHint()
      loadFinds()
    })
  })

  window.addEventListener(QUEUE_EVENT, () => {
    // Refresh Finds on any queue change (enqueue / stage change / blocked /
    // completion). Online COMPLETE-mode: only refresh on mine scope so the
    // feed's remote pagination isn't perturbed. Offline modes: refresh so
    // queued items appear/update immediately regardless of the visible scope.
    if (state.currentScreen !== 'finds') return
    if (_isOfflineFindsMode() || _currentScope() === 'mine') {
      requestFindsRefresh()
    }
  })
}

function _syncScopeSelect() {
  _renderFindsDropdownControl('scope')
}

function _syncSortSelect() {
  _renderFindsDropdownControl('sort')
}

function _syncScopeControls() {
  const primaryTabs = document.getElementById('finds-scope-primary-tabs')
  const scopeStack = document.querySelector('.finds-scope-stack')
  const scopeControl = document.getElementById('finds-scope-control')
  const statusControl = document.getElementById('finds-status-control')
  const userBar = document.getElementById('finds-user-bar')
  const screen = document.getElementById('screen-finds')
  const currentScope = _currentScope()
  const primaryScope = _findsPrimaryScope()
  const isUserScope = currentScope === 'user'

  screen?.classList.toggle('is-user-target', isUserScope)

  if (isUserScope) {
    if (primaryTabs) primaryTabs.style.display = 'none'
    if (scopeStack) scopeStack.hidden = true
    if (statusControl) statusControl.hidden = true
    if (scopeControl) scopeControl.hidden = true
    if (userBar) {
      userBar.style.display = 'flex'
      userBar.style.flexDirection = 'column'
      userBar.style.alignItems = 'stretch'
      userBar.style.padding = '12px 18px 0'
      userBar.style.gap = '12px'

      const uid = state.findsTargetUserId

      userBar.innerHTML = `
        <div style="display:flex; align-items:center; gap:8px;">
          <button class="detail-back-btn" id="finds-user-back" type="button" style="padding:0; margin-right:4px;" aria-label="Back">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div id="finds-user-card-root"></div>
      `

      document.getElementById('finds-user-back')?.addEventListener('click', () => {
        openFinds('mine', { resetSearch: true, resetFilters: true })
      })

      if (uid) {
        const root = document.getElementById('finds-user-card-root')
        const preview = _findsTargetPreviewData()
        if (preview) {
          _findsTargetCardLoadedUserId = uid
          _renderFindsTargetCard(root, preview)
        } else {
          _renderFindsTargetCard(root, null)
          void _loadFindsTargetCard(uid)
        }
      }
    }
    _closeFindsDropdowns()
    _syncStatusSelect()
    _syncSortSelect()
    return
  }

  if (primaryTabs) primaryTabs.style.display = 'inline-flex'
  if (scopeStack) scopeStack.hidden = false
  if (statusControl) {
    statusControl.hidden = false
    statusControl.classList.toggle('is-disabled', primaryScope === 'feed')
  }
  if (scopeControl) scopeControl.hidden = false
  if (userBar) {
    userBar.style.display = 'none'
    userBar.style.flexDirection = ''
    userBar.style.alignItems = 'center'
    userBar.style.padding = '12px 0 0 18px'
    userBar.style.gap = '8px'
  }

  const primaryMineBtn = document.getElementById('finds-scope-mine')
  const primaryFeedBtn = document.getElementById('finds-scope-feed')
  if (primaryMineBtn) primaryMineBtn.textContent = t('scope.mine')
  if (primaryFeedBtn) primaryFeedBtn.textContent = t('scope.feed')

  document.querySelectorAll('#finds-scope-primary-tabs .scope-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.scope === primaryScope)
  })

  _syncScopeSelect()
  _syncStatusSelect()
  _syncSortSelect()
}

globalThis.__syncFindsScopeControls = _syncScopeControls

function _syncStatusSelect() {
  _renderFindsDropdownControl('status')
}

function _setFindsStatusFilter(status, options = {}) {
  const normalized = _normalizeFindsStatusFilter(status)
  state.findsStatusFilter = normalized
  if (options.persist !== false) {
    _saveStatusFilterPreference(normalized)
  }
  _syncStatusSelect()
}

function _setScope(scope, options = {}) {
  const normalized = String(scope || '').trim().toLowerCase()

  if (normalized === 'user') {
    state.findsTargetUserId = options.userId
    state.findsTargetSummaryLoaded = options.summaryLoaded === true
    state.findsTargetSummaryComplete = options.summaryComplete === true
    state.findsTargetUsername = options.username
    state.findsTargetAvatarUrl = options.avatarUrl
    state.findsTargetDisplayName = options.displayName
    state.findsTargetBio = options.bio
    state.findsTargetRelationship = options.relationship || null
    state.findsTargetFinds = options.finds
    state.findsTargetSpecies = options.species
    state.findsTargetSpores = options.spores
    if (state.findsTargetSummaryLoaded) {
      _findsTargetCardLoadedUserId = String(options.userId || '').trim() || null
    } else {
      _findsTargetCardLoadedUserId = null
    }
  } else {
    if (normalized === 'mine' || normalized === 'feed') {
      _setFindsPrimaryScope(normalized, { secondaryScope: options.secondaryScope })
    } else if (normalized === 'private' || normalized === 'friends' || normalized === 'public' || normalized === 'all' || normalized === 'followed' || normalized === 'species') {
      _setFindsSecondaryScope(normalized, { notify: false })
    } else {
      _setFindsPrimaryScope('mine', { secondaryScope: options.secondaryScope })
    }

    state.findsTargetUserId = null
    state.findsTargetSummaryLoaded = false
    state.findsTargetUsername = null
    state.findsTargetAvatarUrl = null
    state.findsTargetDisplayName = null
    state.findsTargetBio = null
    state.findsTargetRelationship = null
    state.findsTargetFinds = 0
    state.findsTargetSpecies = 0
    state.findsTargetSpores = 0
    state.findsTargetSummaryComplete = false
    _findsTargetCardLoadedUserId = null
  }

  if (options.resetSearch) {
    state.searchQuery = ''
    const searchInput = document.getElementById('finds-search-input')
    const searchBar = document.getElementById('finds-search-bar')
    if (searchInput) searchInput.value = ''
    if (searchBar) searchBar.classList.remove('open')
  }

  if (options.resetFilters) {
    state.findsGroupBySpecies = false
    state.findsSort = 'date'
    _setFindsStatusFilter('all', { persist: true })
    _setFindsPrimaryScope(_findsPrimaryScope(), {
      secondaryScope: _findsPrimaryScope() === 'feed' ? 'all' : 'public',
    })
  }

  if (options.groupBySpecies !== undefined) {
    _setFindsSort(options.groupBySpecies ? 'species' : 'date', { notify: false })
  }

  if (options.sort !== undefined) {
    _setFindsSort(options.sort, { notify: false })
  }

  if (options.statusFilter !== undefined) {
    _setFindsStatusFilter(options.statusFilter, { persist: false })
  }

  _syncScopeControls()
  _syncStatusSelect()
  _syncSortSelect()
}

export async function openFinds(scope = _currentScope(), options = {}) {
  _setScope(scope, options)
  navigate('finds')
  await loadFinds()
}

// Returning from the detail screen without changing anything (plan §2, "Scroll
// position lost on detail return, once past page 1"). The Finds screen is only
// hidden — never unmounted — while detail is open, so the already-rendered
// pages and the scroller's own position are still intact. Calling `loadFinds()`
// here, as the back handler used to unconditionally do, reset paging, cleared
// the cache and re-fetched only page 1, so a restore recorded deep in page 3+
// was clamped to page-1 height and always landed at the same spot.
//
// Falls back to a full `loadFinds()` when there is nothing to return to (no
// rendered cards, uninitialized paging, or an emptied cache).
// Called by the detail screen whenever an observation's images changed there.
// The next render of a list holding one of these cards must rebuild it rather
// than reconcile around it, because reconcile never re-fetches images for a
// card that is already on screen.
export function invalidateFindsCardImages(obsIds) {
  const ids = Array.isArray(obsIds) ? obsIds : [obsIds]
  let recorded = false
  for (const id of ids) {
    const key = String(id ?? '').trim()
    if (!key) continue
    _staleFindsImageIds.add(key)
    recorded = true
  }
  return recorded
}

// Exported as a test seam.
export function _getStaleFindsImageIdsForTests() {
  return [..._staleFindsImageIds]
}

function _renderedStaleFindsImageIds(list) {
  if (!_staleFindsImageIds.size || !list) return []
  return [..._findsRenderedCardIds(list)].filter(id => _staleFindsImageIds.has(id))
}

export function restoreFindsAfterDetailReturn() {
  const list = document.getElementById('finds-list')
  const currentScope = _currentScope()
  const paging = _getPagingState(currentScope)
  const hasRenderedCards = Boolean(list?.querySelector?.('.find-card[data-id]')
    || list?.querySelector?.('.find-tile[data-id]'))
  if (!list || !paging.initialized || !hasRenderedCards) {
    _pendingScrollRestore = null
    return loadFinds()
  }
  // Photos added or removed in the detail screen are persisted immediately,
  // with or without a save, so a rendered card whose images changed there is
  // wrong on screen right now and has to be rebuilt.
  if (_renderedStaleFindsImageIds(list).length) return loadFinds()
  if (_renderedFindsView?.locale !== getLocale()) return _applyFilter()
  // `_pendingScrollRestore` was recorded when the card was opened. The
  // scroller normally still holds that position, but reapplying it is what
  // makes the restore explicit — and clearing it here keeps a stale offset
  // from leaking into the next genuine render.
  _restoreScroll()
  return Promise.resolve(false)
}

// Wake-ups are event-driven, never polling. Fresh successful results and any
// scheduled/in-flight replacement coalesce the native/browser event burst.
export function revalidateActiveFinds(minRetryMs = 12_000) {
  if (getAuthState()?.state !== AUTH_STATE.AUTHENTICATED_COMPLETE
    || state.currentScreen !== 'finds' || !state.user
    || _queuedRefreshTimer || _findsSearchDebounceTimer || _isRefreshing) return false
  if (_findsInitialRenderLoadSeq || _findsLoadMoreInFlight) {
    _findsWakeupPending = true
    return false
  }
  const paging = _getPagingState(_currentScope())
  if (paging.loadingMore) return false
  if (!paging.error && paging.initialized
    && Date.now() - paging.completedAt < FINDS_REVALIDATE_STALE_MS) return false
  // A trailing, coalesced retry also covers a restore signal arriving just
  // after a fast failure. Reuse the refresh timer rather than dropping it.
  const now = Date.now()
  const delay = Math.max(120, _lastFindsWakeupAt + minRetryMs - now)
  requestFindsRefresh(delay, { revalidate: true })
  return true
}

function _flushFindsWakeup() {
  if (!_findsWakeupPending) return
  _findsWakeupPending = false
  revalidateActiveFinds()
}

export function requestFindsRefresh(delayMs = 120, { revalidate = false } = {}) {
  const timerHost = globalThis.window || globalThis
  if (_queuedRefreshTimer) {
    timerHost.clearTimeout(_queuedRefreshTimer)
  }
  _queuedRefreshTimer = timerHost.setTimeout(() => {
    _queuedRefreshTimer = null
    if (revalidate) {
      // The screen/capability can change during a trailing retry, or another
      // refresh can already have recovered it. Recheck before remote work.
      if (getAuthState()?.state !== AUTH_STATE.AUTHENTICATED_COMPLETE
        || state.currentScreen !== 'finds' || !state.user) return
      if (_findsInitialRenderLoadSeq || _findsLoadMoreInFlight) {
        _findsWakeupPending = true
        return
      }
      if (_findsSearchDebounceTimer || _isRefreshing) return
      const paging = _getPagingState(_currentScope())
      if (!paging.error && paging.initialized
        && Date.now() - paging.completedAt < FINDS_REVALIDATE_STALE_MS) return
      _lastFindsWakeupAt = Date.now()
    }
    return loadFinds()
  }, Math.max(0, Number(delayMs) || 0))
}

function _setFindsView(view) {
  state.findsView = view
  _syncViewBtns()
  _applyFilter()
}

function _syncViewBtns() {
  document.querySelectorAll('.finds-view-btns .finds-view-btn').forEach(btn => {
    const active = btn.id === `finds-view-${state.findsView}`
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-checked', active ? 'true' : 'false')
    btn.setAttribute('role', 'radio')
  })
}

// ── Load ──────────────────────────────────────────────────────────────────────

export async function loadFinds() {
  const list = document.getElementById('finds-list')
  if (!state.user) return
  _cancelFindsSearchDebounce()
  const loadSeq = ++_loadFindsSeq
  _findsInitialRenderLoadSeq = loadSeq
  let shouldCheckForMore = false
  // Image lookups from a previous load may still be in flight. Invalidate
  // them before painting the loading shell so they cannot put old cards back.
  _findsRenderGuard.invalidate()
  const primaryScope = _findsPrimaryScope()
  const currentScope = _currentScope()
  _resetPagingState(currentScope, _normalizeFindsSearchQuery(state.searchQuery))
  _closeFindsDropdowns()

  if (_cacheIdentity[currentScope] !== _findsCacheIdentity(currentScope)) {
    _setFindsCache(currentScope, [])
  }
  const hasCommittedRows = (_cache[currentScope] || []).length > 0

  try {
    // Field-offline: never start a remote loader that can't complete, and
    // never show "Loading…" merely because the server is unreachable.
    if (_isOfflineFindsMode()) {
      return await _renderFindsOfflineShell(list, { loadSeq, primaryScope, currentScope })
    }

    if (list && !hasCommittedRows) {
      list.innerHTML = `<div class="finds-loading-state">${_esc(t('common.loading'))}</div>`
    }
    const screen = document.getElementById('screen-finds')
    if (screen && !hasCommittedRows && _pendingScrollRestore === null) {
      screen.scrollTop = 0
    }

    _syncScopeControls()
    _syncStatusSelect()
    _syncSortSelect()

    if (currentScope === 'user') {
      await _loadUserPage(state.findsTargetUserId, { loadSeq, reset: true })
    } else if (primaryScope === 'mine') {
      await _loadMinePage({ loadSeq, reset: true })
    } else {
      await _loadFeedSelectionPage({ loadSeq, reset: true })
    }

    if (loadSeq !== _loadFindsSeq) return
    if (_getPagingState(currentScope).initialized && !_getPagingState(currentScope).error) {
      _resetFindsProfileCache()
    }
    await _loadProfilesForScope(_cache[currentScope] || [], loadSeq)
    if (loadSeq !== _loadFindsSeq) return
    await _applyFilter()
    if (loadSeq !== _loadFindsSeq) return
    shouldCheckForMore = true
  } finally {
    if (_findsInitialRenderLoadSeq === loadSeq) {
      _findsInitialRenderLoadSeq = 0
      _flushFindsWakeup()
    }
    if (shouldCheckForMore && loadSeq === _loadFindsSeq) {
      void _maybeLoadMoreFinds()
    }
  }
}

function _cancelFindsSearchDebounce() {
  const timerHost = globalThis.window || globalThis
  if (_findsSearchDebounceTimer) {
    timerHost.clearTimeout(_findsSearchDebounceTimer)
    _findsSearchDebounceTimer = null
  }
}

// Runs synchronously on every 'input' event, ahead of the network debounce
// below (plan §1.1/§1.3 correction). Typing changes the visible query
// immediately, so any in-flight page fetch or enrichment started for the
// previous text — including one still awaiting its response when this
// keystroke lands — must stop being eligible to write into the cache, and
// the current scope's paging offset must be tied to the new query right
// away. Without this, a stale response for an old query could still be
// merged during the debounce window, or a load-more triggered mid-debounce
// could reuse the old offset against the new query text.
// Exported as a test seam.
export function _invalidateFindsSearchPagingOnInput() {
  if (_isOfflineFindsMode()) return false
  const normalized = _normalizeFindsSearchQuery(state.searchQuery)
  const currentScope = _currentScope()
  const paging = _getPagingState(currentScope)
  // A normalized-equivalent edit (e.g. trailing whitespace added/removed)
  // must not discard in-progress paging (plan correction: "equivalent
  // normalized queries should not reset paging").
  if (paging.searchKey === normalized) return false
  _findsRenderGuard.invalidate()
  ++_loadFindsSeq
  _resetPagingState(currentScope, normalized)
  return true
}

// Debounced so typing "Cortinarius" does not start eleven paginated
// resets/renders (plan §1.1); ~250ms is within the plan's 200-300ms target.
// Only (re)armed when this edit actually changed the normalized query
// (pagingChanged); an equivalent edit (e.g. trailing whitespace) must not
// reset an already-pending timer for a real prior change, nor arm a new
// timer that would reload/reset paging for no query change (plan §1.1/§1.3
// correction). Exported as a test seam.
export function _scheduleFindsSearchReload(pagingChanged) {
  if (!pagingChanged) return
  const timerHost = globalThis.window || globalThis
  _cancelFindsSearchDebounce()
  _findsSearchDebounceTimer = timerHost.setTimeout(() => {
    _findsSearchDebounceTimer = null
    void _reloadFindsForSearch()
  }, FINDS_SEARCH_DEBOUNCE_MS)
}

// The search input's 'input'-event handler, factored out as an exported test
// seam so tests exercise the exact same ordering/gating production wires up
// (plan §1.4 correction). Invalidating the render guard and paging state
// BEFORE starting the local narrowing render below means that render's async
// work (image lookups) captures the fresh render sequence, instead of being
// discarded by an invalidation landing after it already began. Scheduling
// the debounced reload only when this edit changed the normalized query
// keeps an equivalent edit (e.g. trailing whitespace) from arming an
// unnecessary reload/page-one reset.
export function _handleFindsSearchInput(value) {
  state.searchQuery = value
  const pagingChanged = _invalidateFindsSearchPagingOnInput()
  const renderPromise = _applyFilter()
  _scheduleFindsSearchReload(pagingChanged)
  return renderPromise
}

// A lighter-weight sibling of loadFinds() used only for a search-query
// change: it resets paging the same way (so an old query's page can never be
// appended once _loadFindsSeq has moved on) but skips the loading shell and
// control synchronization, so already-rendered cards stay visible — narrowed
// locally by _applyFilter() on 'input' — until this authoritative
// server-search result replaces them (plan §1.4).
// Exported as a test seam (see finds.test.js): drives the debounced
// search-reload path directly, without waiting on real timers.
export async function _reloadFindsForSearch() {
  if (!state.user) return
  if (_isOfflineFindsMode()) return
  const loadSeq = ++_loadFindsSeq
  _findsInitialRenderLoadSeq = loadSeq
  let shouldCheckForMore = false
  const primaryScope = _findsPrimaryScope()
  const currentScope = _currentScope()
  const normalized = _normalizeFindsSearchQuery(state.searchQuery)
  const paging = _getPagingState(currentScope)
  // The common case (debounce firing after a keystroke) already had its
  // render guard invalidated and paging reset by
  // _invalidateFindsSearchPagingOnInput() for this exact normalized query —
  // invalidating again here would discard the still-in-flight, same-query
  // local narrowing render (whose async image lookup may still be pending)
  // for no reason, since nothing about the query has changed since. Only
  // invalidate/reset here when this reload's query genuinely differs from
  // what paging is already tied to (e.g. the clear/close paths, which set
  // state.searchQuery directly without going through the input handler).
  // A later, superseding render (this reload's own `_applyFilter()` below)
  // still naturally wins over any earlier one purely by calling
  // `_findsRenderGuard.begin()` again — no explicit invalidate is needed for
  // that (third review-pass correction; plan §1.4).
  if (paging.searchKey !== normalized) {
    _findsRenderGuard.invalidate()
  }
  _resetPagingState(currentScope, normalized)

  try {
    if (currentScope === 'user') {
      await _loadUserPage(state.findsTargetUserId, { loadSeq, reset: true })
    } else if (primaryScope === 'mine') {
      await _loadMinePage({ loadSeq, reset: true })
    } else {
      await _loadFeedSelectionPage({ loadSeq, reset: true })
    }

    await _loadProfilesForScope(_cache[currentScope] || [], loadSeq)
    if (loadSeq !== _loadFindsSeq) return
    await _applyFilter()
    if (loadSeq !== _loadFindsSeq) return
    shouldCheckForMore = true
  } finally {
    if (_findsInitialRenderLoadSeq === loadSeq) {
      _findsInitialRenderLoadSeq = 0
      _flushFindsWakeup()
    }
    if (shouldCheckForMore && loadSeq === _loadFindsSeq) {
      void _maybeLoadMoreFinds()
    }
  }
}

async function _renderFindsOfflineShell(list, { loadSeq, primaryScope, currentScope } = {}) {
  // Queued observations for the CURRENT user only are the PRIMARY offline
  // content of the "mine" scope. Failing soft (e.g. IDB unavailable) keeps
  // rendering the compact offline note alone.
  let queued = []
  if (state.user?.id) {
    try {
      queued = await getQueuedObservations(state.user.id)
    } catch (err) {
      console.warn('getQueuedObservations offline failed:', err)
      queued = []
    }
  }
  if (loadSeq !== _loadFindsSeq) return
  const showQueued = primaryScope === 'mine' && currentScope !== 'user' && queued.length > 0
  _setFindsCache('mine', showQueued ? queued : [])

  // Header/nav/search stay live; the remote-only dropdowns render disabled
  // via _findsDropdownShouldDisable (offline mode).
  _syncScopeControls()
  _syncStatusSelect()
  _syncSortSelect()

  if (!list) return
  // Render through the normal card pipeline so the hierarchy is:
  // compact offline note first, then queue cards (prepended inside
  // _renderCards/_renderBySpecies as part of the async grid paint —
  // painting here would be wiped by the image-promise re-render). With no
  // queued items the render functions show the note alone.
  await _applyFilter()
}

// Compact informational state for offline/reauth Finds. Rendered ABOVE the
// queued observation cards, inside a contained note that shares the cards'
// horizontal margins — no edge-to-edge text. All strings come from i18n.
function _findsOfflineInfoHtml(hasQueueCards) {
  if (!_isOfflineFindsMode()) return ''
  const icon = `<svg class="finds-offline-note-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19a4.5 4.5 0 1 0-1.8-8.62A6 6 0 0 0 5 13a4 4 0 0 0 .8 7.92H17.5"/><path d="m4 4 16 16"/></svg>`
  const mode = _findsAuthMode()
  if (mode === 'reauth') {
    // Backend reachable, session missing — not "offline". The note carries
    // the recovery action itself (same beginReauthentication seam as the
    // Profile sheet and Home banner). The plain-offline branch below must
    // NEVER get this CTA — CACHED is a connectivity condition, not a
    // credentials condition.
    return `<div class="finds-offline-note" role="status" aria-live="polite">${icon}<div class="finds-offline-note-text"><div class="finds-offline-note-title">${_esc(t('auth.sessionExpired'))}</div><div class="finds-offline-note-body">${_esc(t('finds.offlineReauthBody'))}</div><button type="button" class="btn-primary finds-reauth-btn" id="finds-reauth-btn">${_esc(t('auth.signInAgain'))}</button></div></div>`
  }
  const body = hasQueueCards ? t('finds.offlineQueuedBody') : t('finds.offlineEmptyBody')
  return `<div class="finds-offline-note" role="status" aria-live="polite">${icon}<div class="finds-offline-note-text"><div class="finds-offline-note-title">${_esc(t('finds.offlineTitle'))}</div><div class="finds-offline-note-body">${_esc(body)}</div></div></div>`
}

async function _attachSporeFlags(observations) {
  if (!observations || !observations.length) return
  observations.forEach(o => {
    if (o.spore_statistics || o.spore_short) {
      o.has_spores = true
    }
  })
}

// Plan §3.3: hydrate only the user IDs not already asked for and MERGE into
// `_profileMap`. Earlier pages' authors are never dropped by a later page, and
// a page whose authors are all cached costs no request at all. Plan §3.4: a
// failure leaves the map as it was (fallback author treatment for the new
// rows only) and never propagates into the page load.
async function _loadProfilesForScope(data, loadSeq = _loadFindsSeq) {
  if (loadSeq !== _loadFindsSeq) return false
  const userIds = [...new Set((data || [])
    .map(obs => obs?.user_id)
    .filter(uid => uid && uid !== state.user?.id && !_profileMapRequested.has(uid)))]

  if (!userIds.length) return true

  try {
    const [profilesRes, relationships] = await Promise.all([
      supabase
        .from('public_profiles')
        .select('id, username, display_name, avatar_url')
        .in('id', userIds),
      loadPeopleSocialState(userIds),
    ])

    if (loadSeq !== _loadFindsSeq) return false

    const { data: profiles, error } = profilesRes
    if (error) {
      console.warn('Could not load observation profiles:', error.message)
      return false
    }

    const paths = userIds.map(uid => `${uid}/avatar.jpg`)
    const { data: signedData } = await supabase.storage.from('avatars').createSignedUrls(paths, 3600)
    if (loadSeq !== _loadFindsSeq) return false
    const signedMap = {}
    if (signedData) {
      signedData.forEach(item => {
        if (item.signedUrl) signedMap[item.path.split('/')[0]] = item.signedUrl
      })
    }

    for (const uid of userIds) _profileMapRequested.add(uid)
    for (const profile of profiles || []) {
      if (!profile?.id) continue
      if (signedMap[profile.id]) profile.avatar_url = signedMap[profile.id]
      _profileMap[profile.id] = {
        ...profile,
        relationship: relationships?.[profile.id] || { friendStatus: null, following: false },
      }
    }
    return true
  } catch (err) {
    console.warn('Could not load observation profiles:', err?.message || err)
    return false
  }
}

function _orderedFindsQuery(query) {
  return query
    .order('date', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
}

// Field list preserved from the pre-Stage-1 client-side `_matches()` predicate
// (plan §1.2). `_matches()` itself is kept as-is for offline/queued-item
// filtering; this list is only the server-search surface.
const FINDS_SEARCH_FIELDS = ['common_name', 'genus', 'species', 'location', 'notes']

function _normalizeFindsSearchQuery(value) {
  return String(value || '').trim()
}

// Postgres ILIKE's default escape character is backslash. Escape backslash
// first, then `%` and `_`, so arbitrary user text matches literally instead
// of as an ILIKE wildcard/escape sequence.
//
// `*` is a known, evidenced exception, NOT fixed by this escaping: PostgREST
// v12.2.3 (src/PostgREST/Query/SqlFragment.hs, `T.map star` over the raw
// ilike/like filter value, `star c = if c == '*' then '%' else c`)
// unconditionally rewrites every `*` in the filter value to `%` before
// Postgres ever sees it — independently of, and prior to, this backslash
// escaping. So `\*` becomes `\%` at the SQL layer, which Postgres reads as an
// escaped literal `%`, not a literal `*`. There is no client-side escape that
// survives this rewrite, so a literal `*` in search text cannot be matched
// exactly through a direct `.ilike()`/`.or()` filter. This does not broaden
// or break the query (the backslash still prevents `*`/`%` from acting as a
// wildcard) — it only means a literal-`*` search silently fails to find a
// literal `*` (it would instead match a literal `%`, if one exists). See the
// Stage 1 plan record for the accepted decision: keep this behavior and
// document it rather than adding a search RPC/migration.
function _escapeFindsIlikeText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/[%_*]/g, match => `\\${match}`)
}

// PostgREST's or()/and() filter-list syntax reserves `,` `.` `:` `(` `)`; a
// value containing any of them must be wrapped in double quotes, and a
// literal `"` or `\` inside that quoted value must itself be backslash-escaped
// (PostgREST url_grammar "reserved characters" / quoted-value rules). Quoting
// unconditionally (even when no reserved character is present) is valid and
// avoids a second conditional escaping path.
function _quoteFindsFilterValue(value) {
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}"`
}

// Exported so the encoding can be exercised directly against arbitrary text
// without a live PostgREST server (see finds.test.js).
export function buildFindsSearchOrFilter(searchQuery) {
  const normalized = _normalizeFindsSearchQuery(searchQuery)
  if (!normalized) return ''
  const pattern = `%${_escapeFindsIlikeText(normalized)}%`
  const quoted = _quoteFindsFilterValue(pattern)
  return FINDS_SEARCH_FIELDS.map(field => `${field}.ilike.${quoted}`).join(',')
}

// Applied inside each source's makeQuery callback via `_runPagedFindsQuery`,
// before `.range(...)` — never as a post-filter over `pageRes.data` (plan
// §1.1/§1.2). Empty/whitespace search leaves the query unchanged (no filter).
export function applyFindsSearchFilter(query, searchQuery) {
  const filter = buildFindsSearchOrFilter(searchQuery)
  return filter ? query.or(filter) : query
}

// Exported as a test seam: Mine/Feed-source/user-target paging all route
// through this one function, so proving the search predicate lands before
// `.range(...)` here proves it for all three callers.
export async function _runPagedFindsQuery(makeQuery, columns, legacyColumns, offset, searchQuery = state.searchQuery) {
  const { from, to } = _pageRange(offset)
  return _withPhase7Fallback(
    selectedColumns => _orderedFindsQuery(
      applyFindsSearchFilter(makeQuery(selectedColumns), searchQuery),
    ).range(from, to),
    columns,
    legacyColumns,
  ).catch(error => ({ data: null, error }))
}

export function applyFindsMineScope(query, scope) {
  const normalizedScope = _normalizeFindsMineScope(scope)
  return FINDS_MINE_SCOPES.has(normalizedScope)
    ? query.eq('visibility', normalizedScope)
    : query
}

export function applyFindsMineStatus(query, status, supportsDraftStatus = true) {
  if (!supportsDraftStatus) return query
  const normalizedStatus = _normalizeFindsStatusFilter(status)
  if (normalizedStatus === 'drafts') return query.eq('is_draft', true)
  if (normalizedStatus === 'published') return query.eq('is_draft', false)
  return query
}

// Stage 2 (plan §2.3): every paging loader now returns the page delta
// (`{ loaded, addedItems, appendedAtEnd, hasMore }`) instead of a bare
// boolean, so `_maybeLoadMoreFinds` can render only the newly added rows.
// `loaded` keeps the previous truthiness contract for existing callers.
function _findsPageResult(loaded, addedItems = [], hasMore = false, appendedAtEnd = false) {
  return { loaded, addedItems, hasMore, appendedAtEnd }
}

async function _loadMinePage({ loadSeq, reset = false } = {}) {
  if (!state.user?.id) return _findsPageResult(false)
  const paging = _getPagingState('mine')
  if (paging.loadingMore) return _findsPageResult(false, [], paging.hasMore)
  paging.loadingMore = true

  const currentItems = reset ? [] : (_cache['mine'] || [])
  const queuedPromise = reset ? getQueuedObservations(state.user.id).catch(() => []) : Promise.resolve([])
  const pagePromise = _runPagedFindsQuery(
    columns => {
      const scopedQuery = applyFindsMineScope(
        supabase.from('observations').select(columns).eq('user_id', state.user.id),
        _findsSecondaryScope('mine'),
      )
      return applyFindsMineStatus(
        scopedQuery,
        state.findsStatusFilter,
        columns.includes('is_draft'),
      )
    },
    MINE_SELECT,
    MINE_SELECT_LEGACY,
    reset ? 0 : paging.nextOffset,
  )

  try {
    const [queued, pageRes] = await Promise.all([queuedPromise, pagePromise])
    if (loadSeq !== _loadFindsSeq) return _findsPageResult(false)

    const data = pageRes?.data || []
    const error = pageRes?.error || null
    if (error) {
      showToast(t('finds.couldNotLoad'))
      if (reset && queued.length) _setFindsCache('mine', _mergeFindsItems('mine', _cache.mine || [], queued))
      paging.error = error
      return _findsPageResult(false, [], paging.hasMore)
    }

    const { merged, added, appendedAtEnd } = _mergeFindsItemsWithDelta(
      'mine',
      currentItems.length ? currentItems : queued,
      data,
    )
    await _attachSporeFlags(merged)
    // Re-check after the await above: a newer search/scope change may have
    // completed and already written the authoritative cache while this older
    // request was still yielding (plan §1.3 correction) — an older request
    // must never overwrite a newer result.
    if (loadSeq !== _loadFindsSeq) return _findsPageResult(false)
    _setFindsCache('mine', merged)
    paging.nextOffset = (reset ? 0 : paging.nextOffset) + data.length
    paging.hasMore = data.length === FINDS_PAGE_SIZE
    paging.initialized = true
    paging.error = null
    paging.completedAt = Date.now()
    // Plan §3.3: red-list badges never block card insertion; they are patched
    // in once they arrive.
    _scheduleFindsRedlistEnrichment(added, loadSeq)
    return _findsPageResult(true, added, paging.hasMore, appendedAtEnd)
  } finally {
    paging.loadingMore = false
  }
}

function _createFeedAllPagingState() {
  return {
    followed: _createPagingState(),
    friends: _createPagingState(),
    public: _createPagingState(),
  }
}

function _feedSourceQuery(source) {
  if (source === 'friends') {
    return columns => supabase
      .from('observations_friend_view')
      .select(columns)
      .neq('user_id', state.user.id)
  }
  if (source === 'public') {
    return columns => supabase
      .from('observations_community_view')
      .select(columns)
      .eq('visibility', 'public')
      .neq('user_id', state.user.id)
  }
  return columns => supabase
    .from('observations_follow_view')
    .select(columns)
    .neq('user_id', state.user.id)
}

function _feedSourceSelect(source) {
  return source === 'public' ? FEED_SELECT : FEED_SELECT
}

function _feedSourceLegacySelect(source) {
  return source === 'public' ? FEED_SELECT_LEGACY : FEED_SELECT_LEGACY
}

function _feedSourceFilters(source, rows = []) {
  const data = Array.isArray(rows) ? rows : []
  if (source === 'public') {
    return data.filter(obs => isFeedPublicObservation(obs, state.user?.id))
  }
  return data.filter(obs => obs?.is_draft !== true && String(obs?.user_id || '') !== String(state.user?.id || ''))
}

async function _loadFeedSourcePage(source, { loadSeq, reset = false, pagingState = null, cacheKey = 'feed', updateCache = true } = {}) {
  const normalizedSource = source === 'species' ? 'followed' : String(source || '').trim().toLowerCase()
  if (!['followed', 'friends', 'public'].includes(normalizedSource)) return { data: [], error: null, hasMore: false, loaded: false, addedItems: [], appendedAtEnd: false }
  const paging = pagingState || _getPagingState(cacheKey)
  if (paging.loadingMore) return { data: [], error: null, hasMore: paging.hasMore, loaded: false, addedItems: [], appendedAtEnd: false }
  paging.loadingMore = true
  const currentItems = reset ? [] : (_cache[cacheKey] || [])
  const pagePromise = _runPagedFindsQuery(
    _feedSourceQuery(normalizedSource),
    _feedSourceSelect(normalizedSource),
    _feedSourceLegacySelect(normalizedSource),
    reset ? 0 : paging.nextOffset,
  )

  try {
    const pageRes = await pagePromise
    if (loadSeq !== _loadFindsSeq) return { data: [], error: null, hasMore: false, loaded: false, addedItems: [], appendedAtEnd: false }
    const rawData = pageRes?.data || []
    const data = _feedSourceFilters(normalizedSource, rawData)
    const error = pageRes?.error || null
    if (error) {
      const message = String(error?.message || '')
      if (normalizedSource === 'public') {
        console.error('Failed to fetch public feed:', error)
      } else {
        console.warn(`Failed to fetch ${normalizedSource} feed:`, message || error)
      }
      paging.error = error
      return { data: [], error, hasMore: paging.hasMore, loaded: false, addedItems: [], appendedAtEnd: false }
    }

    let addedItems = []
    let appendedAtEnd = false
    if (updateCache) {
      const delta = _mergeFindsItemsWithDelta(cacheKey, currentItems, data)
      const merged = delta.merged
      addedItems = delta.added
      appendedAtEnd = delta.appendedAtEnd
      await _attachSporeFlags(merged)
      // See _loadMinePage's matching guard: an older request must not
      // overwrite a newer completed search once the await above resolves.
      if (loadSeq !== _loadFindsSeq) return { data: [], error: null, hasMore: false, loaded: false, addedItems: [], appendedAtEnd: false }
      _setFindsCache(cacheKey, merged)
    }
    paging.lastData = data
    paging.nextOffset = (reset ? 0 : paging.nextOffset) + rawData.length
    paging.hasMore = rawData.length === FINDS_PAGE_SIZE
    paging.initialized = true
    paging.error = null
    paging.completedAt = Date.now()
    if (updateCache) _scheduleFindsRedlistEnrichment(addedItems, loadSeq)
    return { data, error: null, hasMore: paging.hasMore, loaded: true, addedItems, appendedAtEnd }
  } finally {
    paging.loadingMore = false
  }
}

async function _loadFeedSelectionPage({ loadSeq, reset = false } = {}) {
  const paging = _getPagingState('feed')
  const scope = _findsSecondaryScope('feed')
  if (paging.loadingMore) return _findsPageResult(false, [], paging.hasMore)
  paging.loadingMore = true

  try {
    if (reset || paging.mode !== scope) {
      paging.mode = scope
      paging.sourcePaging = _createFeedAllPagingState()
      paging.nextOffset = 0
      paging.hasMore = true
      paging.initialized = false
    }

    const source = scope === 'all' ? 'public' : scope
    const sourcePaging = getFindsFeedSourcePagingState(paging, source)
    const loaded = await _loadFeedSourcePage(source, {
      loadSeq,
      reset,
      pagingState: sourcePaging,
      cacheKey: 'feed',
      updateCache: true,
    })
    if (loaded?.error) {
      paging.error = loaded.error
      return _findsPageResult(false)
    }
    if (loadSeq !== _loadFindsSeq || !loaded.loaded) return _findsPageResult(false)
    paging.error = null
    paging.completedAt = sourcePaging.completedAt
    paging.mode = scope
    paging.nextOffset = sourcePaging.nextOffset
    paging.hasMore = sourcePaging.hasMore
    paging.initialized = sourcePaging.initialized
    return _findsPageResult(
      loaded?.loaded !== false,
      loaded?.addedItems || [],
      paging.hasMore,
      loaded?.appendedAtEnd === true,
    )
  } finally {
    paging.loadingMore = false
  }
}

async function _loadUserPage(userId, { loadSeq, reset = false } = {}) {
  if (!userId) return _findsPageResult(false)
  const paging = _getPagingState('user')
  if (paging.loadingMore) return _findsPageResult(false, [], paging.hasMore)
  paging.loadingMore = true
  const isOwner = String(userId || '') === String(state.user?.id || '')
  const pagePromise = _runPagedFindsQuery(
    columns => (isOwner
      ? supabase
        .from('observations')
        .select(columns)
        .eq('user_id', userId)
      : supabase
        .from('observations_community_view')
        .select(columns)
        .eq('user_id', userId)),
    MINE_SELECT,
    MINE_SELECT_LEGACY,
    reset ? 0 : paging.nextOffset,
  )

  try {
    const pageRes = await pagePromise
    if (loadSeq !== _loadFindsSeq) return _findsPageResult(false)
    const data = (pageRes?.data || []).filter(obs => {
      if (!obs) return false
      if (String(userId || '') === String(state.user?.id || '')) return true
      return String(obs.user_id || '') === String(userId || '') && isPublicVisibleObservation(obs, state.user?.id)
    })
    const error = pageRes?.error || null
    if (error) {
      showToast(t('finds.couldNotLoad'))
      paging.error = error
      return _findsPageResult(false, [], paging.hasMore)
    }

    const { merged, added, appendedAtEnd } = _mergeFindsItemsWithDelta(
      'user',
      reset ? [] : (_cache['user'] || []),
      data,
    )
    await _attachSporeFlags(merged)
    // See _loadMinePage's matching guard: an older request must not
    // overwrite a newer completed search once the await above resolves.
    if (loadSeq !== _loadFindsSeq) return _findsPageResult(false)
    _setFindsCache('user', merged)
    paging.nextOffset = (reset ? 0 : paging.nextOffset) + data.length
    paging.hasMore = data.length === FINDS_PAGE_SIZE
    paging.initialized = true
    paging.error = null
    paging.completedAt = Date.now()
    _scheduleFindsRedlistEnrichment(added, loadSeq)
    return _findsPageResult(true, added, paging.hasMore, appendedAtEnd)
  } finally {
    paging.loadingMore = false
  }
}

async function _loadCurrentFindsPage({ reset = false } = {}) {
  const currentScope = _currentScope()
  const loadSeq = _loadFindsSeq
  if (currentScope === 'mine') return _loadMinePage({ loadSeq, reset })
  if (currentScope === 'user') return _loadUserPage(state.findsTargetUserId, { loadSeq, reset })
  return _loadFeedSelectionPage({ loadSeq, reset })
}

// Exported as a test seam so a "load-more fires while a search debounce is
// pending" regression can drive the real scroll-threshold path rather than
// re-deriving it (plan §1.3 correction).
//
// `fromObserver` marks a call made by the IntersectionObserver callback: the
// observer has already established that the sentinel is inside the prefetch
// margin, so the scroll-geometry gate is skipped for it (the two measure the
// same thing, but only the observer is guaranteed to fire again). That
// authority is bound to `observerSentinel` and `observerLoadSeq`: if, by the
// time pending renders have settled, the list holds a different sentinel or
// paging has moved to a new generation, the notification is stale and the
// call falls back to the geometry gate like every other caller — scroll
// fallback, post-load check, post-append recursion.
export async function _maybeLoadMoreFinds({ fromObserver = false, observerSentinel = null, observerLoadSeq = null } = {}) {
  if (state.currentScreen !== 'finds' || _isRefreshing || _findsInitialRenderLoadSeq) return

  // Paging state is initialized before thumbnail lookup/rendering completes.
  // Always measure the rendered list, never the short loading shell. If a
  // filter/view change starts another render while we wait, follow that one.
  while (true) {
    const pendingRender = _findsRenderPromise
    await pendingRender
    if (pendingRender === _findsRenderPromise) break
  }

  // Re-validated after the wait: an initial load or search reload may have
  // started while pending renders settled.
  if (state.currentScreen !== 'finds' || _isRefreshing || _findsInitialRenderLoadSeq) return
  // The paging state's own `loadingMore` covers only the fetch: each loader
  // clears it in its `finally`, before this function's profile enrichment and
  // delta append have run. A scroll event landing in that window used to pass
  // the guard, fetch the next page, and commit its delta ahead of the page
  // still being incorporated — producing out-of-order date groups. The whole
  // load → enrich → append operation is one critical section.
  if (_findsLoadMoreInFlight) return

  const currentScope = _currentScope()
  const paging = _getPagingState(currentScope)
  if (!paging.initialized || paging.loadingMore || !paging.hasMore) return

  const scroller = document.getElementById('screen-finds')
  if (!scroller) return

  const observerIsCurrent = fromObserver
    && observerLoadSeq === _loadFindsSeq
    && observerSentinel !== null
    && observerSentinel === _findsObservedSentinel
  if (!observerIsCurrent && !_findsShouldPrefetch(scroller)) return

  const loadSeq = _loadFindsSeq
  let shouldCheckForMore
  _findsLoadMoreInFlight = true
  try {
    // Plan §3.1.1: only a user already at the loaded boundary sees the inline
    // indicator; a prefetch that started a viewport ahead shows nothing (the
    // scroll handler switches it on if they arrive while this is in flight).
    if (_findsUserAtBoundary(scroller)) _setFindsLoadingMoreIndicator(true)
    shouldCheckForMore = await _loadAndAppendNextFindsPage(loadSeq)
  } finally {
    _findsLoadMoreInFlight = false
    _flushFindsWakeup()
    // Clears the indicator on error, on `hasMore === false` and on a page
    // that appended nothing; the append path itself already re-rendered the
    // slot, so this is a no-op there.
    _setFindsLoadingMoreIndicator(false)
  }
  if (!shouldCheckForMore) return
  // Plan §3.2: another page only if the viewport still requires it. With an
  // observer, re-arming yields a fresh intersection report; without one the
  // recursion re-measures the scroll geometry.
  if (!_rearmFindsSentinelObserver()) void _maybeLoadMoreFinds()
}

// The serialized body of one load-more: fetch the page, hydrate the new
// authors, then incorporate the delta. Returns whether another page may be
// requested. Red-list enrichment was already started in the background by the
// loader and never blocks the append (plan §3.3).
async function _loadAndAppendNextFindsPage(loadSeq) {
  const page = await _loadCurrentFindsPage({ reset: false })
  if (loadSeq !== _loadFindsSeq) return false
  if (!page?.loaded) return false
  const addedItems = page.addedItems || []
  // Only the freshly added rows can introduce authors that are not cached yet;
  // `_loadProfilesForScope` skips the ones already hydrated for earlier pages.
  await _loadProfilesForScope(addedItems, loadSeq)
  if (loadSeq !== _loadFindsSeq) return false
  // The rows are about to be inserted, so the footer the append rebuilds must
  // read idle, not "loading" — the DOM flips in the same synchronous step the
  // cards land in, never before.
  _findsWaitingAtBoundary = false
  // Ordinary pagination incorporates the page delta in place. It must never
  // take the full-render path (`list.innerHTML = html`), which would destroy
  // and rehydrate every already-visible card and thumbnail (plan §2.1).
  await _appendFindsPage(addedItems)
  return loadSeq === _loadFindsSeq
}

// ── Filter + dispatch ─────────────────────────────────────────────────────────

// Exported as a test seam: preserved unchanged by Stage 1 for offline/queued-
// item filtering (plan §1.1) even though online search now runs server-side.
export function _matches(obs, q) {
  return [obs.common_name, obs.genus, obs.species, obs.location, obs.notes, obs.uncertain ? 'uncertain id' : '']
    .some(f => f && f.toLowerCase().includes(q))
}

function _isCurrentFindsRender(list, renderContext) {
  return _findsRenderGuard.isCurrent(renderContext?.renderSequence)
    && renderContext?.locale === getLocale()
    && renderContext?.accountGeneration === currentAccountGeneration()
    && list === document.getElementById('finds-list')
}

// The scope/visibility/status/search predicates the rendered list is derived
// from, captured once so the full render and the incremental page-append path
// (plan §2.2) apply exactly the same rules — the append path runs them over
// only the newly added rows.
function _findsFilterContext() {
  const primaryScope = _findsPrimaryScope()
  const currentScope = _currentScope()
  const mineScope = _findsSecondaryScope('mine')
  const feedScope = _findsSecondaryScope('feed')
  return {
    primaryScope,
    currentScope,
    mineScope,
    feedScope,
    statusFilter: getFindsEffectiveStatusFilter(primaryScope, state.findsStatusFilter),
    q: (state.searchQuery || '').toLowerCase().trim(),
    isFriendsScope: primaryScope === 'mine' ? mineScope === 'friends' : feedScope === 'friends',
  }
}

// Exported as a test seam: the append path must provably narrow a page delta
// with the identical predicates the full render uses.
export function _filterFindsItems(items, context = _findsFilterContext()) {
  const { primaryScope, currentScope, mineScope, statusFilter, q } = context
  let filtered = Array.isArray(items) ? items : []
  if (currentScope === 'user') {
    filtered = filtered.filter(obs => {
      if (String(obs.user_id || '') !== String(state.findsTargetUserId || '')) return false
      if (String(state.findsTargetUserId || '') === String(state.user?.id || '')) return true
      return isPublicVisibleObservation(obs, state.user?.id)
    })
  } else if (primaryScope === 'mine') {
    filtered = filtered.filter(obs => {
      if (String(obs.user_id || '') !== String(state.user?.id || '')) return false
      const visibility = normalizeObservationVisibility(obs.visibility)
      if (mineScope === 'all') return true
      if (mineScope === 'private') return visibility === 'private'
      return visibility === mineScope
    })
  } else {
    filtered = filtered.filter(obs => String(obs?.user_id || '') !== String(state.user?.id || ''))
  }
  filtered = filtered.filter(obs => matchesFindsStatus(obs, statusFilter))

  // Online search is server-side since Stage 1; this client-side pass still
  // narrows queued/local rows and keeps typing responsive before the
  // debounced authoritative page arrives.
  return q ? filtered.filter(obs => _matches(obs, q)) : filtered
}

function _currentFindsCache({ primaryScope, currentScope } = _findsFilterContext()) {
  if (currentScope === 'user') return _cache['user'] || []
  return primaryScope === 'mine' ? (_cache['mine'] || []) : (_cache['feed'] || [])
}

// Exported as a test seam (see finds.test.js).
export function _applyFilter() {
  const list     = document.getElementById('finds-list')
  if (!list) return Promise.resolve(false)
  const context = _findsFilterContext()
  const { isFriendsScope } = context
  const data = _filterFindsItems(_currentFindsCache(context), context)

  // Re-deriving the result set does not mean the list has to be rebuilt. When
  // the currently rendered list is the same kind of list (same scope, sort and
  // view) and its surviving cards are already in the new order, reconcile it in
  // place instead: search narrowing, the debounced authoritative search page and
  // status-filter changes all keep their untouched thumbnails. A genuine display
  // transition, an empty result, or a list that is not an extendable grouped
  // render still takes the full-render path, which plan §4 explicitly allows.
  const sort = _findsSort()
  const variant = state.findsView === 'two' || state.findsView === 'three' ? state.findsView : 'cards'
  const view = _renderedFindsView
  const outer = list.querySelector?.('.finds-grid-outer') || null
  const canReconcile = Boolean(view)
    && Boolean(outer)
    && data.length > 0
    && view.sort === sort
    && view.variant === variant
    && view.scope === context.currentScope
    && view.locale === getLocale()
    // The offline note is painted outside `.finds-grid-outer` by the full
    // renderers, so a list built online cannot be reconciled into an offline
    // one (or back) without losing or keeping that note wrongly.
    && view.offline === _isOfflineFindsMode()
    // A card whose images changed elsewhere must not survive a reconcile: the
    // reconcile path fetches images for inserted cards only, so the stale
    // thumbnail and photo-count badge would be carried over untouched.
    && _renderedStaleFindsImageIds(list).length === 0
    && _findsRenderedOrderMatches(list, _findsDisplayOrder(data, sort))

  const renderSequence = _findsRenderGuard.begin()
  const renderContext = {
    renderSequence,
    locale: getLocale(),
    accountGeneration: currentAccountGeneration(),
  }

  let renderPromise
  if (canReconcile) {
    renderPromise = _reconcileFindsList(list, outer, data, {
      variant,
      sort,
      currentScope: context.currentScope,
      renderContext,
    })
  } else {
    _renderedFindsView = null
    renderPromise = sort === 'species'
      ? _renderBySpecies(list, data, { variant: state.findsView, renderContext })
      : state.findsView === 'two'
        ? _renderCards(list, data, { variant: 'two', isFriends: isFriendsScope, renderContext })
        : state.findsView === 'three'
          ? _renderCards(list, data, { variant: 'three', isFriends: isFriendsScope, renderContext })
          : _renderCards(list, data, { variant: 'cards', isFriends: isFriendsScope, renderContext })
  }

  // Which invalidations this render answers: a full render re-fetches images
  // for every card it paints, a reconcile only for the ones it inserts. They
  // are dropped once the render actually commits — a render discarded by the
  // guard has painted nothing, so its ids must stay stale for the next one.
  const consumedStaleImageIds = canReconcile
    ? data.map(obs => String(obs.id))
    : [..._staleFindsImageIds]

  _findsRenderPromise = Promise.resolve(renderPromise).catch(err => {
    console.warn('Finds render failed:', err)
    return false
  }).then(committed => {
    if (committed) {
      for (const id of consumedStaleImageIds) _staleFindsImageIds.delete(id)
    }
    return committed
  }).then(_afterFindsRenderCommit)
  return _findsRenderPromise
}

// Runs after every render promise settles (full render, reconcile, append):
// whatever sentinel the list now holds is the one the prefetch observer must
// watch. Passes the render result through untouched.
function _afterFindsRenderCommit(result) {
  try {
    _syncFindsSentinelObserver()
  } catch (err) {
    console.warn('Finds sentinel observer sync failed:', err)
  }
  return result
}

// Plan §3.0.1: an un-initialized paging state is not evidence of an empty
// result set. Until the authoritative first page for the current paging state
// has returned, the empty branch of every renderer paints the loading shell
// instead of the empty text. This is a state distinction, not a timer.
function _findsInitialLoadPending(currentScope) {
  return !_getPagingState(currentScope).initialized
}

function _findsPendingStateHtml(scope) {
  if (_getPagingState(scope).error) {
    return `<div class="finds-error-state" role="status">${_esc(t('finds.couldNotLoad'))}
      <button id="finds-retry-btn" type="button" class="btn-primary">${_esc(t('capture.tryAgain'))}</button></div>`
  }
  return _findsLoadingShellHtml()
}

function _findsLoadingShellHtml() {
  return `<div class="finds-loading-state">${_esc(t('common.loading'))}</div>`
}

function _findsEmptyStateHtml(text) {
  return `<div class="finds-empty-state" style="padding: 24px 14px; color: var(--text-dim); font-size: 13px; text-align: center;">${_esc(text)}</div>`
}

function _pendingImageSource(obs) {
  if (!obs?._pendingPreviewUrl) return null
  return {
    primaryUrl: obs._pendingPreviewUrl,
    fallbackUrl: null,
  }
}

function _pendingStatusText(obs) {
  if (!obs?._pendingSync) return ''
  const total = Math.max(0, Number(obs._syncImageCount || obs._pendingPhotoCount || 0))
  const current = Math.max(1, Number(obs._syncImageIndex || 1))

  // Field-offline surface: while the app is in a cached / reauth reveal
  // mode, no upload is in flight — surface that explicitly instead of the
  // generic "Queued for upload" wording. This includes items stranded at
  // stage 'retrying' by a pre-disconnect failure: no retry can run while
  // the capability is denied, so "Waiting for connection" is the truth.
  // Blocked items still show their existing blocked reason.
  const mode = _findsAuthMode()
  const stage = String(obs._syncStage || '').trim()
  if (stage !== 'blocked' && stage !== 'uploading-image') {
    if (mode === 'cached') return t('finds.pendingWaitingConnection')
    if (mode === 'reauth') return t('finds.pendingWaitingSignIn')
  }
  if (!stage) return t('finds.pendingWaitingUpload')

  switch (obs._syncStage) {
    case 'saving-observation':
    case 'reconciling':
    case 'finalizing':
      return t('finds.pendingFinalizing')
    case 'uploading-image':
      return total > 0
        ? t('finds.pendingUploading', { current: Math.min(current, total), total })
        : t('finds.pendingUpload')
    case 'retrying':
      return obs._syncErrorMessage ? `${t('finds.pendingRetrying')}: ${obs._syncErrorMessage}` : t('finds.pendingRetrying')
    case 'blocked':
      if (obs._syncErrorCode === 'create_uncertain') return t('finds.pendingCreateUncertain')
      if (obs._syncBlockedReason) return obs._syncBlockedReason
      if (obs._blockedReason) return obs._blockedReason
      if (obs._syncErrorCode === 'privacy_slot_limit' || isPrivacySlotLimitError(obs._syncErrorMessage)) return PRIVACY_SLOT_LIMIT_USER_MESSAGE
      if (obs._syncErrorCode === 'image_too_large_for_plan' || isImageTooLargeForPlanError(obs._syncErrorMessage)) return IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE
      return obs._syncErrorMessage ? `Upload blocked: ${obs._syncErrorMessage}` : 'Upload blocked'
    default:
      return t('finds.pendingUpload')
  }
}

function _deleteQueueBtn(obs) {
  if (!obs._pendingSync) return ''
  // An upload whose first attempt has an unknown outcome and whose find is
  // not in the cloud: the user chooses to upload it again (D0 §10).
  const again = obs._syncStage === 'blocked' && obs._syncErrorCode === 'create_uncertain'
    ? `<button class="find-card-delete-btn find-card-retry-btn" data-recreate-id="${_esc(obs.id)}" title="${_esc(t('finds.uploadAgain'))}" aria-label="${_esc(t('finds.uploadAgain'))}">` +
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
      `<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>` +
      `</svg></button>`
    : ''
  return again + `<button class="find-card-delete-btn" data-delete-id="${_esc(obs.id)}">` +
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `<polyline points="3 6 5 6 21 6"/>` +
    `<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>` +
    `<path d="M10 11v6"/><path d="M14 11v6"/>` +
    `<path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>` +
    `</svg></button>`
}

export const _pendingStatusTextForTests = obs => _pendingStatusText(obs)
export const _queuedCardButtonsForTests = obs => _deleteQueueBtn(obs)

function _wireDeleteButtons(root) {
  root.querySelectorAll('.find-card-retry-btn[data-recreate-id]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation()
      _pendingScrollRestore = document.getElementById('screen-finds')?.scrollTop ?? null
      await recreateQueuedObservation(btn.dataset.recreateId)
      loadFinds()
    })
  })
  root.querySelectorAll('.find-card-delete-btn[data-delete-id]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation()
      _pendingScrollRestore = document.getElementById('screen-finds')?.scrollTop ?? null
      await deleteQueuedObservation(btn.dataset.deleteId, {
        onPhotoRowsRemoved: obsId => {
          invalidateFindsCardImages(obsId)
          if (state.currentScreen === 'finds') requestFindsRefresh()
        },
      })
      loadFinds()
    })
  })
}

function _restoreScroll() {
  if (_pendingScrollRestore === null) return
  const scroller = document.getElementById('screen-finds')
  if (scroller) scroller.scrollTop = _pendingScrollRestore
  _pendingScrollRestore = null
}

function _esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function _authorProfile(obs) {
  return _profileMap[obs.user_id] || null
}

function _authorHandle(obs) {
  const profile = _authorProfile(obs)
  if (profile?.username) return `@${profile.username}`
  if (profile?.display_name) return profile.display_name
  return t('common.unknown')
}

function _authorInitial(obs) {
  const profile = _authorProfile(obs)
  const source = profile?.username || profile?.display_name || '?'
  return String(source).replace(/^@/, '').trim().charAt(0).toUpperCase() || '?'
}

function _authorChip(obs, options = {}) {
  if (obs.user_id === state.user?.id) return ''
  const profile = _authorProfile(obs)
  const sizeClass = options.sizeClass || ''
  const isFriend = profile?.relationship?.friendStatus === 'accepted'
  const badge = isFriend
    ? `<span class="relationship-heart-badge" aria-hidden="true">
        <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
        </svg>
      </span>`
    : ''
  const wrapperClass = [
    'observation-author-chip-wrap',
    sizeClass,
    isFriend ? 'is-friend' : '',
  ].filter(Boolean).join(' ')
  if (profile?.avatar_url) {
    return `<div class="${wrapperClass}" title="${_esc(_authorHandle(obs))}">
      <div class="observation-author-chip ${isFriend ? 'is-friend' : ''}">
        <img src="${_esc(profile.avatar_url)}" alt="${_esc(_authorHandle(obs))}" loading="lazy" decoding="async">
      </div>
      ${badge}
    </div>`
  }
  return `<div class="${wrapperClass}" title="${_esc(_authorHandle(obs))}">
    <div class="observation-author-chip observation-author-chip--initial ${isFriend ? 'is-friend' : ''}">
      ${_esc(_authorInitial(obs))}
    </div>
    ${badge}
  </div>`
}

function _draftBadge(obs) {
  if (obs?.is_draft !== true) return ''
  if (String(obs?.user_id || '') !== String(state.user?.id || '')) return ''
  const ageState = classifyDraftAge(obs)
  const label = ageState === 'stale'
    ? t('finds.staleDraftBadge')
    : ageState === 'old'
      ? t('finds.oldDraftBadge')
      : t('finds.draftBadge')
  const className = ageState === 'stale'
    ? 'find-card-draft-badge--stale'
    : ageState === 'old'
      ? 'find-card-draft-badge--old'
      : ''
  return `<span class="find-card-draft-badge ${className}">${_esc(label)}</span>`
}

function _emptyFindsText(q, options = {}) {
  const currentScope = _currentScope()
  const primaryScope = _findsPrimaryScope()
  const mineScope = _findsSecondaryScope('mine')
  const feedScope = _findsSecondaryScope('feed')
  if (q) return t('finds.noResults', { query: q })
  if (currentScope === 'feed') {
    if (feedScope === 'all') return t('finds.noFeedFinds')
    if (feedScope === 'followed') return t('finds.noFollowed')
    if (feedScope === 'friends') return t('finds.noFriends')
    return t('finds.noPublicFinds')
  }
  if (primaryScope === 'mine') {
    if (mineScope === 'all') return options.capture ? t('finds.noObservationsCapture') : t('finds.noObservations')
    if (mineScope === 'private') return t('finds.noPrivateFinds')
    if (mineScope === 'friends') return t('finds.noFriends')
    return t('finds.noPublicFinds')
  }
  if (options.isFriends) return t('finds.noFriends')
  return options.capture ? t('finds.noObservationsCapture') : t('finds.noObservations')
}

// ── Render: by species ────────────────────────────────────────────────────────

function _speciesKey(obs) {
  const genus = obs.genus || ''
  const species = obs.species || ''
  const common = obs.common_name || ''
  // Taxonomy-v2 closeout Stage 2 Part B: grouping uses the shared
  // classifier so an unresolved external identity never lands in the
  // unidentified group.
  if (isObservationUnidentified(obs)) return '\x00unidentified'
  return `${genus}|${species}|${common}`.toLowerCase()
}

function _speciesLabel(obs) {
  const latin = formatScientificName(obs.genus || '', obs.species || '')
  const label = obs.common_name && latin ? `${obs.common_name} — ${latin}` : (obs.common_name || latin || t('finds.unidentified'))
  return obs.uncertain ? `? ${label}` : label
}

export function compareFindsByScientificName(first = {}, second = {}) {
  const firstName = formatScientificName(first.genus || '', first.species || '')
  const secondName = formatScientificName(second.genus || '', second.species || '')
  if (!firstName && secondName) return 1
  if (firstName && !secondName) return -1

  const scientificOrder = firstName.localeCompare(secondName, undefined, { sensitivity: 'base' })
  if (scientificOrder) return scientificOrder
  return _speciesLabel(first).localeCompare(_speciesLabel(second), undefined, { sensitivity: 'base' })
}

function _uncertainPrefix(obs) {
  return obs?.uncertain ? '<span class="find-card-uncertain" aria-label="Uncertain ID">?</span> ' : ''
}

// FNV-1a, base36. Only ever used to compare a card's rendered identification
// against a fresh model, so it needs to be stable, cheap and safe to put in an
// attribute — not cryptographic.
function _findsIdentityHash(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/**
 * Everything a card paints about an observation's identification, in one place.
 *
 * Both the initial render and the reconcile path's change detection read this,
 * so the two cannot drift: the signature is derived from the very markup that
 * gets painted, not from a second, parallel list of "fields that matter".
 *
 * Its first character encodes identified vs unidentified directly, so that
 * transition can never be missed by a hash collision.
 */
export function findsCardIdentityPresentation(obs = {}) {
  const latin = formatScientificName(obs.genus || '', obs.species || '')
  const isUnknown = isObservationUnidentified(obs)
  const displayName = obs.common_name || latin || t('finds.unidentified')
  const uncertainPrefix = _uncertainPrefix(obs)
  // Names are owner-editable observation text shown to other users: escape.
  const commonHtml = _esc(obs.common_name)
  const latinHtml = _esc(latin)
  const nameInnerHtml = isUnknown
    ? `${uncertainPrefix}${t('finds.unidentified')}`
    : obs.common_name && latin
      ? `${uncertainPrefix}${commonHtml} &mdash; <em class="find-card-scientific">${latinHtml}</em>`
      : obs.common_name
        ? `${uncertainPrefix}${commonHtml}`
        : `${uncertainPrefix}<em class="find-card-scientific">${latinHtml}</em>`
  const compactInnerHtml = isUnknown
    ? `${uncertainPrefix}${t('finds.unidentified')}`
    : `${uncertainPrefix}${_esc(displayName)}`
  const unknownClass = isUnknown ? ' unidentified' : ''
  const nameHtml = `<span class="find-card-name${unknownClass}">${nameInnerHtml}</span>`
  const compactNameHtml =
    `<span class="find-card-name find-card-name--compact${unknownClass}">${compactInnerHtml}</span>`
  const signature = `${isUnknown ? 'u' : 'i'}`
    + _findsIdentityHash(`${nameHtml}\u001f${compactNameHtml}`)
  return {
    latin, isUnknown, displayName,
    nameInnerHtml, compactInnerHtml, nameHtml, compactNameHtml,
    signature,
  }
}

/** The name element a card paints its identification into, for either layout. */
function _findsCardNameElement(card) {
  return card?.querySelector?.('.find-card-name') || null
}

/**
 * Repaint surviving cards whose identification presentation changed.
 *
 * Taxonomy-v2 closeout: `_reconcileFindsList` handled additions, removals and
 * group counts, but a card whose id was already rendered was left untouched.
 * Identifying an observation changes neither its id nor its position, so the
 * reconcile path was selected and the card went on showing "Unidentified"
 * while the model behind it already held `Entoloma conferendum`. Measured on
 * 2026-09-24: the authoritative row and the refreshed Finds page both carried
 * the name, and only the DOM was stale, until navigation forced a full render.
 *
 * Only cards whose signature actually changed are touched, so reconcile keeps
 * its existing cost for an unchanged list.
 */
function _findsChangedSurvivors(list, survivors) {
  if (!survivors?.length) return []
  const cards = new Map()
  for (const card of list.querySelectorAll('.find-card[data-id]') || []) {
    const id = card?.dataset?.id
    if (id != null && !cards.has(String(id))) cards.set(String(id), card)
  }

  const changed = []
  for (const obs of survivors) {
    const card = cards.get(String(obs.id))
    if (!card) continue
    const presentation = findsCardIdentityPresentation(obs)
    if (card.dataset.nameSig === presentation.signature) continue
    changed.push({ obs, card, presentation })
  }
  return changed
}

// What a queued card's action buttons depend on.
function _pendingCardSignature(obs) {
  return obs?._syncStage === 'blocked' ? `blocked:${obs._syncErrorCode || ''}` : 'pending'
}

function _findsPendingActionsChanged(list, survivors) {
  const cards = new Map()
  for (const card of list.querySelectorAll('.find-card[data-id]') || []) {
    const id = card?.dataset?.id
    if (id != null && !cards.has(String(id))) cards.set(String(id), card)
  }
  return (survivors || []).some(obs => obs?._pendingSync
    && cards.get(String(obs.id))?.dataset?.pendingSig !== undefined
    && cards.get(String(obs.id)).dataset.pendingSig !== _pendingCardSignature(obs))
}

export const _findsPendingActionsChangedForTests = (list, survivors) => _findsPendingActionsChanged(list, survivors)

function _repaintChangedFindsSurvivors(changed, variant) {
  const compact = variant === 'two' || variant === 'three'
  const repainted = []
  for (const { obs, card, presentation } of changed) {
    const nameEl = _findsCardNameElement(card)
    if (!nameEl) continue
    // Replace the element with the SAME markup `_findsCardHtml` would emit,
    // rather than patching its innards and toggling classes separately. One
    // builder, so a repainted card is indistinguishable from a freshly
    // rendered one.
    nameEl.insertAdjacentHTML(
      'beforebegin', compact ? presentation.compactNameHtml : presentation.nameHtml)
    nameEl.remove()
    card.dataset.nameSig = presentation.signature
    repainted.push(String(obs.id))
  }
  return repainted
}

function _findsRedlistSummary(obs = {}) {
  const category = String(
    obs.top_redlist_category
    ?? obs.topRedlistCategory
    ?? obs.redlist_category
    ?? obs.redlistCategory
    ?? obs.redListCategory
    ?? ''
  ).trim().toUpperCase()
  if (!category) return null
  const source = String(
    obs.top_redlist_source
    ?? obs.topRedlistSource
    ?? obs.redlist_source
    ?? obs.redlistSource
    ?? obs.redListSource
    ?? ''
  ).trim()
  return {
    redlistCategory: category,
    redlistSource: source || null,
  }
}

export function renderFindsRedlistTag(obs = {}) {
  const summary = _findsRedlistSummary(obs)
  return summary ? renderIdentifyRedlistBadge(summary) : ''
}

async function _attachFindsRedlistTags(observations, loadSeq = _loadFindsSeq) {
  if (loadSeq !== _loadFindsSeq) return
  const items = Array.isArray(observations) ? observations.filter(Boolean) : []
  if (!items.length) return

  const missingIds = []
  const seenIds = new Set()
  for (const obs of items) {
    const id = String(obs?.id || '').trim()
    if (!id || obs?._pendingSync || seenIds.has(id)) continue
    seenIds.add(id)
    if (_findsRedlistSummary(obs)) continue
    missingIds.push(id)
  }

  if (!missingIds.length) return

  const summaries = await loadObservationRedlistSummaries(missingIds)
  if (loadSeq !== _loadFindsSeq) return

  for (const obs of items) {
    const id = String(obs?.id || '').trim()
    const summary = summaries.get(id)
    if (!summary) continue
    obs.top_redlist_category = summary.topRedlistCategory
    obs.topRedlistCategory = summary.topRedlistCategory
    if (summary.topRedlistSource) {
      obs.top_redlist_source = summary.topRedlistSource
      obs.topRedlistSource = summary.topRedlistSource
    }
  }
}

// Plan §3.3/§3.4: red-list enrichment runs off the critical path. The loader
// commits the page and returns; this task looks the badges up in the
// background and, when they arrive, mutates the cached rows (so any later
// render includes them) and patches the badge into cards already on screen —
// never by rebuilding the card. A failure logs and leaves the cards badgeless;
// a query/scope reset in the meantime makes the completion a no-op.
function _scheduleFindsRedlistEnrichment(items, loadSeq) {
  const pending = (Array.isArray(items) ? items : [])
    .filter(obs => obs && !obs._pendingSync && !_findsRedlistSummary(obs))
  if (!pending.length) return Promise.resolve(false)
  const task = (async () => {
    try {
      await _attachFindsRedlistTags(pending, loadSeq)
      if (loadSeq !== _loadFindsSeq) return false
      _patchFindsRedlistBadges(pending)
      return true
    } catch (err) {
      console.warn('Finds red-list enrichment failed:', err)
      return false
    }
  })()
  _findsBackgroundEnrichment.add(task)
  task.finally(() => _findsBackgroundEnrichment.delete(task)).catch(() => {})
  return task
}

// In-place badge patch for cards/tiles already rendered. The badge is an
// absolutely positioned child of the photo wrap, so appending it there is
// layout-identical to the position the card template emits it at.
// Exported as a test seam.
export function _patchFindsRedlistBadges(items) {
  const list = globalThis.document?.getElementById?.('finds-list')
  if (!list?.querySelectorAll) return 0
  const byId = new Map()
  for (const obs of Array.isArray(items) ? items : []) {
    if (obs && _findsRedlistSummary(obs)) byId.set(String(obs.id), obs)
  }
  if (!byId.size) return 0
  let patched = 0
  const hosts = [
    ...(list.querySelectorAll('.find-card[data-id]') || []),
    ...(list.querySelectorAll('.find-tile[data-id]') || []),
  ]
  for (const card of hosts) {
    const obs = byId.get(String(card?.dataset?.id ?? ''))
    if (!obs) continue
    const wrap = card.querySelector?.('.find-card-photo-wrap') || card.querySelector?.('.find-tile-photo')
    if (!wrap?.insertAdjacentHTML) continue
    wrap.querySelector?.('.ai-result-row-redlist')?.remove?.()
    wrap.insertAdjacentHTML('beforeend', renderFindsRedlistTag(obs))
    patched += 1
  }
  return patched
}

// ── Card wiring ───────────────────────────────────────────────────────────────

function _wireFindsCardElement(card, lookup) {
  card.addEventListener('click', () => {
    const obs = lookup(card.dataset.id)
    if (obs?._pendingSync) {
      showToast(_pendingStatusText(obs))
      return
    }
    _pendingScrollRestore = document.getElementById('screen-finds')?.scrollTop ?? null
    openFindDetail(card.dataset.id)
  })
}

function _wireFindsCards(root, data) {
  const lookup = id => (data || []).find(item => String(item.id) === String(id))
  root.querySelectorAll('.find-card[data-id]').forEach(card => _wireFindsCardElement(card, lookup))
}

// Wire ONLY the freshly inserted cards (plan §2.8: no "query all cards and
// rebind all events" pass). One traversal builds an id→element map, then each
// newly added observation binds its own card's click/delete/media handlers.
// Pre-existing cards are never revisited, so their media bindings and object
// URLs are left exactly as they are.
function _wireAppendedFindsCards(list, items) {
  const lookup = id => items.find(item => String(item.id) === String(id))
  const byId = new Map()
  for (const card of list.querySelectorAll('.find-card[data-id]')) {
    const id = card?.dataset?.id
    if (id == null) continue
    if (!byId.has(String(id))) byId.set(String(id), card)
  }
  for (const obs of items) {
    const card = byId.get(String(obs.id))
    if (!card) continue
    _wireFindsCardElement(card, lookup)
    _wireDeleteButtons(card)
    wireImageFallback(card)
  }
}

// ── Incremental page append ───────────────────────────────────────────────────

function _findsGroupElement(root, selector, datasetKey, value) {
  for (const node of root.querySelectorAll(selector) || []) {
    if (node?.dataset?.[datasetKey] === value) return node
  }
  return null
}

// The bottom sentinel/footer is updated in place; prior groups are untouched
// (plan §2.5) and the sentinel node itself survives every incremental append
// (plan §3.1), so the prefetch observer keeps watching the same element.
function _updateFindsFooter(list, scope, { insert = true } = {}) {
  const existing = list.querySelector?.(`.${FINDS_SENTINEL_CLASS}`)
  if (!existing) {
    if (insert) list.insertAdjacentHTML('beforeend', _findsFooterHtml(scope))
    return
  }
  const { modifier, text } = _findsSentinelState(scope)
  existing.classList?.remove?.(FINDS_SENTINEL_LOADING_CLASS, FINDS_SENTINEL_DONE_CLASS)
  if (modifier) existing.classList?.add?.(modifier)
  existing.textContent = text
}

// For each newly added item, the already-rendered item it must be inserted
// before — or `null` when it belongs at the end of its section. `keyOf`
// narrows the search to one section: date grouping anchors against the whole
// list, species grouping anchors against the item's own species group, which
// is the order the species renderer preserves inside a group.
// Exported as a test seam.
export function _findsInsertionAnchors(targetList, addedSet, keyOf = () => '') {
  const anchors = new Map()
  const nextRenderedByKey = new Map()
  for (let i = targetList.length - 1; i >= 0; i--) {
    const item = targetList[i]
    const key = keyOf(item)
    if (addedSet.has(item)) anchors.set(item, nextRenderedByKey.get(key) ?? null)
    else nextRenderedByKey.set(key, item)
  }
  return anchors
}

function _findsRenderedCardIds(list) {
  const ids = new Set()
  for (const card of list.querySelectorAll('.find-card[data-id]') || []) {
    const id = card?.dataset?.id
    if (id != null) ids.add(String(id))
  }
  return ids
}

// The order cards actually appear in, which is NOT the cache order under
// species sort: the species renderer regroups the date-ordered result set into
// alphabetically ordered species groups. Comparing DOM order against the raw
// cache order rejected every species list whose alphabetical group order
// differed from its date order — i.e. almost all of them — and fell back to a
// full destructive render.
function _findsDisplayOrder(data, sort) {
  if (sort !== 'species') return data
  return _findsSpeciesGroupsFor(data).flatMap(group => group.items)
}

// Reconciliation may only extend/trim the list in place; it must never be used
// to silently reorder it. The cards currently on screen that survive into the
// new result set have to already be in that set's display order — which also
// catches a species group whose position would move.
function _findsRenderedOrderMatches(list, targetList) {
  const targetIds = new Set(targetList.map(obs => String(obs.id)))
  const renderedIds = new Set()
  const renderedOrder = []
  for (const card of list.querySelectorAll('.find-card[data-id]') || []) {
    const id = String(card?.dataset?.id ?? '')
    if (!id) continue
    renderedIds.add(id)
    if (targetIds.has(id)) renderedOrder.push(id)
  }
  const expected = targetList.map(obs => String(obs.id)).filter(id => renderedIds.has(id))
  return renderedOrder.length === expected.length
    && renderedOrder.every((id, index) => id === expected[index])
}

// Anchors are always cards that were already on screen before this append, so
// one snapshot taken up front is both correct and cheaper than re-querying the
// list for every inserted row.
function _findsCardWrapSnapshot(list) {
  const wraps = new Map()
  for (const card of list.querySelectorAll('.find-card[data-id]') || []) {
    const id = card?.dataset?.id
    if (id == null || wraps.has(String(id))) continue
    if (card.parentElement) wraps.set(String(id), card.parentElement)
  }
  return wraps
}

// Incorporate a date-sorted page. Because the cache order now mirrors the
// server's (`compareFindsListOrder`), rows sharing a date are contiguous, so
// every insertion resolves to one of three cases and never has to split an
// existing group: insert before an anchor in the same date group, append to
// an existing date group, or open a new date group immediately before the
// anchor's group.
function _appendDateGroups(cardWraps, outer, targetList, addedItems, { variant, imageData }) {
  const addedSet = new Set(addedItems)
  const anchors = _findsInsertionAnchors(targetList, addedSet)
  for (const obs of addedItems) {
    const dateKey = _findsDateKey(obs)
    const cardHtml = _findsCardHtml(obs, { variant, mode: 'date', imageData })
    const anchor = anchors.get(obs) ?? null

    if (anchor && _findsDateKey(anchor) === dateKey) {
      const anchorWrap = cardWraps.get(String(anchor.id))
      if (!anchorWrap?.insertAdjacentHTML) return false
      anchorWrap.insertAdjacentHTML('beforebegin', cardHtml)
      continue
    }

    const grid = _findsGroupElement(outer, '.finds-grid[data-date-key]', 'dateKey', dateKey)
    if (grid) {
      grid.insertAdjacentHTML('beforeend', cardHtml)
      continue
    }

    const groupHtml = _findsDateGroupHtml(dateKey, variant, cardHtml)
    if (!anchor) {
      outer.insertAdjacentHTML('beforeend', groupHtml)
      continue
    }
    // Dates are contiguous and ordered, so the anchor is necessarily the
    // first card of its own group: the new group goes before that separator.
    const anchorSep = _findsGroupElement(
      outer, '.finds-date-sep[data-date-key]', 'dateKey', _findsDateKey(anchor),
    )
    if (!anchorSep?.insertAdjacentHTML) return false
    anchorSep.insertAdjacentHTML('beforebegin', groupHtml)
  }
  return true
}

// Incorporate a species-sorted page. A species group already on screen grows
// in place (its count updated, its element reused); a newly discovered species
// is inserted at its correct alphabetical position, with unidentified last.
function _appendSpeciesGroups(cardWraps, outer, targetList, addedItems, { variant, imageData }) {
  const view = _renderedFindsView
  const addedSet = new Set(addedItems)
  const anchors = _findsInsertionAnchors(targetList, addedSet, _speciesKey)
  const { groups, ops } = planFindsSpeciesAppend(view?.speciesGroups || [], addedItems)

  for (const op of ops) {
    if (op.type === 'append') {
      const grid = _findsGroupElement(
        outer, '.finds-grid[data-species-key]', 'speciesKey', _findsSpeciesDomKey(op.key),
      )
      if (!grid) return false
      for (const obs of op.items) {
        const cardHtml = _findsCardHtml(obs, { variant, mode: 'species', imageData })
        const anchor = anchors.get(obs) ?? null
        const anchorWrap = anchor ? cardWraps.get(String(anchor.id)) : null
        if (anchorWrap?.insertAdjacentHTML) anchorWrap.insertAdjacentHTML('beforebegin', cardHtml)
        else grid.insertAdjacentHTML('beforeend', cardHtml)
      }
      const meta = _findsGroupElement(
        outer, '.finds-species-meta[data-species-key]', 'speciesKey', _findsSpeciesDomKey(op.key),
      )
      if (meta) meta.innerHTML = tp('finds.observationCount', op.count)
      continue
    }

    const cardsHtml = op.items
      .map(obs => _findsCardHtml(obs, { variant, mode: 'species', imageData }))
      .join('')
    const groupHtml = _findsSpeciesGroupHtml(op.key, op.label, op.count, variant, cardsHtml)
    if (op.beforeKey === null) {
      outer.insertAdjacentHTML('beforeend', groupHtml)
      continue
    }
    const anchorSep = _findsGroupElement(
      outer, '.finds-date-sep[data-species-key]', 'speciesKey', _findsSpeciesDomKey(op.beforeKey),
    )
    if (!anchorSep?.insertAdjacentHTML) return false
    anchorSep.insertAdjacentHTML('beforebegin', groupHtml)
  }
  if (view) view.speciesGroups = groups
  return true
}

async function _renderFindsAppend(list, outer, targetList, items, { variant, sort, renderContext, currentScope }) {
  // Plan §2.4: metadata is fetched for the newly rendered cards only. Nothing
  // already on screen is looked up again or rewired.
  const imageVariant = variant === 'cards' ? 'medium' : 'small'
  const nonPending = items.filter(obs => !obs._pendingSync).map(obs => obs.id)
  let imageData = {}
  try {
    imageData = (await (variant === 'cards'
      ? fetchCardImages(nonPending, { variant: imageVariant })
      : fetchFirstImages(nonPending, { variant: imageVariant }))) || {}
  } catch (err) {
    console.warn('Finds images failed:', err)
  }
  if (!_isCurrentFindsRender(list, renderContext)) return false

  const cardWraps = _findsCardWrapSnapshot(list)
  const inserted = sort === 'species'
    ? _appendSpeciesGroups(cardWraps, outer, targetList, items, { variant, imageData })
    : _appendDateGroups(cardWraps, outer, targetList, items, { variant, imageData })

  // The DOM no longer matches what the append was planned against (a group or
  // anchor element is missing). Rebuild authoritatively rather than guess — the
  // full render supersedes anything this pass had already inserted. Clearing
  // the view is what forces `_applyFilter()` down its full-render path instead
  // of reconciling against a list it has just been told not to trust.
  if (!inserted) {
    _renderedFindsView = null
    return _applyFilter()
  }

  _updateFindsFooter(list, currentScope)
  _wireAppendedFindsCards(list, items)
  return true
}

// A group whose last card was just removed leaves its separator (and, for
// species sort, its count line) behind. Drop the whole scaffolding.
function _pruneEmptyFindsGroups(outer, sort) {
  const isSpecies = sort === 'species'
  const datasetKey = isSpecies ? 'speciesKey' : 'dateKey'
  const gridSelector = isSpecies ? '.finds-grid[data-species-key]' : '.finds-grid[data-date-key]'
  const scaffolding = isSpecies
    ? ['.finds-date-sep[data-species-key]', '.finds-species-meta[data-species-key]']
    : ['.finds-date-sep[data-date-key]']
  for (const grid of [...(outer.querySelectorAll(gridSelector) || [])]) {
    if ((grid.querySelectorAll('.find-card[data-id]') || []).length) continue
    const key = grid.dataset?.[datasetKey]
    for (const selector of scaffolding) {
      _findsGroupElement(outer, selector, datasetKey, key)?.remove?.()
    }
    grid.remove?.()
  }
}

// Bring the rendered list to `targetList` by removing the cards that dropped
// out and inserting the ones that came in — leaving every card that appears in
// both exactly as it is (plan §2.1, applied to search transitions rather than
// only to load-more).
//
// This is what the two search paths need. Typing a character narrows the cached
// list locally, and ~250 ms later the authoritative server page reconciles it
// again; both used to be full `list.innerHTML = html` renders, so every visible
// thumbnail was destroyed and rebound twice per keystroke — the double flicker
// reported from device QA on 2026-09-11.
//
// Returns false if an insertion could not be placed, in which case the caller
// rebuilds. Removals are deliberately performed in the same synchronous block
// as insertions, after the image lookup, so the list never shows a half-applied
// state.
async function _reconcileFindsList(list, outer, targetList, { variant, sort, currentScope, renderContext }) {
  const targetIds = new Set(targetList.map(obs => String(obs.id)))
  const renderedIds = _findsRenderedCardIds(list)
  const survivors = targetList.filter(obs => renderedIds.has(String(obs.id)))
  const additions = targetList.filter(obs => !renderedIds.has(String(obs.id)))
  const removedIds = [...renderedIds].filter(id => !targetIds.has(id))

  // Metadata is fetched for the inserted cards only; a surviving card is never
  // looked up again, and a pure narrowing performs no lookup at all (and so no
  // await, leaving no window in which the list is partially updated).
  let imageData = {}
  if (additions.length) {
    const imageVariant = variant === 'cards' ? 'medium' : 'small'
    const nonPending = additions.filter(obs => !obs._pendingSync).map(obs => obs.id)
    try {
      imageData = (await (variant === 'cards'
        ? fetchCardImages(nonPending, { variant: imageVariant })
        : fetchFirstImages(nonPending, { variant: imageVariant }))) || {}
    } catch (err) {
      console.warn('Finds images failed:', err)
    }
    if (!_isCurrentFindsRender(list, renderContext)) return false
  }

  // A survivor whose identification changed must be repainted here: its id and
  // position are unchanged, so nothing below would touch it and the card would
  // keep its pre-identification text.
  //
  // Under species sort the name is also the grouping key, so a changed survivor
  // belongs in a different group than the one it is rendered in. Rebuild
  // authoritatively rather than patching a card into the wrong group — the same
  // escape hatch the append planner uses below.
  const changedSurvivors = _findsChangedSurvivors(list, survivors)
  // A queued card whose actions changed (it became blocked, or create
  // uncertain with its Upload again button) is rebuilt: the name repaint
  // below would keep its old buttons.
  if ((sort === 'species' && changedSurvivors.length) || _findsPendingActionsChanged(list, survivors)) {
    _renderedFindsView = null
    return _applyFilter()
  }
  _repaintChangedFindsSurvivors(changedSurvivors, variant)

  if (removedIds.length) {
    const wraps = _findsCardWrapSnapshot(list)
    for (const id of removedIds) wraps.get(id)?.remove?.()
    _pruneEmptyFindsGroups(outer, sort)
  }

  // The append planner below reads `_renderedFindsView.speciesGroups`, so it
  // has to describe the post-removal list before anything is inserted.
  if (sort === 'species') {
    const previousCounts = new Map((_renderedFindsView?.speciesGroups || []).map(group => [group.key, group.count]))
    const groups = _findsSpeciesGroupsFor(survivors).map(group => ({
      key: group.key,
      label: group.label,
      representative: group.representative,
      count: group.items.length,
    }))
    for (const group of groups) {
      if (previousCounts.get(group.key) === group.count) continue
      const meta = _findsGroupElement(
        outer, '.finds-species-meta[data-species-key]', 'speciesKey', _findsSpeciesDomKey(group.key),
      )
      if (meta) meta.innerHTML = tp('finds.observationCount', group.count)
    }
    if (_renderedFindsView) _renderedFindsView.speciesGroups = groups
  }

  if (additions.length) {
    const cardWraps = _findsCardWrapSnapshot(list)
    const inserted = sort === 'species'
      ? _appendSpeciesGroups(cardWraps, outer, targetList, additions, { variant, imageData })
      : _appendDateGroups(cardWraps, outer, targetList, additions, { variant, imageData })
    if (!inserted) {
      // The DOM no longer matches what this pass was planned against. Rebuild
      // authoritatively; clearing the view forces the full-render path.
      _renderedFindsView = null
      return _applyFilter()
    }
    _wireAppendedFindsCards(list, additions)
  }

  _updateFindsFooter(list, currentScope)
  _restoreScroll()
  return true
}

// Incremental page incorporation (plan §2.2/§2.3). Adds only the rows in
// `addedItems`, each at its own position in the current result order; never
// assigns `list.innerHTML`. Falls back to the full `_applyFilter()` render
// only when the current DOM is not an extendable grouped list — an
// empty/offline/loading state, a tiles render, or a scope/sort/view change
// since the last full render.
// Exported as a test seam.
export function _appendFindsPage(addedItems) {
  const list = document.getElementById('finds-list')
  if (!list) return Promise.resolve(false)
  const context = _findsFilterContext()
  const sort = _findsSort()
  const variant = state.findsView === 'two' || state.findsView === 'three' ? state.findsView : 'cards'
  const view = _renderedFindsView
  const outer = list.querySelector?.('.finds-grid-outer') || null
  if (!view
    || !outer
    || view.sort !== sort
    || view.variant !== variant
    || view.scope !== context.currentScope
    || view.locale !== getLocale()
    || view.offline !== _isOfflineFindsMode()) {
    return _applyFilter()
  }

  // A page enters the cache before its caller finishes profile enrichment, and
  // a sort / view / status change during that wait runs a full `_applyFilter()`
  // straight off the cache — which already contains this delta. That render
  // commits a list satisfying every check above (they compare the view against
  // *current* state, not against state as of the fetch), so the delta would be
  // inserted a second time: duplicate cards, inflated species counts, and a
  // second click handler bound to the already-rendered card. Asking the DOM
  // what it currently holds is the authoritative answer, and doing it here —
  // before `_renderFindsAppend`'s image lookup — also keeps metadata from
  // being re-fetched for rows that are already on screen.
  const alreadyRendered = _findsRenderedCardIds(list)
  const items = _filterFindsItems(addedItems || [], context)
    .filter(obs => !alreadyRendered.has(String(obs.id)))
  if (!items.length) {
    // Nothing left to add: either nothing survived the active
    // visibility/status/search predicates, or an intervening full render
    // already put these rows on screen. Either way the footer still has to
    // reflect the new paging state.
    _updateFindsFooter(list, context.currentScope)
    return Promise.resolve(true)
  }

  // The full current result order is what positions decide against; the added
  // rows are a subset of it.
  const targetList = _filterFindsItems(_currentFindsCache(context), context)
  const renderContext = {
    renderSequence: _findsRenderGuard.begin(),
    locale: getLocale(),
    accountGeneration: currentAccountGeneration(),
  }
  const renderPromise = _renderFindsAppend(list, outer, targetList, items, {
    variant,
    sort,
    renderContext,
    currentScope: context.currentScope,
  })
  _findsRenderPromise = Promise.resolve(renderPromise).catch(err => {
    console.warn('Finds append render failed:', err)
    return false
  }).then(_afterFindsRenderCommit)
  return _findsRenderPromise
}

// ── Shared card markup ────────────────────────────────────────────────────────

// One source of truth for a Finds card, used by the full renderers and by the
// incremental page-append path (plan §2.5: "factor card markup so full render
// and incremental render do not drift into two independent versions").
//
// `mode` is the active grouping: 'date' reproduces `_renderCards`' layout
// (author line + visibility icons) and 'species' reproduces
// `_renderBySpecies`' layout (neither). Those two differences, plus the
// always-present meta row in species/cards, are the only ways the two
// pre-existing card templates differed; they are preserved exactly so this
// refactor changes no rendered output.
const FINDS_PENDING_SYNC_ICON = `<svg class="find-card-vis-icon find-card-status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19a4.5 4.5 0 1 0-1.8-8.62A6 6 0 0 0 5 13a4 4 0 0 0 .8 7.92H17.5"/><path d="m4 4 16 16"/></svg>`
const FINDS_PRIVATE_ICON = `<svg class="find-card-vis-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`
const FINDS_FRIENDS_ICON = `<svg class="find-card-vis-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`
const FINDS_SPORES_ICON = `<svg class="find-card-vis-icon" style="stroke: var(--amber);" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="12" rx="4" ry="8" transform="rotate(30 12 12)"/></svg>`

function _findsCardHtml(obs, { variant = 'cards', mode = 'date', imageData = {} } = {}) {
  // One source for what a card says about identification, shared with the
  // reconcile path's survivor-change detection.
  const identity = findsCardIdentityPresentation(obs)
  const { latin, isUnknown, nameHtml, compactNameHtml } = identity
  const identitySignatureAttr = ` data-name-sig="${identity.signature}"${obs._pendingSync ? ` data-pending-sig="${_esc(_pendingCardSignature(obs))}"` : ''}`

  const loc = obs.location || (obs.gps_latitude && obs.gps_longitude
    ? `${obs.gps_latitude.toFixed(3)}° N, ${obs.gps_longitude.toFixed(3)}° E`
    : null)

  const authorMeta = mode === 'date' && obs.user_id !== state.user?.id
    ? `<div class="find-card-author">${_esc(_authorHandle(obs))}</div>`
    : ''

  const visibility = normalizeObservationVisibility(obs.visibility)
  const statusIcon = obs._pendingSync
    ? FINDS_PENDING_SYNC_ICON
    : mode === 'date'
      ? (visibility === 'private' ? FINDS_PRIVATE_ICON : visibility === 'friends' ? FINDS_FRIENDS_ICON : '')
      : ''
  const sporesIcon = obs.has_spores ? FINDS_SPORES_ICON : ''
  const metaLead = _findsCardMetaLeadHtml(obs, loc)
  const metaRowHtml = `<div class="find-card-loc">${metaLead}${sporesIcon}${statusIcon}${_deleteQueueBtn(obs)}</div>`
  const hasMetaRow = Boolean(metaLead || statusIcon || sporesIcon)
  const pendingClass = obs._pendingSync ? ' find-card--pending' : ''

  if (variant === 'two') {
    const photoInner = imageHtml(
      obs._pendingSync ? _pendingImageSource(obs) : imageData[obs.id],
      '',
      'find-card-photo-placeholder'
    )
    return `<div class="find-card-wrap find-card-wrap--two">
            <div class="find-card find-card--two${pendingClass}" data-id="${obs.id}"${identitySignatureAttr}>
              <div class="find-card-photo-wrap find-card-photo-wrap--two">${photoInner}${renderFindsRedlistTag(obs)}${_draftBadge(obs)}${_authorChip(obs, { sizeClass: 'observation-author-chip--card' })}</div>
              <div class="find-card-body find-card-body--two">
                ${compactNameHtml}
                ${authorMeta}
                ${hasMetaRow ? metaRowHtml : ''}
              </div>
            </div>
          </div>`
  }

  if (variant === 'three') {
    const photoInner = imageHtml(
      obs._pendingSync ? _pendingImageSource(obs) : imageData[obs.id],
      '',
      'find-card-photo-placeholder'
    )
    return `<div class="find-card-wrap find-card-wrap--three">
            <div class="find-card find-card--three${pendingClass}" data-id="${obs.id}"${identitySignatureAttr}>
              <div class="find-card-photo-wrap find-card-photo-wrap--three">${photoInner}${renderFindsRedlistTag(obs)}${_draftBadge(obs)}${_authorChip(obs, { sizeClass: 'observation-author-chip--card observation-author-chip--compact' })}</div>
              <div class="find-card-body find-card-body--three">
                ${compactNameHtml}
                ${obs._pendingSync ? `<div class="find-card-loc">${sporesIcon}${statusIcon}${_deleteQueueBtn(obs)}</div>` : ''}
              </div>
            </div>
          </div>`
  }

  // Single-column cards view — polaroid layout with up to 2 photos
  const cardImg = imageData[obs.id]
  const photoCount = obs._pendingSync ? (obs._pendingPhotoCount || 0) : (cardImg?.count || 0)
  const countBadge = photoCount > 1
    ? `<span class="find-card-photo-count">(${photoCount})</span>`
    : ''
  const photoWrapInner = obs._pendingSync
    ? imageHtml(_pendingImageSource(obs), '', 'find-card-photo-placeholder')
    : cardImg?.second
      ? `<div class="find-card-polaroid">
                <div class="find-card-polaroid-frame">${imageHtml(cardImg.first, 'find-card-polaroid-img', 'find-card-polaroid-empty')}</div>
                <div class="find-card-polaroid-frame">${imageHtml(cardImg.second, 'find-card-polaroid-img', 'find-card-polaroid-empty')}</div>
              </div>`
      : cardImg?.first
        ? `<div class="find-card-polaroid find-card-polaroid--single">
                  <div class="find-card-polaroid-frame find-card-polaroid-frame--single">${imageHtml(cardImg.first, 'find-card-polaroid-img', 'find-card-polaroid-empty')}</div>
                </div>`
        : imageHtml(cardImg, '', 'find-card-photo-placeholder')

  // Species grouping historically always emitted the meta row for the
  // single-column card; date grouping emitted it only when it had content.
  // Preserved rather than unified so this refactor is visually inert.
  const showMetaRow = mode === 'species' ? true : hasMetaRow

  return `<div class="find-card-wrap">
          <div class="find-card${pendingClass}" data-id="${obs.id}"${identitySignatureAttr}>
            <div class="find-card-photo-wrap">${photoWrapInner}${renderFindsRedlistTag(obs)}${_draftBadge(obs)}${_authorChip(obs, { sizeClass: 'observation-author-chip--card' })}</div>
            <div class="find-card-body">
              <div class="find-card-name-row">${nameHtml}${countBadge}</div>
              ${authorMeta}
              ${showMetaRow ? metaRowHtml : ''}
            </div>
          </div>
        </div>`
}

// ── Group markup + incremental grouping plans ─────────────────────────────────

function _findsDateKey(obs) {
  return obs?.date || '—'
}

function _findsDateLabel(dateKey) {
  return dateKey !== '—'
    ? formatDate(new Date(dateKey + 'T12:00:00'), { day: 'numeric', month: 'long', year: 'numeric' })
    : '—'
}

// `data-date-key` / `data-species-key` exist so the append path can find the
// terminal date group or an existing species group without re-deriving the
// grouping from the DOM text.
function _findsDateGroupHtml(dateKey, variant, cardsHtml) {
  return `<div class="finds-date-sep" data-date-key="${_esc(dateKey)}">
        <div class="finds-date-line"></div>
        <span class="finds-date-label">${_findsDateLabel(dateKey)}</span>
        <div class="finds-date-line"></div>
      </div>
      <div class="finds-grid finds-grid--${variant}" data-date-key="${_esc(dateKey)}">${cardsHtml}</div>`
}

// `_speciesKey()`'s "unidentified" sentinel starts with U+0000, and a browser's
// HTML parser rewrites a literal NUL in an attribute value to U+FFFD. Writing
// the raw key into `data-species-key` therefore produced an attribute that
// could never match the key again, so every append touching the unidentified
// group silently fell back to a full destructive render. Percent-encoding is
// injective and DOM-safe, so the round trip holds for any key.
function _findsSpeciesDomKey(key) {
  return encodeURIComponent(String(key ?? ''))
}

function _findsSpeciesGroupHtml(key, label, count, variant, cardsHtml) {
  const domKey = _esc(_findsSpeciesDomKey(key))
  return `<div class="finds-date-sep" data-species-key="${domKey}">
        <div class="finds-date-line"></div>
        <span class="finds-date-label">${_esc(label)}</span>
        <div class="finds-date-line"></div>
      </div>
      <div class="finds-species-meta" data-species-key="${domKey}">${tp('finds.observationCount', count)}</div>
      <div class="finds-grid finds-grid--${variant}" data-species-key="${domKey}">${cardsHtml}</div>`
}

// Group by species key (first-seen insertion order within a group), then order
// the groups: identified alphabetically by scientific name, unidentified last.
// Shared by the full species renderer and by reconciliation, so the two cannot
// disagree about what the group structure should be.
function _findsSpeciesGroupsFor(data) {
  const groupMap = new Map()
  for (const obs of data || []) {
    const key = _speciesKey(obs)
    if (!groupMap.has(key)) groupMap.set(key, { key, label: _speciesLabel(obs), representative: obs, items: [] })
    groupMap.get(key).items.push(obs)
  }
  return [...groupMap.values()].sort((a, b) => {
    if (a.key === '\x00unidentified') return 1
    if (b.key === '\x00unidentified') return -1
    return compareFindsByScientificName(a.representative, b.representative)
  })
}

// Pure planner for a species-sorted append (plan §2.6). A newly discovered
// species can sort alphabetically before groups that are already on screen,
// so each new group gets an explicit insertion anchor (`beforeKey`) instead
// of being appended at the bottom. `\x00unidentified` always stays last.
export function planFindsSpeciesAppend(existingGroups, addedItems) {
  const groups = (existingGroups || []).map(group => ({ ...group }))
  const byKey = new Map(groups.map(group => [group.key, group]))
  const ops = []

  const incoming = new Map()
  for (const obs of addedItems || []) {
    const key = _speciesKey(obs)
    if (!incoming.has(key)) incoming.set(key, [])
    incoming.get(key).push(obs)
  }

  for (const [key, items] of incoming) {
    const existing = byKey.get(key)
    if (existing) {
      existing.count += items.length
      ops.push({ type: 'append', key, items, count: existing.count })
      continue
    }
    const representative = items[0]
    const label = _speciesLabel(representative)
    let index = groups.length
    if (key !== '\x00unidentified') {
      index = groups.findIndex(group => group.key === '\x00unidentified'
        || compareFindsByScientificName(representative, group.representative) < 0)
      if (index === -1) index = groups.length
    }
    const beforeKey = index < groups.length ? groups[index].key : null
    const group = { key, label, representative, count: items.length }
    groups.splice(index, 0, group)
    byKey.set(key, group)
    ops.push({ type: 'insert', key, label, items, count: items.length, beforeKey })
  }

  return { groups, ops }
}

async function _renderBySpecies(list, data, options = {}) {
  const variant = options.variant || 'cards'
  const renderContext = options.renderContext
  const q = (state.searchQuery || '').trim()
  const currentScope = _currentScope()
  if (!data.length) {
    if (!_isCurrentFindsRender(list, renderContext)) return false
    // Field-offline: compact offline note instead of the generic empty text.
    if (_isOfflineFindsMode()) {
      list.innerHTML = _findsOfflineInfoHtml(false)
      return true
    }
    if (_findsInitialLoadPending(currentScope)
      || (hasActiveSyncPass() && _findsPrimaryScope() === 'mine' && currentScope !== 'user')) {
      list.innerHTML = _findsPendingStateHtml(currentScope)
      return true
    }
    list.innerHTML = _findsEmptyStateHtml(_emptyFindsText(q))
    return true
  }

  const groups = _findsSpeciesGroupsFor(data)

  const allObs = groups.flatMap(g => g.items).filter(o => !o._pendingSync)
  const imageVariant = variant === 'cards' ? 'medium' : 'small'
  let imageData = {}
  try {
    imageData = (await (variant === 'cards'
      ? fetchCardImages(allObs.map(o => o.id), { variant: imageVariant })
      : fetchFirstImages(allObs.map(o => o.id), { variant: imageVariant }))) || {}
  } catch (err) {
    console.warn('Finds images failed:', err)
  }
  if (!_isCurrentFindsRender(list, renderContext)) return false

    // Offline note first, then queue cards below it.
    let html = _findsOfflineInfoHtml(true)
    html += '<div class="finds-grid-outer">'

    for (const group of groups) {
      html += _findsSpeciesGroupHtml(
        group.key,
        group.label,
        group.items.length,
        variant,
        group.items.map(obs => _findsCardHtml(obs, { variant, mode: 'species', imageData })).join(''),
      )
    }

    html += '</div>'
    html += _findsFooterHtml(currentScope)
    list.innerHTML = html
    _renderedFindsView = {
      sort: 'species',
      locale: renderContext.locale,
      variant,
      scope: currentScope,
      offline: _isOfflineFindsMode(),
      speciesGroups: groups.map(group => ({
        key: group.key,
        label: group.label,
        representative: group.representative,
        count: group.items.length,
      })),
    }
    _restoreScroll()

    _wireFindsCards(list, data)
    _wireDeleteButtons(list)
    wireImageFallback(list)
    return true
}

// ── Render: tiles ─────────────────────────────────────────────────────────────

async function _renderTiles(list, data, options = {}) {
  const renderContext = options.renderContext
  const q = (state.searchQuery || '').trim()
  const currentScope = _currentScope()
  if (!data.length) {
    if (!_isCurrentFindsRender(list, renderContext)) return false
    if (_findsInitialLoadPending(currentScope)) {
      list.innerHTML = _findsPendingStateHtml(currentScope)
      return true
    }
    list.innerHTML = _findsEmptyStateHtml(_emptyFindsText(q))
    return true
  }

  let imageUrls = {}
  try {
    imageUrls = (await fetchFirstImages(data.filter(obs => !obs._pendingSync).map(o => o.id), { variant: 'small' })) || {}
  } catch (err) {
    console.warn('Finds images failed:', err)
  }
  if (!_isCurrentFindsRender(list, renderContext)) return false

    let html = '<div class="find-tiles-grid">'
    data.forEach(obs => {
      const name = obs.common_name
        || formatScientificName(obs.genus || '', obs.species || '')
        || t('finds.unidentified')
      const photo = imageHtml(
        obs._pendingSync ? _pendingImageSource(obs) : imageUrls[obs.id],
        '',
        'find-tile-empty'
      )
      html += `<div class="find-tile" data-id="${obs.id}">
        <div class="find-tile-photo">${photo}${renderFindsRedlistTag(obs)}${_draftBadge(obs)}${_authorChip(obs, { sizeClass: 'observation-author-chip--tile' })}</div>
        <div class="find-tile-name">${obs.uncertain ? '? ' : ''}${_esc(name)}</div>
      </div>`
    })
    html += '</div>'
    html += _findsFooterHtml(currentScope)
    list.innerHTML = html

    list.querySelectorAll('.find-tile[data-id]').forEach(tile => {
      tile.addEventListener('click', () => {
        const obs = data.find(item => String(item.id) === String(tile.dataset.id))
        if (obs?._pendingSync) {
          showToast(_pendingStatusText(obs))
          return
        }
        openFindDetail(tile.dataset.id)
      })
    })
    wireImageFallback(list)
    return true
}

// ── Render: cards ─────────────────────────────────────────────────────────────

async function _renderCards(list, data, options) {
  const variant = options?.variant || 'cards'
  const isFriends = !!options?.isFriends
  const renderContext = options?.renderContext
  const q = (state.searchQuery || '').trim()
  const currentScope = _currentScope()
  if (!data.length) {
    if (!_isCurrentFindsRender(list, renderContext)) return false
    // Field-offline: the compact offline note replaces the generic empty
    // text — never "No observations yet" while the app cannot load remote
    // Finds.
    if (_isOfflineFindsMode()) {
      list.innerHTML = _findsOfflineInfoHtml(false)
      return true
    }
    // Plan §3.0.1: the initial authoritative load for this paging state has
    // not returned yet — an empty cache is not an empty result.
    // Reconnect race: a sync pass is finalizing queue items right now; the
    // queue card is already gone but the follow-up refresh (SYNC_SUCCESS /
    // QUEUE_EVENT) will render the freshly synced observation. Show the
    // loading state instead of flashing "No observations yet".
    if (_findsInitialLoadPending(currentScope)
      || (hasActiveSyncPass() && _findsPrimaryScope() === 'mine' && currentScope !== 'user')) {
      list.innerHTML = _findsPendingStateHtml(currentScope)
      return true
    }
    list.innerHTML = _findsEmptyStateHtml(_emptyFindsText(q, { isFriends, capture: true }))
    return true
  }


  const nonPending = data.filter(obs => !obs._pendingSync).map(o => o.id)
  const imageVariant = variant === 'cards' ? 'medium' : 'small'
  let imageData = {}
  try {
    imageData = (await (variant === 'cards'
      ? fetchCardImages(nonPending, { variant: imageVariant })
      : fetchFirstImages(nonPending, { variant: imageVariant }))) || {}
  } catch (err) {
    console.warn('Finds images failed:', err)
  }
  if (!_isCurrentFindsRender(list, renderContext)) return false

    // Group by date
    const groups = []
    const seen   = {}
    data.forEach(obs => {
      const key = _findsDateKey(obs)
      if (!seen[key]) { seen[key] = []; groups.push({ date: key, items: seen[key] }) }
      seen[key].push(obs)
    })

    // Offline note first, then queue cards below it.
    let html = _findsOfflineInfoHtml(true)
    html += '<div class="finds-grid-outer">'
    groups.forEach(({ date, items }) => {
      html += _findsDateGroupHtml(
        date,
        variant,
        items.map(obs => _findsCardHtml(obs, { variant, mode: 'date', imageData })).join(''),
      )
    })
    html += '</div>'
    html += _findsFooterHtml(currentScope)
    list.innerHTML = html
    _renderedFindsView = {
      sort: 'date',
      locale: renderContext.locale,
      variant,
      scope: currentScope,
      offline: _isOfflineFindsMode(),
      speciesGroups: null,
    }
    _restoreScroll()

    _wireFindsCards(list, data)
    _wireDeleteButtons(list)
    wireImageFallback(list)
    return true
}
