// Deleting a photo on the detail page. A microscope photo with measurements
// loses only its picture; every other photo is soft-deleted. The page tests
// click the real delete button in a minimal fake DOM, against a small
// in-memory database that answers like release_observation_image_bytes.
import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTH_STATE, setAuthState } from '../auth-state.js'
setAuthState({ state: AUTH_STATE.AUTHENTICATED_COMPLETE, userId: 'owner-1' })

import { supabase } from '../supabase.js'
import { getLocale, setLocale, t } from '../i18n.js'
import {
  __appendDetailImageForTests,
  __getDetailImageRowsForTests,
  __setDetailPublishTestState,
  addedPhotoPlacement,
  planDetailImageDeletion,
  releaseDetailImagePicture,
} from './find_detail.js'

setLocale('en')
globalThis.__SPORLEY_TEST_ENV__ = { VITE_MEDIA_UPLOAD_BASE_URL: 'https://upload.example' }

const OBS = 42
let nextId = 700

// A database with one observation. `errors[table]` fails reads of a table;
// `rpcScript` holds one entry per RPC call: 'lost' applies the call but loses
// the reply, 'down' does not reach the server, an object is the answer.
function database({ images, measurements = [], sporeVisibility = 'public', errors = {}, rpcScript = [] }) {
  const db = {
    images, measurements, errors, rpcScript, log: [], rpcs: [], stored: new Map(),
    cover: 'unset',
    observation: { id: OBS, spore_data_visibility: sporeVisibility },
  }
  const tables = {
    observation_images: () => db.images,
    spore_measurements: () => db.measurements,
    observations: () => [db.observation],
  }
  db.from = table => {
    const filters = []
    let patch = null
    let single = false
    const run = () => {
      db.log.push({ table, patch })
      if (errors[table]) return { data: null, error: new Error(`${table} down`) }
      const rows = (tables[table]?.() || []).filter(row => filters.every(f => f(row)))
      if (patch) {
        if (table === 'observations') db.cover = patch.image_key
        rows.forEach(row => Object.assign(row, patch))
        return { data: null, error: null }
      }
      return { data: single ? rows[0] || null : rows.map(row => ({ ...row })), error: null }
    }
    const chain = {
      select: () => chain,
      update: value => { patch = value; return chain },
      eq: (key, value) => { filters.push(row => String(row[key]) === String(value)); return chain },
      in: () => chain,
      is: (key, value) => { filters.push(row => (row[key] ?? null) === value); return chain },
      not: (key, _op, value) => { filters.push(row => (row[key] ?? null) !== value); return chain },
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => { single = true; return chain },
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    }
    return chain
  }
  db.rpc = async (name, args) => {
    if (name !== 'release_observation_image_bytes') return { data: [], error: null }
    db.rpcs.push(args)
    const step = db.rpcScript.shift()
    if (step === 'down') return { data: null, error: new Error('fetch failed') }
    if (step && step !== 'lost') return { data: step, error: null }
    const answer = release(db, args)
    return step === 'lost' ? { data: null, error: new Error('fetch failed') } : { data: answer, error: null }
  }
  return db
}

function release(db, args) {
  const stored = db.stored.get(args.p_release_id)
  if (stored) return { ...stored, replayed: true }
  const row = db.images.find(image => image.id === args.p_image_id)
  if (!row.storage_path || row.storage_path !== args.p_expected_storage_path
      || (row.original_storage_path ?? null) !== (args.p_expected_original ?? null)) return { status: 'row_changed' }
  // A key the client could not have worked out itself.
  const answer = { status: 'released', delete_keys: [row.storage_path, `${row.storage_path}.server-only`], replayed: false }
  Object.assign(row, { storage_path: null, original_storage_path: null, metadata_purpose: args.p_metadata_purpose })
  db.stored.set(args.p_release_id, answer)
  return answer
}

