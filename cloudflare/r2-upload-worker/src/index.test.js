import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import worker, {
  MEDIA_VARIANTS as MEDIA_VARIANTS_STAGE2,
  LEGACY_UPLOAD_TYPES as LEGACY_UPLOAD_TYPES_STAGE2,
  normalizeUploadType as normalizeUploadType_STAGE2,
  resolveMediaStorageMode as resolveMediaStorageMode_STAGE2,
  selectUploadBucket as selectUploadBucket_STAGE2,
  candidateReadBuckets,
  findMediaObject,
  deriveThumbKey as deriveThumbKey_STAGE2,
  deleteMediaObjectCopies,
  normalizeUploadContentType,
  THUMB_UPLOAD_BYTE_CAP,
} from './index.js'

const TEST_ENV = {
  ALLOWED_ORIGINS: 'https://app.sporely.no,https://localhost,http://localhost:5173',
}

function headerList(text) {
  return String(text || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)
}

function createHs256Jwt(secret, claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({ alg: 'HS256', typ: 'JWT' })
  const payload = encode(claims)
  const signingInput = `${header}.${payload}`
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url')
  return `${signingInput}.${signature}`
}

function createWorkerAuthToken() {
  const jwtSecret = 'worker-test-secret'
  const token = createHs256Jwt(jwtSecret, {
    sub: 'user-123',
    iss: 'https://example.supabase.co/auth/v1',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
  })
  return { jwtSecret, token }
}

// Default answers of the upload-gate mocks: not retired, no deletion marker. A test can
// pass `isRetired(payload, callIndex)` returning true/false, or a Response.
function isUploadGateUrl(url) {
  return url.includes('/rest/v1/rpc/media_key_is_retired')
    || url.includes('/rest/v1/rpc/media_prefix_owner_status')
}

function retiredKeyResponse(options = {}, init = {}, url = '') {
  options.retiredKeyCalls = options.retiredKeyCalls || []
  const payload = JSON.parse(String(init?.body || '{}'))
  if (url.includes('/rest/v1/rpc/media_prefix_owner_status')) {
    // A live account, no deletion marker.
    return new Response(JSON.stringify([{
      user_id: payload.p_user_ids?.[0] ?? 'user-123', has_profile: true, has_auth_user: true,
      deletion_marked: false, sweepable: false,
    }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  options.retiredKeyCalls.push(payload)
  const answer = typeof options.isRetired === 'function'
    ? options.isRetired(payload, options.retiredKeyCalls.length - 1)
    : false
  if (answer instanceof Response) return answer
  return new Response(JSON.stringify(answer === true), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function installProfileFetchMock(profileRow, storageDeltaRow = null, onStorageDelta = null, options = {}) {
  const originalFetch = globalThis.fetch
  const preparedDeletes = new Map()
  let finalizeFailuresRemaining = options.failFinalizeOnce ? 1 : 0
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (isUploadGateUrl(url)) {
      return retiredKeyResponse(options, init, url)
    }
    if (url.includes('/rest/v1/profiles?')) {
      return new Response(JSON.stringify([profileRow]), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      if (typeof onStorageDelta === 'function') {
        onStorageDelta(JSON.parse(String(init?.body || '{}')))
      }
      return new Response(JSON.stringify([storageDeltaRow || {
        total_storage_bytes: 420240170,
        storage_used_bytes: 420240170,
        image_count: 244,
      }]), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      })
    }
    if (url.includes('/rest/v1/rpc/prepare_media_object_deletion')) {
      const payload = JSON.parse(String(init?.body || '{}'))
      const id = `${payload.p_user_id}:${payload.p_storage_key}`
      const existing = preparedDeletes.get(id) || { storageBytes: 0, imageCount: 0, finalized: false }
      preparedDeletes.set(id, {
        storageBytes: Math.max(existing.storageBytes, Number(payload.p_storage_bytes || 0)),
        imageCount: Math.max(existing.imageCount, Number(payload.p_image_count || 0)),
        finalized: existing.finalized,
      })
      return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/rest/v1/rpc/finalize_media_object_deletion')) {
      const payload = JSON.parse(String(init?.body || '{}'))
      const id = `${payload.p_user_id}:${payload.p_storage_key}`
      const prepared = preparedDeletes.get(id)
      if (!prepared) return new Response('not prepared', { status: 500 })
      if (finalizeFailuresRemaining > 0) {
        finalizeFailuresRemaining -= 1
        return new Response('temporary finalize failure', { status: 500 })
      }
      if (!prepared.finalized && typeof onStorageDelta === 'function') {
        onStorageDelta({
          p_user_id: payload.p_user_id,
          p_storage_delta: prepared.storageBytes ? -prepared.storageBytes : 0,
          p_image_delta: prepared.imageCount ? -prepared.imageCount : 0,
        })
      }
      prepared.finalized = true
      return new Response(JSON.stringify([storageDeltaRow || {
        total_storage_bytes: 420240170,
        storage_used_bytes: 420240170,
        image_count: 244,
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`Unexpected fetch call: ${url}`)
  }
  return () => {
    globalThis.fetch = originalFetch
  }
}

function buildUploadRequest({
  token,
  bodyBytes,
  uploadMode,
  uploadVariant,
  cloudPlan,
  qualityProfile,
  sourceWidth,
  sourceHeight,
  storedWidth,
  storedHeight,
  contentType = 'image/webp',
  origin = 'https://localhost',
}) {
  return new Request('https://upload.sporely.no/upload/user-123/obs-123/0_000000.webp', {
    method: 'PUT',
    headers: {
      Origin: origin,
      Authorization: `Bearer ${token}`,
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Sporely-Upload-Mode': uploadMode,
      'X-Sporely-Upload-Variant': uploadVariant,
      'X-Sporely-Cloud-Plan': cloudPlan,
      'X-Sporely-Quality-Profile': qualityProfile,
      'X-Sporely-Encoding-Format': contentType,
      'X-Sporely-Source-Width': String(sourceWidth),
      'X-Sporely-Source-Height': String(sourceHeight),
      'X-Sporely-Stored-Width': String(storedWidth),
      'X-Sporely-Stored-Height': String(storedHeight),
    },
    body: Buffer.alloc(bodyBytes, 1),
  })
}

function assertTooLargeDetails(payload, expectedReason, {
  cloudPlan = 'pro',
  qualityProfile = 'high',
  uploadMode = 'full',
  uploadVariant = 'full',
  storagePath = null,
} = {}) {
  assert.equal(payload.error, 'image_too_large_for_plan')
  assert.equal(payload.message, 'Image too large for plan')
  assert.equal(payload.details.reason, expectedReason)
  assert.ok(Number.isInteger(payload.details.bodyBytes))
  assert.ok(Number.isInteger(payload.details.planByteCap))
  assert.equal(payload.details.configuredByteCap, payload.details.planByteCap)
  assert.ok(Number.isInteger(payload.details.storedWidth))
  assert.ok(Number.isInteger(payload.details.storedHeight))
  assert.ok(Number.isInteger(payload.details.storedPixels))
  assert.ok(Number.isInteger(payload.details.storedPixelCap))
  assert.ok(Number.isInteger(payload.details.resizeMaxEdge))
  assert.equal(payload.details.uploadMode, uploadMode)
  assert.equal(payload.details.uploadVariant, uploadVariant)
  assert.equal(payload.details.encodingFormat, 'image/webp')
  assert.equal(payload.details.contentType, 'image/webp')
  assert.equal(payload.details.cloudPlan, cloudPlan)
  assert.equal(payload.details.qualityProfile, qualityProfile)
  assert.ok(typeof payload.details.storagePath === 'string' && payload.details.storagePath.length > 0)
  if (storagePath !== null) assert.equal(payload.details.storagePath, storagePath)
}

test('OPTIONS preflight allows the Android upload metadata headers', async () => {
  const request = new Request('https://upload.sporely.no/upload/8c471394-b274-4933-b830-59805820d93c/619/0_test.webp', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://localhost',
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'authorization,content-type,cache-control,x-sporely-source-height,x-sporely-source-width,x-sporely-stored-height,x-sporely-stored-width,x-sporely-encoding-quality,x-sporely-encoding-format,x-sporely-upload-mode,x-sporely-upload-variant,x-sporely-upload-type,x-sporely-image-id,x-sporely-mosaic-id,x-sporely-cloud-plan,x-sporely-quality-profile',
    },
  })

  const response = await worker.fetch(request, TEST_ENV, {})

  assert.equal(response.status, 204)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://localhost')
  assert.equal(response.headers.get('Access-Control-Max-Age'), '86400')

  const methods = headerList(response.headers.get('Access-Control-Allow-Methods'))
  for (const method of ['get', 'put', 'delete', 'options']) {
    assert.ok(methods.includes(method), `expected allow-methods to include ${method}`)
  }

  const allowHeaders = headerList(response.headers.get('Access-Control-Allow-Headers'))
  for (const header of [
    'authorization',
    'content-type',
    'cache-control',
    'x-sporely-source-height',
    'x-sporely-source-width',
    'x-sporely-stored-height',
    'x-sporely-stored-width',
    'x-sporely-encoding-quality',
    'x-sporely-encoding-format',
    'x-sporely-upload-mode',
    'x-sporely-upload-variant',
    'x-sporely-upload-type',
    'x-sporely-image-id',
    'x-sporely-mosaic-id',
    'x-sporely-cloud-plan',
    'x-sporely-quality-profile',
  ]) {
    assert.ok(allowHeaders.includes(header), `expected allow-headers to include ${header}`)
  }
})

test('normal worker responses keep CORS headers', async () => {
  const request = new Request('https://upload.sporely.no/healthz', {
    method: 'GET',
    headers: {
      Origin: 'https://localhost',
    },
  })

  const response = await worker.fetch(request, TEST_ENV, {})
  const payload = await response.json()

  assert.equal(response.status, 200)
  assert.equal(payload.ok, true)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://localhost')
  assert.equal(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase().includes('x-sporely-source-height'), true)
})

test('error responses keep CORS headers', async () => {
  const request = new Request('https://upload.sporely.no/nope', {
    method: 'GET',
    headers: {
      Origin: 'https://localhost',
    },
  })

  const response = await worker.fetch(request, TEST_ENV, {})
  const payload = await response.json()

  assert.equal(response.status, 404)
  assert.equal(payload.error, 'not_found')
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://localhost')
  assert.equal(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase().includes('x-sporely-source-height'), true)
})

test('healthz exposes media policy values', async () => {
  const request = new Request('https://upload.sporely.no/healthz', {
    method: 'GET',
  })

  const response = await worker.fetch(request, TEST_ENV, {})
  const payload = await response.json()

  assert.equal(response.status, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.service, 'sporely-r2-upload-worker')
  assert.equal(payload.workerVersion, 'sporely-r2-upload-worker@media-key-retirement-1')
  assert.equal(payload.obsoleteDesktopBrake, true)
  assert.deepEqual(payload.mediaPolicy, {
    fullResizeMaxPixels: 21_000_000,
    fullResizeMaxEdge: 5_300,
    standardFullByteCap: 1_500_000,
    highFullByteCap: 5_000_000,
  })
})

test('legacy full upload without image identity succeeds under the plan caps', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 420240170,
    storage_used_bytes: 420240170,
    image_count: 244,
    is_banned: false,
  })

  const mediaBucket = {
    head: async () => null,
    put: async () => ({ etag: 'etag-123' }),
  }

  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token,
        bodyBytes: 2_100_001,
        uploadMode: 'full',
        uploadVariant: 'full',
        cloudPlan: 'pro',
        qualityProfile: 'high',
        sourceWidth: 5_184,
        sourceHeight: 3_888,
        storedWidth: 5_184,
        storedHeight: 3_888,
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: mediaBucket,
        MEDIA_PUBLIC_BASE_URL: 'https://media.sporely.no',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    const payload = await response.json()

    assert.equal(response.status, 201)
    assert.equal(payload.ok, true)
    assert.equal(payload.key, 'user-123/obs-123/0_000000.webp')
    assert.equal(payload.size, 2_100_001)
    assert.equal(payload.url, 'https://media.sporely.no/user-123/obs-123/0_000000.webp')
    assert.equal(payload.etag, 'etag-123')
  } finally {
    restoreFetch()
  }
})

test('legacy thumbnail upload without image identity succeeds', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
    total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
  })
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: 1234, uploadMode: 'reduced', uploadVariant: 'thumb',
        cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 1200,
        sourceHeight: 900, storedWidth: 360, storedHeight: 270,
      }),
      {
        ...TEST_ENV,
        MEDIA_STORAGE_MODE: 'legacy',
        MEDIA_BUCKET: { head: async () => null, put: async () => ({ etag: 'thumb-etag' }) },
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      }, {},
    )
    const payload = await response.json()
    assert.equal(response.status, 201)
    assert.equal(payload.key, 'user-123/obs-123/0_000000.webp')
  } finally { restoreFetch() }
})

test('legacy desktop spore_mosaic upload without mosaic identity succeeds', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
    total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
  })
  try {
    const response = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/obs-123/spore_mosaic.webp', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'image/webp',
          'X-Sporely-Upload-Mode': 'reduced',
          'X-Sporely-Upload-Variant': 'spore_mosaic',
          'X-Sporely-Cloud-Plan': 'pro',
          'X-Sporely-Quality-Profile': 'high',
        },
        body: new TextEncoder().encode('MOSAIC'),
      }),
      {
        ...TEST_ENV,
        MEDIA_STORAGE_MODE: 'legacy',
        MEDIA_BUCKET: { head: async () => null, put: async () => ({ etag: 'mosaic-etag' }) },
        MEDIA_PUBLIC_BASE_URL: 'https://media.sporely.no',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      }, {},
    )
    const payload = await response.json()
    assert.equal(response.status, 201)
    assert.equal(payload.key, 'user-123/obs-123/spore_mosaic.webp')
    assert.equal(payload.url, 'https://media.sporely.no/user-123/obs-123/spore_mosaic.webp')
  } finally { restoreFetch() }
})

test('full free standard uploads over 1.5 MB fail with a byte cap reason', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: false,
    cloud_plan: 'free',
    storage_quota_bytes: 0,
    total_storage_bytes: 0,
    storage_used_bytes: 0,
    image_count: 0,
    is_banned: false,
  })

  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token,
        bodyBytes: 1_600_001,
        uploadMode: 'full',
        uploadVariant: 'full',
        cloudPlan: 'free',
        qualityProfile: 'standard',
        sourceWidth: 5_184,
        sourceHeight: 3_888,
        storedWidth: 5_184,
        storedHeight: 3_888,
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: { head: async () => null, put: async () => ({ etag: 'etag-1' }) },
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    const payload = await response.json()

    assert.equal(response.status, 413)
    assertTooLargeDetails(payload, 'byte_cap', {
      cloudPlan: 'free',
      qualityProfile: 'standard',
      storagePath: 'user-123/obs-123/0_000000.webp',
    })
    assert.equal(payload.details.planByteCap, 1_500_000)
  } finally {
    restoreFetch()
  }
})

