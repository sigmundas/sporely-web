// Sync-integrity D2 stage 2: how the offline queue creates an observation
// (D0 §10, "Creation and adoption"; contract: sporely-py
// docs/plans/active/2026-12-14-d0-save-observation-contract.md, revision 4.1).
//
// Pure: no Supabase import, no IndexedDB. The queue (sync-queue.js) persists
// what this module builds and sends what it decides.
//
// A queued capture is created in up to two phases, frozen in a **create
// marker** before anything is sent:
//   phase 1  a direct INSERT with the sync_key. When a phase 2 will run, the
//            INSERT carries the identity unit, the assessment unit and
//            species_guess empty; only phase 2 writes them, so a phase 2 that
//            ends `refused` leaves no half of an identity in the cloud.
//   phase 2  save_observation(p_identity, p_changes => the assessment unit,
//            p_expected_row_version => 1), with a mutation id persisted
//            before it is ever dispatched.
// A capture whose identity is a plain name (no concept, no provider tuple)
// has no phase 2: its INSERT carries the name.
//
// The INSERT is never repeated automatically. After an ambiguous failure the
// row is looked up by owner and sync_key and compared with the frozen marker
// (classifyFoundRow), never with the current local item.

import { syncRowDifferences } from './sync-key.js'
import { isUnknownCompletionCode } from './save-observation.js'

export const CREATE_MARKER_VERSION = 1

export const IDENTITY_UNIT_COLUMNS = Object.freeze([
  'genus', 'species', 'common_name', 'selected_sporely_taxon_id',
  'taxon_identity_state', 'taxon_identity_source_system', 'taxon_identity_namespace',
  'taxon_identity_external_id', 'taxon_identity_raw_external_id',
])
export const ASSESSMENT_COLUMNS = Object.freeze(['red_list_category', 'red_list_categories_json'])
// What phase 2 writes, compared together (D0 §10 point 3).
export const PHASE2_COLUMNS = Object.freeze([...IDENTITY_UNIT_COLUMNS, ...ASSESSMENT_COLUMNS, 'species_guess'])

const PHASE2_COLUMN_SET = new Set(PHASE2_COLUMNS)

/**
 * Freeze the create marker for one queued capture.
 *
 * `insertPayload` is the complete INSERT the queue would send, name included.
 * `identity` is the `p_identity` of phase 2 (`identityForSave`), or null for a
 * capture with no identity to write beyond a plain name. `legacyInsert` marks
 * an item an older app version may already have INSERTed with its name and
 * empty identity columns: phase 1 is then exactly that payload, so the
 * comparison of a found row matches what was really sent.
 */
export function buildCreateMarker(insertPayload, { identity = null, mutationId, now = Date.now(), legacyInsert = false } = {}) {
  const payload = structuredClone(insertPayload || {})
  if (!identity) {
    return { version: CREATE_MARKER_VERSION, frozenAt: now, legacyInsert, phase1: payload, phase2: null }
  }
  if (!mutationId) throw new Error('a phase 2 needs its mutation id before it is frozen')
  const changes = {
    red_list_category: payload.red_list_category ?? null,
    red_list_categories_json: payload.red_list_categories_json ?? null,
  }
  let phase1 = payload
  if (!legacyInsert) {
    // Every one of these columns defaults to NULL: a key the payload carries
    // is sent as null, the others are not sent.
    phase1 = { ...payload }
    for (const column of PHASE2_COLUMNS) {
      if (Object.prototype.hasOwnProperty.call(phase1, column)) phase1[column] = null
    }
  }
  return {
    version: CREATE_MARKER_VERSION,
    frozenAt: now,
    legacyInsert,
    phase1,
    phase2: {
      mutationId,
      expectedRowVersion: 1,
      identity: structuredClone(identity),
      changes,
      dispatchedAt: null,
      done: false,
    },
  }
}

