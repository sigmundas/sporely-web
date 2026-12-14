/**
 * Sparse scalar diff for observation writes (sync-integrity package B1).
 *
 * A web save used to PATCH the whole form, including AI-selection and Red List
 * columns copied from the row as loaded when the page opened. A desktop sync
 * that landed while the page was open was then reverted by the next web save.
 * Only the scalar columns the user actually changed may be written.
 *
 * `diffObservationScalars(baseline, proposed)` returns that set: the keys of
 * `proposed` whose value differs from `baseline`, the version the user edited
 * (the observation as loaded or last saved on the page). The result is the
 * shape a later version-checked `save_observation` RPC takes as `p_changes`.
 *
 * Identification (genus/species/common_name with the taxon identity) and
 * location (coordinates with provenance) are bundles written through their own
 * RPCs. A sparse diff cannot express a bundle; callers keep those out of it.
 *
 * Pure: no I/O, no module state, inputs are not mutated.
 */

/** The five AI-selection columns: one suggestion, written together. */
export const OBSERVATION_AI_SELECTION_GROUP = Object.freeze([
  'ai_selected_service',
  'ai_selected_taxon_id',
  'ai_selected_scientific_name',
  'ai_selected_probability',
  'ai_selected_at',
])

/** One Red List assessment: the top category and the per-scope map. */
export const OBSERVATION_RED_LIST_GROUP = Object.freeze([
  'red_list_category',
  'red_list_categories_json',
])

/**
 * Columns that record when something else changed. A fresh stamp alone is not
 * a change: re-selecting the same AI suggestion does not rewrite the group.
 * Clearing a stamp is a change, so an explicit clear of the group still
 * removes an orphaned timestamp.
 */
export const OBSERVATION_SCALAR_STAMPS = Object.freeze(['ai_selected_at'])

/**
 * Who sees the observation and how exactly. The publish notice judges these
 * three together, so they are written together: a lone `is_draft: false` could
 * otherwise publish under a visibility the notice never evaluated.
 */
export const OBSERVATION_PRIVACY_GROUP = Object.freeze([
  'visibility',
  'is_draft',
  'location_precision',
])

export const OBSERVATION_SCALAR_GROUPS = Object.freeze([
  OBSERVATION_AI_SELECTION_GROUP,
  OBSERVATION_RED_LIST_GROUP,
  OBSERVATION_PRIVACY_GROUP,
])

const NUMERIC_STRING = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i

function _canonical(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') {
    const trimmed = value.replace(/\r\n?/g, '\n').trim()
    return trimmed === '' ? null : trimmed
  }
  if (Array.isArray(value)) return value.map(_canonical)
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = _canonical(value[key])
    return out
  }
  return value
}

/**
 * Whether two stored values are the same for writing purposes.
 *
 * - `undefined`, `null`, `''` and whitespace-only strings are all "empty":
 *   the form cannot tell them apart, and writing one over another is an echo.
 * - Strings compare trimmed, with CRLF and CR line endings read as LF (a
 *   browser textarea returns LF).
 * - A number and a numeric string compare as numbers (PostgREST may return
 *   `numeric` either way).
 * - Objects and arrays (jsonb) compare structurally, ignoring key order.
 */
export function observationScalarValuesEqual(a, b) {
  const left = _canonical(a)
  const right = _canonical(b)
  if (left === right) return true
  if (left === null || right === null) return false
  const leftNumeric = typeof left === 'number' || (typeof left === 'string' && NUMERIC_STRING.test(left))
  const rightNumeric = typeof right === 'number' || (typeof right === 'string' && NUMERIC_STRING.test(right))
  if ((typeof left === 'number' || typeof right === 'number') && leftNumeric && rightNumeric) {
    return Number(left) === Number(right)
  }
  if (typeof left === 'object' && typeof right === 'object') {
    return JSON.stringify(left) === JSON.stringify(right)
  }
  return false
}

/**
 * The scalar changes from `baseline` to `proposed`.
 *
 * - Only keys present in `proposed` are considered; a key absent from
 *   `proposed` is never written.
 * - A key absent from `baseline` (a column the page did not load) is treated as
 *   changed: with no known value to compare, the write is kept.
 * - A group (default: the AI selection, the Red List pair and the privacy
 *   triple) is sent whole when any member present in `proposed` changed, so
 *   one suggestion, assessment or privacy decision is never mixed with
 *   another's members. A stamp counts only when it is cleared. Otherwise none
 *   of the group is sent, stamps included.
 * - The returned values are the proposed values, unmodified.
 *
 * @param {object|null} baseline  the version the user edited
 * @param {object|null} proposed  the values the save would write
 * @param {{ groups?: string[][], stamps?: string[] }} [options]
 * @returns {object} the changed columns; `{}` when nothing changed
 */
export function diffObservationScalars(baseline, proposed, options = {}) {
  const base = baseline || {}
  const next = proposed || {}
  const groups = options.groups || OBSERVATION_SCALAR_GROUPS
  const stamps = new Set(options.stamps || OBSERVATION_SCALAR_STAMPS)

  const groupOf = new Map()
  for (const group of groups) for (const key of group) groupOf.set(key, group)

  const changed = key => !Object.prototype.hasOwnProperty.call(base, key)
    || !observationScalarValuesEqual(base[key], next[key])

  const changes = {}
  const decidedGroups = new Set()
  for (const key of Object.keys(next)) {
    const group = groupOf.get(key)
    if (!group) {
      if (changed(key)) changes[key] = next[key]
      continue
    }
    if (decidedGroups.has(group)) continue
    decidedGroups.add(group)
    const present = group.filter(member => Object.prototype.hasOwnProperty.call(next, member))
    const groupChanged = present.some(member => changed(member) && (
      !stamps.has(member) || _canonical(next[member]) === null
    ))
    if (groupChanged) for (const member of present) changes[member] = next[member]
  }
  return changes
}