test('full pro high uploads above 21 MP fail with a pixel cap reason', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 0,
    storage_used_bytes: 0,
    image_count: 0,
    is_banned: false,
  })

  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token,
        bodyBytes: 2_100_001,
        uploadMode: 'full',
        uploadVariant: 'full',
        cloudPlan: 'pro',
        qualityProfile: 'high',
        sourceWidth: 6_000,
        sourceHeight: 3_600,
        storedWidth: 6_000,
        storedHeight: 3_600,
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: { head: async () => null, put: async () => ({ etag: 'etag-2' }) },
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    const payload = await response.json()

    assert.equal(response.status, 413)
    assertTooLargeDetails(payload, 'pixel_cap')
    assert.equal(payload.details.storedPixels, 6_000 * 3_600)
    assert.equal(payload.details.storedPixelCap, 21_000_000)
  } finally {
    restoreFetch()
  }
})

test('full pro high uploads above the edge cap fail with an edge cap reason', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 0,
    storage_used_bytes: 0,
    image_count: 0,
    is_banned: false,
  })

  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token,
        bodyBytes: 2_100_001,
        uploadMode: 'full',
        uploadVariant: 'full',
        cloudPlan: 'pro',
        qualityProfile: 'high',
        sourceWidth: 5_301,
        sourceHeight: 1_000,
        storedWidth: 5_301,
        storedHeight: 1_000,
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: { head: async () => null, put: async () => ({ etag: 'etag-3' }) },
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    const payload = await response.json()

    assert.equal(response.status, 413)
    assertTooLargeDetails(payload, 'edge_cap')
    assert.equal(payload.details.storedWidth, 5_301)
    assert.equal(payload.details.storedHeight, 1_000)
    assert.equal(payload.details.resizeMaxEdge, 5_300)
  } finally {
    restoreFetch()
  }
})

// ═══════════════════════════════════════════════════════════════════
// Stage 2a amendment — mode + variant + delivery route coverage.
// ═══════════════════════════════════════════════════════════════════

function makeMockBucketStage2(initial = {}) {
  const objects = new Map(Object.entries(initial))
  const events = []
  return {
    events,
    async head(key) {
      events.push({ op: 'head', key })
      const v = objects.get(key)
      return v ? { size: v.body?.byteLength ?? 0, etag: v.etag || 'etag' } : null
    },
    async get(key) {
      events.push({ op: 'get', key })
      const v = objects.get(key)
      if (!v) return null
      return {
        body: v.body,
        httpEtag: v.etag || 'etag',
        writeHttpMetadata(headers) {
          headers.set('Content-Type', v.contentType || 'image/webp')
        },
      }
    },
    async put(key, body, opts) {
      events.push({ op: 'put', key })
      objects.set(key, { body, ...(opts?.httpMetadata || {}), etag: 'etag-put' })
      return { etag: 'etag-put' }
    },
    async delete(key) {
      events.push({ op: 'delete', key })
      objects.delete(key)
    },
    _has(key) { return objects.has(key) },
  }
}

function installMockFetchStage2(handlers) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    for (const [pattern, handler] of handlers) {
      if (typeof pattern === 'string' ? url.includes(pattern) : pattern.test(url)) {
        const result = await handler({ url, init })
        return new Response(JSON.stringify(result.body ?? []), {
          status: result.status ?? 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    }
    // Retirement check default (not retired) unless a handler above took it.
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, init, url)
    return new Response('null', { status: 404 })
  }
  return () => { globalThis.fetch = originalFetch }
}

function baseDeliveryEnv(overrides = {}) {
  return {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    ALLOWED_ORIGINS: 'https://app.sporely.no,https://localhost:5173',
    MEDIA_PUBLIC_BASE_URL: 'https://media.sporely.no',
    MAX_UPLOAD_BYTES: '15728640',
    MEDIA_STORAGE_MODE: 'legacy',
    MEDIA_BUCKET: makeMockBucketStage2(),
    ...overrides,
  }
}

// ── Pure helpers ─────────────────────────────────────────────────

test('Stage2a: MEDIA_VARIANTS allowlist is exactly {full,thumb,original} (mosaic moved to /mm/)', () => {
  assert.deepEqual(
    Array.from(MEDIA_VARIANTS_STAGE2).sort(),
    ['full','original','thumb'].sort(),
  )
})

test('Stage2a: legacy upload types remain separate from delivery variants', () => {
  assert.deepEqual(
    Array.from(LEGACY_UPLOAD_TYPES_STAGE2).sort(),
    ['full', 'original', 'spore_mosaic', 'thumb'].sort(),
  )
  assert.equal(normalizeUploadType_STAGE2('small'), 'thumb')
  assert.equal(MEDIA_VARIANTS_STAGE2.has('spore_mosaic'), false)
})

test('Stage2a: deriveThumbKey shape', () => {
  assert.equal(deriveThumbKey_STAGE2('u/o/0_123.webp'), 'u/o/thumb_0_123.webp')
  assert.equal(deriveThumbKey_STAGE2('u/o/thumb_0_123.webp'), 'u/o/thumb_0_123.webp')
  assert.equal(deriveThumbKey_STAGE2('u/o/small_0_123.webp'), 'u/o/thumb_0_123.webp')
  assert.equal(deriveThumbKey_STAGE2(''), '')
})

test('Stage2a: resolveMediaStorageMode defaults to legacy', () => {
  assert.equal(resolveMediaStorageMode_STAGE2({}), 'legacy')
  assert.equal(resolveMediaStorageMode_STAGE2({ MEDIA_STORAGE_MODE: 'private' }), 'private')
})

test('Stage2a: resolveMediaStorageMode rejects unknown values', () => {
  assert.throws(() => resolveMediaStorageMode_STAGE2({ MEDIA_STORAGE_MODE: 'permissive' }))
})

test('Stage2a: private mode requires PRIVATE_MEDIA_BUCKET binding', () => {
  assert.throws(
    () => selectUploadBucket_STAGE2({ MEDIA_STORAGE_MODE: 'private', MEDIA_BUCKET: makeMockBucketStage2() }),
    /PRIVATE_MEDIA_BUCKET binding is missing/,
  )
})

test('Stage2a: private mode NEVER falls back to MEDIA_BUCKET', () => {
  const legacy = makeMockBucketStage2()
  const priv = makeMockBucketStage2()
  const target = selectUploadBucket_STAGE2({
    MEDIA_STORAGE_MODE: 'private',
    MEDIA_BUCKET: legacy,
    PRIVATE_MEDIA_BUCKET: priv,
  })
  assert.equal(target.name, 'private')
  assert.strictEqual(target.bucket, priv)
})

test('Stage2a: legacy mode requires MEDIA_BUCKET binding', () => {
  assert.throws(() => selectUploadBucket_STAGE2({ MEDIA_STORAGE_MODE: 'legacy' }))
})

test('Stage2h: candidate reads prefer current mode and retain migration fallback', () => {
  const legacy = makeMockBucketStage2()
  const priv = makeMockBucketStage2()
  assert.deepEqual(
    candidateReadBuckets({ MEDIA_STORAGE_MODE: 'legacy', MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv })
      .map(target => target.role),
    ['legacy', 'private'],
  )
  assert.deepEqual(
    candidateReadBuckets({ MEDIA_STORAGE_MODE: 'private', MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv })
      .map(target => target.role),
    ['private', 'legacy'],
  )
  assert.deepEqual(
    candidateReadBuckets(
      { MEDIA_STORAGE_MODE: 'legacy', MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv },
      'private',
    ).map(target => target.role),
    ['private', 'legacy'],
  )
})

test('Stage2h: physical lookup handles legacy-only, private-only, both, and neither', async () => {
  const key = 'user-123/obs/full.webp'
  const legacy = makeMockBucketStage2({ [key]: { body: new TextEncoder().encode('LEGACY') } })
  const priv = makeMockBucketStage2()
  const env = { MEDIA_STORAGE_MODE: 'legacy', MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv }
  assert.equal((await findMediaObject(env, key)).role, 'legacy')

  await legacy.delete(key)
  await priv.put(key, new TextEncoder().encode('PRIVATE'), {})
  assert.equal((await findMediaObject(env, key)).role, 'private')

  await legacy.put(key, new TextEncoder().encode('LEGACY_AGAIN'), {})
  assert.equal((await findMediaObject(env, key)).role, 'legacy')

  await legacy.delete(key)
  await priv.delete(key)
  assert.equal(await findMediaObject(env, key), null)
})

test('Stage2h: owner GET authorizes before private-bucket fallback', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const key = 'user-123/obs/originals/42/source.webp'
  const legacy = makeMockBucketStage2()
  const priv = makeMockBucketStage2({
    [key]: { body: new TextEncoder().encode('PRIVATE_ORIGINAL') },
  })
  const env = {
    ...TEST_ENV,
    MEDIA_STORAGE_MODE: 'legacy',
    MEDIA_BUCKET: legacy,
    PRIVATE_MEDIA_BUCKET: priv,
    SUPABASE_JWT_SECRET: jwtSecret,
  }
  const allowed = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
    headers: { Authorization: `Bearer ${token}` },
  }), env, {})
  assert.equal(allowed.status, 200)
  assert.equal(await allowed.text(), 'PRIVATE_ORIGINAL')
  assert.deepEqual(legacy.events.filter(event => event.op === 'get').map(event => event.key), [key])
  assert.deepEqual(priv.events.filter(event => event.op === 'get').map(event => event.key), [key])

  legacy.events.length = 0
  priv.events.length = 0
  const denied = await worker.fetch(new Request(
    'https://upload.sporely.no/upload/other-user/obs/full.webp', {
      headers: { Authorization: `Bearer ${token}` },
    }), env, {})
  assert.equal(denied.status, 403)
  assert.equal(legacy.events.filter(event => event.op === 'get').length, 0)
  assert.equal(priv.events.filter(event => event.op === 'get').length, 0)
})

// ── /healthz ────────────────────────────────────────────────────

test('Stage2a: /healthz reports mode + bindings without secrets', async () => {
  const env = baseDeliveryEnv({
    MEDIA_STORAGE_MODE: 'private',
    MEDIA_BUCKET: makeMockBucketStage2(),
    PRIVATE_MEDIA_BUCKET: makeMockBucketStage2(),
  })
  const res = await worker.fetch(new Request('https://upload.sporely.no/healthz'), env, {})
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.mediaStorageMode, 'private')
  assert.equal(body.writeBindingReady, true)
  assert.equal(body.legacyBucketBound, true)
  assert.equal(body.privateBucketBound, true)
  assert.deepEqual(body.supportedMediaVariants, ['full', 'thumb', 'original'])
  assert.deepEqual(body.bindings, { hasMediaBucket: true, hasPrivateMediaBucket: true })
  const serialized = JSON.stringify(body)
  assert.ok(!serialized.includes('test-service-role'), 'service role leaked in /healthz')
})

test('Stage2a: /healthz surfaces invalid mode rather than silently defaulting', async () => {
  const env = baseDeliveryEnv({ MEDIA_STORAGE_MODE: 'permissive' })
  const res = await worker.fetch(new Request('https://upload.sporely.no/healthz'), env, {})
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.equal(body.mediaStorageMode, null)
  assert.match(body.mediaStorageModeError, /invalid_media_storage_mode/)
})

// ── /m/<id>/<variant>?v=<v> ─────────────────────────────────────

test('Stage2a: /m/ rejects malformed image_id with 404', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/abc/thumb?v=1'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a: /m/ rejects unsupported variants with 404', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/1/notavariant?v=1'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a: /m/ requires ?v= (missing version → 404)', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/1/thumb'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a: /m/ anon on public row matching version returns bytes', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/full.webp', canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/full.webp': { body: new TextEncoder().encode('OK') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/full?v=5'), env, {})
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('Cache-Control'), 'no-store',
      'Stage 2a defaults to no-store for ALL /m/ responses')
    assert.match(res.headers.get('Vary') || '', /Authorization/)
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.match(res.headers.get('Content-Security-Policy') || '', /sandbox/)
    assert.equal(await res.text(), 'OK')
  } finally { restore() }
})

test('Stage2a: /m/ obsolete version returns 404 (revocation invariant)', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/full.webp', canonical_bucket: 'legacy',
      media_version: 7, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/full.webp': { body: new TextEncoder().encode('SHOULD_NOT_LEAK') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/full?v=5'), env, {})
    assert.equal(res.status, 404, 'obsolete ?v= must NOT serve current bytes')
  } finally { restore() }
})

test('Stage2a: /m/ RPC "deny" translates to 404 (no existence disclosure)', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: false, storage_path: null, canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'deny', reason: 'denied',
    }] })],
  ])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/101/full?v=5'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

for (const accessCase of [
  { name: 'owner can read private full media', caller: 'owner-1', variant: 'full', allowed: true, reason: 'owner' },
  { name: 'friend can read friends-visible full media', caller: 'friend-1', variant: 'full', allowed: true, reason: 'friend' },
  { name: 'unrelated user cannot read friends-visible full media', caller: 'other-1', variant: 'full', allowed: false, reason: 'denied' },
  { name: 'friend cannot read original media', caller: 'friend-1', variant: 'original', allowed: false, reason: 'original_owner_only' },
  { name: 'banned-owner media is denied', caller: 'viewer-1', variant: 'full', allowed: false, reason: 'owner_banned' },
]) {
  test(`Stage2a: ${accessCase.name}`, async () => {
    const jwtSecret = 'worker-test-secret'
    const token = buildJwtForSub(accessCase.caller, jwtSecret)
    const restore = installMockFetchStage2([
      ['/rest/v1/rpc/media_authorize_delivery', async ({ init }) => {
        const payload = JSON.parse(init.body)
        assert.equal(payload.p_caller, accessCase.caller)
        assert.equal(payload.p_variant, accessCase.variant)
        return { status: 200, body: [{
          allowed: accessCase.allowed,
          storage_path: accessCase.allowed ? 'u/o/full.webp' : null,
          canonical_bucket: 'legacy', media_version: 5,
          cache_class: accessCase.allowed ? 'private-short' : 'deny',
          reason: accessCase.reason,
        }] }
      }],
    ])
    const env = baseDeliveryEnv({
      SUPABASE_JWT_SECRET: jwtSecret,
      MEDIA_BUCKET: makeMockBucketStage2({
        'u/o/full.webp': { body: new TextEncoder().encode('AUTHORIZED') },
      }),
    })
    try {
      const res = await worker.fetch(new Request(
        `https://upload.sporely.no/m/100/${accessCase.variant}?v=5`,
        { headers: { Authorization: `Bearer ${token}` } },
      ), env, {})
      assert.equal(res.status, accessCase.allowed ? 200 : 404)
      if (accessCase.allowed) assert.equal(await res.text(), 'AUTHORIZED')
    } finally { restore() }
  })
}