/** The identity unit an identity operation writes (D0 §4.1). */
export function identityColumnsForOperation(identity, { fallback = false } = {}) {
  const name = {
    genus: identity?.genus ?? null,
    species: identity?.species ?? null,
    common_name: identity?.common_name ?? null,
  }
  const provider = identity?.provider || null
  const tuple = provider ? {
    taxon_identity_source_system: provider.source_system,
    taxon_identity_namespace: provider.namespace,
    taxon_identity_external_id: provider.external_id,
    taxon_identity_raw_external_id: provider.raw_external_id ?? null,
  } : {
    taxon_identity_source_system: null,
    taxon_identity_namespace: null,
    taxon_identity_external_id: null,
    taxon_identity_raw_external_id: null,
  }
  if (identity?.action === 'set_sporely' && !fallback) {
    return { ...name, selected_sporely_taxon_id: identity.sporely_taxon_id, taxon_identity_state: 'sporely_v2', ...tuple }
  }
  if (identity?.action === 'set_external_unresolved' || (identity?.action === 'set_sporely' && fallback)) {
    return { ...name, selected_sporely_taxon_id: null, taxon_identity_state: 'external_unresolved', ...tuple }
  }
  return {
    ...name,
    selected_sporely_taxon_id: null,
    taxon_identity_state: null,
    taxon_identity_source_system: null,
    taxon_identity_namespace: null,
    taxon_identity_external_id: null,
    taxon_identity_raw_external_id: null,
  }
}

// The characters the server trims when it derives species_guess: POSIX
// [:space:] plus the Unicode spaces and separators the migration lists
// (20261214120000, step 9). Not JavaScript's trim(), which keeps U+0085 and
// U+001C-U+001F and strips U+FEFF.
const SQL_SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\x1c-\\x1f]'
const SQL_TRIM = new RegExp(`^${SQL_SPACE}+|${SQL_SPACE}+$`, 'g')

/** `species_guess` as the server derives it from an accepted name (D0 §1.4). */
export function derivedSpeciesGuess(genus, species) {
  const g = String(genus ?? '').replace(SQL_TRIM, '')
  const s = String(species ?? '').replace(SQL_TRIM, '')
  return g && s ? `${g} ${s}` : null
}

// Every way phase 2 can leave the row: as sent, or under the release fallback
// of D0 §4.2 case 2 (`preserved_unresolved`). An identity that leaves the
// unit as the INSERT wrote it is a no-op on the server, which then keeps the
// INSERT's species_guess (an older version's INSERT may carry the name with
// no guess).
function phase2Images(phase2, phase1 = null) {
  const variants = [false]
  if (phase2.identity?.action === 'set_sporely' && phase2.identity?.fallback === 'external_unresolved') variants.push(true)
  const images = variants.map(fallback => {
    const unit = identityColumnsForOperation(phase2.identity, { fallback })
    return {
      ...unit,
      ...phase2.changes,
      species_guess: derivedSpeciesGuess(unit.genus, unit.species),
    }
  })
  if (phase1) {
    const unit = identityColumnsForOperation(phase2.identity)
    const unchanged = IDENTITY_UNIT_COLUMNS.every(column => String(unit[column] ?? '') === String(phase1[column] ?? ''))
    if (unchanged) images.push({ ...unit, ...phase2.changes, species_guess: phase1.species_guess ?? null })
  }
  return images
}

/**
 * Whether the row holds the identity a refused phase 2 asked for (another
 * client wrote it since): then nothing is left to keep, and the find is not
 * "uploaded with its name only".
 */
export function rowHoldsRefusedIdentity(marker, row) {
  const refused = marker?.phase2?.refusedIdentity
  if (!refused) return false
  return phase2Images({ identity: refused, changes: {} }).some(image => {
    const expected = { ...image }
    // Any assessment counts: the one that belongs to that taxon is the other
    // client's to write.
    return sameColumns(expected, row)
  })
}

// The three units as phase 1 left them: what the frozen INSERT carried (an
// omitted column is NULL).
export function phase1Image(marker) {
  const image = {}
  for (const column of PHASE2_COLUMNS) image[column] = marker.phase1?.[column] ?? null
  return image
}

export function sameColumns(expected, row) {
  // A column the row does not carry cannot be proven: never "equal".
  for (const column of Object.keys(expected)) {
    if (!row || !Object.prototype.hasOwnProperty.call(row, column)) return false
  }
  return syncRowDifferences(expected, row, { table: 'observations' }).length === 0
}

/**
 * Where a row stands for the three units phase 2 writes, taken together:
 * 'phase1' (as the INSERT left them), 'phase2' (as phase 2 writes them, under
 * either outcome), or 'other'.
 */
