/**
 * Taxonomy-v2 closeout Stage 2 Part B — the capture path preserves identity.
 *
 * The identity boundary has to hold everywhere, and capture is the PRIMARY
 * route for a new Artsorakel-identified observation — the shape of the
 * reported incident. Two defects broke it there:
 *
 *   1. `src/screens/review.js` built the selected taxon from a clicked
 *      prediction WITHOUT `pred.taxonId`, so
 *      `_buildReviewObservationPayload`'s `taxonomySelectionForTaxon` produced
 *      no external selection at all. `NBIC:53482` survived only as
 *      `ai_selected_taxon_id` history and was never offered to resolution.
 *   2. Even with the identifier carried, the queue sent the selection to a
 *      narrow writer that returned `false` for an unresolved external
 *      selection WITHOUT persisting its tuple — and the queue ignored that
 *      result. Since D2 the queue sends the whole identity unit in phase 2.
 *
 * These cover the click → queued selection → save → reload chain.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { identityForSave } from './save-observation.js'

import {
  EXTERNAL_TAXONOMY_IDENTITY_CAPABILITY,
  QUEUED_TAXONOMY_SELECTION_KEY,
  TAXONOMY_IDENTITY_CAPABILITY,
  takeQueuedTaxonomySelection,
  taxonIdentityPatchForSelection,
  taxonomySelectionForTaxon,
  taxonomySelectionFromObservationRow,
} from './taxonomy-v2.js'

/** Exactly the object `review.js` now builds when a result is clicked. */
function capturedTaxonFromPrediction(pred) {
  const parts = (pred.scientificName || '').split(/\s+/)
  return {
    genus: parts[0] || '',
    specificEpithet: parts[1] || '',
    vernacularName: pred.vernacularName || null,
    scientificName: pred.scientificName || null,
    displayName: pred.displayName,
    taxonId: pred.taxonId || null,
    providerCandidate: true,
  }
}

const ENTOLOMA = {
  service: 'artsorakel',
  taxonId: 'NBIC:53482',
  scientificName: 'Entoloma conferendum',
  vernacularName: 'stjernesporet rødspore',
  displayName: 'stjernesporet rødspore (Entoloma conferendum)',
}

test('clicking a capture result yields a selection that carries the identifier', () => {
  const taxon = capturedTaxonFromPrediction(ENTOLOMA)
  // The regression: this used to be null because `taxonId` was never copied.
  const selection = taxonomySelectionForTaxon(taxon)
  assert.ok(selection, 'a clicked provider result must produce a selection')
  assert.equal(selection.capability, EXTERNAL_TAXONOMY_IDENTITY_CAPABILITY)
  assert.equal(selection.sourceSystem, 'nortaxa')
  assert.equal(selection.namespace, 'nortaxa_taxon_id')
  assert.equal(selection.externalId, '53482')
  assert.equal(selection.rawExternalId, 'NBIC:53482')
  // The name still reaches the observation payload independently.
  assert.equal(taxon.genus, 'Entoloma')
  assert.equal(taxon.specificEpithet, 'conferendum')
})

test('the selection survives the queue envelope', () => {
  const selection = taxonomySelectionForTaxon(capturedTaxonFromPrediction(ENTOLOMA))
  const queued = {
    genus: 'Entoloma',
    species: 'conferendum',
    [QUEUED_TAXONOMY_SELECTION_KEY]: selection,
  }
  const { databasePayload, selection: extracted } = takeQueuedTaxonomySelection(queued)
  assert.deepEqual(extracted, selection)
  // The selection is client metadata and never leaks into provider columns.
  assert.equal(databasePayload[QUEUED_TAXONOMY_SELECTION_KEY], undefined)
  assert.equal(databasePayload.taxon_identity_state, undefined)
})

test('the queue sends the unresolved tuple in phase 2 instead of dropping it', () => {
  // What the queue freezes when resolution finds nothing (D2 stage 2): the
  // whole identity unit with the provider tuple, written by save_observation
  // after the INSERT.
  const taxon = capturedTaxonFromPrediction(ENTOLOMA)
  const selection = taxonomySelectionForTaxon(taxon)
  const identity = identityForSave({
    columns: taxonIdentityPatchForSelection(selection),
    names: { genus: taxon.genus, species: taxon.specificEpithet, common_name: taxon.vernacularName },
  })
  assert.equal(identity.action, 'set_external_unresolved')
  assert.equal(identity.genus, 'Entoloma')
  assert.deepEqual(identity.provider, {
    source_system: 'nortaxa', namespace: 'nortaxa_taxon_id', external_id: '53482', raw_external_id: 'NBIC:53482',
  })
})

test('a captured NBIC identity round-trips through save and reload', () => {
  const selection = taxonomySelectionForTaxon(capturedTaxonFromPrediction(ENTOLOMA))
  // The row as the queue leaves it: name from the INSERT, identity from the
  // atomic writer.
  const row = {
    genus: 'Entoloma',
    species: 'conferendum',
    common_name: 'stjernesporet rødspore',
    selected_sporely_taxon_id: null,
    taxon_identity_state: 'external_unresolved',
    taxon_identity_source_system: 'nortaxa',
    taxon_identity_namespace: 'nortaxa_taxon_id',
    taxon_identity_external_id: '53482',
    taxon_identity_raw_external_id: 'NBIC:53482',
  }
  const restored = taxonomySelectionFromObservationRow(row)
  assert.equal(restored.capability, EXTERNAL_TAXONOMY_IDENTITY_CAPABILITY)
  assert.equal(restored.externalId, '53482')
  assert.equal(restored.rawExternalId, 'NBIC:53482')
  assert.equal(restored.sporelyTaxonId, null)
})

test('a resolved capture binds the reviewed concept', () => {
  // Once resolution succeeds, phase 2 binds the concept with the source
  // tuple retained for audit, and keeps it if the concept is outside the
  // active release (D0 §4.2).
  const selection = taxonomySelectionForTaxon(capturedTaxonFromPrediction(ENTOLOMA))
  const resolved = { ...selection, capability: TAXONOMY_IDENTITY_CAPABILITY, sporelyTaxonId: '7821' }
  const identity = identityForSave({ columns: taxonIdentityPatchForSelection(resolved), sporelyTaxonId: resolved.sporelyTaxonId, names: {} })
  assert.equal(identity.action, 'set_sporely')
  assert.equal(identity.sporely_taxon_id, 7821)
  assert.equal(identity.provider.external_id, '53482', 'the source tuple stays auditable')
  assert.equal(identity.fallback, 'external_unresolved')
})

test('a native capture selection is unaffected', () => {
  // Capture can also carry a native v2 pick; that must still be a proven
  // Sporely selection, not reinterpreted as a provider candidate.
  const native = {
    identityCapability: TAXONOMY_IDENTITY_CAPABILITY,
    sporelyTaxonId: '167',
    genus: 'Crystallocystidium',
    specificEpithet: 'albescens',
  }
  assert.deepEqual(taxonomySelectionForTaxon(native), {
    capability: TAXONOMY_IDENTITY_CAPABILITY,
    sporelyTaxonId: '167',
  })
})
