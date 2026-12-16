// Sync-integrity B1 and D2: the detail page's observation saves send only the
// scalar columns the user changed, in one `save_observation` call. Drives the
// real `_save` and `_persistDetailAiSelection` with a minimal fake DOM and a
// recording client; `observationWrites()` are the `p_changes` of those calls.
import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTH_STATE, setAuthState } from '../auth-state.js'
setAuthState({ state: AUTH_STATE.AUTHENTICATED_COMPLETE, userId: 'owner-1' })

import { supabase } from '../supabase.js'
import { setLocale, t } from '../i18n.js'
import { state } from '../state.js'
import { formatDisplayName } from '../artsorakel.js'
import { normalizeVisibility } from '../visibility.js'
import {
  __getDetailObservationForTests,
  __persistDetailAiSelectionForTests,
  __persistDetailLocationForTests,
  __showDetailObservationForTests,
  __saveDetailForTests,
  __setDetailPublishTestState,
  detailSaveBaseline,
  loadDetailObservation,
} from './find_detail.js'

setLocale('en')

// ── Minimal fake DOM ──────────────────────────────────────────────────────

function classList() {
  const set = new Set()
  return {
    add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c),
    toggle: (c, on) => { if (on ?? !set.has(c)) set.add(c); else set.delete(c) },
  }
}

function el({ name = '', value = '', checked = false } = {}) {
  return {
    name, value, checked, disabled: false, dataset: {}, children: [],
    classList: classList(), style: {}, textContent: '', innerHTML: '',
    closest() { return null },
    querySelectorAll() { return [] },
    querySelector() { return null },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {},
  }
}

// The form of the last `installDetailForm`, for assertions after a save.
let lastForm = null

// The form as `_populateDetail` would fill it from `obs`.
function installDetailForm(obs, edits = {}) {
  const visibility = edits.visibility ?? normalizeVisibility(obs.visibility, 'public')
  const radios = ['private', 'friends', 'public'].map(value => el({ name: 'detail-vis', value, checked: value === visibility }))
  const byId = {
    'detail-save-btn': el(),
    'detail-location': el({ value: edits.location ?? (obs.location || '') }),
    'detail-habitat': el({ value: edits.habitat ?? (obs.habitat || '') }),
    'detail-notes': el({ value: edits.notes ?? (obs.notes || '') }),
    'detail-uncertain': el({ checked: edits.uncertain ?? !!obs.uncertain }),
    'detail-draft': el({ checked: edits.is_draft ?? (obs.is_draft !== false) }),
    'detail-obscured': el({ checked: edits.obscured ?? ['fuzzed', 'region', 'hidden'].includes(obs.location_precision) }),
    'detail-taxon-input': el({ value: edits.taxon ?? formatDisplayName(obs.genus || '', obs.species || '', obs.common_name).trim() }),
    toast: el(),
  }
  lastForm = byId
  // Anything else the save path touches afterwards (privacy note, navigation)
  // gets an inert element.
  const others = {}
  const previous = globalThis.document
  globalThis.document = {
    getElementById: id => byId[id] || (others[id] ||= el()),
    querySelectorAll(selector) {
      const m = /^input\[name="([^"]+)"\]$/.exec(selector)
      return m ? radios.filter(r => r.name === m[1]) : []
    },
    querySelector(selector) {
      const m = /^input\[name="([^"]+)"\]:checked$/.exec(selector)
      return m ? radios.find(r => r.name === m[1] && r.checked) || null : null
    },
    createElement: () => el(),
  }
  return () => { globalThis.document = previous }
}