function photo(overrides = {}) {
  const id = nextId++
  return {
    id, observation_id: OBS, user_id: 'owner-1', image_type: 'microscope', sort_order: 0,
    storage_path: `owner-1/42/${id}.webp`, original_storage_path: `owner-1/42/original_${id}.tif`, deleted_at: null,
    ...overrides,
  }
}

const measurement = (image, overrides = {}) => ({
  image_id: image.id, user_id: 'owner-1', measurement_type: 'manual', length_um: 9.1, width_um: 6.2, ...overrides,
})

const plan = (client, image) => planDetailImageDeletion({ client, observationId: OBS, imageId: image.id })
const noWait = async () => {}

function releaseWith(client, image, decided, deleteMedia = async () => {}) {
  return releaseDetailImagePicture({ client, observationId: OBS, imageId: image.id, plan: decided, deleteMedia, wait: noWait })
}

// ── The decision ──────────────────────────────────────────────────────────

test('only a microscope photo with a measurement of its owner keeps its row', async () => {
  const measured = photo()
  const unmeasured = photo()
  const field = photo({ image_type: 'field' })
  const foreign = photo()
  const client = database({
    images: [measured, unmeasured, field, foreign],
    measurements: [measurement(measured), measurement(field), measurement(foreign, { user_id: 'other' })],
  })
  assert.deepEqual(await plan(client, measured), {
    keepMeasurements: true,
    storagePath: measured.storage_path,
    originalPath: measured.original_storage_path,
    purpose: 'public_microscopy',
  })
  for (const image of [unmeasured, field, foreign]) {
    assert.deepEqual(await plan(client, image), { keepMeasurements: false })
  }
})

test('the purpose is public only for a complete public spore measurement on public spore data', async () => {
  const purposeOf = async (overrides, sporeVisibility = 'public') => {
    const image = photo()
    const client = database({ images: [image], measurements: [].concat(overrides).map(o => measurement(image, o)), sporeVisibility })
    return (await plan(client, image)).purpose
  }
  for (const type of [null, '', ' ', 'manual', 'Spore', ' spores ']) {
    assert.equal(await purposeOf({ measurement_type: type }), 'public_microscopy', String(type))
  }
  assert.equal(await purposeOf({}, null), 'public_microscopy')
  assert.equal(await purposeOf([{ measurement_type: 'cheilocystidia' }, { measurement_type: 'spore' }]), 'public_microscopy')
  assert.equal(await purposeOf({ measurement_type: 'cheilocystidia' }), 'owner_sync')
  assert.equal(await purposeOf({ width_um: null }), 'owner_sync')
  assert.equal(await purposeOf({}, 'private'), 'owner_sync')
  assert.equal(await purposeOf({}, 'friends'), 'owner_sync')
})

test('a failed read of any of the three tables stops the deletion', async () => {
  for (const table of ['observation_images', 'spore_measurements', 'observations']) {
    const image = photo()
    const client = database({ images: [image], measurements: [measurement(image)], errors: { [table]: true } })
    await assert.rejects(plan(client, image), { kind: 'read', message: t('detail.deleteImageCheckFailed') }, table)
  }
  await assert.rejects(plan(database({ images: [] }), photo()), { kind: 'gone' })
})

// ── The release ───────────────────────────────────────────────────────────

test('a release deletes exactly the returned keys and picks a cover that has a picture', async () => {
  const image = photo()
  const image2 = photo({ sort_order: 1, storage_path: null })
  const image3 = photo({ sort_order: 2 })
  const client = database({ images: [image, image2, image3], measurements: [measurement(image)] })
  const decided = await plan(client, image)
  const deleted = []
  await releaseWith(client, image, decided, async (rows, options) => { deleted.push([rows, options]) })
  assert.deepEqual(deleted, [[[], { standalonePaths: [decided.storagePath, `${decided.storagePath}.server-only`] }]])
  assert.equal(client.rpcs[0].p_expected_storage_path, decided.storagePath)
  assert.equal(client.rpcs[0].p_expected_original, decided.originalPath)
  assert.equal(client.rpcs[0].p_metadata_purpose, 'public_microscopy')
  assert.equal(image.deleted_at, null)
  assert.equal(client.cover, image3.storage_path)
})

