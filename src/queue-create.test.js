// D2 stage 2: the pure create protocol of the offline queue (D0 §10).
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PHASE2_COLUMNS, buildCreateMarker, classifyFoundRow, derivedSpeciesGuess, identityColumnsForOperation,
  isDefiniteInsertFailure, phase2UnitsState, reclassifyPhase2,
} from './queue-create.js'

const KEY = '5b4e28ba-2fa1-41d2-883f-0016d3cca427'
const PAYLOAD = {
  user_id: 'u', sync_key: KEY, date: '2026-12-01', notes: 'n', visibility: 'public',
  genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp',
}
const IDENTITY = {
  action: 'set_sporely', genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp', sporely_taxon_id: 7821,
  provider: { source_system: 'nbic', namespace: 'nortaxa_taxon_id', external_id: '53482', raw_external_id: 'NBIC:53482' },
  fallback: 'external_unresolved',
}
const marker = () => buildCreateMarker(PAYLOAD, { identity: IDENTITY, mutationId: 'm1', now: 5 })

// A row as phase 1 leaves it (every column present, as select('*') returns).
function phase1Row(extra = {}) {
  const row = { id: 9, ...PAYLOAD, row_version: 1 }
  for (const column of PHASE2_COLUMNS) row[column] = null
  return { ...row, ...extra }
}
function phase2Row(fallback = false, extra = {}) {
  const unit = identityColumnsForOperation(IDENTITY, { fallback })
  return phase1Row({ ...unit, species_guess: 'Amanita muscaria', row_version: 2, ...extra })
}

test('a marker with phase 2 sends the name and assessment empty in phase 1', () => {
  const m = marker()
  assert.equal(m.phase1.genus, null)
  assert.equal(m.phase1.species, null)
  assert.equal(m.phase1.common_name, null)
  assert.equal(m.phase1.notes, 'n')
  assert.ok(!('red_list_category' in m.phase1), 'a key the payload lacks is not sent')
  assert.deepEqual(m.phase2.changes, { red_list_category: null, red_list_categories_json: null })
  assert.equal(m.phase2.expectedRowVersion, 1)
  assert.equal(m.phase2.mutationId, 'm1')
  assert.equal(m.phase2.dispatchedAt, null)
  // Frozen: later changes to the caller's objects do not reach the marker.
  assert.notEqual(m.phase2.identity, IDENTITY)
})

test('a plain-name capture has one phase that carries the name', () => {
  const m = buildCreateMarker(PAYLOAD, { identity: null })
  assert.equal(m.phase2, null)
  assert.equal(m.phase1.genus, 'Amanita')
})

