// Sync-integrity B1: the detail page's observation saves send only the scalar
// columns the user changed. Drives the real `_save` and
// `_persistDetailAiSelection` with a minimal fake DOM and a recording client.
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

// Records every observations UPDATE and every RPC. `updateErrors` are returned
// in order, one per UPDATE, to drive the column-missing retries.
function recordSupabase({ updateErrors = [], stopAfterWrite = true, serverRow = null } = {}) {
  const writes = []
  const rpcs = []
  const selects = []
  const original = supabase.from
  const originalRpc = supabase.rpc
  const errors = [...updateErrors]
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
        const error = errors.length ? errors.shift() : (stopAfterWrite ? { message: 'stop here' } : null)
        return { eq: () => ({ eq: () => Promise.resolve({ error }) }) }
      },
    }
    return chain
  }
  supabase.rpc = async (name, args) => {
    rpcs.push({ name, args })
    return { data: null, error: null }
  }
  return {
    writes,
    rpcs,
    selects,
    observationWrites: () => writes.filter(w => w.table === 'observations'),
    restore: () => { supabase.from = original; supabase.rpc = originalRpc },
  }
}

const OWNER = 'owner-1'

function loadedObservation(overrides = {}) {
  return {
    id: 41,
    user_id: OWNER,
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

test('save: no changed scalar field means no PATCH at all', async () => {
  const db = await save(loadedObservation())
  assert.deepEqual(db.observationWrites(), [])
  assert.deepEqual(db.rpcs.filter(r => r.name === 'set_observation_identification_v2'), [])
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

test('save: a typed free-text name goes through the identification RPC, not the PATCH', async () => {
  const db = await save(loadedObservation(), { taxon: 'Mystery fungus' })
  const identification = db.rpcs.filter(r => r.name === 'set_observation_identification_v2')
  assert.equal(identification.length, 1)
  assert.equal(identification[0].args.p_species, 'Mystery fungus')
  // The clear of the AI suggestion that comes with a typed name is a real
  // change and is sent as one group; the name columns are not.
  const [write] = db.observationWrites()
  for (const column of ['genus', 'species', 'common_name']) assert.equal(column in write.patch, false, column)
  assert.equal(write.patch.ai_selected_taxon_id, null)
  assert.equal(write.patch.ai_selected_service, null)
  __setDetailPublishTestState()
})

test('save: an unchanged typed name sends no name and no AI clear', async () => {
  const db = await save(loadedObservation(), { taxon: `  ${formatDisplayName('Amanita', 'muscaria', 'Fly agaric')} `, notes: 'n3' })
  assert.deepEqual(db.rpcs.filter(r => r.name === 'set_observation_identification_v2'), [])
  assert.deepEqual(db.observationWrites()[0].patch, { notes: 'n3' })
  __setDetailPublishTestState()
})

test('save: column-missing retries still work with the smaller patch', async () => {
  const obs = loadedObservation()
  delete obs.is_draft
  delete obs.location_precision
  const missing = { code: '42703', message: 'column observations.is_draft does not exist' }
  const db = await save(obs, { notes: 'n4' }, { updateErrors: [missing, null] })
  // The retry drops the column the error names and sends the rest again.
  assert.deepEqual(db.observationWrites().map(w => w.patch), [
    { notes: 'n4', visibility: 'private', is_draft: true, location_precision: 'exact' },
    { notes: 'n4', visibility: 'private', location_precision: 'exact' },
  ])
  assert.equal(lastForm.toast.textContent, t('detail.saved'))
  __setDetailPublishTestState()
})

test('save: two missing columns of one group are both dropped and the save succeeds', async () => {
  const obs = loadedObservation()
  delete obs.is_draft
  delete obs.location_precision
  const missingDraft = { code: '42703', message: 'column observations.is_draft does not exist' }
  const missingPrecision = { code: '42703', message: 'column observations.location_precision does not exist' }
  const db = await save(obs, { notes: 'n5' }, { updateErrors: [missingDraft, missingPrecision, null] })
  assert.deepEqual(db.observationWrites().map(w => w.patch), [
    { notes: 'n5', visibility: 'private', is_draft: true, location_precision: 'exact' },
    { notes: 'n5', visibility: 'private', location_precision: 'exact' },
    { notes: 'n5', visibility: 'private' },
  ])
  assert.equal(lastForm.toast.textContent, t('detail.saved'))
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

test('save: retries drop missing columns in whatever order the errors name them', async () => {
  const obs = loadedObservation({ red_list_category: 'VU', red_list_categories_json: { NO: 'VU' } })
  const missingStamp = { code: '42703', message: 'column observations.ai_selected_at does not exist' }
  const missingRedList = { code: '42703', message: 'column observations.red_list_category does not exist' }
  const db = await save(obs, { taxon: 'Mystery fungus' }, { updateErrors: [missingStamp, missingRedList, null] })
  const writes = db.observationWrites().map(w => w.patch)
  assert.equal(writes.length, 3)
  assert.equal('ai_selected_at' in writes[1], false)
  assert.equal('red_list_category' in writes[2], false)
  assert.equal(lastForm.toast.textContent, t('detail.saved'))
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

test('AI selection: re-selecting the stored suggestion sends no PATCH', async () => {
  // Red List columns are in the baseline (as a viewer-style read would carry)
  // and the candidate has none: equal, so not sent.
  const obs = loadedObservation({ red_list_category: null, red_list_categories_json: null })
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
  assert.equal(after.ai_selected_taxon_id, 'NBIC:2', 'currentObs becomes the last saved version')
  // The name goes through the identification RPC.
  assert.equal(db.rpcs.filter(r => r.name === 'set_observation_identification_v2').length, 1)
})

test('AI selection: a changed Red List assessment is sent, an unchanged one is not', async () => {
  const obs = loadedObservation({ red_list_category: 'VU', red_list_categories_json: { NO: 'VU' } })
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

test('AI selection: a patch emptied by retries sends nothing more', async () => {
  const obs = loadedObservation({ red_list_category: 'VU', red_list_categories_json: { NO: 'VU' } })
  const { db, result } = await persistAi(obs, {
    ...SAME_CANDIDATE,
    selectedPrediction: { ...SAME_CANDIDATE.selectedPrediction, redlistCategory: 'EN', redListCategories: { NO: 'EN' } },
  }, {
    updateErrors: [
      { code: '42703', message: 'column observations.red_list_category does not exist' },
      { code: '42703', message: 'column observations.red_list_categories_json does not exist' },
    ],
  })
  assert.equal(result, null)
  assert.deepEqual(db.observationWrites().map(w => Object.keys(w.patch).sort()), [
    ['red_list_categories_json', 'red_list_category'],
    ['red_list_categories_json'],
  ])
})

test('AI selection: column-missing retries still work with the smaller patch', async () => {
  const obs = loadedObservation({ red_list_category: 'VU', red_list_categories_json: { NO: 'VU' } })
  const missing = { code: '42703', message: 'column observations.red_list_category does not exist' }
  const { db } = await persistAi(obs, {
    selectedService: 'artsorakel',
    selectedPrediction: {
      service: 'artsorakel', scientificName: 'Amanita pantherina', taxonId: 'NBIC:2', probability: 0.4,
      redlistCategory: 'EN', redListCategories: { NO: 'EN' },
    },
  }, { updateErrors: [missing, null] })
  const writes = db.observationWrites().map(w => w.patch)
  assert.equal(writes.length, 2)
  assert.equal(writes[0].red_list_category, 'EN')
  // The retry drops the column the error names; the rest of the smaller
  // patch is sent again.
  assert.equal('red_list_category' in writes[1], false)
  assert.equal(writes[1].ai_selected_taxon_id, 'NBIC:2')
})

// ── owner read ────────────────────────────────────────────────────────────

test('owner read loads the Red List pair, and drops only it when absent', async () => {
  const calls = []
  const responses = [
    { data: null, error: { code: '42703', message: 'column observations.red_list_category does not exist' } },
    { data: { id: 5, user_id: OWNER }, error: null },
  ]
  const client = {
    from: table => ({
      select: columns => {
        calls.push({ table, columns })
        return { eq: () => ({ maybeSingle: async () => responses.shift() }) }
      },
    }),
  }
  const result = await loadDetailObservation(5, { client })
  assert.equal(result.outcome, 'observation')
  const fields = call => call.columns.split(',').map(field => field.trim())
  assert.ok(fields(calls[0]).includes('red_list_category'))
  assert.ok(fields(calls[0]).includes('red_list_categories_json'))
  assert.equal(fields(calls[1]).includes('red_list_category'), false)
  assert.equal(fields(calls[1]).includes('red_list_categories_json'), false)
  for (const field of ['ai_selected_service', 'is_draft', 'location_precision', 'taxon_identity_state']) {
    assert.ok(fields(calls[1]).includes(field), `retry keeps ${field}`)
  }
})
