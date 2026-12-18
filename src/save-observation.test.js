import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SAVE_MAX_RESENDS,
  classifySaveResponse,
  identityForSave,
  saveObservation,
  settleSaveAttempt,
} from './save-observation.js'

const ROW = { id: 7, row_version: 4, notes: 'x' }
const MUT = '00000000-0000-4000-8000-00000000d201'

// A scripted client: each rpc() call takes the next step. A step is a
// response object, or an Error to throw (a transport failure).
function fakeClient(steps) {
  const calls = []
  return {
    calls,
    async rpc(name, args) {
      calls.push({ name, args: structuredClone(args) })
      const step = steps.shift()
      if (step === undefined) throw new Error(`unexpected call ${name}`)
      if (step instanceof Error) throw step
      return typeof step === 'function' ? step(name, args) : step
    },
  }
}

const ok = body => ({ data: body, error: null, status: 200 })
const pgError = (code, hint, status = 400) => ({ data: null, error: { code, hint, message: `${code} ${hint}` }, status })
const lost = () => new Error('Failed to fetch')

const request = { observationId: 7, expectedRowVersion: 3, changes: { notes: 'x' } }

test('updated: one call, the authoritative row, the request as sent', async () => {
  const client = fakeClient([ok({ status: 'updated', row: ROW, identity_outcome: 'none', release_id: null })])
  const out = await saveObservation(client, request, { mutationId: MUT })
  assert.equal(out.kind, 'saved')
  assert.equal(out.status, 'updated')
  assert.deepEqual(out.row, ROW)
  assert.equal(client.calls.length, 1)
  assert.deepEqual(client.calls[0], {
    name: 'save_observation',
    args: {
      p_observation_id: 7, p_expected_row_version: 3, p_mutation_id: MUT,
      p_changes: { notes: 'x' }, p_identity: null, p_location: null,
    },
  })
})

test('no_change is a save; conflict returns the current row and writes nothing', async () => {
  assert.equal((await saveObservation(fakeClient([ok({ status: 'no_change', row: ROW })]), request)).kind, 'saved')
  const out = await saveObservation(fakeClient([ok({ status: 'conflict', row: ROW })]), request)
  assert.deepEqual([out.kind, out.reason, out.row.row_version], ['conflict', 'version', 4])
  const moved = await saveObservation(fakeClient([ok({ status: 'conflict', reason: 'point_moved', row: ROW })]), request)
  assert.equal(moved.reason, 'point_moved')
})

test('a lost answer is resent identically, and the replay is the outcome', async () => {
  const client = fakeClient([lost(), ok({ status: 'replay', original: { status: 'updated', identity_outcome: 'none' }, row: ROW })])
  const out = await saveObservation(client, request, { mutationId: MUT })
  assert.equal(out.kind, 'saved')
  assert.equal(out.replayed, true)
  assert.equal(client.calls.length, 2)
  assert.deepEqual(client.calls[1], client.calls[0], 'the resend is byte-identical')
})

test('after the resends are used up the attempt is settled, never resent again', async () => {
  const steps = Array.from({ length: SAVE_MAX_RESENDS + 1 }, lost)
  steps.push(ok({ status: 'abandoned', row: ROW }))
  const client = fakeClient(steps)
  const out = await saveObservation(client, request, { mutationId: MUT })
  assert.equal(out.kind, 'abandoned')
  assert.equal(out.settled, true)
  assert.equal(client.calls.filter(c => c.name === 'save_observation').length, SAVE_MAX_RESENDS + 1)
  assert.deepEqual(client.calls.at(-1), { name: 'settle_save_attempt', args: { p_observation_id: 7, p_mutation_id: MUT } })
})

test('settle returns the receipt of a delivery that did land', async () => {
  const steps = Array.from({ length: SAVE_MAX_RESENDS + 1 }, lost)
  steps.push(ok({ status: 'receipt', original: { status: 'updated', identity_outcome: 'applied' }, row: ROW }))
  const out = await saveObservation(fakeClient(steps), request)
  assert.deepEqual([out.kind, out.identityOutcome, out.settled], ['saved', 'applied', true])
})

