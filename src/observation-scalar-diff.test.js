// Sync-integrity B1: the sparse scalar diff a web save sends (later the
// `p_changes` of `save_observation`).
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  OBSERVATION_AI_SELECTION_GROUP,
  OBSERVATION_RED_LIST_GROUP,
  diffObservationScalars,
  observationScalarValuesEqual,
} from './observation-scalar-diff.js'

const LOADED = {
  id: 1,
  notes: 'old note',
  habitat: 'spruce',
  uncertain: false,
  ai_selected_service: 'artsorakel',
  ai_selected_taxon_id: 'NBIC:1',
  ai_selected_scientific_name: 'Amanita muscaria',
  ai_selected_probability: 0.81,
  ai_selected_at: '2026-12-01T10:00:00Z',
  red_list_category: 'LC',
  red_list_categories_json: { no: 'LC', se: 'NT' },
}

test('nothing changed: the diff is empty', () => {
  const proposed = { notes: 'old note', habitat: 'spruce', uncertain: false }
  assert.deepEqual(diffObservationScalars(LOADED, proposed), {})
})

test('only the edited field is sent, with the proposed value', () => {
  const proposed = { notes: 'new note', habitat: 'spruce', uncertain: false }
  assert.deepEqual(diffObservationScalars(LOADED, proposed), { notes: 'new note' })
})

test('keys absent from the proposal are never sent', () => {
  // `ai_selected_*` and `red_list_*` are in the baseline but not proposed.
  const diff = diffObservationScalars(LOADED, { notes: 'x' })
  assert.deepEqual(Object.keys(diff), ['notes'])
})

test('an untouched AI or Red List value equal to the baseline is never sent', () => {
  const proposed = {
    notes: 'new',
    ...Object.fromEntries(OBSERVATION_AI_SELECTION_GROUP.map(k => [k, LOADED[k]])),
    ...Object.fromEntries(OBSERVATION_RED_LIST_GROUP.map(k => [k, LOADED[k]])),
  }
  assert.deepEqual(diffObservationScalars(LOADED, proposed), { notes: 'new' })
})

test('a fresh ai_selected_at alone is not a change', () => {
  const proposed = {
    ...Object.fromEntries(OBSERVATION_AI_SELECTION_GROUP.map(k => [k, LOADED[k]])),
    ai_selected_at: '2026-12-14T12:00:00Z',
  }
  assert.deepEqual(diffObservationScalars(LOADED, proposed), {})
})

test('clearing the stamp is a change', () => {
  const orphaned = { ai_selected_service: null, ai_selected_taxon_id: null, ai_selected_at: '2026-12-01T10:00:00Z' }
  assert.deepEqual(
    diffObservationScalars(orphaned, { ai_selected_service: null, ai_selected_taxon_id: null, ai_selected_at: null }),
    { ai_selected_service: null, ai_selected_taxon_id: null, ai_selected_at: null },
  )
})

test('one privacy change sends visibility, draft and precision together', () => {
  const base = { visibility: 'private', is_draft: true, location_precision: 'exact' }
  assert.deepEqual(
    diffObservationScalars(base, { visibility: 'private', is_draft: false, location_precision: 'exact' }),
    { visibility: 'private', is_draft: false, location_precision: 'exact' },
  )
  assert.deepEqual(diffObservationScalars(base, { ...base }), {})
})

test('CRLF and LF line endings are the same text', () => {
  assert.equal(observationScalarValuesEqual('a\r\nb', 'a\nb'), true)
  assert.equal(observationScalarValuesEqual('a\rb', 'a\nb'), true)
  assert.equal(observationScalarValuesEqual('a\nb', 'a b'), false)
})

test('a changed AI selection sends the whole group, stamp included', () => {
  const proposed = {
    ...Object.fromEntries(OBSERVATION_AI_SELECTION_GROUP.map(k => [k, LOADED[k]])),
    ai_selected_taxon_id: 'NBIC:2',
    ai_selected_scientific_name: 'Amanita pantherina',
    ai_selected_at: '2026-12-14T12:00:00Z',
  }
  const diff = diffObservationScalars(LOADED, proposed)
  assert.deepEqual(Object.keys(diff).sort(), [...OBSERVATION_AI_SELECTION_GROUP].sort())
  assert.equal(diff.ai_selected_service, 'artsorakel', 'unchanged member is sent with its group')
  assert.equal(diff.ai_selected_at, '2026-12-14T12:00:00Z')
})

test('a changed Red List category sends the pair; an equal pair sends nothing', () => {
  assert.deepEqual(
    diffObservationScalars(LOADED, { red_list_category: 'VU', red_list_categories_json: { se: 'NT', no: 'LC' } }),
    { red_list_category: 'VU', red_list_categories_json: { se: 'NT', no: 'LC' } },
  )
  assert.deepEqual(
    diffObservationScalars(LOADED, { red_list_category: 'LC', red_list_categories_json: { se: 'NT', no: 'LC' } }),
    {},
    'jsonb compares structurally, ignoring key order',
  )
})

test('a column the page did not load is kept in the write', () => {
  const notLoaded = { id: 1, notes: 'n' }
  assert.deepEqual(
    diffObservationScalars(notLoaded, { notes: 'n', red_list_category: null, red_list_categories_json: null }),
    { red_list_category: null, red_list_categories_json: null },
  )
})

test('clearing a value is a change', () => {
  assert.deepEqual(diffObservationScalars(LOADED, { notes: null }), { notes: null })
  assert.deepEqual(diffObservationScalars(LOADED, { uncertain: true }), { uncertain: true })
})

test('empty, null, undefined and whitespace are the same value', () => {
  for (const [a, b] of [[null, ''], [undefined, null], ['  ', null], ['a ', 'a']]) {
    assert.equal(observationScalarValuesEqual(a, b), true, `${JSON.stringify(a)} ~ ${JSON.stringify(b)}`)
  }
  assert.equal(observationScalarValuesEqual(false, null), false, 'false is a value, not empty')
  assert.equal(observationScalarValuesEqual(0, null), false)
})

test('a numeric string and a number compare as numbers', () => {
  assert.equal(observationScalarValuesEqual('0.81', 0.81), true)
  assert.equal(observationScalarValuesEqual('0.8', 0.81), false)
  assert.equal(observationScalarValuesEqual('1', '1.0'), false, 'two strings stay strings')
})

test('inputs are not mutated', () => {
  const base = { ...LOADED }
  const proposed = { notes: 'z', ai_selected_at: 'now' }
  const before = JSON.stringify([base, proposed])
  diffObservationScalars(base, proposed)
  assert.equal(JSON.stringify([base, proposed]), before)
})

test('null inputs are tolerated', () => {
  assert.deepEqual(diffObservationScalars(null, null), {})
  assert.deepEqual(diffObservationScalars(null, { notes: 'a' }), { notes: 'a' })
})
