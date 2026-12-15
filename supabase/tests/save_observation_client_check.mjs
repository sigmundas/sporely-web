// Driven by save_observation_client_test.sh: src/save-observation.js through
// the real @supabase/supabase-js client against the LOCAL test stack's API.
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { saveObservation, settleSaveAttempt, identityForSave } from '../../src/save-observation.js'

const { API_URL, ANON_KEY, USER_JWT, OBS_ID, FILL_BUDGET_CMD } = process.env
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

const { execSync } = await import('node:child_process')
execSync(FILL_BUDGET_CMD, { stdio: 'inherit' })
const limited = await saveObservation(client, { observationId: obs, expectedRowVersion: v, changes: { notes: 'over budget' } })
assert.equal(limited.kind, 'rate_limited', JSON.stringify(limited))
assert.equal(limited.reason, 'save_budget')
// Decoded from the RPC body: a fresh one-hour window, not a default.
assert.ok(limited.retryAfterSeconds > 3000 && limited.retryAfterSeconds <= 3600, String(limited.retryAfterSeconds))
step('a full budget is rate_limited through supabase-js', `${limited.retryAfterSeconds}s`)