test('a confirmed abort is resent but does not make the outcome unknown', async () => {
  const client = fakeClient([pgError('40P01', null), ok({ status: 'updated', row: ROW })])
  assert.equal((await saveObservation(client, request)).kind, 'saved')
  const allAborts = fakeClient(Array.from({ length: SAVE_MAX_RESENDS + 1 }, () => pgError('40001', null)))
  const out = await saveObservation(allAborts, request)
  assert.equal(out.kind, 'error')
  assert.equal(allAborts.calls.some(c => c.name === 'settle_save_attempt'), false, 'no settle: no delivery is open')
})

test('a changeable refusal after an ambiguous delivery is settled first', async () => {
  for (const answer of [
    pgError('P0001', 'sporely_upgrade_required'),
    pgError('23514', 'sporely_privacy_quota'),
    { data: { status: 'rate_limited', retry_after_seconds: 30, reason: 'save_budget' }, error: null, status: 429 },
  ]) {
    const client = fakeClient([lost(), answer, ok({ status: 'abandoned', row: ROW })])
    const out = await saveObservation(client, request)
    assert.equal(out.kind, 'abandoned', JSON.stringify(answer))
    assert.equal(client.calls.at(-1).name, 'settle_save_attempt')
  }
})

test('without an ambiguous delivery a refusal or 429 is final and nothing is settled', async () => {
  const quota = fakeClient([pgError('23514', 'sporely_privacy_quota')])
  assert.deepEqual(
    (({ kind, hint }) => ({ kind, hint }))(await saveObservation(quota, request)),
    { kind: 'error', hint: 'sporely_privacy_quota' })
  const limited = fakeClient([{ data: null, error: { status: 'rate_limited', retry_after_seconds: 1200, reason: 'save_budget' }, status: 429 }])
  const out = await saveObservation(limited, request)
  assert.deepEqual([out.kind, out.retryAfterSeconds, out.reason], ['rate_limited', 1200, 'save_budget'])
  assert.equal(limited.calls.length, 1, 'the client never sleeps on a 429 itself')
})

test('input errors after an ambiguous delivery are final (they never change)', async () => {
  const client = fakeClient([lost(), pgError('22023', 'invalid_input')])
  const out = await saveObservation(client, request)
  assert.deepEqual([out.kind, out.hint], ['error', 'invalid_input'])
  assert.equal(client.calls.length, 2)
})

test('a reused id is an unknown outcome, not "nothing happened", and is never settled', async () => {
  const client = fakeClient([pgError('22023', 'mutation_id_reused')])
  const out = await saveObservation(client, request)
  assert.deepEqual([out.kind, out.reused], ['unknown', true])
  assert.equal(client.calls.length, 1)
})

test('settle that cannot be reached leaves the outcome unknown', async () => {
  const out = await settleSaveAttempt(fakeClient(Array.from({ length: SAVE_MAX_RESENDS + 1 }, lost)), 7, MUT)
  assert.deepEqual([out.kind, out.mutationId, out.blockedBy.kind], ['unknown', MUT, 'transport'])
  assert.equal(out.settled, undefined)
})

test('a settle answered with a 429 or a refusal is not a settle', async () => {
  for (const answer of [
    { data: null, error: { status: 'rate_limited', retry_after_seconds: 900, reason: 'save_budget' }, status: 429 },
    pgError('42501', 'sporely_account_suspended', 403),
  ]) {
    const steps = Array.from({ length: SAVE_MAX_RESENDS + 1 }, lost)
    steps.push(answer)
    const out = await saveObservation(fakeClient(steps), request, { mutationId: MUT })
    assert.equal(out.kind, 'unknown', JSON.stringify(answer))
    assert.equal(out.mutationId, MUT, 'the id is kept for a later settle')
    assert.equal(out.settled, undefined)
  }
  const limited = await settleSaveAttempt(fakeClient([{ data: null, error: { status: 'rate_limited', retry_after_seconds: 900, reason: 'save_budget' }, status: 429 }]), 7, MUT)
  assert.deepEqual([limited.blockedBy.kind, limited.blockedBy.retryAfterSeconds], ['rate_limited', 900])
})

