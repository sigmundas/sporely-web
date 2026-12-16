// Driven by save_observation_client_test.sh: src/save-observation.js through
// the real @supabase/supabase-js client against the LOCAL test stack's API.
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { saveObservation, settleSaveAttempt, identityForSave, newMutationId } from '../../src/save-observation.js'
import { buildCreateMarker, classifyFoundRow, phase2UnitsState } from '../../src/queue-create.js'

const { API_URL, ANON_KEY, USER_JWT, USER_ID, OBS_ID, FILL_BUDGET_CMD } = process.env
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(API_URL || '')) throw new Error(`refusing API_URL ${API_URL}`)
const client = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { headers: { Authorization: `Bearer ${USER_JWT}` } },
})
const obs = Number(OBS_ID)
const step = (name, value) => console.log(`ok - ${name}${value === undefined ? '' : ` (${value})`}`)

const first = await saveObservation(client, { observationId: obs, expectedRowVersion: 1, changes: { notes: 'from d2' } },
  { mutationId: '00000000-0000-4000-8000-00000000d2c1' })
assert.equal(first.kind, 'saved', JSON.stringify(first))
assert.equal(first.status, 'updated')
assert.equal(first.row.notes, 'from d2')
assert.equal(first.row.row_version, 2)
step('updated returns the authoritative row', first.row.row_version)

const again = await saveObservation(client, { observationId: obs, expectedRowVersion: 1, changes: { notes: 'from d2' } },
  { mutationId: '00000000-0000-4000-8000-00000000d2c1' })
assert.deepEqual([again.kind, again.replayed], ['saved', true])
step('a resend of the same attempt is a replay')

const stale = await saveObservation(client, { observationId: obs, expectedRowVersion: 1, changes: { notes: 'stale' } })
assert.equal(stale.kind, 'conflict')
assert.equal(stale.row.row_version, 2)
assert.equal(stale.row.notes, 'from d2')
step('a stale version is a conflict with the current row')

const named = await saveObservation(client, {
  // A taxon replacement carries the assessment pair (D0 §4.4).
  observationId: obs, expectedRowVersion: 2, changes: { red_list_category: null, red_list_categories_json: null },
  identity: identityForSave({ columns: null, names: { genus: null, species: 'free text name', common_name: null } }),
})
assert.equal(named.kind, 'saved', JSON.stringify(named))
assert.equal(named.row.species, 'free text name')
assert.equal(named.row.row_version, 3)
step('a clear identity with a name', named.identityOutcome)

const settled = await settleSaveAttempt(client, obs, '00000000-0000-4000-8000-00000000d2c9')
assert.deepEqual([settled.kind, settled.settled], ['abandoned', true])
const late = await saveObservation(client, { observationId: obs, expectedRowVersion: 3, changes: { notes: 'late' } },
  { mutationId: '00000000-0000-4000-8000-00000000d2c9' })
assert.deepEqual([late.kind, late.replayed], ['abandoned', true])
step('settle abandons an id; its late delivery writes nothing')

// The detail screen's map pick (find_detail.js buildDetailSetPointOperation).
const point = await saveObservation(client, {
  observationId: obs, expectedRowVersion: 3,
  location: { op: 'set_point', latitude: 63.44, longitude: 10.4, altitude: null, accuracy: null, source: 'manual', status: 'acquired' },
})
assert.equal(point.kind, 'saved', JSON.stringify(point))
assert.deepEqual([point.row.gps_latitude, point.row.gps_longitude, point.row.location_source, point.row.location_status],
  [63.44, 10.4, 'manual', 'acquired'])
// A moved point takes two UPDATEs (the coordinates, then the provenance pair
// the invalidation trigger cleared), so the version can move by more than 1;
// clients compare versions only for equality.
assert.ok(point.row.row_version > 3)
const v = point.row.row_version
step('a hand-placed point is one set_point save with its provenance')

const bad = await saveObservation(client, { observationId: obs, expectedRowVersion: v, changes: { no_such_column: 1 } })
assert.deepEqual([bad.kind, bad.code, bad.hint], ['error', '22023', 'invalid_input'])
step('an unknown column is invalid_input')