test('Stage2a: /m/ tombstone returns 404 (no bytes to any caller)', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: false, storage_path: null, canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'deny', reason: 'deleted',
    }] })],
  ])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/102/full?v=5'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a: /m/ object missing after authorization returns 404 (mid-purge race invisible)', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/missing.webp', canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'public', reason: 'public',
    }] })],
  ])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/full?v=5'),
      baseDeliveryEnv({ MEDIA_BUCKET: makeMockBucketStage2() /* empty */ }), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a: /m/ selects PRIVATE_MEDIA_BUCKET when canonical_bucket=private', async () => {
  const legacy = makeMockBucketStage2({
    'u/o/full.webp': { body: new TextEncoder().encode('LEGACY') },
  })
  const priv = makeMockBucketStage2({
    'u/o/full.webp': { body: new TextEncoder().encode('PRIVATE') },
  })
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/full.webp', canonical_bucket: 'private',
      media_version: 5, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({ MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/full?v=5'), env, {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'PRIVATE',
      'when the row is private, the private bucket must be served')
  } finally { restore() }
})

test('Stage2h: /m/ falls back to legacy for an authorized not-yet-backfilled key', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/full.webp', canonical_bucket: 'private',
      media_version: 1, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({
    PRIVATE_MEDIA_BUCKET: makeMockBucketStage2(),
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/full.webp': { body: new TextEncoder().encode('LEGACY_ONLY') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/42/full?v=1'), env, {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'LEGACY_ONLY')
  } finally { restore() }
})

test('Stage2a: /m/ RPC failure surfaces as 500 not 200 with default body', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('boom', { status: 500 })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/full?v=5'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 500)
  } finally { globalThis.fetch = originalFetch }
})

// ═══════════════════════════════════════════════════════════════════
// Stage 2a amendment (round 2) — variant matrix, overwrite safety,
// key mismatch, cross-user image_id rejection.
// ═══════════════════════════════════════════════════════════════════

function buildJwtForSub(sub, jwtSecret = 'worker-test-secret') {
  return createHs256Jwt(jwtSecret, {
    sub, iss: 'https://example.supabase.co/auth/v1',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
  })
}

test('Stage2a-r2: /m/thumb derives thumb_ prefix from RPC storage_path', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_path: 'u/o/full.webp', canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/thumb_full.webp': { body: new TextEncoder().encode('THUMB_BYTES') },
      'u/o/full.webp':      { body: new TextEncoder().encode('FULL_BYTES') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/thumb?v=5'), env, {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'THUMB_BYTES',
      'thumb variant must derive `thumb_<name>` key, not fetch storage_path')
  } finally { restore() }
})

test('Stage2a-r2: /m/original forwards owner JWT as p_caller (via mocked RPC)', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const seenPayloads = []
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async ({ init }) => {
      const payload = JSON.parse(init.body)
      seenPayloads.push(payload)
      // Simulate the SQL RPC: owner-only for 'original'.
      if (payload.p_variant === 'original' && payload.p_caller === 'user-123') {
        return { status: 200, body: [{
          allowed: true, storage_path: 'u/o/full.orig.webp', canonical_bucket: 'legacy',
          media_version: 5, cache_class: 'private-short', reason: 'owner_original',
        }] }
      }
      return { status: 200, body: [{
        allowed: false, storage_path: null, canonical_bucket: 'legacy',
        media_version: 5, cache_class: 'deny', reason: 'original_owner_only',
      }] }
    }],
  ])
  const env = { ...baseDeliveryEnv(), SUPABASE_JWT_SECRET: jwtSecret,
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/full.orig.webp': { body: new TextEncoder().encode('ORIG_BYTES') },
    }),
  }
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/original?v=5', {
        headers: { Authorization: `Bearer ${token}` },
      }), env, {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'ORIG_BYTES')
    assert.deepEqual(seenPayloads[0], {
      p_image_id: 100, p_variant: 'original', p_caller: 'user-123',
    })
  } finally { restore() }
})

test('Stage2a-r2: /m/original as anon → 404 (owner-only)', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_delivery', async () => ({ status: 200, body: [{
      allowed: false, storage_path: null, canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'deny', reason: 'original_owner_only',
    }] })],
  ])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/100/original?v=5'),
      baseDeliveryEnv(), {})
    assert.equal(res.status, 404, 'anon must not receive original bytes')
  } finally { restore() }
})

// Round-3: `mosaic` is no longer an /m/ variant. Coverage of
// spore-data-visibility gating is on the /mm/ route — see the
// Stage2a-r3 mosaic tests below.

// ── Overwrite refusal preserves previously-valid object ─────────────

// Round-3 note: the round-2 "overwrite refused with 409" test has been
// superseded by the round-3 promote/rollback state machine. The
// invariant "prior bytes preserved on post-write failure" is now
// covered by:
//   * Stage2a-r3: overwrite in private mode PROMOTES temp→final on success
//   * Stage2a-r3: overwrite in private mode PRESERVES prior bytes when
//     canonical_bucket PATCH fails

test('Stage2a-r2: private-mode upload requires X-Sporely-Image-Id', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
    total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/new.webp', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'image/webp',
          'Content-Length': '5',
        },
        body: new TextEncoder().encode('BYTES'),
      }),
      {
        ...TEST_ENV,
        MEDIA_STORAGE_MODE: 'private',
        PRIVATE_MEDIA_BUCKET: makeMockBucketStage2(),
        MEDIA_BUCKET: makeMockBucketStage2(),
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error, 'image_id_required')
  } finally { restoreFetch() }
})

test('Stage2h: private full, thumb, and original uploads target only the private binding', async t => {
  for (const uploadType of ['full', 'thumb', 'original']) {
    await t.test(uploadType, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const fullKey = 'user-123/obs-123/full.webp'
      const key = uploadType === 'thumb'
        ? 'user-123/obs-123/thumb_full.webp'
        : uploadType === 'original'
          ? 'user-123/obs-123/originals/42/source.webp'
          : fullKey
      const legacy = makeMockBucketStage2()
      const priv = makeMockBucketStage2()
      const originalFetch = globalThis.fetch
      globalThis.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : String(input?.url || '')
        if (url.includes('/rest/v1/profiles?')) return new Response(JSON.stringify([{
          is_pro: true, cloud_plan: 'pro', total_storage_bytes: 0,
          storage_used_bytes: 0, image_count: 0, is_banned: false,
        }]), { status: 200 })
        if (url.includes('/rest/v1/observation_images?') && init.method !== 'PATCH') {
          return new Response(JSON.stringify([{
            id: 42,
            storage_path: fullKey,
            original_storage_path: 'user-123/obs-123/originals/42/source.webp',
            canonical_bucket: 'legacy',
          }]), { status: 200 })
        }
        if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
          return new Response(JSON.stringify([{
            total_storage_bytes: 4, storage_used_bytes: 4, image_count: 1,
          }]), { status: 200 })
        }
        if (url.includes('/rest/v1/observation_images?id=eq.42') && init.method === 'PATCH') {
          return new Response(JSON.stringify([{}]), { status: 200 })
        }
        if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
        throw new Error(`Unexpected fetch: ${url}`)
      }
      try {
        const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'image/webp',
            'X-Sporely-Image-Id': '42',
            'X-Sporely-Upload-Variant': uploadType,
          },
          body: new TextEncoder().encode('DATA'),
        }), {
          ...TEST_ENV,
          MEDIA_STORAGE_MODE: 'private',
          MEDIA_BUCKET: legacy,
          PRIVATE_MEDIA_BUCKET: priv,
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
          SUPABASE_JWT_SECRET: jwtSecret,
        }, {})
        assert.equal(res.status, 201)
        assert.equal(priv._has(key), true)
        assert.equal(legacy._has(key), false)
      } finally { globalThis.fetch = originalFetch }
    })
  }
})

test('Stage2h: legacy full, thumb, and original uploads remain legacy-only', async t => {
  for (const uploadType of ['full', 'thumb', 'original']) {
    await t.test(uploadType, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const key = `user-123/obs-123/${uploadType}.webp`
      const legacy = makeMockBucketStage2()
      const restoreFetch = installProfileFetchMock({
        is_pro: true, cloud_plan: 'pro', total_storage_bytes: 0,
        storage_used_bytes: 0, image_count: 0, is_banned: false,
      })
      try {
        const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'image/webp',
            'X-Sporely-Upload-Variant': uploadType,
          },
          body: new TextEncoder().encode('LEGACY'),
        }), {
          ...TEST_ENV,
          MEDIA_STORAGE_MODE: 'legacy',
          MEDIA_BUCKET: legacy,
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
          SUPABASE_JWT_SECRET: jwtSecret,
        }, {})
        assert.equal(res.status, 201)
        assert.equal(legacy._has(key), true)
      } finally { restoreFetch() }
    })
  }
})

test('Stage2h: backfill-era private write does not double-count a legacy copy', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const key = 'user-123/obs-123/full.webp'
  const legacy = makeMockBucketStage2({
    [key]: { body: new TextEncoder().encode('LEGACY') },
  })
  const priv = makeMockBucketStage2()
  let storageDeltaCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) return new Response(JSON.stringify([{
      is_pro: true, cloud_plan: 'pro', total_storage_bytes: 6,
      storage_used_bytes: 6, image_count: 1, is_banned: false,
    }]), { status: 200 })
    if (url.includes('/rest/v1/observation_images?') && init.method !== 'PATCH') {
      return new Response(JSON.stringify([{
        id: 42, storage_path: key, canonical_bucket: 'legacy',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      storageDeltaCalls += 1
      return new Response(JSON.stringify([{
        total_storage_bytes: 6, storage_used_bytes: 6, image_count: 1,
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/observation_images?id=eq.42') && init.method === 'PATCH') {
      return new Response(JSON.stringify([{}]), { status: 200 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  try {
    const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/webp',
        'X-Sporely-Image-Id': '42',
        'X-Sporely-Upload-Variant': 'full',
      },
      body: new TextEncoder().encode('NEW!'),
    }), {
      ...TEST_ENV,
      MEDIA_STORAGE_MODE: 'private',
      MEDIA_BUCKET: legacy,
      PRIVATE_MEDIA_BUCKET: priv,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      SUPABASE_JWT_SECRET: jwtSecret,
    }, {})
    assert.equal(res.status, 201)
    assert.equal(storageDeltaCalls, 0)
    assert.equal(priv._has(key), true)
    assert.equal(legacy._has(key), true)
  } finally { globalThis.fetch = originalFetch }
})

test('Stage2h: private mosaic upload requires an identity', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
    total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/mosaic.webp', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'image/webp',
          'X-Sporely-Upload-Variant': 'spore_mosaic',
        },
        body: new TextEncoder().encode('MOSAIC'),
      }),
      {
        ...TEST_ENV,
        MEDIA_STORAGE_MODE: 'private',
        PRIVATE_MEDIA_BUCKET: makeMockBucketStage2(),
        MEDIA_BUCKET: makeMockBucketStage2(),
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      }, {},
    )
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'mosaic_id_required')
  } finally { restoreFetch() }
})

test('Stage2h: private mosaic upload fails closed without the private binding', async () => {
  const res = await worker.fetch(
    new Request('https://upload.sporely.no/upload/user-123/mosaic.webp', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer deliberately-unused',
        'Content-Type': 'image/webp',
        'X-Sporely-Mosaic-Id': '77',
        'X-Sporely-Upload-Variant': 'spore_mosaic',
      },
      body: new TextEncoder().encode('MOSAIC'),
    }),
    {
      ...TEST_ENV,
      MEDIA_STORAGE_MODE: 'private',
      MEDIA_BUCKET: makeMockBucketStage2(),
      PRIVATE_MEDIA_BUCKET: undefined,
    }, {},
  )
  assert.equal(res.status, 500)
  assert.equal((await res.json()).error, 'missing_private_bucket')
})