// Records every RPC and read. `save_observation` gets the next of
// `saveAnswers` (default: updated, with the row the save implies).
function recordSupabase({ saveAnswers = [], serverRow = null } = {}) {
  const writes = []
  const rpcs = []
  const selects = []
  const original = supabase.from
  const originalRpc = supabase.rpc
  const answers = [...saveAnswers]
  supabase.from = table => {
    const chain = {
      select: columns => { selects.push({ table, columns }); return chain },
      eq: () => chain, in: () => chain, order: () => chain, limit: () => chain,
      is: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: serverRow, error: null }),
      single: () => Promise.resolve({ data: null, error: null }),
      then: (resolve, reject) => Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject),
      update: patch => {
        writes.push({ table, patch: { ...patch } })
        return { eq: () => ({ eq: () => Promise.resolve({ error: { message: 'no direct observation write expected' } }) }) }
      },
    }
    return chain
  }
  supabase.rpc = async (name, args) => {
    rpcs.push({ name, args: structuredClone(args) })
    if (name === 'save_observation' || name === 'settle_save_attempt') {
      const answer = answers.length ? answers.shift() : null
      if (answer) return typeof answer === 'function' ? answer(args) : answer
      return {
        data: { status: 'updated', identity_outcome: args.p_identity ? 'applied' : 'none', row: {
          id: args.p_observation_id, row_version: args.p_expected_row_version + 1, ...args.p_changes,
          ...(args.p_identity ? { genus: args.p_identity.genus, species: args.p_identity.species, common_name: args.p_identity.common_name } : {}),
        } },
        error: null,
        status: 200,
      }
    }
    return { data: null, error: null }
  }
  const saves = () => rpcs.filter(r => r.name === 'save_observation').map(r => r.args)
  return {
    writes,
    rpcs,
    selects,
    saves,
    observationWrites: () => saves().map(args => ({ table: 'observations', patch: args.p_changes, identity: args.p_identity })),
    restore: () => { supabase.from = original; supabase.rpc = originalRpc },
  }
}

const OWNER = 'owner-1'

function loadedObservation(overrides = {}) {
  return {
    id: 41,
    user_id: OWNER,
    row_version: 3,
    genus: 'Amanita',
    species: 'muscaria',
    common_name: 'Fly agaric',
    location: 'Forest A',
    habitat: 'spruce',
    notes: 'old note',
    uncertain: false,
    visibility: 'private',
    is_draft: true,
    location_precision: 'exact',
    ai_selected_service: 'artsorakel',
    ai_selected_taxon_id: 'NBIC:1',
    ai_selected_scientific_name: 'Amanita muscaria',
    ai_selected_probability: 0.81,
    ai_selected_at: '2026-12-01T10:00:00Z',
    ...overrides,
  }
}

let noticeCalls = []

async function save(obs, edits = {}, recorder = {}, { answer = true } = {}) {
  state.user = { id: OWNER }
  const restoreDom = installDetailForm(obs, edits)
  const db = recordSupabase(recorder)
  noticeCalls = []
  const showDialog = async model => { noticeCalls.push(model); return answer }
  __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog } })
  try {
    await __saveDetailForTests()
    return db
  } finally { restoreDom(); db.restore() }
}

// ── _save ─────────────────────────────────────────────────────────────────

test('save: an edited note is the only column sent', async () => {
  const db = await save(loadedObservation(), { notes: 'new note' })
  assert.deepEqual(db.observationWrites().map(w => w.patch), [{ notes: 'new note' }])
  __setDetailPublishTestState()
})

test('save: untouched AI and Red List values are never sent', async () => {
  // The owner read carries no Red List columns; the old save sent
  // `red_list_category: null` (undefined ?? null) on every save.
  const db = await save(loadedObservation(), { habitat: 'pine' })
  const [write] = db.observationWrites()
  assert.deepEqual(write.patch, { habitat: 'pine' })
  for (const column of [
    'ai_selected_service', 'ai_selected_taxon_id', 'ai_selected_scientific_name',
    'ai_selected_probability', 'ai_selected_at', 'red_list_category', 'red_list_categories_json',
  ]) assert.equal(column in write.patch, false, column)
  __setDetailPublishTestState()
})

test('save: no changed scalar field means no save at all', async () => {
  const db = await save(loadedObservation())
  assert.deepEqual(db.observationWrites(), [])
  assert.deepEqual(db.saves(), [])
  __setDetailPublishTestState()
})

test('save: controls that cannot show the stored value are not echoed', async () => {
  // null uncertain shows unchecked; a cloud `draft` visibility shows private;
  // a null precision shows not obscured. None of them is written back.
  const obs = loadedObservation({ uncertain: null, visibility: 'draft', location_precision: null, notes: '  old note ' })
  const db = await save(obs)
  assert.deepEqual(db.observationWrites(), [])
  __setDetailPublishTestState()
})

test('save: a hidden precision is kept by not writing it', async () => {
  const obs = loadedObservation({ visibility: 'public', is_draft: false, location_precision: 'hidden' })
  const db = await save(obs, { notes: 'edited' })
  assert.deepEqual(db.observationWrites().map(w => w.patch), [{ notes: 'edited' }])
  __setDetailPublishTestState()
})

