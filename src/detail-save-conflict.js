// Sync-integrity D2 stage 1b: what the detail form does when
// `save_observation` answers `conflict` (or a settle shows the row moved).
//
// Nothing is resent. The form adopts the newer row field by field:
//   * a field the user did not touch takes the server's value, so the next
//     Save cannot revert someone else's edit by echoing the old one;
//   * a field the user changed keeps the user's value. If the server changed
//     it too, to something else, it is listed as a conflict, so pressing Save
//     again is an explicit decision to overwrite that one field.
//
// All three inputs are in the form's own representation
// (`detailSaveBaseline`): `edited` is the row the form was opened on,
// `proposed` what the form holds now, `server` the row the server returned.
// The pseudo-column `taxon` compares the displayed name.

import { observationScalarValuesEqual } from './observation-scalar-diff.js'

function same(a, b) {
  return observationScalarValuesEqual(a, b)
}

/**
 * @returns {{ adopt: string[], conflicts: string[] }} the columns whose
 *   control takes the server's value, and the columns both sides changed to
 *   different values.
 */
export function planDetailConflictMerge({ edited = {}, proposed = {}, server = {}, columns = [] } = {}) {
  const adopt = []
  const conflicts = []
  for (const column of columns) {
    if (!Object.prototype.hasOwnProperty.call(server, column)) continue
    const before = edited[column]
    const serverChanged = !same(before, server[column])
    const userChanged = Object.prototype.hasOwnProperty.call(proposed, column)
      && !same(before, proposed[column])
    if (serverChanged && !userChanged) adopt.push(column)
    else if (serverChanged && userChanged && !same(proposed[column], server[column])) conflicts.push(column)
  }
  return { adopt, conflicts }
}