// The offline queue's creation (D0 §10, src/queue-create.js): phase 1 is a
// direct INSERT without the name, phase 2 the frozen identity at version 1.
// The module must predict exactly what the real server writes.
async function create(provider, sporelyTaxonId, { fallback = true } = {}) {
  const syncKey = newMutationId()
  const payload = { user_id: USER_ID, sync_key: syncKey, date: '2026-12-02',
    visibility: 'public', is_draft: false, notes: 'queued', genus: 'Amanita', species: 'muscaria', common_name: 'rød fluesopp' }
  const columns = {
    taxon_identity_state: 'sporely_v2', taxon_identity_source_system: provider.source_system,
    taxon_identity_namespace: provider.namespace, taxon_identity_external_id: provider.external_id,
    taxon_identity_raw_external_id: provider.raw_external_id,
  }
  const identity = identityForSave({ columns, sporelyTaxonId, names: payload })
  if (!fallback) delete identity.fallback
  const marker = buildCreateMarker(payload, { identity, mutationId: newMutationId() })
  const inserted = await client.from('observations').insert(marker.phase1).select('id, row_version').single()
  assert.equal(inserted.error, null, JSON.stringify(inserted.error))
  assert.equal(inserted.data.row_version, 1)
  const read = await client.from('observations').select('*').eq('id', inserted.data.id).single()
  assert.equal(phase2UnitsState(marker, read.data), 'phase1', 'phase 1 leaves the three units empty')
  assert.deepEqual(classifyFoundRow(marker, read.data), { action: 'adopt_phase2' })
  const { phase2 } = marker
  const outcome = await saveObservation(client, {
    observationId: inserted.data.id, expectedRowVersion: phase2.expectedRowVersion, changes: phase2.changes, identity: phase2.identity,
  }, { mutationId: phase2.mutationId })
  return { marker, id: inserted.data.id, outcome }
}
const NBIC = { source_system: 'nbic', namespace: 'nortaxa_taxon_id', external_id: '53482', raw_external_id: 'NBIC:53482' }

const applied = await create(NBIC, 992501)
assert.deepEqual([applied.outcome.kind, applied.outcome.status, applied.outcome.identityOutcome], ['saved', 'updated', 'applied'], JSON.stringify(applied.outcome))
assert.equal(phase2UnitsState(applied.marker, applied.outcome.row), 'phase2', JSON.stringify(applied.outcome.row))
assert.equal(applied.outcome.row.species_guess, 'Amanita muscaria')
assert.equal(applied.outcome.row.row_version, 2)
assert.deepEqual(classifyFoundRow(applied.marker, applied.outcome.row), { action: 'settle_phase2' })
const receipt = await settleSaveAttempt(client, applied.id, applied.marker.phase2.mutationId)
assert.deepEqual([receipt.kind, receipt.original?.status], ['saved', 'updated'])
step('queue create: phase 2 writes exactly the predicted units; its settle finds the receipt')

const preserved = await create(NBIC, 992509)
assert.deepEqual([preserved.outcome.kind, preserved.outcome.identityOutcome], ['saved', 'preserved_unresolved'], JSON.stringify(preserved.outcome))
assert.equal(phase2UnitsState(preserved.marker, preserved.outcome.row), 'phase2', 'the fallback image')
assert.equal(preserved.outcome.row.taxon_identity_state, 'external_unresolved')
step('queue create: a concept outside the release keeps the provider tuple')

const refused = await create({ source_system: 'sporely', namespace: 'sporely_taxon_id', external_id: '992509', raw_external_id: null }, 992509, { fallback: false })
assert.deepEqual([refused.outcome.kind, refused.outcome.reason], ['refused', 'not_in_release'], JSON.stringify(refused.outcome))
const after = await client.from('observations').select('*').eq('id', refused.id).single()
assert.equal(phase2UnitsState(refused.marker, after.data), 'phase1', 'a refused phase 2 leaves no half of an identity')
assert.equal(after.data.row_version, 1)
step('queue create: a refused phase 2 writes nothing')

// The queue then keeps the chosen name: one plain-name save (no concept) as
// a new attempt at version 1, with the assessment pair of the replacement.
const { genus, species, common_name } = refused.marker.phase2.identity
const named2 = await saveObservation(client, {
  observationId: refused.id, expectedRowVersion: 1, changes: refused.marker.phase2.changes,
  identity: { action: 'clear', genus, species, common_name },
})
assert.deepEqual([named2.kind, named2.status], ['saved', 'updated'], JSON.stringify(named2))
assert.deepEqual([named2.row.genus, named2.row.species, named2.row.common_name, named2.row.species_guess],
  ['Amanita', 'muscaria', 'rød fluesopp', 'Amanita muscaria'])
assert.equal(named2.row.selected_sporely_taxon_id, null)
assert.equal(named2.row.taxon_identity_state, null)
assert.equal(named2.row.row_version, 2)
step('queue create: after a refusal the chosen name is kept as a plain name')

const { execSync } = await import('node:child_process')
execSync(FILL_BUDGET_CMD, { stdio: 'inherit' })
const limited = await saveObservation(client, { observationId: obs, expectedRowVersion: v, changes: { notes: 'over budget' } })
assert.equal(limited.kind, 'rate_limited', JSON.stringify(limited))
assert.equal(limited.reason, 'save_budget')
// Decoded from the RPC body: a fresh one-hour window, not a default.
assert.ok(limited.retryAfterSeconds > 3000 && limited.retryAfterSeconds <= 3600, String(limited.retryAfterSeconds))
step('a full budget is rate_limited through supabase-js', `${limited.retryAfterSeconds}s`)