test('save: a desktop edit to another column is not reverted', async () => {
  // The page loaded habitat 'spruce'; the desktop since wrote 'birch' in the
  // cloud. The web edits only the note, so habitat is not in the PATCH.
  const db = await save(loadedObservation(), { notes: 'web note' })
  assert.equal('habitat' in db.observationWrites()[0].patch, false)
  __setDetailPublishTestState()
})

test('save: a column the page did not load is still written (legacy read)', async () => {
  const obs = loadedObservation()
  delete obs.is_draft
  delete obs.location_precision
  const db = await save(obs, { notes: 'n2' })
  // The unloaded privacy columns carry the rest of the privacy group.
  assert.deepEqual(db.observationWrites()[0].patch, {
    notes: 'n2', visibility: 'private', is_draft: true, location_precision: 'exact',
  })
  __setDetailPublishTestState()
})

test('save: a typed free-text name is an identity clear in the same save, not a scalar', async () => {
  const db = await save(loadedObservation(), { taxon: 'Mystery fungus' })
  assert.equal(db.saves().length, 1, 'one call carries identity and scalars')
  assert.deepEqual(db.saves()[0].p_identity, { action: 'clear', genus: null, species: 'Mystery fungus', common_name: null })
  assert.equal(db.rpcs.some(r => r.name === 'set_observation_identification_v2'), false)
  // The clear of the AI suggestion that comes with a typed name is a real
  // change and is sent as one group; the name columns are not scalars.
  const [write] = db.observationWrites()
  for (const column of ['genus', 'species', 'common_name']) assert.equal(column in write.patch, false, column)
  assert.equal(write.patch.ai_selected_taxon_id, null)
  assert.equal(write.patch.ai_selected_service, null)
  __setDetailPublishTestState()
})

test('save: an unchanged typed name sends no name and no AI clear', async () => {
  const db = await save(loadedObservation(), { taxon: `  ${formatDisplayName('Amanita', 'muscaria', 'Fly agaric')} `, notes: 'n3' })
  assert.deepEqual(db.observationWrites()[0].patch, { notes: 'n3' })
  assert.equal(db.saves()[0].p_identity, null)
  __setDetailPublishTestState()
})

test('save: a privacy change sends the whole privacy triple', async () => {
  // Unchecking Draft alone must not publish under a visibility the publish
  // notice did not evaluate: visibility and precision go with it.
  const db = await save(loadedObservation(), { is_draft: false })
  assert.deepEqual(db.observationWrites().map(w => w.patch), [
    { visibility: 'private', is_draft: false, location_precision: 'exact' },
  ])
  __setDetailPublishTestState()
})

test('save: a typed name clears an orphaned AI timestamp', async () => {
  const obs = loadedObservation({
    ai_selected_service: null, ai_selected_taxon_id: null,
    ai_selected_scientific_name: null, ai_selected_probability: null,
  })
  const db = await save(obs, { taxon: 'Mystery fungus' })
  const [write] = db.observationWrites()
  assert.equal(write.patch.ai_selected_at, null)
  assert.equal('ai_selected_at' in write.patch, true)
  __setDetailPublishTestState()
})

test('save: a stored CRLF note is not echoed', async () => {
  const db = await save(loadedObservation({ notes: 'line one\r\nline two' }), {
    notes: 'line one\nline two', habitat: 'pine',
  })
  assert.deepEqual(db.observationWrites().map(w => w.patch), [{ habitat: 'pine' }])
  __setDetailPublishTestState()
})

test('save: a typed name sends its Red List clear even when the loaded pair was empty', async () => {
  // Desktop may have identified the find and stored an assessment since the
  // page loaded; the typed name must not be left beside it.
  const obs = loadedObservation({ red_list_category: null, red_list_categories_json: null })
  const db = await save(obs, { taxon: 'Mystery fungus' })
  const [write] = db.observationWrites()
  assert.equal('red_list_category' in write.patch, true)
  assert.equal(write.patch.red_list_category, null)
  assert.equal('red_list_categories_json' in write.patch, true)
  __setDetailPublishTestState()
})

test('save: no privacy change reads no privacy state and shows no notice', async () => {
  const obs = loadedObservation({ visibility: 'public', is_draft: false })
  const db = await save(obs, { notes: 'n6' })
  assert.equal(noticeCalls.length, 0)
  assert.equal(db.selects.some(sel => /\bvisibility\b/.test(sel.columns)), false)
  __setDetailPublishTestState()
})