test('a lost reply is repeated with the same id and the same expected keys', async () => {
  const image = photo()
  const client = database({ images: [image], measurements: [measurement(image)], rpcScript: ['lost'] })
  const deleted = []
  await releaseWith(client, image, await plan(client, image), async (_rows, o) => deleted.push(...o.standalonePaths))
  assert.equal(client.rpcs.length, 2)
  assert.deepEqual(client.rpcs[1], client.rpcs[0])
  assert.equal(deleted.length, 2)
})

test('after unanswered attempts a new click finishes with the same id and the first keys', async () => {
  const image = photo()
  const client = database({ images: [image], measurements: [measurement(image)], rpcScript: ['lost', 'down', 'down'] })
  let deletions = 0
  const deleteMedia = async () => { deletions += 1 }
  await assert.rejects(releaseWith(client, image, await plan(client, image), deleteMedia), {
    kind: 'unconfirmed', message: t('detail.deleteImageUnconfirmed'),
  })
  assert.equal(deletions, 0)
  const second = await plan(client, image)
  assert.equal(second.storagePath, null)
  await releaseWith(client, image, second, deleteMedia)
  assert.equal(client.rpcs.length, 4)
  assert.deepEqual(client.rpcs[3], client.rpcs[0])
  assert.equal(deletions, 1)
})

test('a file that cannot be deleted is retried, reported, and finished by a second click', async () => {
  const image = photo()
  const client = database({ images: [image], measurements: [measurement(image)] })
  const seen = []
  let broken = true
  const deleteMedia = async (_rows, o) => { seen.push(o.standalonePaths); if (broken) throw new Error('503') }
  await assert.rejects(releaseWith(client, image, await plan(client, image), deleteMedia), {
    kind: 'unfinished', message: t('detail.deleteImageUnfinished'),
  })
  assert.equal(seen.length, 3)
  assert.equal(client.cover, null, 'the cover is settled even though the file is not deleted')
  broken = false
  await releaseWith(client, image, await plan(client, image), deleteMedia)
  assert.equal(client.rpcs[1].p_release_id, client.rpcs[0].p_release_id)
  assert.deepEqual(seen[3], seen[0])
})

test('a picture uploaded after an unfinished deletion gets a release of its own', async () => {
  const image = photo()
  const client = database({ images: [image], measurements: [measurement(image)] })
  await assert.rejects(releaseWith(client, image, await plan(client, image), async () => { throw new Error('offline') }))
  image.storage_path = 'owner-1/42/uploaded-again.webp'
  const deleted = []
  await releaseWith(client, image, await plan(client, image), async (_rows, options) => { deleted.push(...options.standalonePaths) })
  assert.equal(image.storage_path, null)
  assert.ok(deleted.includes('owner-1/42/uploaded-again.webp'))
  assert.notEqual(client.rpcs.at(-1).p_release_id, client.rpcs[0].p_release_id)
})

test('an original added after an unanswered attempt gets a release of its own', async () => {
  const image = photo({ original_storage_path: null })
  const client = database({ images: [image], measurements: [measurement(image)], rpcScript: ['down', 'down', 'down'] })
  await assert.rejects(releaseWith(client, image, await plan(client, image)), { kind: 'unconfirmed' })
  image.original_storage_path = 'owner-1/42/originals/7/added.jpg'
  await releaseWith(client, image, await plan(client, image))
  assert.equal(client.rpcs.at(-1).p_expected_original, 'owner-1/42/originals/7/added.jpg')
  assert.notEqual(client.rpcs.at(-1).p_release_id, client.rpcs[0].p_release_id)
  assert.equal(image.original_storage_path, null)
})

