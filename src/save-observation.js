// Sync-integrity D2: the web client's side of `public.save_observation`
// (sporely-web 20261214120000; contract: sporely-py
// docs/plans/active/2026-12-14-d0-save-observation-contract.md, revision 4.1).
//
// Pure: no Supabase import, no DOM. The caller passes the client, so the
// module runs under `node --test` with a fake.
//
// One attempt = one mutation id. Within an attempt the request is resent
// byte-identical (same id, same payload) after a transport failure, a lost
// answer or a confirmed abort (40P01, 40001), at most SAVE_MAX_RESENDS times
// (D0 §3.4). After that, or when an answer that records nothing and could
// change later follows an ambiguous delivery, the attempt is settled with
// `settle_save_attempt` (D0 §3.6) and the settle result is the outcome.
//
// Outcomes (`kind`):
//   saved        updated or no_change; `row` is the authoritative row
//   conflict     the row moved since `expectedRowVersion` (or the point was
//                moved); `row` is the current row; nothing was written
//   refused      the identity was refused with no fallback; nothing written
//   rate_limited HTTP 429; `retryAfterSeconds`, `reason` (save_budget is
//                owner-wide, taxon_rate per observation); nothing written
//   abandoned    a settle ended the attempt; nothing was or will be written
//   error        a final error (`code`, `hint`, `message`)
//   unknown      the outcome could not be learned. With `blockedBy` (settle
//                answered 429 or a refusal, or could not be reached): keep
//                `mutationId` and settle it again later, before this edit is
//                sent again. With `reused: true` (the server reported the id
//                reused): do NOT settle, which would return another
//                payload's receipt; reload the row and decide the edit
//                field by field (D0 §3.4).
//
// A settle that followed a 429 carries that 429 as `rateLimited`: its wait
// still applies to whatever is sent next.
//
// `saved`, `refused` and `abandoned` from a replay or a settle also carry
// `original` (the receipt: status, acknowledged_row_version, the
// acknowledged image while it is served), since `row` is the current row and
// may be newer than what this attempt wrote (D0 §3.6).

export const SAVE_MAX_RESENDS = 3

// Errors that record no receipt and whose cause can go away later (D0 §3.4):
// after an ambiguous delivery they do not end the attempt; settle decides.
const CHANGEABLE_HINTS = new Set([
  'sporely_account_suspended',
  'sporely_account_deleting',
  'sporely_upgrade_required',
  'sporely_privacy_quota',
  'sporely_save_suppressed',
])

const ABORT_CODES = new Set(['40P01', '40001'])

/**
 * SQLSTATEs that do not tell whether the statement committed: a connection
 * exception (class 08, `08007` transaction_resolution_unknown included),
 * `40003` statement_completion_unknown, and an operator or crash shutdown
 * (`57P01`-`57P03`). They are ambiguous, like a lost answer.
 */
export function isUnknownCompletionCode(code) {
  const text = String(code || '')
  return /^08[0-9A-Z]{3}$/.test(text) || text === '40003' || /^57P0[1-3]$/.test(text)
}
// A Postgres error (SQLSTATE) means the transaction rolled back: definite.
const SQLSTATE = /^[0-9A-Z]{5}$/

export function newMutationId() {
  return globalThis.crypto.randomUUID()
}

/**
 * The `p_identity` object for an identification the user accepted (D0 §4.1),
 * or null when the save carries no identity operation.
 *
 * `columns` is `taxonIdentityPatchForSelection(selection)` (taxonomy-v2.js),
 * `sporelyTaxonId` the proven Sporely concept or null, `names` the accepted
 * name: { genus, species, common_name }, each a string or null. Every action
 * writes the whole identity unit, name included.
 */