test('save: the publish notice judges the server privacy, not the stale page', async () => {
  // Loaded public and exact; the desktop has since made it private. Checking
  // Obscure writes the whole triple (public / not draft / fuzzed), which
  // publishes, so the notice must show.
  const obs = loadedObservation({ visibility: 'public', is_draft: false, location_precision: 'exact' })
  const serverRow = { visibility: 'private', is_draft: false, location_precision: 'exact' }
  const db = await save(obs, { obscured: true }, { serverRow }, { answer: false })
  assert.equal(noticeCalls.length, 1)
  assert.deepEqual(db.observationWrites(), [], 'Cancel writes nothing')
  __setDetailPublishTestState()
})

test('the save baseline maps only loaded form columns', () => {
  const baseline = detailSaveBaseline({ id: 1, notes: ' x ', uncertain: null, visibility: 'draft', red_list_category: 'VU' })
  assert.equal(baseline.notes, 'x')
  assert.equal(baseline.uncertain, false)
  assert.equal(baseline.visibility, 'private')
  assert.equal(baseline.red_list_category, 'VU', 'non-form columns pass through')
  assert.equal('is_draft' in baseline, false, 'unloaded columns stay absent')
  assert.equal('location_precision' in baseline, false)
})

// ── _persistDetailAiSelection ─────────────────────────────────────────────

async function persistAi(obs, selectionState, recorder = { stopAfterWrite: false }) {
  state.user = { id: OWNER }
  const restoreDom = installDetailForm(obs)
  const db = recordSupabase(recorder)
  __setDetailPublishTestState({ obs, isOwner: true })
  try {
    const result = await __persistDetailAiSelectionForTests(selectionState)
    return { db, result, after: __getDetailObservationForTests() }
  } finally { restoreDom(); db.restore(); __setDetailPublishTestState() }
}

// The identity an earlier pick of SAME_CANDIDATE stored (unresolved NorTaxa).
const STORED_CANDIDATE_IDENTITY = {
  selected_sporely_taxon_id: null,
  taxon_identity_state: 'external_unresolved',
  taxon_identity_source_system: 'nortaxa',
  taxon_identity_namespace: 'nortaxa_taxon_id',
  taxon_identity_external_id: '1',
  taxon_identity_raw_external_id: 'NBIC:1',
}

const SAME_CANDIDATE = {
  selectedService: 'artsorakel',
  selectedPrediction: {
    service: 'artsorakel',
    scientificName: 'Amanita muscaria',
    vernacularName: 'Fly agaric',
    taxonId: 'NBIC:1',
    probability: 0.81,
  },
}

test('AI selection: re-selecting the stored suggestion sends nothing', async () => {
  // Red List columns are in the baseline (as a viewer-style read would carry)
  // and the candidate has none: equal, so not sent.
  const obs = loadedObservation({ red_list_category: null, red_list_categories_json: null, ...STORED_CANDIDATE_IDENTITY })
  const { db, result } = await persistAi(obs, SAME_CANDIDATE)
  assert.equal(result, null)
  assert.deepEqual(db.observationWrites(), [])
})

test('AI selection: a new suggestion sends its AI group and the Red List its name implies', async () => {
  const obs = loadedObservation({ red_list_category: null, red_list_categories_json: null })
  const { db, after } = await persistAi(obs, {
    selectedService: 'artsorakel',
    selectedPrediction: {
      service: 'artsorakel', scientificName: 'Amanita pantherina', taxonId: 'NBIC:2', probability: 0.4,
    },
  })
  const [write] = db.observationWrites()
  // The name changed, so the candidate's (empty) assessment follows it even
  // though it equals the loaded one.
  assert.deepEqual(Object.keys(write.patch).sort(), [
    'ai_selected_at', 'ai_selected_probability', 'ai_selected_scientific_name',
    'ai_selected_service', 'ai_selected_taxon_id',
    'red_list_categories_json', 'red_list_category',
  ])
  assert.equal(write.patch.ai_selected_taxon_id, 'NBIC:2')
  assert.equal(after.ai_selected_taxon_id, 'NBIC:2', 'currentObs becomes the returned row')
  assert.equal(after.row_version, 4)
  // The name travels as the identity unit of the same save.
  assert.equal(db.saves().length, 1)
  assert.equal(write.identity.action, 'set_external_unresolved')
  assert.equal(write.identity.species, 'pantherina')
  assert.equal(write.identity.provider.external_id, '2')
})

