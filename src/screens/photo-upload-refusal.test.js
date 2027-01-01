// Adding a photo on the find page: what happens to its reserved row when the
// upload fails, and what the user is told.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { buildWorkerUploadError, getVariantPath, removeImageRowWithoutPicture } from '../images.js'
import { IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE } from '../sync-queue.js'
import { cleanUpFailedPhotoUpload, photoUploadErrorText } from './find_detail.js'

const PATH = 'user/42/0_abc.webp'
const THUMB = getVariantPath(PATH, 'thumb')

function refusal(status, code = 'refused', message = 'No') {
  return buildWorkerUploadError(status, JSON.stringify({ error: code, message }))
}

// `exists`: true, false or an Error thrown by the check.
async function cleanUp(error, { exists = null, rowError = null, mediaError = null, thumb = false } = {}) {
  const log = []
  if (thumb) Object.assign(error, { variant: 'thumb', completedVariants: ['full'], thumbPath: THUMB })
  else Object.assign(error, { variant: 'full', completedVariants: [] })
  await cleanUpFailedPhotoUpload({
    imageId: 90, storagePath: PATH, error,
    verifyExists: async path => { log.push(`check ${path}`); if (exists instanceof Error) throw exists; return exists },
    removeRow: async id => { log.push(`row ${id}`); if (rowError) throw rowError },
    deleteMedia: async paths => { log.push(`media ${paths}`); if (mediaError) throw mediaError },
  })
  return log
}

for (const status of [400, 413, 415]) {
  test(`a final ${status} refusal removes the empty row without asking further`, async () => {
    assert.deepEqual(await cleanUp(refusal(status)), ['row 90'])
    assert.deepEqual(await cleanUp(refusal(status), { thumb: true }), ['row 90', `media ${PATH}`])
  })
}

for (const status of [401, 403, 408, 409, 429, 503, undefined]) {
  test(`after ${status || 'a network error'} the row goes only when the file is confirmed missing`, async () => {
    const error = () => (status ? refusal(status) : new TypeError('Failed to fetch'))
    assert.deepEqual(await cleanUp(error(), { exists: false }), [`check ${PATH}`, 'row 90'])
    assert.deepEqual(await cleanUp(error(), { exists: true }), [`check ${PATH}`])
    assert.deepEqual(await cleanUp(error(), { exists: new Error('Worker HEAD failed: 401') }), [`check ${PATH}`])
    assert.deepEqual(await cleanUp(error(), { exists: false, thumb: true }), [`check ${THUMB}`, 'row 90', `media ${PATH}`])
  })
}

test('a failed clean-up is not thrown, and the picture stays when its row could not be removed', async () => {
  assert.deepEqual(await cleanUp(refusal(413), { thumb: true, rowError: new Error('down') }), ['row 90'])
  assert.deepEqual(await cleanUp(refusal(413), { thumb: true, mediaError: new Error('down') }), ['row 90', `media ${PATH}`])
})

test('the row is marked deleted; an error, or an update that matched no row, is thrown', async () => {
  const calls = []
  const client = (error, data = [{ id: 90 }]) => ({ from: table => ({ update: patch => ({ eq: (key, id) => {
    calls.push([table, Object.keys(patch), key, id])
    return { select: () => ({ then: resolve => resolve({ data, error }) }) } // like the real client: no .catch
  } }) }) })
  await removeImageRowWithoutPicture(90, { client: client(null) })
  assert.deepEqual(calls, [['observation_images', ['deleted_at'], 'id', 90]])
  await assert.rejects(removeImageRowWithoutPicture(90, { client: client(new Error('refused')) }), /refused/)
  await assert.rejects(removeImageRowWithoutPicture(90, { client: client(null, []) }), /not found/)
})

test('the user sees the reason, not the technical message', () => {
  assert.equal(photoUploadErrorText(refusal(413, 'image_too_large_for_plan', 'Image too large for plan')), IMAGE_TOO_LARGE_FOR_PLAN_USER_MESSAGE)
  assert.equal(photoUploadErrorText(refusal(413, 'payload_too_large', 'Upload exceeds 10 bytes')), 'Upload exceeds 10 bytes')
  assert.equal(photoUploadErrorText(refusal(413, 'storage_quota_exceeded', 'This account has reached its storage limit')), 'This account has reached its storage limit')
  assert.equal(photoUploadErrorText(buildWorkerUploadError(502, '', 'Bad Gateway')), 'Bad Gateway')
  assert.equal(photoUploadErrorText(new TypeError('Failed to fetch')), 'Failed to fetch')
})

test('no Supabase query in src/ is followed by .catch, which queries do not have', () => {
  // A chain is everything from the call to the first .catch( before the
  // statement ends (a blank line, or a line that starts a new statement).
  const pattern = /\b(?:supabase|client)\s*\.(?:from|rpc)\((?:(?!\n\s*\n|\n\s*(?:const|let|if|return|await|try|for|\}\s*catch)\b|;)[\s\S])*?\)\s*\.catch\(/
  assert.match("await supabase.from('a').delete().eq('id', 1).catch(() => {})", pattern)
  assert.match("supabase\n  .rpc('a', { b })\n  .catch(() => {})", pattern)
  const root = new URL('../', import.meta.url)
  const files = fs.readdirSync(root, { recursive: true }).map(String)
    .filter(name => name.endsWith('.js') && !name.endsWith('.test.js'))
  assert.ok(files.length > 50)
  assert.deepEqual(files.filter(name => pattern.test(fs.readFileSync(new URL(name, root), 'utf8'))), [])
})
