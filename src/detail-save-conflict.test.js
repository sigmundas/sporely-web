import test from 'node:test'
import assert from 'node:assert/strict'

import { planDetailConflictMerge } from './detail-save-conflict.js'

const columns = ['taxon', 'notes', 'habitat', 'visibility']

test('a field only the server changed is adopted; a field only the user changed is kept quietly', () => {
  const plan = planDetailConflictMerge({
    edited: { notes: 'a', habitat: 'spruce', taxon: 'X', visibility: 'private' },
    proposed: { notes: 'mine', habitat: 'spruce', taxon: 'X', visibility: 'private' },
    server: { notes: 'a', habitat: 'birch', taxon: 'X', visibility: 'private' },
    columns,
  })
  assert.deepEqual(plan, { adopt: ['habitat'], conflicts: [] })
})

test('a field both changed, to different values, is a conflict and keeps the user value', () => {
  const plan = planDetailConflictMerge({
    edited: { notes: 'a', taxon: 'X' },
    proposed: { notes: 'mine', taxon: 'Y' },
    server: { notes: 'theirs', taxon: 'Y' },
    columns,
  })
  // Both chose the same name: no conflict, nothing to adopt.
  assert.deepEqual(plan, { adopt: [], conflicts: ['notes'] })
})

test('values compare as the save compares them (blank equals null, CRLF equals LF)', () => {
  const plan = planDetailConflictMerge({
    edited: { notes: 'one\ntwo', habitat: null },
    proposed: { notes: 'one\ntwo', habitat: '' },
    server: { notes: 'one\r\ntwo', habitat: null },
    columns,
  })
  assert.deepEqual(plan, { adopt: [], conflicts: [] })
})

test('a column the server row does not carry is left alone', () => {
  assert.deepEqual(planDetailConflictMerge({ edited: { notes: 'a' }, proposed: { notes: 'b' }, server: {}, columns }),
    { adopt: [], conflicts: [] })
})