test('AI selection: a changed Red List assessment is sent, an unchanged one is not', async () => {
  const obs = loadedObservation({ red_list_category: 'VU', red_list_categories_json: { NO: 'VU' }, ...STORED_CANDIDATE_IDENTITY })
  const withRedList = assessment => ({
    ...SAME_CANDIDATE,
    selectedPrediction: { ...SAME_CANDIDATE.selectedPrediction, redlistCategory: assessment, redListCategories: { NO: assessment } },
  })
  let { db } = await persistAi(obs, withRedList('VU'))
  assert.deepEqual(db.observationWrites(), [], 'same assessment: nothing sent')
  ;({ db } = await persistAi(obs, withRedList('EN')))
  const [write] = db.observationWrites()
  assert.equal(write.patch.red_list_category, 'EN')
  assert.deepEqual(write.patch.red_list_categories_json, { NO: 'EN' })
  assert.equal('ai_selected_taxon_id' in write.patch, false, 'unchanged AI group stays out')
})

test('owner read loads row_version and the Red List pair, with no column fallback', async () => {
  const calls = []
  const client = {
    from: table => ({
      select: columns => {
        calls.push({ table, columns })
        return { eq: () => ({ maybeSingle: async () => ({ data: { id: 5, user_id: OWNER, row_version: 2 }, error: null }) }) }
      },
    }),
  }
  const result = await loadDetailObservation(5, { client })
  assert.equal(result.outcome, 'observation')
  assert.equal(calls.length, 1)
  const fields = calls[0].columns.split(',').map(field => field.trim())
  for (const field of ['row_version', 'red_list_category', 'red_list_categories_json', 'taxon_identity_state']) {
    assert.ok(fields.includes(field), field)
  }
  // A missing column is an error now, not a narrower read (the save needs
  // row_version).
  const failing = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: '42703', message: 'column observations.row_version does not exist' } }) }) }) }),
  }
  const failed = await loadDetailObservation(5, { client: failing })
  assert.notEqual(failed.outcome, 'observation')
})

// ── D2 stage 1b: the answers of save_observation ─────────────────────────

const transportFailure = () => { throw new Error('Failed to fetch') }

test('save: a conflict adopts the server row, keeps the user edit and resends nothing', async () => {
  const obs = loadedObservation()
  const serverRow = { ...obs, row_version: 5, habitat: 'birch', notes: 'theirs' }
  const db = await save(obs, { notes: 'mine' }, {
    saveAnswers: [{ data: { status: 'conflict', row: serverRow }, error: null, status: 200 }],
  })
  assert.equal(db.saves().length, 1, 'never resent automatically')
  assert.equal(db.saves()[0].p_expected_row_version, 3, 'checked against the version the page held')
  assert.equal(lastForm['detail-habitat'].value, 'birch', 'an untouched control takes the server value')
  assert.equal(lastForm['detail-notes'].value, 'mine', 'the user edit stays in the form')
  assert.equal(lastForm.toast.textContent,
    t('detail.saveConflictFields', { fields: t('detail.conflictField.notes') }))
  assert.equal(__getDetailObservationForTests().row_version, 5, 'the next Save is checked against the newer row')
  assert.equal(lastForm['detail-save-btn'].disabled, false)
  __setDetailPublishTestState()
})

test('save: a save_budget 429 pauses every detail save until its time has passed', async () => {
  const limited = { data: null, error: { status: 'rate_limited', retry_after_seconds: 600, reason: 'save_budget' }, status: 429 }
  state.user = { id: OWNER }
  const obs = loadedObservation()
  const restoreDom = installDetailForm(obs, { notes: 'n7' })
  const db = recordSupabase({ saveAnswers: [limited] })
  __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog: async () => true } })
  try {
    await __saveDetailForTests()
    assert.equal(lastForm.toast.textContent, t('detail.saveRateLimited', { minutes: 10 }))
    await __saveDetailForTests()
    assert.equal(db.saves().length, 1, 'the second save is not sent during the pause')
    assert.equal(lastForm.toast.textContent, t('detail.saveRateLimited', { minutes: 10 }))
  } finally { restoreDom(); db.restore(); __setDetailPublishTestState() }
})