test('Stage2h: private mosaic upload validates its row and targets private storage', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const key = 'user-123/obs-123/spore_mosaic_v1_abcdef0123456789.webp'
  const legacy = makeMockBucketStage2()
  const priv = makeMockBucketStage2()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) return new Response(JSON.stringify([{
      is_pro: true, cloud_plan: 'pro', total_storage_bytes: 0,
      storage_used_bytes: 0, image_count: 0, is_banned: false,
    }]), { status: 200 })
    if (url.includes('/rest/v1/spore_measurement_mosaics?') && init.method !== 'PATCH') {
      return new Response(JSON.stringify([{
        id: 77, observation_id: 'obs-123',
        storage_key: 'user-123/obs-123/spore_mosaic_v1_old.webp',
        canonical_bucket: 'legacy',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      return new Response(JSON.stringify([{
        total_storage_bytes: 6, storage_used_bytes: 6, image_count: 0,
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/spore_measurement_mosaics?id=eq.77') && init.method === 'PATCH') {
      return new Response(JSON.stringify([{}]), { status: 200 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  try {
    const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/webp',
        'X-Sporely-Mosaic-Id': '77',
        'X-Sporely-Upload-Variant': 'spore_mosaic',
      },
      body: new TextEncoder().encode('MOSAIC'),
    }), {
      ...TEST_ENV,
      MEDIA_STORAGE_MODE: 'private',
      MEDIA_BUCKET: legacy,
      PRIVATE_MEDIA_BUCKET: priv,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      SUPABASE_JWT_SECRET: jwtSecret,
    }, {})
    assert.equal(res.status, 201)
    assert.equal(priv._has(key), true)
    assert.equal(legacy._has(key), false)
    assert.equal((await res.json()).key, key)
  } finally { globalThis.fetch = originalFetch }
})

test('Stage2h: failed mosaic finalization rolls back the actual private write target', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const key = 'user-123/obs-123/spore_mosaic_v1_deadbeef.webp'
  const priv = makeMockBucketStage2()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) return new Response(JSON.stringify([{
      is_pro: true, cloud_plan: 'pro', total_storage_bytes: 0,
      storage_used_bytes: 0, image_count: 0, is_banned: false,
    }]), { status: 200 })
    if (url.includes('/rest/v1/spore_measurement_mosaics?') && init.method !== 'PATCH') {
      return new Response(JSON.stringify([{
        id: 77, observation_id: 'obs-123', storage_key: key,
        canonical_bucket: 'legacy',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      return new Response(JSON.stringify([{
        total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0,
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/spore_measurement_mosaics?id=eq.77') && init.method === 'PATCH') {
      return new Response('failed', { status: 500 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  try {
    const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/webp',
        'X-Sporely-Mosaic-Id': '77',
        'X-Sporely-Upload-Variant': 'spore_mosaic',
      },
      body: new TextEncoder().encode('MOSAIC'),
    }), {
      ...TEST_ENV,
      MEDIA_STORAGE_MODE: 'private',
      MEDIA_BUCKET: makeMockBucketStage2(),
      PRIVATE_MEDIA_BUCKET: priv,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      SUPABASE_JWT_SECRET: jwtSecret,
    }, {})
    assert.equal(res.status, 500)
    assert.equal(priv._has(key), false)
  } finally { globalThis.fetch = originalFetch }
})


// ═══════════════════════════════════════════════════════════════════
// Stage 2a amendment (round 3) — /mm/ mosaic route, overwrite state
// machine preserves prior bytes on failure, integrity denial.
// ═══════════════════════════════════════════════════════════════════

test('Stage2a-r3: /mm/ rejects malformed mosaic_id with 404', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/abc?v=1'), baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a-r3: /mm/ requires ?v= (missing version → 404)', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/1'), baseDeliveryEnv(), {})
    assert.equal(res.status, 404)
  } finally { restore() }
})

test('Stage2a-r3: /mm/ hits media_authorize_mosaic_delivery (not the image RPC)', async () => {
  const seenPaths = []
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_mosaic_delivery', async ({ url }) => {
      seenPaths.push(url)
      return { status: 200, body: [{
        allowed: true, storage_key: 'u/o/mosaic.webp', canonical_bucket: 'legacy',
        media_version: 3, cache_class: 'public', reason: 'public',
      }] }
    }],
    ['/rest/v1/rpc/media_authorize_delivery', async ({ url }) => {
      seenPaths.push(url)
      return { status: 200, body: [{ allowed: false, reason: 'wrong_rpc' }] }
    }],
  ])
  const env = baseDeliveryEnv({
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/mosaic.webp': { body: new TextEncoder().encode('MOSAIC_BYTES') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/42?v=3'), env, {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'MOSAIC_BYTES')
    assert.equal(res.headers.get('Cache-Control'), 'no-store')
    assert.equal(seenPaths.length, 1)
    assert.match(seenPaths[0], /media_authorize_mosaic_delivery/,
      'must hit the mosaic RPC, not the image RPC')
  } finally { restore() }
})

test('Stage2a-r3: /mm/ obsolete version returns 404', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_mosaic_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_key: 'u/o/mosaic.webp', canonical_bucket: 'legacy',
      media_version: 5, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const env = baseDeliveryEnv({
    MEDIA_BUCKET: makeMockBucketStage2({
      'u/o/mosaic.webp': { body: new TextEncoder().encode('X') },
    }),
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/42?v=3'), env, {})
    assert.equal(res.status, 404, 'obsolete mosaic ?v= must deny')
  } finally { restore() }
})

test('/mm/ invalid_storage_namespace denial returns 404 and never reads a bucket', async () => {
  // Pins the database-only mosaic key-ownership fix: when the RPC denies a
  // row whose storage_key lies outside its owner's namespace, the Worker
  // must not touch R2 even if the foreign object exists.
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_mosaic_delivery', async () => ({ status: 200, body: [{
      allowed: false, storage_key: null, canonical_bucket: 'legacy',
      media_version: 3, cache_class: 'deny', reason: 'invalid_storage_namespace',
    }] })],
  ])
  const legacy = makeMockBucketStage2({
    'victim/o/mosaic.webp': { body: new TextEncoder().encode('VICTIM_BYTES') },
  })
  const priv = makeMockBucketStage2({
    'victim/o/mosaic.webp': { body: new TextEncoder().encode('VICTIM_BYTES') },
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/42?v=3'),
      baseDeliveryEnv({ MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv }), {})
    assert.equal(res.status, 404)
    assert.doesNotMatch(await res.text(), /VICTIM_BYTES/)
    assert.deepEqual(legacy.events, [], 'legacy bucket must not be read')
    assert.deepEqual(priv.events, [], 'private bucket must not be read')
  } finally { restore() }
})

test('Stage2h: /mm/ uses canonical role first and migration fallback second', async () => {
  const restore = installMockFetchStage2([
    ['/rest/v1/rpc/media_authorize_mosaic_delivery', async () => ({ status: 200, body: [{
      allowed: true, storage_key: 'u/o/mosaic.webp', canonical_bucket: 'private',
      media_version: 2, cache_class: 'public', reason: 'public',
    }] })],
  ])
  const priv = makeMockBucketStage2()
  const legacy = makeMockBucketStage2({
    'u/o/mosaic.webp': { body: new TextEncoder().encode('LEGACY_MOSAIC') },
  })
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/mm/42?v=2'),
      baseDeliveryEnv({ MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv }), {})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'LEGACY_MOSAIC')
    assert.equal(priv.events.find(event => event.op === 'get')?.key, 'u/o/mosaic.webp')
  } finally { restore() }
})

test('Stage2a-r3: /m/ rejects mosaic variant (no longer in allowlist)', async () => {
  const restore = installMockFetchStage2([])
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/m/1/mosaic?v=1'), baseDeliveryEnv(), {})
    assert.equal(res.status, 404, 'mosaic must not be a valid image variant')
  } finally { restore() }
})

// ── Overwrite state machine ─────────────────────────────────────────

test('Stage2a-r3: overwrite in private mode PROMOTES temp→final on success', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const priv = makeMockBucketStage2({
    'user-123/existing.webp': { body: new TextEncoder().encode('PRIOR_BYTES') },
  })

  const originalFetch = globalThis.fetch
  const patchCalls = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) {
      return new Response(JSON.stringify([{
        is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
        total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/observation_images?')) {
      // Row lookup for image_id validation.
      return new Response(JSON.stringify([{
        id: 42, storage_path: 'user-123/existing.webp', canonical_bucket: 'private',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      return new Response(JSON.stringify([{
        total_storage_bytes: 100, storage_used_bytes: 100, image_count: 1,
      }]), { status: 200 })
    }
    if (init?.method === 'PATCH' && url.includes('/rest/v1/observation_images?id=eq.42')) {
      patchCalls.push('canonical_bucket_patch')
      return new Response(JSON.stringify([{}]), { status: 200 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }

  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/existing.webp', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'image/webp',
          'Content-Length': '3',
          'X-Sporely-Image-Id': '42',
          'X-Sporely-Upload-Variant': 'full',
        },
        body: new TextEncoder().encode('NEW'),
      }),
      {
        ...TEST_ENV,
        MEDIA_STORAGE_MODE: 'private',
        PRIVATE_MEDIA_BUCKET: priv,
        MEDIA_BUCKET: makeMockBucketStage2(),
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 201, 'successful overwrite must promote and return 201')
    // After promotion, the final key holds the NEW bytes.
    const final = await priv.get('user-123/existing.webp')
    assert.equal(new TextDecoder().decode(await final.body), 'NEW',
      'final key must now hold the new bytes after promotion')
  } finally { globalThis.fetch = originalFetch }
})

test('Stage2a-r3: overwrite in private mode PRESERVES prior bytes when canonical_bucket PATCH fails',
  async () => {
    const { jwtSecret, token } = createWorkerAuthToken()
    const priv = makeMockBucketStage2({
      'user-123/existing.webp': { body: new TextEncoder().encode('PRIOR_BYTES_INTACT') },
    })

    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input?.url || '')
      if (url.includes('/rest/v1/profiles?')) {
        return new Response(JSON.stringify([{
          is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
          total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
        }]), { status: 200 })
      }
      if (url.includes('/rest/v1/observation_images?')) {
        // For the row-lookup GET, return a matching row. For the PATCH,
        // return a failure to trigger rollback.
        if (init?.method === 'PATCH') {
          return new Response('rpc error', { status: 500 })
        }
        return new Response(JSON.stringify([{
          id: 42, storage_path: 'user-123/existing.webp', canonical_bucket: 'legacy',
        }]), { status: 200 })
      }
      if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
        return new Response(JSON.stringify([{
          total_storage_bytes: 100, storage_used_bytes: 100, image_count: 1,
        }]), { status: 200 })
      }
      if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
      throw new Error(`Unexpected fetch: ${url}`)
    }
    try {
      const res = await worker.fetch(
        new Request('https://upload.sporely.no/upload/user-123/existing.webp', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'image/webp',
            'Content-Length': '4',
            'X-Sporely-Image-Id': '42',
            'X-Sporely-Upload-Variant': 'full',
          },
          body: new TextEncoder().encode('BAD!'),
        }),
        {
          ...TEST_ENV,
          MEDIA_STORAGE_MODE: 'private',
          PRIVATE_MEDIA_BUCKET: priv,
          MEDIA_BUCKET: makeMockBucketStage2(),
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
          SUPABASE_JWT_SECRET: jwtSecret,
        },
        {},
      )
      assert.equal(res.status, 500,
        'canonical_bucket PATCH failure surfaces as 500')
      // Prior bytes must be intact — no promotion occurred.
      const final = await priv.get('user-123/existing.webp')
      const raw = new TextDecoder().decode(await final.body)
      assert.equal(raw, 'PRIOR_BYTES_INTACT',
        'prior bytes destroyed by rejected overwrite (invariant violated)')
    } finally { globalThis.fetch = originalFetch }
  })

function installLegacyOverwriteFetchMock({ failTally = false } = {}) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    if (url.includes('/rest/v1/profiles?')) {
      return new Response(JSON.stringify([{
        is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
        total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      if (failTally) return new Response('tally error', { status: 500 })
      return new Response(JSON.stringify([{
        total_storage_bytes: 100, storage_used_bytes: 100, image_count: 1,
      }]), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }
  return () => { globalThis.fetch = originalFetch }
}

function legacyOverwriteRequest(token, body) {
  return new Request('https://upload.sporely.no/upload/user-123/existing.webp', {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'image/webp',
      'Content-Length': String(body.length),
      'X-Sporely-Upload-Variant': 'full',
    },
    body: new TextEncoder().encode(body),
  })
}

test('overwrite in legacy mode PRESERVES prior bytes when the storage tally fails', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacy = makeMockBucketStage2({
    'user-123/existing.webp': { body: new TextEncoder().encode('PRIOR_BYTES_INTACT') },
  })
  const restore = installLegacyOverwriteFetchMock({ failTally: true })
  try {
    const res = await worker.fetch(
      legacyOverwriteRequest(token, 'LONGER_NEW_BYTES_THAN_BEFORE'),
      legacyUploadEnv(jwtSecret, legacy),
      {},
    )
    assert.equal(res.status, 500)
    assert.equal(legacy._has('user-123/existing.webp'), true,
      'a failed legacy overwrite must not delete the previous object')
    const final = await legacy.get('user-123/existing.webp')
    assert.equal(new TextDecoder().decode(await final.body), 'PRIOR_BYTES_INTACT')
    const putKeys = legacy.events.filter(event => event.op === 'put').map(event => event.key)
    assert.equal(putKeys.length, 1)
    assert.match(putKeys[0], /^user-123\/existing\.webp\.pending-[0-9a-f]{32}$/)
    assert.equal(legacy._has(putKeys[0]), false, 'the temp key must be removed')
  } finally { restore() }
})

test('overwrite in legacy mode PROMOTES temp→final on success', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacy = makeMockBucketStage2({
    'user-123/existing.webp': { body: new TextEncoder().encode('PRIOR') },
  })
  const restore = installLegacyOverwriteFetchMock()
  try {
    const res = await worker.fetch(
      legacyOverwriteRequest(token, 'NEW'),
      legacyUploadEnv(jwtSecret, legacy),
      {},
    )
    assert.equal(res.status, 201)
    const final = await legacy.get('user-123/existing.webp')
    assert.equal(new TextDecoder().decode(await final.body), 'NEW')
    const tempKeys = legacy.events
      .filter(event => event.op === 'put' && event.key.includes('.pending-'))
      .map(event => event.key)
    assert.equal(tempKeys.length, 1)
    assert.equal(legacy._has(tempKeys[0]), false, 'the temp key must be removed')
  } finally { restore() }
})

// ── DELETE /upload/<key> attempts both legacy + private buckets ───────

function makeTrackedBucket(entries = {}) {
  const store = new Map(Object.entries(entries))
  const events = []
  return {
    events,
    head: async key => {
      events.push({ op: 'head', key })
      if (!store.has(key)) return null
      return { size: store.get(key).size }
    },
    delete: async key => {
      events.push({ op: 'delete', key })
      store.delete(key)
    },
    _has: key => store.has(key),
  }
}

test('DELETE /upload/<key>: removes from BOTH legacy and private buckets when both are bound', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const storageDeltas = []
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 3000,
    storage_used_bytes: 3000,
    image_count: 3,
    is_banned: false,
  }, null, delta => storageDeltas.push(delta))
  const legacyBucket = makeTrackedBucket({ 'user-123/a/full.webp': { size: 1000 } })
  const privateBucket = makeTrackedBucket({ 'user-123/a/full.webp': { size: 500 } })

  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/a/full.webp', {
        method: 'DELETE',
        headers: {
          Origin: 'https://localhost',
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacyBucket,
        PRIVATE_MEDIA_BUCKET: privateBucket,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.buckets.legacy, true)
    assert.equal(body.buckets.private, true)
    // Both buckets received a delete call.
    assert.ok(legacyBucket.events.some(e => e.op === 'delete' && e.key === 'user-123/a/full.webp'))
    assert.ok(privateBucket.events.some(e => e.op === 'delete' && e.key === 'user-123/a/full.webp'))
    assert.equal(legacyBucket._has('user-123/a/full.webp'), false)
    assert.equal(privateBucket._has('user-123/a/full.webp'), false)
    assert.deepEqual(storageDeltas, [{
      p_user_id: 'user-123',
      p_storage_delta: -1000,
      p_image_delta: -1,
    }], 'dual physical copies count as one logical object')
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: works when object lives ONLY in the private bucket', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 500,
    storage_used_bytes: 500,
    image_count: 1,
    is_banned: false,
  })
  const legacyBucket = makeTrackedBucket()
  const privateBucket = makeTrackedBucket({ 'user-123/a/full.webp': { size: 500 } })

  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/a/full.webp', {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacyBucket,
        PRIVATE_MEDIA_BUCKET: privateBucket,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.buckets.legacy, false)
    assert.equal(body.buckets.private, true)
    assert.equal(privateBucket._has('user-123/a/full.webp'), false)
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: works when object lives ONLY in the legacy bucket', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: false,
    cloud_plan: 'free',
    storage_quota_bytes: null,
    total_storage_bytes: 1000,
    storage_used_bytes: 1000,
    image_count: 1,
    is_banned: false,
  })
  const legacyBucket = makeTrackedBucket({ 'user-123/legacy/full.webp': { size: 1000 } })
  const privateBucket = makeTrackedBucket()

  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/legacy/full.webp', {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacyBucket,
        PRIVATE_MEDIA_BUCKET: privateBucket,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.buckets.legacy, true)
    assert.equal(body.buckets.private, false)
    assert.equal(legacyBucket._has('user-123/legacy/full.webp'), false)
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: missing-from-both is a 200 no-op (idempotent for account deletion retry)', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: false,
    cloud_plan: 'free',
    storage_quota_bytes: null,
    total_storage_bytes: 0,
    storage_used_bytes: 0,
    image_count: 0,
    is_banned: false,
  })
  const legacyBucket = makeTrackedBucket()
  const privateBucket = makeTrackedBucket()

  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/user-123/nope.webp', {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacyBucket,
        PRIVATE_MEDIA_BUCKET: privateBucket,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.buckets.legacy, false)
    assert.equal(body.buckets.private, false)
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: refuses when NEITHER bucket binding is configured', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const res = await worker.fetch(
    new Request('https://upload.sporely.no/upload/user-123/a.webp', {
      method: 'DELETE',
      headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
    }),
    {
      ...TEST_ENV,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      SUPABASE_JWT_SECRET: jwtSecret,
    },
    {},
  )
  assert.equal(res.status, 500)
  const body = await res.json()
  assert.equal(body.error, 'missing_bucket')
})