test('an unreadable 2xx reply or a gateway error is ambiguous, not final', async () => {
  // postgrest-js 2.116: invalid JSON in a 2xx body.
  const unreadable = { data: null, error: { message: 'Unexpected token < in JSON' }, status: 200 }
  const gateway = { data: null, error: { code: 'PGRST000', message: 'could not connect' }, status: 503 }
  for (const answer of [unreadable, gateway, ok({ status: 'something_new' })]) {
    const client = fakeClient([answer, ok({ status: 'replay', original: { status: 'updated' }, row: ROW })])
    const out = await saveObservation(client, request)
    assert.deepEqual([out.kind, out.replayed], ['saved', true], JSON.stringify(answer))
    assert.deepEqual(client.calls[1], client.calls[0])
  }
  // A PostgREST client error (4xx) is definite.
  assert.equal(classifySaveResponse({ data: null, error: { code: 'PGRST202', message: 'no function' }, status: 404 }).kind, 'error')
})

test('a bare proxy 429 has no reason; the RPC 429 is decoded from the body', () => {
  assert.deepEqual(classifySaveResponse({ data: null, error: { message: 'Too Many Requests' }, status: 429 }),
    { kind: 'rate_limited', retryAfterSeconds: 1, reason: null })
  assert.deepEqual(
    classifySaveResponse({ data: null, error: { status: 'rate_limited', retry_after_seconds: 42, reason: 'taxon_rate' }, status: 429 }),
    { kind: 'rate_limited', retryAfterSeconds: 42, reason: 'taxon_rate' })
})

test('resends carry the payload as first sent, and never more than three', async () => {
  const changes = { notes: 'first' }
  const client = fakeClient([
    () => { changes.notes = 'edited meanwhile'; throw new Error('Failed to fetch') },
    ok({ status: 'updated', row: ROW }),
  ])
  await saveObservation(client, { ...request, changes })
  assert.equal(client.calls[1].args.p_changes.notes, 'first')
  const many = fakeClient(Array.from({ length: 10 }, lost))
  await saveObservation(many, request, { maxResends: 9 })
  assert.equal(many.calls.filter(c => c.name === 'save_observation').length, SAVE_MAX_RESENDS + 1)
})

test('a replay keeps the receipt beside the newer current row', () => {
  const out = classifySaveResponse(ok({
    status: 'replay',
    original: { status: 'updated', acknowledged_row_version: 4, acknowledged_image: { notes: 'mine' }, identity_outcome: 'none' },
    row: { ...ROW, row_version: 5 },
  }))
  assert.deepEqual([out.kind, out.row.row_version, out.original.acknowledged_row_version, out.original.acknowledged_image.notes],
    ['saved', 5, 4, 'mine'])
  const refused = classifySaveResponse(ok({ status: 'receipt', original: { status: 'refused', reason: 'not_in_release', release_id: 'r7' }, row: ROW }))
  assert.deepEqual([refused.kind, refused.releaseId], ['refused', 'r7'])
})

test('a gateway 5xx without a Postgres code is a transport failure; one with a code is an error', () => {
  assert.equal(classifySaveResponse({ data: null, error: { message: 'Bad Gateway' }, status: 502 }).kind, 'transport')
  assert.equal(classifySaveResponse({ data: null, error: { code: 'XX000', message: 'boom' }, status: 500 }).kind, 'error')
  assert.equal(classifySaveResponse({ data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 }).kind, 'transport')
})

test('refused carries its reason; replay of a refusal and of abandoned', () => {
  assert.deepEqual(
    (({ kind, reason }) => ({ kind, reason }))(classifySaveResponse(ok({ status: 'refused', reason: 'not_in_release' }))),
    { kind: 'refused', reason: 'not_in_release' })
  assert.equal(classifySaveResponse(ok({ status: 'replay', original: { status: 'refused' }, row: ROW })).kind, 'refused')
  assert.equal(classifySaveResponse(ok({ status: 'replay', original: { status: 'abandoned' }, row: ROW })).kind, 'abandoned')
})

test('saveObservation refuses to send without an observation id or an edited version', async () => {
  await assert.rejects(saveObservation(fakeClient([]), { observationId: 7 }), /row_version/)
  await assert.rejects(saveObservation(fakeClient([]), { expectedRowVersion: 1 }), /observation id/)
})