test('every refusal has its message, deletes no file, and the next try uses a new id', async () => {
  const cases = [
    ['row_changed', 'changed', t('detail.deleteImageChanged')],
    ['not_found', 'gone', t('detail.deleteImageGone')],
    ['deleted', 'gone', t('detail.deleteImageGone')],
    ...['key_invalid', 'key_foreign', 'not_microscope', 'purpose_invalid', 'media_key_shared', 'operation_conflict']
      .map(status => [status, 'refused', t('detail.deleteImageRefused', { reason: status })]),
  ]
  for (const [status, kind, message] of cases) {
    const image = photo()
    const client = database({ images: [image], measurements: [measurement(image)], rpcScript: [{ status }] })
    const never = async () => assert.fail('no file may be deleted')
    await assert.rejects(releaseWith(client, image, await plan(client, image), never), { kind, message }, status)
    assert.equal(client.rpcs.length, 1)
    assert.equal(client.cover, 'unset')
    await releaseWith(client, image, await plan(client, image))
    assert.notEqual(client.rpcs[1].p_release_id, client.rpcs[0].p_release_id, status)
  }
})

test('added photos follow the highest sort order and set a cover when no row has a picture', () => {
  assert.deepEqual(addedPhotoPlacement(null), { nextSortOrder: 0, needsCover: true })
  assert.deepEqual(addedPhotoPlacement([{ sort_order: 4, storage_path: null }]), { nextSortOrder: 5, needsCover: true })
  assert.deepEqual(addedPhotoPlacement([{ sort_order: 4, storage_path: null }, { sort_order: 1, storage_path: 'a' }]),
    { nextSortOrder: 5, needsCover: false })
})

test('every language has the delete texts, and the question names what is kept', () => {
  const locale = getLocale()
  const kept = { en: /measurements.*mosaic.*kept/, nb_NO: /Målingene.*mosaikken beholdes/, sv_SE: /Mätningarna.*mosaiken behålls/, de_DE: /Messungen.*Mosaik bleiben erhalten/ }
  const seen = new Set()
  const previous = globalThis.document
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: element() }
  try {
    for (const [code, pattern] of Object.entries(kept)) {
      setLocale(code)
      assert.match(t('detail.confirmDeletePicture'), pattern, code)
      for (const key of ['CheckFailed', 'Unconfirmed', 'Unfinished', 'Changed', 'Gone', 'Refused']) {
        const text = t(`detail.deleteImage${key}`, { reason: 'x' })
        assert.ok(!text.includes('detail.') && !seen.has(text), `${code} ${key}`)
        seen.add(text)
      }
    }
  } finally { setLocale(locale); globalThis.document = previous }
})

// ── The page ──────────────────────────────────────────────────────────────

function element(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(), children: [], parentNode: null, dataset: {}, style: {}, listeners: {},
    className: '', textContent: '', disabled: false, content: { firstElementChild: null },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn) },
    removeEventListener() {},
    appendChild(child) { child.remove?.(); el.children.push(child); child.parentNode = el; return child },
    insertBefore(child, next) {
      child.remove()
      el.children.splice(el.children.indexOf(next), 0, child)
      child.parentNode = el
      return child
    },
    remove() {
      if (el.parentNode) el.parentNode.children.splice(el.parentNode.children.indexOf(el), 1)
      el.parentNode = null
    },
    get nextSibling() {
      const siblings = el.parentNode?.children || []
      return siblings[siblings.indexOf(el) + 1] || null
    },
    querySelector: selector => find(el, selector)[0] || null,
    querySelectorAll: selector => find(el, selector),
    closest: () => null,
  }
  return el
}

function find(root, selector) {
  const name = selector.replace(/^\./, '')
  return root.children.flatMap(child => [
    ...(String(child.className).split(' ').includes(name) ? [child] : []), ...find(child, selector),
  ])
}