test('DELETE /upload/<key>: still enforces key must start with authenticated user id', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock({
    is_pro: false, cloud_plan: 'free', storage_quota_bytes: null,
    total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
  })
  const legacyBucket = makeTrackedBucket({ 'other-user/foo.webp': { size: 1 } })
  const privateBucket = makeTrackedBucket()
  try {
    const res = await worker.fetch(
      new Request('https://upload.sporely.no/upload/other-user/foo.webp', {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacyBucket,
        PRIVATE_MEDIA_BUCKET: privateBucket,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error, 'key_not_allowed')
    // Ensure no delete was issued to either bucket.
    assert.equal(legacyBucket.events.filter(e => e.op === 'delete').length, 0)
    assert.equal(privateBucket.events.filter(e => e.op === 'delete').length, 0)
  } finally { restoreFetch() }
})

test('deleteMediaObjectCopies: full, thumb, original, and mosaic keys use the same dual-bucket contract', async () => {
  for (const key of [
    'user-123/obs/full.webp',
    'user-123/obs/thumb_full.webp',
    'user-123/obs/originals/42/source.heic',
    'user-123/obs/spore_mosaic_v1_hash.webp',
  ]) {
    const legacy = makeTrackedBucket({ [key]: { size: 40 } })
    const priv = makeTrackedBucket({ [key]: { size: 40 } })
    const result = await deleteMediaObjectCopies({
      MEDIA_STORAGE_MODE: 'legacy',
      MEDIA_BUCKET: legacy,
      PRIVATE_MEDIA_BUCKET: priv,
    }, key)

    assert.equal(result.ok, true, key)
    assert.equal(result.logicalBytes, 40, key)
    assert.equal(legacy._has(key), false, key)
    assert.equal(priv._has(key), false, key)
  }
})

test('DELETE /upload/<key>: reports a configured private-bucket failure after attempting legacy cleanup', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const storageDeltas = []
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 100,
    storage_used_bytes: 100,
    image_count: 1,
    is_banned: false,
  }, null, delta => storageDeltas.push(delta))
  const key = 'user-123/obs/full.webp'
  const legacy = makeTrackedBucket({ [key]: { size: 100 } })
  const priv = makeTrackedBucket({ [key]: { size: 100 } })
  priv.delete = async deleteKey => {
    priv.events.push({ op: 'delete', key: deleteKey })
    throw Object.assign(new Error('temporary failure'), { code: 'R2_TEMPORARY' })
  }

  try {
    const res = await worker.fetch(
      new Request(`https://upload.sporely.no/upload/${key}`, {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }),
      {
        ...TEST_ENV,
        MEDIA_BUCKET: legacy,
        PRIVATE_MEDIA_BUCKET: priv,
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_JWT_SECRET: jwtSecret,
      },
      {},
    )
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.equal(body.error, 'media_delete_partial_failure')
    assert.equal(body.details.targets.find(target => target.role === 'private').phase, 'delete')
    assert.equal(legacy._has(key), false)
    assert.equal(priv._has(key), true)
    assert.deepEqual(storageDeltas, [], 'quota waits until all configured copies are removed')
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: an idempotent retry does not decrement quota twice', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const storageDeltas = []
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 100,
    storage_used_bytes: 100,
    image_count: 1,
    is_banned: false,
  }, null, delta => storageDeltas.push(delta))
  const key = 'user-123/obs/full.webp'
  const legacy = makeTrackedBucket({ [key]: { size: 100 } })
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: legacy,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
  }
  const request = () => new Request(`https://upload.sporely.no/upload/${key}`, {
    method: 'DELETE',
    headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
  })

  try {
    assert.equal((await worker.fetch(request(), env, {})).status, 200)
    assert.equal((await worker.fetch(request(), env, {})).status, 200)
    assert.equal(storageDeltas.length, 1)
    assert.equal(storageDeltas[0].p_storage_delta, -100)
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: thumb, preserved original, and mosaic release bytes without decrementing logical image_count', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const storageDeltas = []
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 300,
    storage_used_bytes: 300,
    image_count: 1,
    is_banned: false,
  }, null, delta => storageDeltas.push(delta))
  const keys = [
    'user-123/obs/thumb_full.webp',
    'user-123/obs/originals/42/source.heic',
    'user-123/obs/spore_mosaic_v1_hash.webp',
  ]
  const bucket = makeTrackedBucket(Object.fromEntries(keys.map(key => [key, { size: 100 }])))
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: bucket,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
  }

  try {
    for (const key of keys) {
      const res = await worker.fetch(new Request(`https://upload.sporely.no/upload/${key}`, {
        method: 'DELETE',
        headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
      }), env, {})
      assert.equal(res.status, 200)
    }
    assert.deepEqual(storageDeltas.map(delta => delta.p_storage_delta), [-100, -100, -100])
    assert.deepEqual(storageDeltas.map(delta => delta.p_image_delta), [0, 0, 0])
  } finally { restoreFetch() }
})

test('DELETE /upload/<key>: retry after quota-finalize failure uses the pre-delete byte snapshot exactly once', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const storageDeltas = []
  const restoreFetch = installProfileFetchMock({
    is_pro: true,
    cloud_plan: 'pro',
    storage_quota_bytes: null,
    total_storage_bytes: 100,
    storage_used_bytes: 100,
    image_count: 1,
    is_banned: false,
  }, null, delta => storageDeltas.push(delta), { failFinalizeOnce: true })
  const key = 'user-123/obs/full.webp'
  const bucket = makeTrackedBucket({ [key]: { size: 100 } })
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: bucket,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
  }
  const request = () => new Request(`https://upload.sporely.no/upload/${key}`, {
    method: 'DELETE',
    headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` },
  })

  try {
    const first = await worker.fetch(request(), env, {})
    assert.equal(first.status, 500)
    assert.equal((await first.json()).error, 'media_delete_accounting_finalize_failed')
    assert.equal(bucket._has(key), false)

    assert.equal((await worker.fetch(request(), env, {})).status, 200)
    assert.deepEqual(storageDeltas, [{
      p_user_id: 'user-123',
      p_storage_delta: -100,
      p_image_delta: -1,
    }])
  } finally { restoreFetch() }
})

// ── Artsorakel hotfix regression tests ──────────────────────────────────────

function installArtsorakelUpstreamMock(handler) {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    calls.push({ url, init })
    return handler({ url, init })
  }
  return {
    calls,
    restore() { globalThis.fetch = originalFetch },
  }
}

test('POST /artsorakel forwards to https://ai.artsdatabanken.no/identify with bearer token', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async () => new Response(
    JSON.stringify({ predictions: [] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  ))
  const env = {
    ...TEST_ENV,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    ARTSORAKEL_API_TOKEN: 'test-secret-token',
  }
  const boundary = '----sporely-test-boundary'
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="application"\r\n\r\nSporely\r\n--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\nJPEGDATA\r\n--${boundary}--\r\n`
  const request = new Request('https://upload.sporely.no/artsorakel', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'X-App-Name': 'Sporely',
      'X-App-Version': '1.2.3',
    },
    body,
  })

  try {
    const response = await worker.fetch(request, env, {})
    assert.equal(response.status, 200)
    assert.equal(upstream.calls.length, 1)
    assert.equal(upstream.calls[0].url, 'https://ai.artsdatabanken.no/identify')
    const headers = new Headers(upstream.calls[0].init.headers)
    assert.equal(headers.get('Authorization'), 'Bearer test-secret-token')
    assert.ok(String(headers.get('Content-Type') || '').startsWith('multipart/form-data'))
    assert.equal(headers.get('X-App-Name'), 'Sporely')
    assert.equal(headers.get('X-App-Version'), '1.2.3')
    // The client's Supabase bearer must not be forwarded upstream.
    assert.notEqual(headers.get('Authorization'), `Bearer ${token}`)
    // Multipart body preserved verbatim.
    const forwarded = Buffer.from(upstream.calls[0].init.body).toString('utf8')
    assert.ok(forwarded.includes('name="application"'))
    assert.ok(forwarded.includes('Sporely'))
    assert.ok(forwarded.includes('name="image"'))
  } finally { upstream.restore() }
})

test('POST /artsorakel fails cleanly when ARTSORAKEL_API_TOKEN is missing and never calls upstream', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async () => {
    throw new Error('upstream must not be called')
  })
  const env = {
    ...TEST_ENV,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    // ARTSORAKEL_API_TOKEN intentionally unset.
  }
  const request = new Request('https://upload.sporely.no/artsorakel', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'multipart/form-data; boundary=x',
    },
    body: '--x--\r\n',
  })

  try {
    const response = await worker.fetch(request, env, {})
    assert.equal(response.status, 500)
    const payload = await response.json()
    assert.equal(payload.error, 'artsorakel_token_missing')
    assert.equal(upstream.calls.length, 0)
    // Token value never appears anywhere in the response.
    const raw = JSON.stringify(payload)
    assert.equal(raw.includes('Bearer'), false)
  } finally { upstream.restore() }
})

test('POST /artsorakel does not leak ARTSORAKEL_API_TOKEN in responses or error bodies', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const secret = 'super-secret-artsorakel-token-xyz'
  const upstream = installArtsorakelUpstreamMock(async () => new Response(
    'echo: no leaks',
    { status: 502, headers: { 'Content-Type': 'text/plain' } },
  ))
  const env = {
    ...TEST_ENV,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    ARTSORAKEL_API_TOKEN: secret,
  }
  const request = new Request('https://upload.sporely.no/artsorakel', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'multipart/form-data; boundary=x',
    },
    body: '--x--\r\n',
  })

  try {
    const response = await worker.fetch(request, env, {})
    const text = await response.text()
    assert.equal(text.includes(secret), false)
  } finally { upstream.restore() }
})