test('save: an unknown outcome is settled before the next save, and a landed save is shown', async () => {
  state.user = { id: OWNER }
  const obs = loadedObservation()
  const restoreDom = installDetailForm(obs, { notes: 'n8' })
  const settleRefused = { data: null, error: { code: '42501', hint: 'sporely_account_suspended', message: 'suspended' }, status: 403 }
  const landed = { data: { status: 'receipt', original: { status: 'updated', acknowledged_row_version: 4 }, row: { ...obs, notes: 'n8', row_version: 4 } }, error: null, status: 200 }
  const db = recordSupabase({ saveAnswers: [transportFailure, transportFailure, transportFailure, transportFailure, settleRefused, landed] })
  __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog: async () => true } })
  try {
    await __saveDetailForTests()
    assert.equal(lastForm.toast.textContent, t('detail.saveUnknown'))
    const mutationId = db.saves()[0].p_mutation_id
    assert.deepEqual(db.rpcs.map(r => r.name), [
      'save_observation', 'save_observation', 'save_observation', 'save_observation', 'settle_save_attempt',
    ])
    // The next Save settles that attempt first; it landed, so the page shows
    // the row and nothing new is sent.
    await __saveDetailForTests()
    assert.deepEqual(db.rpcs.slice(5).map(r => [r.name, r.args.p_mutation_id]), [['settle_save_attempt', mutationId]])
    assert.equal(__getDetailObservationForTests().row_version, 4)
    assert.equal(lastForm.toast.textContent, t('detail.saveConflictUpdated'))
  } finally { restoreDom(); db.restore(); __setDetailPublishTestState() }
})

test('save: a refused identity and a privacy-quota refusal say so and write nothing more', async () => {
  for (const [answer, message] of [
    [{ data: { status: 'refused', reason: 'not_in_release', row: null }, error: null, status: 200 }, t('detail.saveTaxonRefused')],
    [{ data: null, error: { code: '23514', hint: 'sporely_privacy_quota', message: 'quota' }, status: 400 }, t('detail.savePrivacyQuota')],
  ]) {
    const db = await save(loadedObservation(), { taxon: 'Mystery fungus' }, { saveAnswers: [answer] })
    assert.equal(db.saves().length, 1)
    assert.equal(lastForm.toast.textContent, message)
    __setDetailPublishTestState()
  }
})

test('location: a map pick is one set_point save and adopts the returned row', async () => {
  state.user = { id: OWNER }
  const obs = loadedObservation({ gps_latitude: 60, gps_longitude: 10 })
  const restoreDom = installDetailForm(obs)
  const db = recordSupabase({
    saveAnswers: [args => ({ data: { status: 'updated', row: { ...obs, row_version: 4, gps_latitude: args.p_location.latitude, gps_longitude: args.p_location.longitude, country_code: null } }, error: null, status: 200 })],
  })
  __setDetailPublishTestState({ obs, isOwner: true })
  try {
    await __persistDetailLocationForTests(41, { lat: 63.44, lon: 10.4 })
    assert.deepEqual(db.saves().map(a => [a.p_changes, a.p_identity, a.p_location]), [[{}, null, {
      op: 'set_point', latitude: 63.44, longitude: 10.4, altitude: null, accuracy: null, source: 'manual', status: 'acquired',
    }]])
    assert.equal(__getDetailObservationForTests().row_version, 4)
    assert.deepEqual(db.writes, [], 'no direct observation write')
  } finally { restoreDom(); db.restore(); __setDetailPublishTestState() }
})

// ── D2 stage 1b, after the Codex review ───────────────────────────────────

function withSave(obs, edits, recorder, fn, publishState = {}) {
  return (async () => {
    state.user = { id: OWNER }
    const restoreDom = installDetailForm(obs, edits)
    const db = recordSupabase(recorder)
    __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog: async () => true }, ...publishState })
    try { return await fn(db) } finally { restoreDom(); db.restore(); __setDetailPublishTestState() }
  })()
}

test('a save started on one find never writes to, or changes, the find opened meanwhile', async () => {
  const a = loadedObservation({ id: 41, row_version: 3 })
  const b = loadedObservation({ id: 42, row_version: 9, notes: 'b note' })
  await withSave(a, { notes: 'for a' }, {
    saveAnswers: [args => {
      __showDetailObservationForTests(b) // the user opened B while A's save was on the way
      return { data: { status: 'updated', row: { ...a, notes: 'for a', row_version: args.p_expected_row_version + 1 } }, error: null, status: 200 }
    }],
  }, async db => {
    await __saveDetailForTests()
    assert.deepEqual(db.saves().map(x => [x.p_observation_id, x.p_expected_row_version]), [[41, 3]])
    const shown = __getDetailObservationForTests()
    assert.deepEqual([shown.id, shown.row_version, shown.notes], [42, 9, 'b note'])
    assert.equal(lastForm['detail-save-btn'].disabled, false)
  })
})