// Shows the photos on the page, clicks delete on the first one, and returns
// what the user sees. `clicks` is the number of clicks.
async function clickDelete(db, shown, { answer = true, clicks = 1, fetchStatus = () => 204, afterClick = () => {} } = {}) {
  const saved = {
    document: globalThis.document, confirm: globalThis.confirm, fetch: globalThis.fetch,
    from: supabase.from, rpc: supabase.rpc, getSession: supabase.auth.getSession, error: console.error, setTimeout: globalThis.setTimeout,
  }
  const gallery = element()
  const toast = element()
  const others = {}
  const questions = []
  const toasts = []
  const fetched = []
  globalThis.document = {
    getElementById: id => ({ 'detail-gallery': gallery, toast })[id] || (others[id] ||= element()),
    querySelector: () => null, querySelectorAll: () => [], createElement: element,
  }
  globalThis.confirm = question => { questions.push(question); return answer }
  globalThis.fetch = async (url, init) => { fetched.push(`${init?.method} ${url}`); return new Response(null, { status: fetchStatus(fetched.length) }) }
  // Retry pauses and the toast timer do not slow the tests down.
  globalThis.setTimeout = (fn, _ms, ...args) => saved.setTimeout(fn, 0, ...args)
  console.error = () => {}
  const rpcNames = []
  supabase.from = db.from
  supabase.rpc = (name, args) => { rpcNames.push(name); return db.rpc(name, args) }
  supabase.auth.getSession = async () => ({ data: { session: { access_token: 'x', user: { id: 'owner-1' } } }, error: null })
  __setDetailPublishTestState({ obs: { id: OBS, user_id: 'owner-1' }, isOwner: true })
  __getDetailImageRowsForTests().splice(0)
  try {
    const tiles = shown.map(row => __appendDetailImageForTests({ ...row }))
    db.log.length = 0
    for (let i = 0; i < clicks; i += 1) {
      const button = find(tiles[0], 'detail-overlay-delete')[0]
      await button.listeners.click[0]({ stopPropagation() {} })
      toasts.push(toast.textContent)
      toast.textContent = ''
      afterClick({ gallery, button, i })
    }
    await new Promise(resolve => saved.setTimeout(resolve, 5))
    return {
      questions, toasts, fetched, rpcNames,
      rows: __getDetailImageRowsForTests().map(row => row.id),
      tiles: gallery.children.length,
      reads: db.log.map(entry => entry.table),
    }
  } finally {
    supabase.from = saved.from
    supabase.rpc = saved.rpc
    supabase.auth.getSession = saved.getSession
    console.error = saved.error
    globalThis.document = saved.document
    globalThis.confirm = saved.confirm
    globalThis.fetch = saved.fetch
    globalThis.setTimeout = saved.setTimeout
    __setDetailPublishTestState()
  }
}

test('page: a measured photo leaves the gallery, its row stays, statistics and mosaic refresh', async () => {
  const image = photo()
  const other = photo({ sort_order: 1 })
  const db = database({ images: [image, other], measurements: [measurement(image)] })
  const path = image.storage_path
  // 404: the file is already gone, which is success.
  const page = await clickDelete(db, [image, other], { fetchStatus: () => 404 })
  assert.deepEqual(page.fetched, [
    `DELETE https://upload.example/upload/${path}`, `DELETE https://upload.example/upload/${path}.server-only`,
  ])
  assert.deepEqual(page.questions, [t('detail.confirmDeletePicture')])
  assert.deepEqual(page.toasts, [''])
  assert.deepEqual(page.rows, [other.id])
  assert.equal(page.tiles, 1)
  assert.equal(image.deleted_at, null)
  assert.equal(image.storage_path, null)
  assert.equal(db.measurements.length, 1)
  assert.equal(db.cover, other.storage_path)
  assert.ok(page.reads.includes('observation_spore_summaries'))
  assert.ok(page.rpcNames.includes('get_observation_microscopy_presentations'))
})