test('POST /artsorakel/media builds a multipart form with image+application and bearer token', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async ({ url }) => {
    if (url.includes('/rest/v1/observation_images')) {
      return new Response(JSON.stringify([{ observation_id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/rest/v1/observations')) {
      return new Response(JSON.stringify([{ id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ predictions: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  })

  const mediaBucket = {
    head: async () => ({ size: 12, httpMetadata: { contentType: 'image/jpeg' } }),
    get: async () => ({
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  }

  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: mediaBucket,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_SERVICE_ROLE_KEY: 'srk',
    ARTSORAKEL_API_TOKEN: 'media-token',
  }
  const request = new Request('https://upload.sporely.no/artsorakel/media', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-App-Name': 'Sporely',
      'X-App-Version': '9.9.9',
    },
    body: JSON.stringify({ keys: ['user-123/obs/full.jpg'], variant: 'medium' }),
  })

  try {
    const response = await worker.fetch(request, env, {})
    assert.equal(response.status, 200)
    const upstreamCalls = upstream.calls.filter(call => call.url === 'https://ai.artsdatabanken.no/identify')
    assert.equal(upstreamCalls.length >= 1, true)
    const headers = new Headers(upstreamCalls[0].init.headers)
    assert.equal(headers.get('Authorization'), 'Bearer media-token')
    assert.equal(headers.get('X-App-Name'), 'Sporely')
    assert.equal(headers.get('X-App-Version'), '9.9.9')
    const form = upstreamCalls[0].init.body
    assert.ok(form instanceof FormData)
    assert.equal(form.get('application'), 'Sporely')
    assert.ok(form.get('image'))
  } finally { upstream.restore() }
})

test('POST /artsorakel/media fails cleanly when ARTSORAKEL_API_TOKEN is missing', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async ({ url }) => {
    if (url.startsWith('https://ai.artsdatabanken.no')) {
      throw new Error('upstream must not be called')
    }
    return new Response('[]', {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  })
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: { head: async () => null, get: async () => null },
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_SERVICE_ROLE_KEY: 'srk',
  }
  const request = new Request('https://upload.sporely.no/artsorakel/media', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ keys: ['user-123/obs/full.jpg'], variant: 'medium' }),
  })

  try {
    const response = await worker.fetch(request, env, {})
    assert.equal(response.status, 500)
    const payload = await response.json()
    assert.equal(payload.error, 'artsorakel_token_missing')
    assert.equal(
      upstream.calls.some(call => call.url.startsWith('https://ai.artsdatabanken.no')),
      false,
    )
  } finally { upstream.restore() }
})

test('POST /artsorakel/media validates latitude/longitude and forwards rounded pair upstream', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async ({ url }) => {
    if (url.includes('/rest/v1/observation_images')) {
      return new Response(JSON.stringify([{ observation_id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/rest/v1/observations')) {
      return new Response(JSON.stringify([{ id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ predictions: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  })
  const mediaBucket = {
    head: async () => ({ size: 12, httpMetadata: { contentType: 'image/jpeg' } }),
    get: async () => ({
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  }
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: mediaBucket,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_SERVICE_ROLE_KEY: 'srk',
    ARTSORAKEL_API_TOKEN: 'media-token',
  }
  const request = new Request('https://upload.sporely.no/artsorakel/media', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      keys: ['user-123/obs/full.jpg'],
      variant: 'medium',
      latitude: 59.9139,
      longitude: 10.7522,
    }),
  })

  try {
    const response = await worker.fetch(request, env, {})
    assert.equal(response.status, 200)
    const upstreamCalls = upstream.calls.filter(call => call.url === 'https://ai.artsdatabanken.no/identify')
    assert.equal(upstreamCalls.length >= 1, true)
    const form = upstreamCalls[0].init.body
    assert.equal(form.get('latitude'), '59.9')
    assert.equal(form.get('longitude'), '10.8')
  } finally { upstream.restore() }
})

test('POST /artsorakel/media omits both coordinates when only one is supplied or values are out of range', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const upstream = installArtsorakelUpstreamMock(async ({ url }) => {
    if (url.includes('/rest/v1/observation_images')) {
      return new Response(JSON.stringify([{ observation_id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/rest/v1/observations')) {
      return new Response(JSON.stringify([{ id: 'obs-1' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ predictions: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  })
  const mediaBucket = {
    head: async () => ({ size: 12, httpMetadata: { contentType: 'image/jpeg' } }),
    get: async () => ({
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  }
  const env = {
    ...TEST_ENV,
    MEDIA_BUCKET: mediaBucket,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_SERVICE_ROLE_KEY: 'srk',
    ARTSORAKEL_API_TOKEN: 'media-token',
  }

  const bodies = [
    { keys: ['user-123/obs/full.jpg'], latitude: 59.9139 },
    { keys: ['user-123/obs/full.jpg'], longitude: 10.7522 },
    { keys: ['user-123/obs/full.jpg'], latitude: 95, longitude: 10 },
    { keys: ['user-123/obs/full.jpg'], latitude: 'nope', longitude: 10 },
    { keys: ['user-123/obs/full.jpg'] },
  ]

  try {
    for (const body of bodies) {
      const request = new Request('https://upload.sporely.no/artsorakel/media', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      const response = await worker.fetch(request, env, {})
      assert.equal(response.status, 200)
    }
    const upstreamCalls = upstream.calls.filter(call => call.url === 'https://ai.artsdatabanken.no/identify')
    assert.ok(upstreamCalls.length >= bodies.length)
    for (const call of upstreamCalls) {
      assert.equal(call.init.body.get('latitude'), null)
      assert.equal(call.init.body.get('longitude'), null)
    }
  } finally { upstream.restore() }
})

// ── HEAD /upload/<key> tests ─────────────────────────────────────

function buildHeadRequest(key, token, origin = 'https://localhost') {
  return new Request(`https://upload.sporely.no/upload/${key}`, {
    method: 'HEAD',
    headers: {
      Origin: origin,
      Authorization: `Bearer ${token}`,
    },
  })
}

function makeHeadEnv(bucketEntries = {}, overrides = {}) {
  const bucket = makeTrackedBucket(bucketEntries)
  return {
    ...TEST_ENV,
    SUPABASE_JWT_SECRET: 'worker-test-secret',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    MEDIA_STORAGE_MODE: 'legacy',
    MEDIA_BUCKET: bucket,
    ...overrides,
    _bucket: bucket,
  }
}

test('HEAD /upload/<key>: authorized HEAD on existing object → 200 no body', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const env = makeHeadEnv({ 'user-123/obs/0_000.webp': { size: 1234 } })
  env.SUPABASE_JWT_SECRET = jwtSecret

  const res = await worker.fetch(buildHeadRequest('user-123/obs/0_000.webp', token), env, {})

  assert.equal(res.status, 200)
  // HEAD responses must not have a body
  const text = await res.text()
  assert.equal(text, '')
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
})

test('HEAD /upload/<key>: authorized HEAD on missing object → 404 media_not_found via header', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const env = makeHeadEnv({} /* empty bucket */)
  env.SUPABASE_JWT_SECRET = jwtSecret

  const res = await worker.fetch(buildHeadRequest('user-123/obs/0_000.webp', token), env, {})

  assert.equal(res.status, 404)
  assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_not_found')
  // The header only reaches browser/WebView JavaScript if CORS exposes it.
  // Without this the client sees a 404 with a null error code and treats the
  // failure as ambiguous, head-of-line blocking the upload queue.
  assert.ok(
    headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
    'missing-object 404 must expose X-Sporely-Error-Code to cross-origin JS',
  )
})

test('HEAD /upload/<key>: error responses expose the error code header for every allowed origin', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()

  for (const origin of ['https://localhost', 'https://app.sporely.no']) {
    const env = makeHeadEnv({} /* empty bucket */)
    env.SUPABASE_JWT_SECRET = jwtSecret

    const res = await worker.fetch(
      buildHeadRequest('user-123/obs/0_000.webp', token, origin),
      env,
      {},
    )

    assert.equal(res.status, 404)
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), origin)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_not_found')
    assert.ok(
      headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
      `origin ${origin} must receive Access-Control-Expose-Headers`,
    )
  }
})

test('HEAD /upload/<key>: successful HEAD also exposes the error code header', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const env = makeHeadEnv({ 'user-123/obs/0_000.webp': { size: 1234 } })
  env.SUPABASE_JWT_SECRET = jwtSecret

  const res = await worker.fetch(buildHeadRequest('user-123/obs/0_000.webp', token), env, {})

  assert.equal(res.status, 200)
  assert.ok(
    headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
  )
})

test('HEAD /upload/<key>: unauthenticated HEAD (no bearer) → 401', async () => {
  const env = makeHeadEnv({ 'user-123/obs/0_000.webp': { size: 100 } })

  const res = await worker.fetch(
    new Request('https://upload.sporely.no/upload/user-123/obs/0_000.webp', {
      method: 'HEAD',
      headers: { Origin: 'https://localhost' },
      // no Authorization header
    }),
    env,
    {},
  )

  assert.equal(res.status, 401)
  assert.equal(res.headers.get('X-Sporely-Error-Code'), 'missing_token')
  assert.ok(
    headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
  )
})

test('HEAD /upload/<key>: foreign owner key → 403 (no existence disclosure)', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()  // sub = user-123
  const env = makeHeadEnv({ 'other-user/obs/0_000.webp': { size: 100 } })
  env.SUPABASE_JWT_SECRET = jwtSecret

  // canReadMediaKey queries Supabase to check ownership; return empty arrays
  // to confirm user-123 does not own the key under other-user/.
  const restoreFetch = installMockFetchStage2([
    ['/rest/v1/observation_images', () => ({ body: [] })],
    ['/rest/v1/observations', () => ({ body: [] })],
  ])
  try {
    const res = await worker.fetch(buildHeadRequest('other-user/obs/0_000.webp', token), env, {})

    assert.equal(res.status, 403)
    // Must not reveal existence
    assert.notEqual(res.headers.get('X-Sporely-Error-Code'), 'media_not_found')
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'key_not_allowed')
    assert.ok(
      headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
    )
  } finally {
    restoreFetch()
  }
})

test('HEAD /upload/<key>: route-level 404 (unknown path) returns not_found code', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const env = makeHeadEnv({})
  env.SUPABASE_JWT_SECRET = jwtSecret

  const res = await worker.fetch(
    new Request('https://upload.sporely.no/nonexistent-route', {
      method: 'HEAD',
      headers: {
        Origin: 'https://localhost',
        Authorization: `Bearer ${token}`,
      },
    }),
    env,
    {},
  )

  assert.equal(res.status, 404)
  // A route-level 404 must stay distinguishable from a missing object: the
  // client only treats media_not_found as "safe to re-upload".
  assert.equal(res.headers.get('X-Sporely-Error-Code'), 'not_found')
  assert.ok(
    headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
  )
})

test('HEAD /upload/<key>: HEAD is included in allowed methods', async () => {
  const res = await worker.fetch(
    new Request('https://upload.sporely.no/upload/user-123/obs/0.webp', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'HEAD',
      },
    }),
    { ...TEST_ENV },
    {},
  )

  assert.equal(res.status, 204)
  const methods = headerList(res.headers.get('Access-Control-Allow-Methods'))
  assert.ok(methods.includes('head'), 'HEAD must be in Access-Control-Allow-Methods')
  assert.ok(
    headerList(res.headers.get('Access-Control-Expose-Headers')).includes('x-sporely-error-code'),
  )
})

test('HEAD /upload/<key>: works for legacy bucket in legacy mode', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacyBucket = makeTrackedBucket({ 'user-123/obs/0.webp': { size: 500 } })
  const env = {
    ...TEST_ENV,
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    MEDIA_STORAGE_MODE: 'legacy',
    MEDIA_BUCKET: legacyBucket,
  }

  const res = await worker.fetch(buildHeadRequest('user-123/obs/0.webp', token), env, {})
  assert.equal(res.status, 200)
  assert.ok(legacyBucket.events.some(e => e.op === 'head'))
})

test('HEAD /upload/<key>: works for private bucket in private mode', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const privateBucket = makeTrackedBucket({ 'user-123/obs/0.webp': { size: 500 } })
  const env = {
    ...TEST_ENV,
    SUPABASE_JWT_SECRET: jwtSecret,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    MEDIA_STORAGE_MODE: 'private',
    PRIVATE_MEDIA_BUCKET: privateBucket,
  }

  const res = await worker.fetch(buildHeadRequest('user-123/obs/0.webp', token), env, {})
  assert.equal(res.status, 200)
  assert.ok(privateBucket.events.some(e => e.op === 'head'))
})

function legacyUploadEnv(jwtSecret, mediaBucket) {
  return {
    ...TEST_ENV,
    MEDIA_STORAGE_MODE: 'legacy',
    MEDIA_BUCKET: mediaBucket,
    MEDIA_PUBLIC_BASE_URL: 'https://media.sporely.no',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
  }
}

const PRO_PROFILE = {
  is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
  total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
}

test('normalizeUploadContentType refuses missing, octet-stream, SVG, XML and malformed types', () => {
  assert.equal(normalizeUploadContentType('image/webp'), 'image/webp')
  assert.equal(normalizeUploadContentType('IMAGE/JPEG; charset=binary'), 'image/jpeg')
  assert.equal(normalizeUploadContentType('image/tiff'), 'image/tiff')
  assert.equal(normalizeUploadContentType('image/heic'), 'image/heic')
  for (const refused of [
    '', null, undefined, 'application/octet-stream', 'Application/Octet-Stream; x=1',
    'image/svg+xml', 'image/SVG+XML; charset=utf-8', 'image/svg', 'image/x-svg',
    'image/vnd.xml', 'text/html', 'image/png, text/html', 'image/', 'image',
    'application/xml', 'image/png text/html',
  ]) {
    assert.equal(normalizeUploadContentType(refused), null, refused)
  }
})

test('uploads with an SVG content type are refused before any write', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  let puts = 0
  try {
    for (const contentType of ['image/svg+xml', 'image/svg+xml; charset=utf-8', 'text/html', 'application/octet-stream']) {
      const response = await worker.fetch(
        buildUploadRequest({
          token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
          cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 100,
          sourceHeight: 100, storedWidth: 100, storedHeight: 100, contentType,
        }),
        legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => { puts += 1; return {} } }),
        {},
      )
      const payload = await response.json()
      assert.equal(response.status, 415, contentType)
      assert.equal(payload.error, 'unsupported_media_type')
    }
    assert.equal(puts, 0)
  } finally { restoreFetch() }
})

test('thumbnail uploads above the thumbnail byte cap are refused', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  let puts = 0
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: THUMB_UPLOAD_BYTE_CAP + 1, uploadMode: 'reduced', uploadVariant: 'thumb',
        cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 4000,
        sourceHeight: 3000, storedWidth: 400, storedHeight: 300,
      }),
      legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => { puts += 1; return {} } }),
      {},
    )
    const payload = await response.json()
    assert.equal(response.status, 413)
    assert.equal(payload.error, 'image_too_large_for_plan')
    assert.equal(payload.details.reason, 'thumb_byte_cap')
    assert.equal(payload.details.planByteCap, THUMB_UPLOAD_BYTE_CAP)
    assert.equal(puts, 0)
  } finally { restoreFetch() }
})

test('thumbnail uploads at the thumbnail byte cap still succeed', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: THUMB_UPLOAD_BYTE_CAP, uploadMode: 'reduced', uploadVariant: 'thumb',
        cloudPlan: 'free', qualityProfile: 'standard', sourceWidth: 4000,
        sourceHeight: 3000, storedWidth: 400, storedHeight: 300,
      }),
      legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => ({ etag: 'thumb-etag' }) }),
      {},
    )
    assert.equal(response.status, 201)
  } finally { restoreFetch() }
})

test('legacy uploads store the Worker Cache-Control, not the client value', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  const stored = []
  try {
    const request = buildUploadRequest({
      token, bodyBytes: 1234, uploadMode: 'full', uploadVariant: 'full',
      cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 100,
      sourceHeight: 100, storedWidth: 100, storedHeight: 100,
      contentType: 'image/webp; charset=binary',
    })
    const headers = new Headers(request.headers)
    headers.set('Cache-Control', 'public, max-age=1, s-maxage=99999999')
    const response = await worker.fetch(
      new Request(request.url, { method: 'PUT', headers, body: Buffer.alloc(1234, 1) }),
      legacyUploadEnv(jwtSecret, {
        head: async () => null,
        put: async (key, body, options) => { stored.push(options.httpMetadata); return { etag: 'e' } },
      }),
      {},
    )
    assert.equal(response.status, 201)
    assert.deepEqual(stored, [{
      contentType: 'image/webp',
      cacheControl: 'public, max-age=31536000, immutable',
    }])
  } finally { restoreFetch() }
})

// ── Account deletion: profileless uploads and the prefix sweep ────────

test('uploads from an account without a profile row are refused before any write', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(null)
  let puts = 0
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
        cloudPlan: 'free', qualityProfile: 'standard', sourceWidth: 100,
        sourceHeight: 100, storedWidth: 100, storedHeight: 100,
      }),
      legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => { puts += 1; return {} } }),
      {},
    )
    const payload = await response.json()
    assert.equal(response.status, 403)
    assert.equal(payload.error, 'profile_missing')
    assert.equal(puts, 0)
  } finally { restoreFetch() }
})

test('an upload whose profile is deleted mid-request is rolled back', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) {
      return new Response(JSON.stringify([PRO_PROFILE]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      // The profile row was deleted between the check and the tally.
      return new Response('[]', { status: 200 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  const bucket = makeMockBucketStage2()
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
        cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 100,
        sourceHeight: 100, storedWidth: 100, storedHeight: 100,
      }),
      legacyUploadEnv(jwtSecret, bucket),
      {},
    )
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error, 'profile_missing')
    assert.equal(bucket._has('user-123/obs-123/0_000000.webp'), false)
  } finally { globalThis.fetch = originalFetch }
})

function makeListableBucket(keys = []) {
  const objects = new Set(keys)
  const events = []
  return {
    events,
    async head(key) { return objects.has(key) ? { size: 1 } : null },
    async list({ prefix = '', limit = 1000 } = {}) {
      events.push({ op: 'list', prefix })
      const matching = [...objects].filter(key => key.startsWith(prefix)).sort()
      return {
        objects: matching.slice(0, limit).map(key => ({ key })),
        truncated: matching.length > limit,
      }
    },
    async delete(keyOrKeys) {
      const list = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]
      events.push({ op: 'delete', keys: list })
      for (const key of list) objects.delete(key)
    },
    _keys() { return [...objects].sort() },
  }
}

function sweepRequest(token) {
  return new Request('https://upload.sporely.no/account/media-sweep', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
}

function sweepEnv(jwtSecret, buckets) {
  return {
    ...TEST_ENV,
    MEDIA_STORAGE_MODE: 'legacy',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
    ...buckets,
  }
}

test('media sweep deletes only the caller prefix in every bucket once the profile is gone', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(null)
  const legacy = makeListableBucket([
    'user-123/obs/0_a.webp', 'user-123/obs/thumb_0_a.webp', 'user-123/obs/x.webp.pending-abc',
    'user-1234/obs/other.webp', 'other-user/user-123/obs.webp',
  ])
  const priv = makeListableBucket(['user-123/obs/1_b.webp', 'someone-else/obs/1.webp'])
  try {
    const response = await worker.fetch(
      sweepRequest(token),
      sweepEnv(jwtSecret, { MEDIA_BUCKET: legacy, PRIVATE_MEDIA_BUCKET: priv }),
      {},
    )
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, deleted: 4, done: true })
    assert.deepEqual(legacy._keys(), ['other-user/user-123/obs.webp', 'user-1234/obs/other.webp'])
    assert.deepEqual(priv._keys(), ['someone-else/obs/1.webp'])
    for (const event of [...legacy.events, ...priv.events].filter(e => e.op === 'list')) {
      assert.equal(event.prefix, 'user-123/')
    }
  } finally { restoreFetch() }
})