export function identityForSave({ columns = null, sporelyTaxonId = null, names = {} } = {}) {
  const name = {
    genus: blankToNull(names.genus),
    species: blankToNull(names.species),
    common_name: blankToNull(names.common_name),
  }
  const provider = columns && nonblank(columns.taxon_identity_source_system)
    && nonblank(columns.taxon_identity_namespace) && nonblank(columns.taxon_identity_external_id)
    ? {
        source_system: columns.taxon_identity_source_system,
        namespace: columns.taxon_identity_namespace,
        external_id: columns.taxon_identity_external_id,
        raw_external_id: blankToNull(columns.taxon_identity_raw_external_id),
      }
    : null
  if (columns?.taxon_identity_state === 'sporely_v2') {
    // Never fall through to `clear`: that would erase the binding.
    if (!positiveInteger(sporelyTaxonId)) throw new Error('a Sporely identity needs its concept id')
    const identity = { action: 'set_sporely', ...name, sporely_taxon_id: Number(sporelyTaxonId) }
    if (provider) {
      identity.provider = provider
      // External evidence that is not Sporely's own is kept if the concept
      // is not in the active release (D0 §4.2 case 2).
      if (provider.source_system !== 'sporely') identity.fallback = 'external_unresolved'
    }
    return identity
  }
  if (columns?.taxon_identity_state === 'external_unresolved') {
    if (!provider) throw new Error('an external identity needs its provider tuple')
    return { action: 'set_external_unresolved', ...name, provider }
  }
  return { action: 'clear', ...name }
}

/**
 * Save one observation edit. `changes` is the scalar diff
 * (`diffObservationScalars`), `identity` from `identityForSave` or null,
 * `location` a D0 §5 operation or null. An identity that replaces the taxon
 * must carry the assessment pair (`red_list_category` and
 * `red_list_categories_json`, null when there is none) in `changes` (D0
 * §4.4); the server refuses it otherwise (`invalid_input`).
 */
export async function saveObservation(client, {
  observationId,
  expectedRowVersion,
  changes = {},
  identity = null,
  location = null,
} = {}, {
  mutationId = newMutationId(),
  maxResends = SAVE_MAX_RESENDS,
} = {}) {
  if (!Number.isSafeInteger(Number(observationId)) || Number(observationId) <= 0) {
    throw new Error('saveObservation needs an observation id')
  }
  if (!Number.isSafeInteger(Number(expectedRowVersion)) || Number(expectedRowVersion) < 1) {
    throw new Error('saveObservation needs the row_version the user edited')
  }
  // Snapshot: a caller mutating its objects while a call is pending must not
  // change what a resend under the same id carries.
  const args = structuredClone({
    p_observation_id: Number(observationId),
    p_expected_row_version: Number(expectedRowVersion),
    p_mutation_id: mutationId,
    p_changes: changes || {},
    p_identity: identity,
    p_location: location,
  })
  const resends = Math.min(Math.max(0, Number(maxResends) || 0), SAVE_MAX_RESENDS)
  let ambiguous = false
  for (let send = 0; send <= resends; send += 1) {
    const outcome = await callRpc(client, 'save_observation', args)
    if (outcome.kind === 'transport') { ambiguous = true; continue }
    if (outcome.kind === 'aborted') continue
    if (ambiguous && recordsNothingAndCanChange(outcome)) {
      const settled = await settleSaveAttempt(client, observationId, mutationId)
      // The 429's wait still applies to whatever is sent next.
      return outcome.kind === 'rate_limited' ? { ...settled, rateLimited: outcome } : settled
    }
    return { ...outcome, mutationId }
  }
  if (!ambiguous) {
    // Only confirmed aborts: nothing was written, and no delivery is open.
    return { kind: 'error', code: '40001', hint: null, message: 'the save kept being aborted; try again', mutationId }
  }
  return settleSaveAttempt(client, observationId, mutationId)
}

/** End an attempt whose outcome is unknown (D0 §3.6). */
export async function settleSaveAttempt(client, observationId, mutationId, { maxResends = SAVE_MAX_RESENDS } = {}) {
  const args = { p_observation_id: Number(observationId), p_mutation_id: mutationId }
  const resends = Math.min(Math.max(0, Number(maxResends) || 0), SAVE_MAX_RESENDS)
  let last = null
  for (let send = 0; send <= resends; send += 1) {
    const outcome = await callRpc(client, 'settle_save_attempt', args)
    if (outcome.kind === 'transport' || outcome.kind === 'aborted') { last = outcome; continue }
    // Only a receipt or abandoned ends the attempt. A 429 or a refusal of
    // settle leaves the original delivery able to land later.
    if (outcome.kind === 'saved' || outcome.kind === 'refused' || outcome.kind === 'abandoned') {
      return { ...outcome, mutationId, settled: true }
    }
    return { kind: 'unknown', mutationId, blockedBy: outcome }
  }
  return { kind: 'unknown', mutationId, blockedBy: last }
}