export function phase2UnitsState(marker, row) {
  if (!marker?.phase2) return 'other'
  if (Array.isArray(marker.priorPhase1) && marker.priorPhase1.length) {
    const states = [marker.phase1, ...marker.priorPhase1].map(phase1 => phase2UnitsState({ ...marker, phase1, priorPhase1: null }, row))
    return states.includes('phase2') ? 'phase2' : (states.includes('phase1') ? 'phase1' : 'other')
  }
  if (phase2Images(marker.phase2, phase1Image(marker)).some(image => sameColumns(image, row))) return 'phase2'
  if (rowHoldsRefusedIdentity(marker, row)) return 'phase2'
  if (sameColumns(phase1Image(marker), row)) return 'phase1'
  return 'other'
}

/**
 * Decide what a row found by sync_key after an ambiguous INSERT means
 * (D0 §10 point 3). Returns { action, fields? }:
 *   adopt            one-phase: the row is the INSERT; nothing left to write
 *   adopt_phase2     two-phase at version 1, untouched: adopt, run phase 2
 *   settle_phase2    the row holds phase 2's values: settle its mutation id
 *                    before adopting
 *   review           anything else (`fields` names what differs)
 */
export function classifyFoundRow(marker, row) {
  // A recreated item keeps the INSERT an older version sent: a late delivery
  // of that payload is still recognised as this item's own.
  if (Array.isArray(marker?.priorPhase1) && marker.priorPhase1.length) {
    const variants = [marker.phase1, ...marker.priorPhase1].map(phase1 => ({ ...marker, phase1, priorPhase1: null }))
    const decisions = variants.map(variant => classifyFoundRow(variant, row))
    return decisions.find(decision => decision.action !== 'review') || decisions[0]
  }
  if (!marker?.phase1 || !row) return { action: 'review', fields: ['row'] }
  if (!marker.phase2) {
    // Every column of the INSERT, the name, assessment and species_guess
    // included even where the payload omitted them (NULL), must be the row's.
    const fields = syncRowDifferences(marker.phase1, row, { table: 'observations' })
    if (!sameColumns(phase1Image(marker), row)) fields.push('taxon_identity')
    return fields.length ? { action: 'review', fields } : { action: 'adopt' }
  }
  const rest = {}
  for (const [column, value] of Object.entries(marker.phase1)) {
    if (!PHASE2_COLUMN_SET.has(column)) rest[column] = value
  }
  const fields = syncRowDifferences(rest, row, { table: 'observations' })
  if (fields.length) return { action: 'review', fields }
  const state = phase2UnitsState(marker, row)
  if (state === 'phase1' && Number(row.row_version) === 1) {
    return { action: marker.phase2.done ? 'adopt' : 'adopt_phase2' }
  }
  if (state === 'phase2') return { action: 'settle_phase2' }
  // Includes the empty units above version 1: an edit elsewhere that changed
  // them and changed them back.
  return { action: 'review', fields: ['taxon_identity'] }
}

/**
 * What phase 2 does after an answer that wrote nothing for it (`conflict`, or
 * `abandoned`), given the current row (D0 §10 point 4, §3.4):
 *   done     the row already holds phase 2's values
 *   resend   still version 1 and as phase 1 left it: a new attempt with a
 *            fresh mutation id against version 1
 *   review   someone else wrote the row first
 */
export function reclassifyPhase2(marker, row) {
  const state = phase2UnitsState(marker, row)
  if (state === 'phase2') return 'done'
  if (state === 'phase1' && Number(row?.row_version) === 1) return 'resend'
  return 'review'
}

/**
 * Whether an INSERT error proves nothing was written. A Postgres error
 * (SQLSTATE), a PostgREST error or a 4xx is definite; a network failure, a
 * gateway error or an unreadable answer may follow a committed INSERT.
 */
export function isDefiniteInsertFailure(error, status = null) {
  if (!error) return false
  const code = String(error.code || '')
  if (isUnknownCompletionCode(code)) return false
  // PGRST0xx: PostgREST lost or never had its database connection.
  if (/^PGRST0/.test(code)) return false
  if (/^[0-9A-Z]{5}$/.test(code) || /^PGRST/.test(code)) return true
  const httpStatus = Number(status ?? error.status)
  return httpStatus >= 400 && httpStatus < 500
}