test('media sweep is refused while the caller still has a profile', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  const legacy = makeListableBucket(['user-123/obs/0_a.webp'])
  try {
    const response = await worker.fetch(sweepRequest(token), sweepEnv(jwtSecret, { MEDIA_BUCKET: legacy }), {})
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error, 'profile_exists')
    assert.deepEqual(legacy._keys(), ['user-123/obs/0_a.webp'])
    assert.deepEqual(legacy.events, [])
  } finally { restoreFetch() }
})

test('media sweep is refused without a token or without the profile lookup', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacy = makeListableBucket(['user-123/obs/0_a.webp'])
  const noToken = await worker.fetch(
    new Request('https://upload.sporely.no/account/media-sweep', { method: 'POST' }),
    sweepEnv(jwtSecret, { MEDIA_BUCKET: legacy }), {})
  assert.equal(noToken.status, 401)
  const env = sweepEnv(jwtSecret, { MEDIA_BUCKET: legacy })
  delete env.SUPABASE_SERVICE_ROLE_KEY
  const noServiceRole = await worker.fetch(sweepRequest(token), env, {})
  assert.equal(noServiceRole.status, 503)
  assert.deepEqual(legacy._keys(), ['user-123/obs/0_a.webp'])
})

test('media sweep stops at its page budget and reports not done', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(null)
  const keys = Array.from({ length: 5500 }, (_, i) => `user-123/obs/${String(i).padStart(5, '0')}.webp`)
  const legacy = makeListableBucket(keys)
  try {
    const env = sweepEnv(jwtSecret, { MEDIA_BUCKET: legacy })
    const first = await worker.fetch(sweepRequest(token), env, {})
    assert.deepEqual(await first.json(), { ok: true, deleted: 5000, done: false })
    const second = await worker.fetch(sweepRequest(token), env, {})
    assert.deepEqual(await second.json(), { ok: true, deleted: 500, done: true })
    assert.deepEqual(legacy._keys(), [])
  } finally { restoreFetch() }
})

// ── Free-plan storage quota ───────────────────────────────────────────

const FREE_QUOTA_BYTES = 2 * 1024 * 1024 * 1024

test('wrangler.toml sets the 2 GiB free-plan storage quota', async () => {
  const { readFile } = await import('node:fs/promises')
  const toml = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8')
  assert.match(toml, new RegExp(`^FREE_STORAGE_QUOTA_BYTES = "${FREE_QUOTA_BYTES}"$`, 'm'))
})

for (const [label, usedBytes, expectedStatus] of [
  ['under', FREE_QUOTA_BYTES - 10_000, 201],
  ['over', FREE_QUOTA_BYTES - 100, 413],
]) {
  test(`a free account ${label} the configured quota gets ${expectedStatus}`, async () => {
    const { jwtSecret, token } = createWorkerAuthToken()
    const restoreFetch = installProfileFetchMock({
      is_pro: false, cloud_plan: 'free', storage_quota_bytes: null,
      total_storage_bytes: usedBytes, storage_used_bytes: usedBytes, image_count: 1, is_banned: false,
    })
    let puts = 0
    try {
      const response = await worker.fetch(
        buildUploadRequest({
          token, bodyBytes: 200, uploadMode: 'reduced', uploadVariant: 'full',
          cloudPlan: 'free', qualityProfile: 'standard', sourceWidth: 100,
          sourceHeight: 100, storedWidth: 100, storedHeight: 100,
        }),
        {
          ...legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => { puts += 1; return {} } }),
          FREE_STORAGE_QUOTA_BYTES: String(FREE_QUOTA_BYTES),
        },
        {},
      )
      assert.equal(response.status, expectedStatus)
      if (expectedStatus === 413) {
        assert.equal((await response.json()).error, 'storage_quota_exceeded')
        assert.equal(puts, 0)
      }
    } finally { restoreFetch() }
  })
}

// ── Rate limits ───────────────────────────────────────────────────────

function fakeLimiter({ success = true, throws = false } = {}) {
  const keys = []
  return {
    keys,
    async limit({ key }) {
      keys.push(key)
      if (throws) throw new Error('limiter down')
      return { success }
    },
  }
}

test('wrangler.toml binds the agreed rate limits', async () => {
  const { readFile } = await import('node:fs/promises')
  const toml = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8')
  for (const [name, limit] of [
    ['UPLOAD_RATE_LIMITER', 300], ['ARTSORAKEL_RATE_LIMITER', 60], ['LOCATION_RATE_LIMITER', 60],
  ]) {
    assert.match(toml, new RegExp(
      `\\[\\[ratelimits\\]\\]\\nname = "${name}".*\\nnamespace_id = "\\d+"\\nsimple = \\{ limit = ${limit}, period = 60 \\}`))
  }
})

test('uploads over the per-user rate limit get 429 before any read or write', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  const limiter = fakeLimiter({ success: false })
  let bucketCalls = 0
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
        cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 100,
        sourceHeight: 100, storedWidth: 100, storedHeight: 100,
      }),
      {
        ...legacyUploadEnv(jwtSecret, {
          head: async () => { bucketCalls += 1; return null },
          put: async () => { bucketCalls += 1; return {} },
        }),
        UPLOAD_RATE_LIMITER: limiter,
      },
      {},
    )
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error, 'rate_limited')
    assert.deepEqual(limiter.keys, ['upload:user-123'])
    assert.equal(bucketCalls, 0)
  } finally { restoreFetch() }
})

test('a failing rate limiter lets an upload through', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const restoreFetch = installProfileFetchMock(PRO_PROFILE)
  try {
    const response = await worker.fetch(
      buildUploadRequest({
        token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
        cloudPlan: 'pro', qualityProfile: 'high', sourceWidth: 100,
        sourceHeight: 100, storedWidth: 100, storedHeight: 100,
      }),
      {
        ...legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => ({ etag: 'e' }) }),
        UPLOAD_RATE_LIMITER: fakeLimiter({ throws: true }),
      },
      {},
    )
    assert.equal(response.status, 201)
  } finally { restoreFetch() }
})

