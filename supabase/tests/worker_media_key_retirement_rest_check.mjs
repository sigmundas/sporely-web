// Stage 0b acceptance (plan 2026-10-20): the upload Worker's real calls to
// public.media_key_is_retired, public.media_prefix_owner_status, profiles and
// apply_profile_storage_delta
// against the LOCAL Supabase REST API with the service key. R2 is an
// in-memory bucket; everything else is the Worker's own code.
//
// Local only (supabase-demo keys); never point it at production.
//   eval "$(supabase status -o env)"   # API_URL, ANON_KEY, SERVICE_ROLE_KEY, JWT_SECRET
//   node supabase/tests/worker_media_key_retirement_rest_check.mjs
// Needs migration 20261126120000. Creates one fixture user and erases it
// (and its registry rows) on exit, like media_key_retirement_rest_test.sh.
import { execFileSync } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import worker from '../../cloudflare/r2-upload-worker/src/index.js'

const API_URL = process.env.API_URL || 'http://127.0.0.1:54321'
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(API_URL)) {
  console.error(`refusing non-local API_URL ${API_URL}`)
  process.exit(2)
}
const { ANON_KEY, SERVICE_ROLE_KEY, JWT_SECRET } = process.env
if (!ANON_KEY || !SERVICE_ROLE_KEY || !JWT_SECRET) {
  console.error('ANON_KEY, SERVICE_ROLE_KEY and JWT_SECRET are required (supabase status -o env)')
  process.exit(2)
}
const DB = process.env.SUPABASE_DB_CONTAINER || 'supabase_db_zkpjklzfwzefhjluvhfw'
const U = '00000000-0000-4000-8000-0000006d0b01'
const ISSUER = `${API_URL}/auth/v1`

const psql = sql => execFileSync('docker',
  ['exec', '-i', DB, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'],
  { input: sql, encoding: 'utf8' }).trim()

function jwt(sub) {
  const b = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const h = b({ alg: 'HS256', typ: 'JWT' })
  const p = b({ sub, role: 'authenticated', aud: 'authenticated', iss: ISSUER, iat: now, exp: now + 600 })
  return `${h}.${p}.${createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`
}

function eraseFixtureUser() {
  psql(`
INSERT INTO private.reference_account_deletions(user_id) SELECT '${U}' WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = '${U}') ON CONFLICT DO NOTHING;
DELETE FROM public.spore_measurements WHERE user_id = '${U}';
DELETE FROM public.observation_images WHERE user_id = '${U}';
DELETE FROM public.observations WHERE user_id = '${U}';
SELECT public.erase_account_media_retirements('${U}') WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = '${U}');
DELETE FROM public.profiles WHERE id = '${U}';
DELETE FROM auth.users WHERE id = '${U}';`)
}

function makeBucket() {
  const objects = new Map()
  const events = []
  return {
    events,
    objects,
    async head(key) { const v = objects.get(key); return v ? { size: v.byteLength, etag: 'e' } : null },
    async put(key, body) { events.push(['put', key]); objects.set(key, body); return { etag: 'e' } },
    async delete(key) { events.push(['delete', key]); objects.delete(key) },
  }
}

const tally = () => Number(psql(`SELECT total_storage_bytes || ':' || image_count FROM public.profiles WHERE id = '${U}'`).split(':')[0])
const imageCount = () => Number(psql(`SELECT image_count FROM public.profiles WHERE id = '${U}'`))

async function release(imageId, storagePath) {
  const res = await fetch(`${API_URL}/rest/v1/rpc/release_observation_image_bytes`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${jwt(U)}`,
      'Content-Type': 'application/json',
      'User-Agent': 'python-requests/2.32.3',
      'x-sporely-sync-identity': '3',
    },
    body: JSON.stringify({
      p_release_id: randomUUID(),
      p_image_id: imageId,
      p_expected_storage_path: storagePath,
      p_expected_original: null,
      p_metadata_purpose: 'owner_sync',
    }),
  })
  const body = await res.text()
  assert.equal(res.status, 200, `release ${storagePath}: ${body}`)
  assert.match(body, /"released"/)
}

const realFetch = globalThis.fetch
const rpcLog = []
let onRetiredCheck = null
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url
  const res = await realFetch(input, init)
  if (url.includes('/rest/v1/rpc/media_key_is_retired')) {
    const answer = await res.clone().text()
    rpcLog.push({ key: JSON.parse(init.body).p_key, status: res.status, answer })
    if (onRetiredCheck) await onRetiredCheck(rpcLog.length)
  }
  return res
}

const env = {
  ALLOWED_ORIGINS: 'https://app.sporely.no',
  MEDIA_STORAGE_MODE: 'legacy',
  MEDIA_PUBLIC_BASE_URL: 'https://media.example.invalid',
  SUPABASE_URL: API_URL,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  SUPABASE_JWT_SECRET: JWT_SECRET,
  SUPABASE_JWT_ISSUER: ISSUER,
}

function upload(bucket, key, type = 'full', extra = {}) {
  return worker.fetch(new Request(`https://upload.example.invalid/upload/${key}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${jwt(U)}`,
      'Content-Type': 'image/webp',
      'X-Sporely-Upload-Variant': type,
      ...extra,
    },
    body: new Uint8Array(1234).fill(7),
  }), { ...env, MEDIA_BUCKET: bucket }, {})
}