test('every attempt gets a fresh mutation id', async () => {
  const client = fakeClient([ok({ status: 'updated', row: ROW }), ok({ status: 'updated', row: ROW })])
  await saveObservation(client, request)
  await saveObservation(client, request)
  assert.notEqual(client.calls[0].args.p_mutation_id, client.calls[1].args.p_mutation_id)
  assert.match(client.calls[0].args.p_mutation_id, /^[0-9a-f-]{36}$/)
})

test('identityForSave: a proven Sporely selection', () => {
  const columns = {
    taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'sporely',
    taxon_identity_namespace: 'sporely_taxon_id', taxon_identity_external_id: '123', taxon_identity_raw_external_id: null,
  }
  assert.deepEqual(identityForSave({ columns, sporelyTaxonId: 123, names: { genus: 'Amanita', species: 'muscaria', common_name: '' } }), {
    action: 'set_sporely', genus: 'Amanita', species: 'muscaria', common_name: null, sporely_taxon_id: 123,
    provider: { source_system: 'sporely', namespace: 'sporely_taxon_id', external_id: '123', raw_external_id: null },
  })
})

test('identityForSave: external evidence asks for the unresolved fallback', () => {
  const columns = {
    taxon_identity_state: 'sporely_v2', taxon_identity_source_system: 'artsdatabanken',
    taxon_identity_namespace: 'nortaxa_taxon_id', taxon_identity_external_id: '555', taxon_identity_raw_external_id: '555',
  }
  const identity = identityForSave({ columns, sporelyTaxonId: 9, names: { genus: 'Boletus', species: 'edulis' } })
  assert.equal(identity.fallback, 'external_unresolved')
  assert.equal(identity.provider.source_system, 'artsdatabanken')
})

test('identityForSave: external unresolved and clear', () => {
  const columns = {
    taxon_identity_state: 'external_unresolved', taxon_identity_source_system: 'artsdatabanken',
    taxon_identity_namespace: 'nortaxa_taxon_id', taxon_identity_external_id: '555', taxon_identity_raw_external_id: null,
  }
  assert.equal(identityForSave({ columns, names: { species: 'x' } }).action, 'set_external_unresolved')
  assert.throws(() => identityForSave({ columns: { taxon_identity_state: 'external_unresolved' } }), /provider/)
  assert.deepEqual(identityForSave({ columns: null, names: { species: 'free text' } }),
    { action: 'clear', genus: null, species: 'free text', common_name: null })
  // A Sporely state without a usable concept id fails locally: falling
  // through to clear would erase the binding.
  assert.throws(() => identityForSave({ columns: { taxon_identity_state: 'sporely_v2' }, sporelyTaxonId: null }), /concept id/)
  assert.throws(() => identityForSave({ columns: { taxon_identity_state: 'sporely_v2' }, sporelyTaxonId: 2 ** 60 }), /concept id/)
  // A blank provider field is no provider.
  assert.throws(() => identityForSave({ columns: { ...columns, taxon_identity_external_id: '   ' } }), /provider/)
})

test('a statement whose completion is unknown (08xxx, 40003, 57P01) is ambiguous, not a definite error', async () => {
  for (const code of ['08006', '08007', '40003', '57P01']) {
    assert.equal(classifySaveResponse(pgError(code, null, 500)).kind, 'transport', code)
  }
  assert.equal(classifySaveResponse(pgError('23514', 'sporely_privacy_quota')).kind, 'error')
})

test('a 429 after an ambiguous delivery is settled first, and its wait travels with the settle result', async () => {
  const limited = { data: null, error: { status: 'rate_limited', retry_after_seconds: 300, reason: 'taxon_rate' }, status: 429 }
  const client = fakeClient([lost(), limited, ok({ status: 'abandoned', row: ROW })])
  const out = await saveObservation(client, request, { mutationId: MUT })
  assert.equal(out.kind, 'abandoned')
  assert.deepEqual([out.rateLimited.kind, out.rateLimited.retryAfterSeconds, out.rateLimited.reason], ['rate_limited', 300, 'taxon_rate'])
})