test('an AI-path conflict keeps unsaved typing in the form', async () => {
  const obs = loadedObservation({ red_list_category: null, red_list_categories_json: null, ...STORED_CANDIDATE_IDENTITY })
  const server = { ...obs, row_version: 6, notes: 'theirs', habitat: 'birch' }
  await withSave(obs, { notes: 'typing, not saved' }, {
    saveAnswers: [{ data: { status: 'conflict', row: server }, error: null, status: 200 }],
  }, async () => {
    await __persistDetailAiSelectionForTests({
      ...SAME_CANDIDATE,
      selectedPrediction: { ...SAME_CANDIDATE.selectedPrediction, redlistCategory: 'EN', redListCategories: { NO: 'EN' } },
    })
    assert.equal(lastForm['detail-notes'].value, 'typing, not saved', 'unsaved typing is kept')
    assert.equal(lastForm['detail-habitat'].value, 'birch', 'an untouched control adopts the row')
    assert.equal(lastForm.toast.textContent, t('detail.saveConflictFields', { fields: t('detail.conflictField.notes') }))
  })
})

test('an unusable AI candidate records only the AI history, never its assessment', async () => {
  const obs = loadedObservation({ red_list_category: 'LC', red_list_categories_json: { NO: 'LC' } })
  const { db } = await persistAi(obs, {
    selectedService: 'artsorakel',
    selectedPrediction: { service: 'artsorakel', scientificName: '', taxonId: 'NBIC:9', probability: 0.2, redlistCategory: 'CR', redListCategories: { NO: 'CR' } },
  })
  const [write] = db.observationWrites()
  assert.equal(write.identity, null)
  assert.equal('red_list_category' in write.patch, false)
  assert.equal('red_list_categories_json' in write.patch, false)
  assert.equal(write.patch.ai_selected_taxon_id, 'NBIC:9')
})

test('a name picked from the search carries no stale AI suggestion or its assessment', async () => {
  const obs = loadedObservation()
  const native = { genus: 'Boletus', specificEpithet: 'edulis', vernacularName: 'Porcini', displayName: 'Boletus edulis', sporelyTaxonId: 77 }
  const stale = { service: 'artsorakel', scientificName: 'Amanita muscaria', taxonId: 'NBIC:1', probability: 0.9, redlistCategory: 'VU', redListCategories: { NO: 'VU' } }
  await withSave(obs, { taxon: 'Boletus edulis' }, {}, async db => {
    await __saveDetailForTests()
    const [args] = db.saves()
    assert.equal(args.p_identity.species, 'edulis')
    assert.equal(args.p_changes.ai_selected_taxon_id, null)
    assert.equal(args.p_changes.ai_selected_at, null)
    assert.equal(args.p_changes.red_list_category, null)
    assert.equal(args.p_changes.red_list_categories_json, null)
  }, { taxon: native, aiPrediction: stale })
})

test('an unknown outcome is settled even by a Save with nothing new to send', async () => {
  const obs = loadedObservation()
  const settleRefused = { data: null, error: { code: '42501', hint: 'sporely_account_suspended', message: 'suspended' }, status: 403 }
  const ended = { data: { status: 'abandoned', row: obs }, error: null, status: 200 }
  await withSave(obs, { notes: 'n9' }, {
    saveAnswers: [transportFailure, transportFailure, transportFailure, transportFailure, settleRefused, ended],
  }, async db => {
    await __saveDetailForTests()
    assert.equal(lastForm.toast.textContent, t('detail.saveUnknown'))
    // The user puts the note back and saves: nothing to send, but the open
    // attempt is settled before the page reports success.
    lastForm['detail-notes'].value = obs.notes
    await __saveDetailForTests()
    assert.equal(db.rpcs.filter(r => r.name === 'settle_save_attempt').length, 2, 'the second Save settled the open attempt')
    assert.equal(db.saves().length, 4, 'no new save was sent')
    assert.equal(lastForm.toast.textContent, t('detail.saved'))
  })
})

test('a settle answered with a 429 pauses the next save of that owner', async () => {
  const obs = loadedObservation()
  const settleLimited = { data: null, error: { status: 'rate_limited', retry_after_seconds: 120, reason: 'save_budget' }, status: 429 }
  await withSave(obs, { notes: 'n10' }, {
    saveAnswers: [transportFailure, transportFailure, transportFailure, transportFailure, settleLimited],
  }, async db => {
    await __saveDetailForTests()
    const calls = db.rpcs.length
    await __saveDetailForTests()
    assert.equal(db.rpcs.length, calls, 'nothing sent during the pause, not even a settle')
    assert.equal(lastForm.toast.textContent, t('detail.saveRateLimited', { minutes: 2 }))
  })
})