const ok = label => console.log(`ok ${label}`)

eraseFixtureUser()
try {
  const ids = psql(`
INSERT INTO auth.users(id,aud,role,email,raw_user_meta_data,created_at,updated_at)
VALUES ('${U}','authenticated','authenticated','mkr-worker@example.invalid','{}',now(),now());
INSERT INTO public.profiles(id,username,is_banned,cloud_plan) VALUES ('${U}','mkr_worker',false,'pro');
WITH o AS (INSERT INTO public.observations(user_id,date,visibility,is_draft) VALUES ('${U}',current_date,'private',false) RETURNING id),
     a AS (INSERT INTO public.observation_images(observation_id,user_id,storage_path,image_type)
           SELECT id,'${U}','${U}/wk/released.webp','microscope' FROM o RETURNING id),
     b AS (INSERT INTO public.observation_images(observation_id,user_id,storage_path,image_type)
           SELECT id,'${U}','${U}/wk/race.webp','microscope' FROM o RETURNING id)
SELECT (SELECT id FROM a) || ' ' || (SELECT id FROM b);`).split(/\s+/).map(Number)
  const [releasedId, raceId] = ids

  await release(releasedId, `${U}/wk/released.webp`)
  ok('fixture image released through the real RPC (identity 3 desktop)')

  // Check 1: the released key and a variant of it are refused before any write.
  for (const [key, type] of [[`${U}/wk/released.webp`, 'full'], [`${U}/wk/thumb_released.webp`, 'thumb']]) {
    const bucket = makeBucket()
    const before = tally()
    const res = await upload(bucket, key, type, { 'User-Agent': 'python-requests/2.32.3', 'x-sporely-sync-identity': '3' })
    assert.equal(res.status, 409, key)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_released')
    assert.deepEqual(bucket.events, [], 'no R2 write')
    assert.equal(tally(), before, 'tally unchanged')
    assert.deepEqual(rpcLog.at(-1), { key, status: 200, answer: 'true' })
    ok(`check 1 refuses retired ${type} key with 409 media_key_released (RPC answered true)`)
  }

  // A live key passes both checks and is charged.
  {
    const bucket = makeBucket()
    const before = tally()
    const n = rpcLog.length
    const res = await upload(bucket, `${U}/wk/live.webp`)
    assert.equal(res.status, 201, await res.clone().text())
    assert.equal(rpcLog.length - n, 2, 'checked twice')
    assert.ok(rpcLog.slice(n).every(r => r.status === 200 && r.answer === 'false'))
    assert.equal(tally(), before + 1234)
    ok('live key: both checks answer false, upload 201, tally +1234')
  }

  // Retirement between check 1 and check 2: the real release RPC runs after
  // the first check; the Worker refuses at check 2 and compensates.
  {
    const bucket = makeBucket()
    const before = tally()
    const imagesBefore = imageCount()
    const n = rpcLog.length
    onRetiredCheck = async count => {
      if (count === n + 1) await release(raceId, `${U}/wk/race.webp`)
    }
    const res = await upload(bucket, `${U}/wk/race.webp`)
    onRetiredCheck = null
    assert.equal(res.status, 409)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_released')
    assert.deepEqual(rpcLog.slice(n).map(r => r.answer), ['false', 'true'])
    assert.deepEqual(bucket.events.map(e => e[0]), ['put', 'delete'], 'written, then removed')
    assert.equal(bucket.objects.size, 0)
    assert.equal(tally(), before, 'storage tally restored')
    assert.equal(imageCount(), imagesBefore, 'image count restored')
    ok('retired between the checks: 409 at check 2, bytes removed, tally and image count restored')
  }
  // A key private.media_key_is_valid refuses never reaches the RPCs.
  {
    const bucket = makeBucket()
    const n = rpcLog.length
    const res = await upload(bucket, `${U}/wk/SMALL_live.webp`)
    assert.equal(res.status, 400)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_invalid')
    assert.equal(rpcLog.length, n)
    assert.deepEqual(bucket.events, [])
    ok('invalid key (SMALL_ prefix) refused with 400 media_key_invalid before any RPC')
  }

  // The account-deletion marker (read through media_prefix_owner_status)
  // refuses a live key before any write.
  {
    psql(`INSERT INTO private.reference_account_deletions(user_id) VALUES ('${U}') ON CONFLICT DO NOTHING;`)
    const bucket = makeBucket()
    const before = tally()
    const res = await upload(bucket, `${U}/wk/after-marker.webp`)
    assert.equal(res.status, 403, await res.clone().text())
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'account_deletion_in_progress')
    assert.deepEqual(bucket.events, [])
    assert.equal(tally(), before)
    ok('deletion marker set: 403 account_deletion_in_progress, no write, tally unchanged')
  }
  console.log('all worker retirement REST checks passed')
} finally {
  globalThis.fetch = realFetch
  eraseFixtureUser()
}