for (const path of ['/artsorakel', '/artsorakel/media']) {
  test(`POST ${path} over the per-user rate limit gets 429 and never calls upstream`, async () => {
    const { jwtSecret, token } = createWorkerAuthToken()
    const upstream = installArtsorakelUpstreamMock(async () => {
      throw new Error('upstream must not be called')
    })
    const limiter = fakeLimiter({ success: false })
    try {
      const response = await worker.fetch(
        new Request(`https://upload.sporely.no${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: ['user-123/obs/0.webp'] }),
        }),
        {
          ...TEST_ENV,
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_JWT_SECRET: jwtSecret,
          ARTSORAKEL_API_TOKEN: 'test-secret-token',
          ARTSORAKEL_RATE_LIMITER: limiter,
        },
        {},
      )
      assert.equal(response.status, 429)
      assert.deepEqual(limiter.keys, ['artsorakel:user-123'])
      assert.equal(upstream.calls.length, 0)
    } finally { upstream.restore() }
  })
}

test('GET /reverse-location over the per-IP rate limit gets 429 without an upstream call', async () => {
  const originalFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async () => { upstreamCalls += 1; throw new Error('upstream must not be called') }
  const limiter = fakeLimiter({ success: false })
  try {
    const response = await worker.fetch(
      new Request('https://upload.sporely.no/reverse-location?lat=59.9&lon=10.7', {
        headers: { 'CF-Connecting-IP': '203.0.113.7' },
      }),
      { ...TEST_ENV, LOCATION_RATE_LIMITER: limiter },
      {},
    )
    assert.equal(response.status, 429)
    assert.deepEqual(limiter.keys, ['location:203.0.113.7'])
    assert.equal(upstreamCalls, 0)
  } finally { globalThis.fetch = originalFetch }
})

// ── Review fixes: deletion fence and promotion compensation ──────────

test('a same-size overwrite whose profile is deleted before the write finishes is removed', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacy = makeMockBucketStage2({
    'user-123/existing.webp': { body: new TextEncoder().encode('OLD') },
  })
  const originalFetch = globalThis.fetch
  let profileLookups = 0
  let tallyCalls = 0
  globalThis.fetch = async input => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    if (url.includes('/rest/v1/profiles?')) {
      profileLookups += 1
      // First lookup: the account is live. Later: deletion removed the profile.
      return new Response(JSON.stringify(profileLookups === 1 ? [PRO_PROFILE] : []), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      tallyCalls += 1
      return new Response('[]', { status: 200 })
    }
    if (isUploadGateUrl(url)) return retiredKeyResponse({}, {}, url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  try {
    const res = await worker.fetch(legacyOverwriteRequest(token, 'NEW'), legacyUploadEnv(jwtSecret, legacy), {})
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error, 'profile_missing')
    assert.equal(tallyCalls, 0, 'a same-size overwrite skips the tally')
    assert.equal(legacy._has('user-123/existing.webp'), false,
      'the write must not survive behind the deletion sweep')
    assert.deepEqual(
      legacy.events.filter(e => e.op === 'put').map(e => e.key).filter(k => legacy._has(k)), [])
  } finally { globalThis.fetch = originalFetch }
})

test('a failed promotion reverses the storage tally and keeps the previous bytes', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const legacy = makeMockBucketStage2({
    'user-123/existing.webp': { body: new TextEncoder().encode('PRIOR') },
  })
  const basePut = legacy.put.bind(legacy)
  legacy.put = async (key, body, opts) => {
    if (key === 'user-123/existing.webp') throw new Error('r2 put failed')
    return basePut(key, body, opts)
  }
  const deltas = []
  const restore = installProfileFetchMock(PRO_PROFILE, null, payload => deltas.push(payload.p_storage_delta))
  try {
    const res = await worker.fetch(
      legacyOverwriteRequest(token, 'MUCH_LONGER_NEW_BYTES'),
      legacyUploadEnv(jwtSecret, legacy),
      {},
    )
    assert.equal(res.status, 500)
    assert.equal((await res.json()).error, 'promotion_failed')
    assert.equal(deltas.length, 2)
    assert.equal(deltas[0] + deltas[1], 0, 'the tally must be reversed')
    const final = await legacy.get('user-123/existing.webp')
    assert.equal(new TextDecoder().decode(await final.body), 'PRIOR')
  } finally { restore() }
})

test('uploads are refused when the worker has no service role for the profile lookup', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  let puts = 0
  const env = legacyUploadEnv(jwtSecret, { head: async () => null, put: async () => { puts += 1; return {} } })
  delete env.SUPABASE_SERVICE_ROLE_KEY
  const response = await worker.fetch(
    buildUploadRequest({
      token, bodyBytes: 200, uploadMode: 'full', uploadVariant: 'full',
      cloudPlan: 'free', qualityProfile: 'standard', sourceWidth: 100,
      sourceHeight: 100, storedWidth: 100, storedHeight: 100,
    }),
    env,
    {},
  )
  assert.equal(response.status, 503)
  assert.equal((await response.json()).error, 'upload_unavailable')
  assert.equal(puts, 0)
})

// ═══════════════════════════════════════════════════════════════════
// Media-key retirement (plan 2026-10-20, Stage 0b): public.media_key_is_retired
// is checked before any R2 write and again before the commit.
// ═══════════════════════════════════════════════════════════════════

const RETIRE_IMAGE_KEY = 'user-123/obs-123/0_000000.webp'
const RETIRE_THUMB_KEY = 'user-123/obs-123/thumb_0_000000.webp'
const RETIRE_ORIGINAL_KEY = 'user-123/obs-123/originals/42/source.webp'
const RETIRE_MOSAIC_KEY = 'user-123/obs-123/spore_mosaic_v1_abc.webp'

// `retired` and `marked` are the scripted answers per call of
// media_key_is_retired and media_prefix_owner_status (deletion_marked): an
// array of true / false / 'error' / 'garbage' / 'throw' (the last entry
// repeats).
function installRetirementFetchMock({ retired = [false], marked = [false] } = {}) {
  const originalFetch = globalThis.fetch
  const calls = { retired: [], owner: [], deltas: [], patches: [] }
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  })
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || '')
    const method = String(init?.method || 'GET').toUpperCase()
    if (url.includes('/rest/v1/rpc/media_key_is_retired')) {
      calls.retired.push({
        payload: JSON.parse(String(init?.body || '{}')),
        authorization: new Headers(init?.headers).get('Authorization'),
      })
      const answer = retired[Math.min(calls.retired.length - 1, retired.length - 1)]
      if (answer === 'throw') throw new TypeError('network down')
      if (answer === 'error') return new Response('{"message":"boom"}', { status: 500 })
      if (answer === 'garbage') return json({ retired: true })
      return json(answer === true)
    }
    if (url.includes('/rest/v1/rpc/media_prefix_owner_status')) {
      const payload = JSON.parse(String(init?.body || '{}'))
      calls.owner.push(payload)
      const answer = marked[Math.min(calls.owner.length - 1, marked.length - 1)]
      if (answer === 'throw') throw new TypeError('network down')
      if (answer === 'error') return new Response('{"message":"boom"}', { status: 500 })
      if (answer === 'garbage') return json([])
      if (answer === 'gone') {
        // Fully deleted account: the marker cascaded with the auth user.
        return json([{
          user_id: payload.p_user_ids?.[0], has_profile: false, has_auth_user: false,
          deletion_marked: false, sweepable: true,
        }])
      }
      return json([{
        user_id: payload.p_user_ids?.[0], has_profile: true, has_auth_user: true,
        deletion_marked: answer === true, sweepable: false,
      }])
    }
    if (url.includes('/rest/v1/profiles?')) {
      return json([{
        is_pro: true, cloud_plan: 'pro', storage_quota_bytes: null,
        total_storage_bytes: 0, storage_used_bytes: 0, image_count: 0, is_banned: false,
      }])
    }
    if (url.includes('/rest/v1/rpc/apply_profile_storage_delta')) {
      calls.deltas.push(JSON.parse(String(init?.body || '{}')))
      return json([{ total_storage_bytes: 4, storage_used_bytes: 4, image_count: 1 }])
    }
    if (url.includes('/rest/v1/observation_images?')) {
      if (method === 'PATCH') { calls.patches.push(url); return json([{}]) }
      return json([{
        id: 42,
        storage_path: RETIRE_IMAGE_KEY,
        original_storage_path: RETIRE_ORIGINAL_KEY,
        canonical_bucket: 'legacy',
      }])
    }
    if (url.includes('/rest/v1/spore_measurement_mosaics?')) {
      if (method === 'PATCH') { calls.patches.push(url); return json([{}]) }
      return json([{ id: 7, observation_id: 'obs-123', storage_key: RETIRE_MOSAIC_KEY, canonical_bucket: 'legacy' }])
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`)
  }
  return { calls, restore: () => { globalThis.fetch = originalFetch } }
}

const RETIREMENT_MODES = [
  { name: 'legacy full, no image id', storage: 'legacy', key: RETIRE_IMAGE_KEY, type: 'full' },
  { name: 'legacy thumb, no image id', storage: 'legacy', key: RETIRE_THUMB_KEY, type: 'thumb' },
  { name: 'legacy original, no image id', storage: 'legacy', key: RETIRE_ORIGINAL_KEY, type: 'original' },
  { name: 'legacy mosaic, no mosaic id', storage: 'legacy', key: RETIRE_MOSAIC_KEY, type: 'spore_mosaic' },
  { name: 'legacy full with image id', storage: 'legacy', key: RETIRE_IMAGE_KEY, type: 'full', imageId: '42' },
  { name: 'private full with image id', storage: 'private', key: RETIRE_IMAGE_KEY, type: 'full', imageId: '42' },
  { name: 'private thumb with image id', storage: 'private', key: RETIRE_THUMB_KEY, type: 'thumb', imageId: '42' },
  { name: 'private original with image id', storage: 'private', key: RETIRE_ORIGINAL_KEY, type: 'original', imageId: '42' },
  { name: 'private mosaic with mosaic id', storage: 'private', key: RETIRE_MOSAIC_KEY, type: 'spore_mosaic', mosaicId: '7' },
]

function retirementUpload(mode, token, extraHeaders = {}) {
  return new Request(`https://upload.sporely.no/upload/${mode.key}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'image/webp',
      'X-Sporely-Upload-Variant': mode.type,
      ...(mode.imageId ? { 'X-Sporely-Image-Id': mode.imageId } : {}),
      ...(mode.mosaicId ? { 'X-Sporely-Mosaic-Id': mode.mosaicId } : {}),
      ...extraHeaders,
    },
    body: new TextEncoder().encode('DATA'),
  })
}

function retirementEnv(mode, jwtSecret, buckets) {
  return {
    ...TEST_ENV,
    MEDIA_STORAGE_MODE: mode.storage,
    MEDIA_BUCKET: buckets.legacy,
    ...(mode.storage === 'private' ? { PRIVATE_MEDIA_BUCKET: buckets.priv } : {}),
    MEDIA_PUBLIC_BASE_URL: 'https://media.sporely.no',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SUPABASE_JWT_SECRET: jwtSecret,
  }
}

function sumDeltas(deltas) {
  return deltas.reduce((acc, d) => ({
    storage: acc.storage + Number(d.p_storage_delta || 0),
    images: acc.images + Number(d.p_image_delta || 0),
  }), { storage: 0, images: 0 })
}

function bucketPuts(...buckets) {
  return buckets.flatMap(bucket => bucket.events.filter(event => event.op === 'put'))
}

test('retirement: a retired key is refused before any R2 write, in every upload mode', async t => {
  for (const mode of RETIREMENT_MODES) {
    await t.test(mode.name, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
      const mock = installRetirementFetchMock({ retired: [true] })
      try {
        const res = await worker.fetch(retirementUpload(mode, token),
          retirementEnv(mode, jwtSecret, buckets), {})
        assert.equal(res.status, 409)
        assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_released')
        assert.equal((await res.json()).error, 'media_key_released')
        assert.deepEqual(bucketPuts(buckets.legacy, buckets.priv), [], 'no R2 write')
        assert.deepEqual(mock.calls.deltas, [], 'no quota accounting')
        assert.deepEqual(mock.calls.patches, [], 'no row PATCH')
        assert.equal(mock.calls.retired.length, 1)
        assert.deepEqual(mock.calls.retired[0].payload, { p_user: 'user-123', p_key: mode.key })
        assert.equal(mock.calls.retired[0].authorization, 'Bearer service-role-key',
          'the RPC is called with the service role')
      } finally { mock.restore() }
    })
  }
})

test('retirement: an unretired key is checked twice and the upload succeeds, in every upload mode', async t => {
  for (const mode of RETIREMENT_MODES) {
    await t.test(mode.name, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
      const mock = installRetirementFetchMock({ retired: [false] })
      try {
        const res = await worker.fetch(retirementUpload(mode, token),
          retirementEnv(mode, jwtSecret, buckets), {})
        assert.equal(res.status, 201)
        assert.equal(mock.calls.retired.length, 2)
        const target = mode.storage === 'private' ? buckets.priv : buckets.legacy
        assert.equal(target._has(mode.key), true)
      } finally { mock.restore() }
    })
  }
})

test('retirement between authorization and commit: write and tally are compensated, in every upload mode', async t => {
  for (const mode of RETIREMENT_MODES) {
    await t.test(mode.name, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
      const mock = installRetirementFetchMock({ retired: [false, true] })
      try {
        const res = await worker.fetch(retirementUpload(mode, token),
          retirementEnv(mode, jwtSecret, buckets), {})
        assert.equal(res.status, 409)
        assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_released')
        assert.equal(mock.calls.retired.length, 2)
        assert.equal(bucketPuts(buckets.legacy, buckets.priv).length, 1, 'the write happened')
        assert.equal(buckets.legacy._has(mode.key), false, 'written bytes removed')
        assert.equal(buckets.priv._has(mode.key), false, 'written bytes removed')
        assert.equal(mock.calls.deltas.length, 2, 'charged, then reversed')
        assert.notDeepEqual(sumDeltas([mock.calls.deltas[0]]), { storage: 0, images: 0 })
        assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 }, 'quota restored')
        assert.deepEqual(mock.calls.patches, [], 'canonical_bucket not changed')
      } finally { mock.restore() }
    })
  }
})

test('retirement between authorization and commit of an overwrite keeps the previous bytes', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const mode = RETIREMENT_MODES.find(m => m.name === 'private full with image id')
  const previous = new TextEncoder().encode('OLD-BYTES')
  const buckets = {
    legacy: makeMockBucketStage2(),
    priv: makeMockBucketStage2({ [mode.key]: { body: previous } }),
  }
  const mock = installRetirementFetchMock({ retired: [false, true] })
  try {
    const res = await worker.fetch(retirementUpload(mode, token),
      retirementEnv(mode, jwtSecret, buckets), {})
    assert.equal(res.status, 409)
    const puts = bucketPuts(buckets.priv)
    assert.equal(puts.length, 1)
    assert.match(puts[0].key, /\.pending-[0-9a-f]+$/, 'only the temp key was written')
    assert.equal(buckets.priv._has(puts[0].key), false, 'temp key removed')
    assert.equal(buckets.priv._has(mode.key), true, 'previous bytes kept')
    assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 }, 'quota restored')
  } finally { mock.restore() }
})

for (const failure of ['error', 'garbage', 'throw']) {
  test(`retirement check unavailable (${failure}) before the write fails closed`, async () => {
    const { jwtSecret, token } = createWorkerAuthToken()
    const mode = RETIREMENT_MODES[0]
    const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
    const mock = installRetirementFetchMock({ retired: [failure] })
    try {
      const res = await worker.fetch(retirementUpload(mode, token),
        retirementEnv(mode, jwtSecret, buckets), {})
      assert.equal(res.status, 503)
      assert.equal(res.headers.get('X-Sporely-Error-Code'), 'upload_gate_unavailable')
      assert.deepEqual(bucketPuts(buckets.legacy, buckets.priv), [], 'no R2 write')
      assert.deepEqual(mock.calls.deltas, [], 'no quota accounting')
    } finally { mock.restore() }
  })

  test(`retirement check unavailable (${failure}) before the commit fails closed and compensates`, async () => {
    const { jwtSecret, token } = createWorkerAuthToken()
    const mode = RETIREMENT_MODES.find(m => m.name === 'private full with image id')
    const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
    const mock = installRetirementFetchMock({ retired: [false, failure] })
    try {
      const res = await worker.fetch(retirementUpload(mode, token),
        retirementEnv(mode, jwtSecret, buckets), {})
      assert.equal(res.status, 503)
      assert.equal(res.headers.get('X-Sporely-Error-Code'), 'upload_gate_unavailable')
      assert.equal(buckets.priv._has(mode.key), false, 'written bytes removed')
      assert.equal(mock.calls.deltas.length, 2)
      assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 }, 'quota restored')
      assert.deepEqual(mock.calls.patches, [], 'canonical_bucket not changed')
    } finally { mock.restore() }
  })
}

test('retirement: desktops sending sync identity 2 or 3 reach the retirement check', async () => {
  for (const identity of ['2', '3']) {
    const { jwtSecret, token } = createWorkerAuthToken()
    const mode = RETIREMENT_MODES.find(m => m.name === 'private full with image id')
    const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
    const mock = installRetirementFetchMock({ retired: [true] })
    try {
      const res = await worker.fetch(retirementUpload(mode, token, {
        'User-Agent': 'python-requests/2.32.3',
        'X-Sporely-Sync-Identity': identity,
      }), retirementEnv(mode, jwtSecret, buckets), {})
      assert.equal(res.status, 409, `identity ${identity}`)
      assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_released')
    } finally { mock.restore() }
  }
})

for (const failure of ['error', 'garbage', 'throw']) {
  test(`owner status unavailable (${failure}) fails closed at both checks`, async () => {
    for (const marked of [[failure], [false, failure]]) {
      const { jwtSecret, token } = createWorkerAuthToken()
      const mode = RETIREMENT_MODES.find(m => m.name === 'private full with image id')
      const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
      const mock = installRetirementFetchMock({ marked })
      try {
        const res = await worker.fetch(retirementUpload(mode, token),
          retirementEnv(mode, jwtSecret, buckets), {})
        assert.equal(res.status, 503, JSON.stringify(marked))
        assert.equal(res.headers.get('X-Sporely-Error-Code'), 'upload_gate_unavailable')
        assert.equal(buckets.priv._has(mode.key), false, 'nothing left in R2')
        assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 })
        assert.equal(bucketPuts(buckets.priv).length, marked.length === 1 ? 0 : 1)
      } finally { mock.restore() }
    }
  })
}

test('account-deletion marker: refused before any R2 write, in every upload mode', async t => {
  for (const mode of RETIREMENT_MODES) {
    await t.test(mode.name, async () => {
      const { jwtSecret, token } = createWorkerAuthToken()
      const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
      const mock = installRetirementFetchMock({ marked: [true] })
      try {
        const res = await worker.fetch(retirementUpload(mode, token),
          retirementEnv(mode, jwtSecret, buckets), {})
        assert.equal(res.status, 403)
        assert.equal(res.headers.get('X-Sporely-Error-Code'), 'account_deletion_in_progress')
        assert.deepEqual(bucketPuts(buckets.legacy, buckets.priv), [], 'no R2 write')
        assert.deepEqual(mock.calls.deltas, [], 'no quota accounting')
        assert.deepEqual(mock.calls.owner, [{ p_user_ids: ['user-123'] }])
      } finally { mock.restore() }
    })
  }
})

test('account-deletion marker set between the checks: write and tally are compensated', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const mode = RETIREMENT_MODES.find(m => m.name === 'legacy full, no image id')
  const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
  const mock = installRetirementFetchMock({ marked: [false, true] })
  try {
    const res = await worker.fetch(retirementUpload(mode, token),
      retirementEnv(mode, jwtSecret, buckets), {})
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'account_deletion_in_progress')
    assert.equal(bucketPuts(buckets.legacy).length, 1)
    assert.equal(buckets.legacy._has(mode.key), false, 'written bytes removed')
    assert.equal(mock.calls.deltas.length, 2)
    assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 }, 'quota restored')
  } finally { mock.restore() }
})

test('upload keys that private.media_key_is_valid refuses are refused before any RPC or write', async () => {
  for (const path of [
    'user-123/obs-123/SMALL_0_000000.webp',
    'user-123/obs-123/thumb_',
    'user-123/obs-123//0_000000.webp',
    'user-123/obs-123/100%25.webp',
    'user-123/obs-123/%200_000000.webp',
    'user-123/obs-123/0_000000.webp%C2%A0',
    'user-123/obs-123/0_000000.webp%7F',
  ]) {
    const { jwtSecret, token } = createWorkerAuthToken()
    const mode = { ...RETIREMENT_MODES[0], key: path }
    const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
    const mock = installRetirementFetchMock()
    try {
      const res = await worker.fetch(retirementUpload(mode, token),
        retirementEnv(mode, jwtSecret, buckets), {})
      assert.equal(res.status, 400, path)
      assert.equal(res.headers.get('X-Sporely-Error-Code'), 'media_key_invalid', path)
      assert.deepEqual(bucketPuts(buckets.legacy, buckets.priv), [], path)
      assert.deepEqual(mock.calls.retired, [], path)
    } finally { mock.restore() }
  }
})

test('/healthz tells this build apart: identity 3 accepted, retirement check present', async () => {
  const res = await worker.fetch(new Request('https://upload.sporely.no/healthz'),
    { MEDIA_BUCKET: makeMockBucketStage2() }, {})
  const payload = await res.json()
  assert.equal(payload.workerVersion, 'sporely-r2-upload-worker@media-key-retirement-1')
  assert.equal(payload.syncIdentity3Accepted, true)
  assert.equal(payload.mediaKeyRetirementCheck, true)
  assert.equal(payload.obsoleteDesktopBrake, true)
})

test('fully deleted account (no marker, no profile, no auth user) at check 2: refused and compensated', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const mode = RETIREMENT_MODES.find(m => m.name === 'legacy full, no image id')
  const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
  const mock = installRetirementFetchMock({ marked: [false, 'gone'] })
  try {
    const res = await worker.fetch(retirementUpload(mode, token),
      retirementEnv(mode, jwtSecret, buckets), {})
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'profile_missing')
    assert.equal(buckets.legacy._has(mode.key), false, 'written bytes removed')
    assert.deepEqual(sumDeltas(mock.calls.deltas), { storage: 0, images: 0 }, 'quota restored')
  } finally { mock.restore() }
})

test('README deploy probe: an unknown upload type is refused after both gate RPCs and before any write', async () => {
  const { jwtSecret, token } = createWorkerAuthToken()
  const mode = { ...RETIREMENT_MODES[0], type: 'bogus' }
  const buckets = { legacy: makeMockBucketStage2(), priv: makeMockBucketStage2() }
  const mock = installRetirementFetchMock()
  try {
    const res = await worker.fetch(retirementUpload(mode, token),
      retirementEnv(mode, jwtSecret, buckets), {})
    assert.equal(res.status, 400)
    assert.equal(res.headers.get('X-Sporely-Error-Code'), 'invalid_upload_type')
    assert.equal(mock.calls.retired.length, 1)
    assert.equal(mock.calls.owner.length, 1)
    assert.deepEqual(bucketPuts(buckets.legacy, buckets.priv), [])
    assert.deepEqual(mock.calls.deltas, [])
  } finally { mock.restore() }
})