test('a legacy marker keeps the payload an older version already INSERTed', () => {
  const m = buildCreateMarker(PAYLOAD, { identity: IDENTITY, mutationId: 'm1', legacyInsert: true })
  assert.equal(m.phase1.genus, 'Amanita')
  assert.equal(phase2UnitsState(m, { ...phase1Row(), genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp' }), 'phase1')
})

test('phase 2 needs its mutation id before it is frozen', () => {
  assert.throws(() => buildCreateMarker(PAYLOAD, { identity: IDENTITY }))
})

test('the units state recognises phase 1, phase 2 as sent, phase 2 under the release fallback, and anything else', () => {
  const m = marker()
  assert.equal(phase2UnitsState(m, phase1Row()), 'phase1')
  assert.equal(phase2UnitsState(m, phase2Row(false)), 'phase2')
  assert.equal(phase2UnitsState(m, phase2Row(true)), 'phase2')
  assert.equal(phase2UnitsState(m, phase2Row(false, { common_name: 'other' })), 'other')
  assert.equal(phase2UnitsState(m, phase2Row(false, { red_list_category: 'VU' })), 'other', 'the assessment counts')
  assert.equal(phase2UnitsState(m, phase2Row(false, { species_guess: null })), 'other', 'species_guess counts')
  const partial = phase1Row({ genus: 'Amanita' })
  assert.equal(phase2UnitsState(m, partial), 'other', 'a mixture of the two phases')
  const missing = phase1Row()
  delete missing.selected_sporely_taxon_id
  assert.equal(phase2UnitsState(m, missing), 'other', 'a column the row does not carry is never "equal"')
})

test('a found row: one-phase adopt or review', () => {
  const m = buildCreateMarker(PAYLOAD, { identity: null })
  assert.deepEqual(classifyFoundRow(m, phase1Row({ ...PAYLOAD })), { action: 'adopt' })
  assert.deepEqual(classifyFoundRow(m, phase1Row({ ...PAYLOAD, notes: 'x' })), { action: 'review', fields: ['notes'] })
  assert.deepEqual(classifyFoundRow(m, phase1Row({ ...PAYLOAD, genus: 'Boletus' })).action, 'review', 'the name is compared too')
})

test('a found row: two-phase adopt at version 1, settle when phase 2 values are there, otherwise review', () => {
  const m = marker()
  assert.deepEqual(classifyFoundRow(m, phase1Row()), { action: 'adopt_phase2' })
  assert.deepEqual(classifyFoundRow(m, phase2Row()), { action: 'settle_phase2' })
  assert.deepEqual(classifyFoundRow(m, phase1Row({ row_version: 3 })), { action: 'review', fields: ['taxon_identity'] },
    'empty units above version 1: changed and changed back elsewhere')
  assert.deepEqual(classifyFoundRow(m, phase2Row(false, { notes: 'x' })), { action: 'review', fields: ['notes'] })
  assert.deepEqual(classifyFoundRow(m, null).action, 'review')
})

test('after a conflict or an abandoned settle: done, resend at version 1, or review', () => {
  const m = marker()
  assert.equal(reclassifyPhase2(m, phase2Row()), 'done')
  assert.equal(reclassifyPhase2(m, phase1Row()), 'resend')
  assert.equal(reclassifyPhase2(m, phase1Row({ row_version: 2 })), 'review', 'phase 2 runs automatically only at version 1')
  assert.equal(reclassifyPhase2(m, phase2Row(false, { genus: 'Boletus' })), 'review')
})

test('identity actions write the whole unit (D0 §4.1)', () => {
  assert.equal(identityColumnsForOperation({ action: 'clear', genus: 'A', species: null, common_name: null }).taxon_identity_state, null)
  const external = identityColumnsForOperation({ ...IDENTITY, action: 'set_external_unresolved', sporely_taxon_id: undefined, fallback: undefined })
  assert.equal(external.selected_sporely_taxon_id, null)
  assert.equal(external.taxon_identity_state, 'external_unresolved')
  const sporely = identityColumnsForOperation({ action: 'set_sporely', genus: 'A', species: 'b', common_name: null, sporely_taxon_id: 3 })
  assert.equal(sporely.taxon_identity_source_system, null, 'no provider: all four NULL')
  assert.equal(derivedSpeciesGuess(' A ', ' b '), 'A b')
  assert.equal(derivedSpeciesGuess('A', '  '), null)
})

test('only a Postgres, PostgREST or 4xx error proves an INSERT wrote nothing', () => {
  assert.equal(isDefiniteInsertFailure({ code: '23514', message: 'check' }), true)
  assert.equal(isDefiniteInsertFailure({ code: 'PGRST204', message: 'column' }), true)
  assert.equal(isDefiniteInsertFailure({ message: 'x' }, 403), true)
  assert.equal(isDefiniteInsertFailure({ message: 'TypeError: Failed to fetch' }), false)
  assert.equal(isDefiniteInsertFailure({ message: 'bad gateway' }, 502), false)
  assert.equal(isDefiniteInsertFailure({ code: '', message: 'x' }, 0), false)
  assert.equal(isDefiniteInsertFailure(null), false)
})

test('species_guess is trimmed with the server\'s character set, not JavaScript\'s', () => {
  assert.equal(derivedSpeciesGuess('\u0085Amanita\x1c', ' muscaria　'), 'Amanita muscaria')
  assert.equal(derivedSpeciesGuess('﻿A', 'b'), '﻿A b', 'the server keeps U+FEFF')
})

test('unknown-completion SQLSTATEs never prove an INSERT wrote nothing', () => {
  for (const code of ['08000', '08006', '08007', '40003', '57P01']) assert.equal(isDefiniteInsertFailure({ code }), false, code)
})

test('a recreated marker recognises the older INSERT as well as its own', () => {
  const legacy = buildCreateMarker(PAYLOAD, { identity: IDENTITY, mutationId: 'm1', legacyInsert: true })
  const fresh = buildCreateMarker(PAYLOAD, { identity: IDENTITY, mutationId: 'm1' })
  const recreated = { ...fresh, priorPhase1: [legacy.phase1] }
  const oldRow = { ...phase1Row(), genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp' }
  assert.deepEqual(classifyFoundRow(recreated, oldRow), { action: 'adopt_phase2' })
  assert.deepEqual(classifyFoundRow(recreated, phase1Row()), { action: 'adopt_phase2' })
  assert.equal(phase2UnitsState(recreated, oldRow), 'phase1')
})