/**
 * Turn one PostgREST response into an outcome. Exported for tests.
 * A 429 arrives as a non-2xx response whose body is the RPC's JSON.
 */
export function classifySaveResponse(response) {
  const { data = null, error = null, status = null } = response || {}
  // postgrest-js 2.x puts a non-2xx body in `error`.
  const body = isObject(data) ? data : (isObject(error) && typeof error.status === 'string' ? error : null)
  if (body?.status === 'rate_limited') {
    return {
      kind: 'rate_limited',
      retryAfterSeconds: positiveInteger(body.retry_after_seconds) ? Number(body.retry_after_seconds) : 1,
      reason: body.reason || null,
    }
  }
  if (status === 429) {
    // A 429 without the RPC's body (a proxy): nothing reached the database.
    return { kind: 'rate_limited', retryAfterSeconds: 1, reason: null }
  }
  if (error && !body) {
    if (ABORT_CODES.has(error.code)) return { kind: 'aborted', code: error.code }
    if (isUnknownCompletionCode(error.code)) {
      return { kind: 'transport', message: String(error.message || error.code) }
    }
    // Only a Postgres error is definite. A network failure, a gateway error,
    // or an unreadable 2xx reply may follow a committed save.
    if (!SQLSTATE.test(String(error.code || '')) && !(status >= 400 && status < 500)) {
      return { kind: 'transport', message: String(error.message || 'network error') }
    }
    // A used id under another payload or observation is a client defect, and
    // the receipt that caused it can cascade away later: never "nothing
    // happened", and never settled (D0 §3.4). The caller reloads the row.
    if (error.hint === 'mutation_id_reused') {
      return { kind: 'unknown', reused: true, code: error.code, hint: error.hint, message: String(error.message || '') }
    }
    return {
      kind: 'error',
      code: error.code || null,
      hint: error.hint || null,
      message: String(error.message || 'save failed'),
    }
  }
  if (!body) return { kind: 'transport', message: 'empty answer' }
  switch (body.status) {
    case 'updated':
    case 'no_change':
      return saved(body.status, body)
    case 'conflict':
      return { kind: 'conflict', reason: body.reason || 'version', row: body.row || null }
    case 'refused':
      return { kind: 'refused', reason: body.reason || null, row: body.row || null, releaseId: body.release_id ?? null }
    case 'replay':
    case 'receipt':
      return fromOriginal(body)
    case 'abandoned':
      return { kind: 'abandoned', row: body.row || null }
    default:
      // An answer this client does not know cannot prove nothing was written.
      return { kind: 'transport', message: `unexpected answer ${String(body.status)}` }
  }
}

async function callRpc(client, name, args) {
  let response
  try {
    response = await client.rpc(name, args)
  } catch (thrown) {
    return { kind: 'transport', message: String(thrown?.message || thrown) }
  }
  return classifySaveResponse(response)
}

function fromOriginal(body) {
  const original = isObject(body.original) ? body.original : {}
  const row = body.row || null
  switch (original.status) {
    case 'updated':
    case 'no_change':
      return { ...saved(original.status, { ...original, row }), replayed: true, original }
    case 'refused':
      return { kind: 'refused', reason: original.reason || null, row, releaseId: original.release_id ?? null, replayed: true, original }
    case 'abandoned':
      return { kind: 'abandoned', row, replayed: true, original }
    default:
      return { kind: 'transport', message: `unexpected receipt ${String(original.status)}` }
  }
}

function saved(status, body) {
  return {
    kind: 'saved',
    status,
    row: body.row || null,
    identityOutcome: body.identity_outcome || 'none',
    releaseId: body.release_id ?? null,
  }
}

function recordsNothingAndCanChange(outcome) {
  if (outcome.kind === 'rate_limited') return true
  if (outcome.kind !== 'error') return false
  // A guard error other than the input checks, which never change.
  if (outcome.hint && CHANGEABLE_HINTS.has(outcome.hint)) return true
  return outcome.hint !== 'invalid_input' && outcome.hint !== 'invalid_identity'
    && outcome.hint !== 'mutation_id_reused' && outcome.hint !== 'not_owner'
    && outcome.hint !== 'sporely_requires_read_committed'
}

function nonblank(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function blankToNull(value) {
  if (value === undefined || value === null) return null
  const text = String(value)
  return text.trim() ? text : null
}

function positiveInteger(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0
}