test('page: an unmeasured microscope photo and a field photo keep the question and the soft delete', async () => {
  for (const image of [photo(), photo({ image_type: 'field' })]) {
    const db = database({ images: [image] })
    const page = await clickDelete(db, [image])
    assert.deepEqual(page.questions, [t('detail.confirmDeleteImage')])
    assert.ok(image.deleted_at)
    assert.ok(image.storage_path)
    assert.equal(db.rpcs.length, 0)
    assert.deepEqual(page.fetched, [])
    assert.equal(page.tiles, 0)
  }
})

test('page: a failed read asks nothing and changes nothing', async () => {
  const image = photo()
  const before = { ...image }
  const db = database({ images: [image], measurements: [measurement(image)], errors: { spore_measurements: true } })
  const page = await clickDelete(db, [image])
  assert.deepEqual(page.questions, [])
  assert.deepEqual(page.toasts, [t('detail.deleteImageCheckFailed')])
  assert.deepEqual(image, before)
  assert.equal(db.rpcs.length, 0)
  assert.equal(page.tiles, 1)
})

test('page: answering no changes nothing and leaves the button usable', async () => {
  const image = photo()
  const before = { ...image }
  const db = database({ images: [image], measurements: [measurement(image)] })
  const page = await clickDelete(db, [image], {
    answer: false, afterClick: ({ button }) => assert.equal(button.disabled, false),
  })
  assert.deepEqual(image, before)
  assert.equal(db.rpcs.length, 0)
  assert.equal(page.tiles, 1)
})

test('page: a refusal keeps the photo; a photo changed elsewhere is reloaded', async () => {
  const refused = photo()
  const refusal = await clickDelete(
    database({ images: [refused], measurements: [measurement(refused)], rpcScript: [{ status: 'media_key_shared' }] }), [refused])
  assert.deepEqual(refusal.toasts, [t('detail.deleteImageRefused', { reason: 'media_key_shared' })])
  assert.equal(refusal.tiles, 1)
  assert.ok(refused.storage_path)

  const image = photo()
  const other = photo({ sort_order: 1 })
  const db = database({ images: [image, other], measurements: [measurement(image)], rpcScript: [{ status: 'row_changed' }] })
  let shownPath = ''
  const page = await clickDelete(db, [{ ...image, storage_path: 'owner-1/42/stale.webp' }, other], {
    afterClick: ({ gallery }) => { shownPath = find(gallery.children[0], 'detail-gallery-img')[0].dataset.storagePath },
  })
  assert.deepEqual(page.toasts, [t('detail.deleteImageChanged')])
  assert.deepEqual(page.rows, [image.id, other.id])
  assert.equal(shownPath, image.storage_path)
  assert.equal(page.tiles, 2)
})

test('page: a file that is not deleted keeps the tile until a second click finishes', async () => {
  const image = photo()
  const db = database({ images: [image], measurements: [measurement(image)] })
  const tiles = []
  const page = await clickDelete(db, [image], {
    clicks: 2,
    fetchStatus: call => (call <= 6 ? 503 : 204),
    afterClick: ({ gallery }) => tiles.push(gallery.children.length),
  })
  assert.deepEqual(page.toasts, [t('detail.deleteImageUnfinished'), ''])
  assert.deepEqual(tiles, [1, 0])
  assert.equal(db.rpcs[1].p_release_id, db.rpcs[0].p_release_id)
  assert.equal(page.fetched.length, 8)
})

test('page: a photo deleted elsewhere loses its tile', async () => {
  const image = photo({ storage_path: null })
  const db = database({ images: [image], measurements: [measurement(image)] })
  const page = await clickDelete(db, [{ ...image, storage_path: 'owner-1/42/old.webp' }])
  assert.deepEqual(page.toasts, [t('detail.deleteImageGone')])
  assert.equal(page.tiles, 0)
  assert.equal(image.deleted_at, null)
})