test('a taxon_rate pause belongs to its observation only', async () => {
  const a = loadedObservation({ id: 41 })
  const b = loadedObservation({ id: 42 })
  const taxonLimited = { data: null, error: { status: 'rate_limited', retry_after_seconds: 60, reason: 'taxon_rate' }, status: 429 }
  await withSave(a, { notes: 'n11' }, { saveAnswers: [taxonLimited] }, async db => {
    await __saveDetailForTests()
    __showDetailObservationForTests(b)
    lastForm['detail-notes'].value = 'for b'
    await __saveDetailForTests()
    assert.deepEqual(db.saves().map(x => x.p_observation_id), [41, 42], 'another find is not paused')
  })
})

test('a taxon change elsewhere with the same label still conflicts with a typed name', async () => {
  const obs = loadedObservation({ selected_sporely_taxon_id: 5, taxon_identity_state: 'sporely_v2' })
  const server = { ...obs, row_version: 7, selected_sporely_taxon_id: 6 }
  await withSave(obs, { taxon: 'Mystery fungus' }, {
    saveAnswers: [{ data: { status: 'conflict', row: server }, error: null, status: 200 }],
  }, async () => {
    await __saveDetailForTests()
    assert.equal(lastForm['detail-taxon-input'].value, 'Mystery fungus', 'the typed name stays')
    assert.equal(lastForm.toast.textContent, t('detail.saveConflictFields', { fields: t('detail.conflictField.taxon') }))
  })
})

test('a map-pick conflict shows the newer row and asks to place the point again', async () => {
  const obs = loadedObservation({ gps_latitude: 60, gps_longitude: 10 })
  const server = { ...obs, row_version: 8, gps_latitude: 61, gps_longitude: 11 }
  await withSave(obs, {}, { saveAnswers: [{ data: { status: 'conflict', row: server }, error: null, status: 200 }] }, async () => {
    await __persistDetailLocationForTests(41, { lat: 63.44, lon: 10.4 })
    const shown = __getDetailObservationForTests()
    assert.deepEqual([shown.gps_latitude, shown.row_version], [61, 8])
    assert.equal(lastForm.toast.textContent, t('detail.locationConflict'))
  })
})

test('a refused enrichment saves the rest but says the name was not changed', async () => {
  const obs = loadedObservation()
  await withSave(obs, { taxon: 'Mystery fungus', notes: 'n12' }, {
    saveAnswers: [args => ({ data: { status: 'updated', identity_outcome: 'enrichment_refused', row: { ...obs, notes: 'n12', row_version: args.p_expected_row_version + 1 } }, error: null, status: 200 })],
  }, async () => {
    await __saveDetailForTests()
    assert.equal(lastForm.toast.textContent, t('detail.saveNameNotChanged'))
    assert.equal(__getDetailObservationForTests().notes, 'n12')
  })
})

test('save: the attempt id is stored before dispatch, so a reload still settles it before the next save', async () => {
  // A Map-backed localStorage for this test; the page's memory is reset
  // between the two Saves, as a reload resets it.
  const store = new Map()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
  })
  state.user = { id: OWNER }
  const obs = loadedObservation()
  const restoreDom = installDetailForm(obs, { notes: 'n9' })
  let seenBeforeDispatch = null
  const recorder = recordSupabase({ saveAnswers: [
    () => { seenBeforeDispatch = [...store.values()]; return { data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 } },
    transportFailure, transportFailure, transportFailure, transportFailure,
    { data: { status: 'abandoned', row: obs }, error: null, status: 200 },
  ] })
  __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog: async () => true } })
  try {
    await __saveDetailForTests()
    const mutationId = recorder.saves()[0].p_mutation_id
    assert.deepEqual(seenBeforeDispatch, [mutationId], 'persisted before the request left')
    // "Reload": the page's in-memory state is gone; storage is not.
    __setDetailPublishTestState({ obs, isOwner: true, publishNoticeOptions: { showDialog: async () => true } })
    await __saveDetailForTests()
    const settles = recorder.rpcs.filter(r => r.name === 'settle_save_attempt').map(r => r.args.p_mutation_id)
    assert.ok(settles.includes(mutationId), 'the stored attempt is settled before anything new is sent')
  } finally {
    restoreDom(); recorder.restore(); __setDetailPublishTestState()
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  }
})
