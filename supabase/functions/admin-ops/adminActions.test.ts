import {
  canonicalDeleteKeys,
  createR2Client,
  attachMediaStorageBreakdown,
  buildImageIssueFlags,
  buildIssueSummary,
  buildMediaIssueSeverity,
  buildProfileStorageKeys,
  buildRestoreCutoffIso,
  buildTombstoneDeleteTargets,
  callRpcWithRetry,
  calculateProfileStorageUsageWithClient,
  fetchMediaStorageBreakdown,
  getRestoreWindowDays,
  handleAdminAction,
  isTombstonePurgeEnabled,
  purgeSingleTombstoneRow,
  runRetiredKeySweep,
  runTombstonePurgeRows,
  runOrphanPrefixSweep,
  isAdminAccessAllowed,
  createOrphanSweepR2Client,
  TOMBSTONE_PURGE_DISABLED,
  MediaStorageBreakdown,
  R2MultiBucketClient,
  isPrimaryMediaKey,
  isImageLedgerKey,
} from './adminActions.ts'

function assertEquals(actual: unknown, expected: unknown) {
  const actualJson = JSON.stringify(actual)
  const expectedJson = JSON.stringify(expected)
  if (actualJson !== expectedJson) {
    throw new Error(`Expected ${expectedJson}, received ${actualJson}`)
  }
}

async function assertRejects(fn: () => Promise<unknown>, message: string) {
  try {
    await fn()
  } catch (error) {
    if (String((error as Error)?.message || error).includes(message)) return
    throw error
  }
  throw new Error(`Expected rejection containing ${message}`)
}

function fakeBucket(
  role: 'legacy' | 'private',
  entries: Record<string, number> = {},
  options: { failDelete?: boolean } = {},
) {
  const objects = new Map(Object.entries(entries))
  const deleted: string[] = []
  return {
    role,
    deleted,
    has: (key: string) => objects.has(key),
    async headObject(key: string) {
      if (!objects.has(key)) {
        return { ok: false as const, status: 404, error: 'missing', kind: 'variant' as const, role }
      }
      return { ok: true as const, status: 200, size: objects.get(key) ?? 0, kind: 'variant' as const, role }
    },
    async deleteObject(key: string) {
      deleted.push(key)
      if (options.failDelete) throw Object.assign(new Error('temporary'), { status: 503, code: 'temporary' })
      objects.delete(key)
    },
  }
}

Deno.test('tombstone targets include full, thumb, and exact original only', () => {
  assertEquals(buildTombstoneDeleteTargets(
    'user/obs/full.webp',
    'user/obs/originals/42/source.heic',
  ), [
    'user/obs/full.webp',
    'user/obs/thumb_full.webp',
    'user/obs/thumb_small_full.webp',
    'user/obs/thumb_medium_full.webp',
    'user/obs/originals/42/source.heic',
  ])
})

Deno.test('quota inventory includes full, thumb, original, and mosaic logical identities', () => {
  assertEquals(buildProfileStorageKeys({
    media_kind: 'image',
    storage_path: 'user/obs/full.webp',
    original_storage_path: 'user/obs/originals/42/source.heic',
  }), [
    'user/obs/full.webp',
    'user/obs/thumb_full.webp',
    'user/obs/thumb_small_full.webp',
    'user/obs/thumb_medium_full.webp',
    'user/obs/originals/42/source.heic',
  ])
  assertEquals(buildProfileStorageKeys({
    media_kind: 'mosaic',
    storage_key: 'user/obs/spore_mosaic.webp',
  }), ['user/obs/spore_mosaic.webp'])
})

Deno.test('storage reconciliation follows logical media and primary-image count rules', async () => {
  const sizes: Record<string, number> = {
    'user/active.webp': 100,
    'user/thumb_active.webp': 20,
    'user/tombstone.webp': 80,
    'user/thumb_tombstone.webp': 15,
    'user/originals/source.heic': 200,
    'user/mosaic.webp': 40,
    // A residual object referenced only by a fully purged row must not count.
    'user/purged.webp': 999,
  }
  const client = {
    async headObject(key: string) {
      return Object.hasOwn(sizes, key)
        ? { ok: true, status: 200, size: sizes[key] }
        : { ok: false, status: 404, error: 'missing' }
    },
  }
  const result = await calculateProfileStorageUsageWithClient([
    { id: 1, media_kind: 'image', storage_path: 'user/active.webp' },
    // Duplicate metadata must not double-count one logical object.
    { id: 2, media_kind: 'image', storage_path: 'user/active.webp' },
    { id: 3, media_kind: 'image', storage_path: 'user/tombstone.webp',
      original_storage_path: 'user/originals/source.heic', deleted_at: '2026-08-01' },
    { id: 4, media_kind: 'image', storage_path: null },
    { id: 5, media_kind: 'image', storage_path: 'user/purged.webp', purged_at: '2026-08-02' },
    { id: 6, media_kind: 'mosaic', storage_key: 'user/mosaic.webp' },
  ], client)

  assertEquals(result.storage_used_bytes, 455)
  assertEquals(result.image_count, 2)
  assertEquals(result.checked_objects, 10)
  assertEquals(result.classes, {
    full: { bytes: 180, objects: 2, missing: 0 },
    thumb: { bytes: 35, objects: 2, missing: 4 },
    original: { bytes: 200, objects: 1, missing: 0 },
    mosaic: { bytes: 40, objects: 1, missing: 0 },
  })
})

Deno.test('dual bucket deletion removes both copies but counts logical bytes once', async () => {
  const key = 'user/obs/full.webp'
  const legacy = fakeBucket('legacy', { [key]: 100 })
  const priv = fakeBucket('private', { [key]: 100 })
  const client = new R2MultiBucketClient([legacy, priv] as never)

  const result = await client.deleteObjects([key])

  assertEquals(result.logicalBytes, 100)
  assertEquals(legacy.has(key), false)
  assertEquals(priv.has(key), false)
})

Deno.test('single configured legacy bucket remains valid before private binding exists', async () => {
  const key = 'user/obs/thumb_full.webp'
  const legacy = fakeBucket('legacy', { [key]: 25 })
  const client = new R2MultiBucketClient([legacy] as never)

  const result = await client.deleteObjects([key])

  assertEquals(result.logicalBytes, 25)
  assertEquals(legacy.has(key), false)
})

Deno.test('private-only and already-absent objects are idempotent successes', async () => {
  const key = 'user/obs/originals/42/source.heic'
  const priv = fakeBucket('private', { [key]: 80 })
  const client = new R2MultiBucketClient([priv] as never)

  assertEquals((await client.deleteObjects([key])).logicalBytes, 80)
  assertEquals((await client.deleteObjects([key])).logicalBytes, 0)
})

Deno.test('configured private failure is surfaced after the legacy attempt', async () => {
  const key = 'user/obs/full.webp'
  const legacy = fakeBucket('legacy', { [key]: 100 })
  const priv = fakeBucket('private', { [key]: 100 }, { failDelete: true })
  const client = new R2MultiBucketClient([legacy, priv] as never)

  await assertRejects(() => client.deleteObjects([key]), 'R2 cleanup was incomplete')
  assertEquals(legacy.has(key), false)
  assertEquals(priv.has(key), true)
  assertEquals(legacy.deleted, [key])
  assertEquals(priv.deleted, [key])
})

Deno.test('partial failure retains the full logical byte snapshot for a retry', async () => {
  const first = 'user/obs/full.webp'
  const second = 'user/obs/thumb_full.webp'
  const legacy = fakeBucket('legacy', { [first]: 100, [second]: 25 })
  const priv = fakeBucket('private', { [first]: 100, [second]: 25 }, { failDelete: true })
  const client = new R2MultiBucketClient([legacy, priv] as never)

  try {
    await client.deleteObjects([first, second])
    throw new Error('expected delete failure')
  } catch (error) {
    assertEquals((error as { details?: { logicalBytes?: number } }).details?.logicalBytes, 125)
  }
})

// --- getRestoreWindowDays policy tests ---

Deno.test('restore window: request restore_window_days cannot shorten the server policy', () => {
  // The signature no longer accepts request input; passing a request-shaped
  // object where requestBody used to go must not change the result.
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '30' }
  assertEquals(getRestoreWindowDays(env), 30)
  const withRequestShapedArg = getRestoreWindowDays as unknown as (
    env: Record<string, string | undefined>,
    extra?: unknown,
  ) => number
  assertEquals(withRequestShapedArg(env, { restore_window_days: 1 }), 30)
})

Deno.test('restore window: env set to 45 => 45 used', () => {
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '45' }
  assertEquals(getRestoreWindowDays(env), 45)
})

Deno.test('restore window: env missing or invalid => 30-day default', () => {
  assertEquals(getRestoreWindowDays({}), 30)
  assertEquals(getRestoreWindowDays({}, () => 'abc'), 30)
  assertEquals(getRestoreWindowDays({}, () => '0'), 30)
  assertEquals(getRestoreWindowDays({}, () => '-5'), 30)
  assertEquals(getRestoreWindowDays({}, () => undefined), 30)
  // Non-strict numeric strings must not truncate into a shorter window
  assertEquals(getRestoreWindowDays({}, () => '1e2'), 30)
  assertEquals(getRestoreWindowDays({}, () => '30.5'), 30)
  assertEquals(getRestoreWindowDays({}, () => ' 45 '), 45)
})

Deno.test('restore window: preview and purge use identical cutoff (same policy function/window)', () => {
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '60' }
  const previewWindow = getRestoreWindowDays(env)
  const purgeWindow = getRestoreWindowDays(env)
  assertEquals(previewWindow, purgeWindow)
  assertEquals(previewWindow, 60)
})

Deno.test('restore window: tombstone deleted 2 days ago is NOT purge-eligible under 30-day policy', () => {
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '30' }
  const windowDays = getRestoreWindowDays(env)
  const deletedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000)
  const isEligible = deletedAt <= cutoff
  assertEquals(isEligible, false)
})

Deno.test('buildImageIssueFlags / buildMediaIssueSeverity / buildIssueSummary — new taxonomy', () => {
  // Drift guard — exports exist
  assertEquals(typeof buildImageIssueFlags, 'function')
  assertEquals(typeof buildMediaIssueSeverity, 'function')
  assertEquals(typeof buildIssueSummary, 'function')

  // 1. Purged row
  assertEquals(buildImageIssueFlags({ purged_at: '2026-01-01', deleted_at: '2026-01-01', storage_path: null }, false), ['permanently_removed'])
  assertEquals(buildMediaIssueSeverity({ purged_at: '2026-01-01' }, false), null)

  // 2. Microscope anchor
  assertEquals(buildImageIssueFlags({ image_type: 'microscope', storage_path: null }, false), [])
  assertEquals(buildMediaIssueSeverity({ image_type: 'microscope', storage_path: null }, false), null)

  // 3. Active non-microscope missing storage_path
  assertEquals(buildImageIssueFlags({ storage_path: null, image_type: null, deleted_at: null }, false), ['active_media_missing'])
  assertEquals(buildMediaIssueSeverity({ storage_path: null, image_type: null, deleted_at: null }, false), 'critical')

  // 4. Active non-microscope missing storage_path with explicit non-microscope type
  assertEquals(buildImageIssueFlags({ storage_path: null, image_type: 'closeup', deleted_at: null }, false), ['active_media_missing'])

  // 5. Purge failed
  assertEquals(buildImageIssueFlags({ deleted_at: '2026-01-01', purge_error: 'timeout', purged_at: null, storage_path: 'obs/x.jpg' }, false), ['purge_failed'])
  assertEquals(buildMediaIssueSeverity({ deleted_at: '2026-01-01', purge_error: 'timeout', purged_at: null }, false), 'warning')

  // 6. Tombstoned expired (reclaimable) — 60 days ago, 30-day window
  const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
  assertEquals(buildImageIssueFlags({ deleted_at: sixtyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 30), ['reclaimable_deleted_media'])
  assertEquals(buildMediaIssueSeverity({ deleted_at: sixtyDaysAgo, purge_error: null, purged_at: null }, false, 30), 'warning')

  // 7. Tombstoned in restore window (deleted 10 days ago, 30-day window)
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
  assertEquals(buildImageIssueFlags({ deleted_at: tenDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 30), ['deleted_media_in_restore_window'])
  assertEquals(buildMediaIssueSeverity({ deleted_at: tenDaysAgo, purge_error: null, purged_at: null }, false, 30), 'info')

  // 8. Restore window parameterization
  assertEquals(buildImageIssueFlags({ deleted_at: sixtyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 30), ['reclaimable_deleted_media'])
  assertEquals(buildImageIssueFlags({ deleted_at: sixtyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 90), ['deleted_media_in_restore_window'])

  // 9. Size metadata unavailable
  assertEquals(buildImageIssueFlags({ storage_path: 'obs/x.jpg', stored_bytes: null, deleted_at: null }, false), ['size_metadata_unavailable'])
  assertEquals(buildMediaIssueSeverity({ storage_path: 'obs/x.jpg', stored_bytes: null, deleted_at: null }, false), 'info')

  // 10. Missing source dimensions alone — NO flags
  assertEquals(buildImageIssueFlags({ storage_path: 'obs/x.jpg', source_width: null, source_height: null, stored_bytes: 1024, deleted_at: null }, false), [])

  // 11. Missing stored dimensions alone — NO flags
  assertEquals(buildImageIssueFlags({ storage_path: 'obs/x.jpg', stored_width: null, stored_height: null, stored_bytes: 1024, deleted_at: null }, false), [])

  // 12. Missing original_storage_path alone — NO flags
  assertEquals(buildImageIssueFlags({ storage_path: 'obs/x.jpg', original_storage_path: null, stored_bytes: 1024, deleted_at: null }, false), [])

  // 13. Issue summary strings
  assertEquals(buildIssueSummary(['active_media_missing']), 'Active media missing — storage path is unrecorded. Verify or re-upload.')
  assertEquals(buildIssueSummary(['purge_failed']), 'Cleanup failed — the file could not be permanently removed. Retry or inspect the purge error.')
  assertEquals(buildIssueSummary(['reclaimable_deleted_media']), 'Ready to reclaim — recovery period has elapsed; physical storage can be permanently removed.')
  assertEquals(buildIssueSummary([]), '—')

  // 14. getRestoreWindowDays env parameterization
  const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
  assertEquals(buildImageIssueFlags({ deleted_at: twentyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 30), ['deleted_media_in_restore_window'])
  assertEquals(buildImageIssueFlags({ deleted_at: twentyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 45), ['deleted_media_in_restore_window'])
  assertEquals(buildImageIssueFlags({ deleted_at: sixtyDaysAgo, purge_error: null, purged_at: null, storage_path: 'obs/x.jpg' }, false, 45), ['reclaimable_deleted_media'])
})

Deno.test('buildImageIssueFlags — case-insensitive microscope match', () => {
  // 'Microscope' with capital M must be treated as the anchor, not flagged active_media_missing
  assertEquals(buildImageIssueFlags({ image_type: 'Microscope', storage_path: null }, false), [])
  assertEquals(buildMediaIssueSeverity({ image_type: 'Microscope', storage_path: null }, false), null)
})

Deno.test('buildImageIssueFlags — forceDeleted=true with deleted_at=null conservatively in-window', () => {
  // No deleted_at timestamp available; conservative: treat as in restore window
  const row = { storage_path: 'obs/x.jpg', deleted_at: null, purge_error: null, purged_at: null }
  assertEquals(buildImageIssueFlags(row, true, 30), ['deleted_media_in_restore_window'])
  assertEquals(buildMediaIssueSeverity(row, true, 30), 'info')
})

// ---------------------------------------------------------------------------
// Stage 3: attachMediaStorageBreakdown and fetchMediaStorageBreakdown tests
// ---------------------------------------------------------------------------

Deno.test('attachMediaStorageBreakdown — breakdown row attaches to correct user', () => {
  const users = [
    { id: 'user-1', storage_used_bytes: 100 },
    { id: 'user-2', storage_used_bytes: 200 },
  ]
  const breakdown: MediaStorageBreakdown = {
    active_rows: 5,
    metadata_only_anchor_rows: 1,
    deleted_retained_rows: 2,
    reclaimable_rows: 1,
    restore_window_rows: 1,
    purge_error_rows: 0,
    purged_rows: 3,
    active_recorded_primary_bytes: 9000,
    deleted_retained_recorded_primary_bytes: 2000,
    reclaimable_recorded_primary_bytes: 1000,
    restore_window_recorded_primary_bytes: 1000,
    active_unknown_primary_size_rows: 0,
    deleted_retained_unknown_primary_size_rows: 0,
  }
  const byUser = new Map([['user-1', breakdown]])
  const result = attachMediaStorageBreakdown(users, byUser)

  assertEquals(result[0].media_storage, breakdown)
  assertEquals(result[1].media_storage, null)
  // Existing fields unchanged
  assertEquals(result[0].storage_used_bytes, 100)
  assertEquals(result[1].storage_used_bytes, 200)
})

Deno.test('attachMediaStorageBreakdown — missing row for user yields media_storage null, no crash', () => {
  const users = [{ id: 'user-x', image_count: 0 }]
  const result = attachMediaStorageBreakdown(users, new Map())
  assertEquals(result[0].media_storage, null)
  assertEquals(result[0].image_count, 0)
})

Deno.test('attachMediaStorageBreakdown — empty user list returns empty array', () => {
  const result = attachMediaStorageBreakdown([], new Map())
  assertEquals(result, [])
})

Deno.test('fetchMediaStorageBreakdown — rpc error pushes warning and returns empty map', async () => {
  const warnings: string[] = []
  const fakeClient = {
    rpc: (_name: string, _params: unknown) =>
      Promise.resolve({ data: null, error: { message: 'RPC unavailable' } }),
  }
  const result = await fetchMediaStorageBreakdown(
    fakeClient,
    ['user-1'],
    new Date().toISOString(),
    warnings,
  )
  assertEquals(result.size, 0)
  assertEquals(warnings.length, 1)
  assertEquals(warnings[0].startsWith('media_storage_breakdown:'), true)
})

Deno.test('fetchMediaStorageBreakdown — successful rpc maps rows to correct user IDs', async () => {
  const warnings: string[] = []
  const rpcRow = {
    user_id: 'user-abc',
    active_rows: 3,
    metadata_only_anchor_rows: 0,
    deleted_retained_rows: 1,
    reclaimable_rows: 0,
    restore_window_rows: 1,
    purge_error_rows: 0,
    purged_rows: 2,
    active_recorded_primary_bytes: 5000,
    deleted_retained_recorded_primary_bytes: null,
    reclaimable_recorded_primary_bytes: null,
    restore_window_recorded_primary_bytes: null,
    active_unknown_primary_size_rows: 1,
    deleted_retained_unknown_primary_size_rows: 1,
  }
  const fakeClient = {
    rpc: (_name: string, _params: unknown) =>
      Promise.resolve({ data: [rpcRow], error: null }),
  }
  const result = await fetchMediaStorageBreakdown(
    fakeClient,
    ['user-abc'],
    new Date().toISOString(),
    warnings,
  )
  assertEquals(warnings.length, 0)
  assertEquals(result.size, 1)
  const row = result.get('user-abc')!
  assertEquals(row.active_rows, 3)
  assertEquals(row.active_recorded_primary_bytes, 5000)
  assertEquals(row.deleted_retained_recorded_primary_bytes, null)
  assertEquals(row.active_unknown_primary_size_rows, 1)
})

Deno.test('fetchMediaStorageBreakdown — empty userIds returns empty map without calling rpc', async () => {
  const warnings: string[] = []
  let rpcCalled = false
  const fakeClient = {
    rpc: () => { rpcCalled = true; return Promise.resolve({ data: [], error: null }) },
  }
  const result = await fetchMediaStorageBreakdown(fakeClient, [], new Date().toISOString(), warnings)
  assertEquals(result.size, 0)
  assertEquals(rpcCalled, false)
  assertEquals(warnings.length, 0)
})

Deno.test('cutoff derivation — breakdown cutoff uses same window as tombstone purge preview', () => {
  // Both compute: Date.now() - windowDays * 24 * 60 * 60 * 1000
  // Confirm getRestoreWindowDays returns the same value both times (no side-effects)
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '45' }
  const window1 = getRestoreWindowDays(env)
  const window2 = getRestoreWindowDays(env)
  assertEquals(window1, window2)
  assertEquals(window1, 45)
})

Deno.test('buildRestoreCutoffIso — derives ISO string from window days via same formula', () => {
  const windowDays = 30
  const before = Date.now()
  const cutoff = buildRestoreCutoffIso(windowDays)
  const after = Date.now()
  const cutoffMs = new Date(cutoff).getTime()

  // The cutoff must be within the expected range
  const expectedMs = before - windowDays * 24 * 60 * 60 * 1000
  const toleranceMs = after - before + 5 // allow a few ms for test execution
  if (Math.abs(cutoffMs - expectedMs) > toleranceMs + 1000) {
    throw new Error(`buildRestoreCutoffIso(30) produced ${cutoff}, expected ~${new Date(expectedMs).toISOString()}`)
  }

  // Using getRestoreWindowDays → buildRestoreCutoffIso must produce the same window as
  // used in the snapshot handler (index.ts calls both through the same path).
  const env = { ADMIN_TOMBSTONE_RESTORE_WINDOW_DAYS: '45' }
  const days = getRestoreWindowDays(env)
  const cutoff45 = buildRestoreCutoffIso(days)
  // Cutoff should be ~45 days ago — check it is between 44d and 46d ago
  const now = Date.now()
  const ms45 = new Date(cutoff45).getTime()
  const diff = now - ms45
  const days44 = 44 * 24 * 60 * 60 * 1000
  const days46 = 46 * 24 * 60 * 60 * 1000
  if (diff < days44 || diff > days46) {
    throw new Error(`buildRestoreCutoffIso(45) out of range: diff=${diff}ms`)
  }
})

function purgeSpyClients() {
  const calls: string[] = []
  const adminClient = {
    from(table: string) {
      calls.push(`from:${table}`)
      throw new Error(`unexpected table access: ${table}`)
    },
    rpc(name: string) {
      calls.push(`rpc:${name}`)
      throw new Error(`unexpected rpc: ${name}`)
    },
  }
  const r2Client = {
    async deleteObjects(keys: Iterable<string>) {
      calls.push(`r2:${[...keys].join(',')}`)
      throw new Error('R2 must not be called while purge is disabled')
    },
  }
  return { calls, adminClient, r2Client }
}

Deno.test('purge disable: fail closed unless ADMIN_TOMBSTONE_PURGE_ENABLED is exactly true', () => {
  assertEquals(isTombstonePurgeEnabled({}), false)
  assertEquals(isTombstonePurgeEnabled(null), false)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: '' }), false)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: 'false' }), false)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: '1' }), false)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: 'TRUE' }), false)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: 'true' }), true)
  assertEquals(isTombstonePurgeEnabled({ ADMIN_TOMBSTONE_PURGE_ENABLED: ' true ' }), true)
})

Deno.test('purge disable: per-row check runs before any R2 call or row write', async () => {
  const { calls, adminClient, r2Client } = purgeSpyClients()
  const row = { id: 7, status: 'eligible', delete_targets: ['user/a.webp', 'user/thumb_a.webp'] }
  const result = await purgeSingleTombstoneRow({ adminClient, env: {} }, row, r2Client as any)
  assertEquals(result.status, 'skipped')
  assertEquals((result as any).error, TOMBSTONE_PURGE_DISABLED)
  assertEquals(calls, [])
})

Deno.test('purge disable: the batch action refuses before selection, R2 preflight or logging', async () => {
  const { calls, adminClient } = purgeSpyClients()
  const response = await handleAdminAction({
    adminClient,
    adminUser: { id: 'admin', email: null },
    authHeader: '',
    requestBody: { action: 'purge_expired_tombstoned_images', reason: 'test' },
    env: { ADMIN_TOMBSTONE_PURGE_ENABLED: 'no' },
  })
  assertEquals(response.status, 409)
  assertEquals((response.body as any).error?.code, TOMBSTONE_PURGE_DISABLED)
  assertEquals(calls, [])
})

// Fake admin client: scripted rpc responses per function, recorded calls.
function fakeAdmin(rpcScript: Record<string, Array<{ data?: unknown; error?: unknown }>>) {
  const calls: string[] = []
  const updates: Array<Record<string, unknown>> = []
  return {
    calls,
    updates,
    client: {
      async rpc(name: string, args: Record<string, unknown>) {
        calls.push(`rpc:${name}:${JSON.stringify(args)}`)
        const queue = rpcScript[name] || []
        return queue.length > 1 ? queue.shift()! : (queue[0] ?? { data: null, error: { message: `unscripted ${name}` } })
      },
      from(table: string) {
        return {
          update(payload: Record<string, unknown>) {
            updates.push({ table, ...payload })
            return { eq: async () => ({ error: null }) }
          },
        }
      },
    },
  }
}

function fakeR2(options: { fail?: boolean } = {}) {
  const deleted: string[][] = []
  return {
    deleted,
    async deleteObjects(keys: Iterable<string>) {
      const list = [...keys]
      deleted.push(list)
      if (options.fail) throw Object.assign(new Error('temporary'), { status: 503 })
      return { logicalBytes: 42, targets: [] }
    },
  }
}

const ENABLED = { ADMIN_TOMBSTONE_PURGE_ENABLED: 'true' }
const SWEEP_UID = '00000000-0000-4000-8000-0000000000aa'
const PURGE_ROW = { id: 8, user_id: SWEEP_UID, status: 'eligible', delete_targets: ['user/b.webp', 'user/thumb_b.webp'] }

Deno.test('claim-aware purge: deletes exactly the keys the claim returns, then finalizes', async () => {
  const admin = fakeAdmin({
    claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 5, delete_keys: ['user/b.webp', 'user/cards_b.webp', 'user/thumb_thumb_b.webp'] }, error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
  })
  const r2 = fakeR2()
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, r2 as any)
  assertEquals(result.status, 'purged')
  assertEquals(r2.deleted, [['user/b.webp', 'user/cards_b.webp', 'user/thumb_thumb_b.webp']])
  assertEquals(admin.calls[0].startsWith('rpc:claim_tombstoned_image_purge:'), true)
  assertEquals(JSON.parse(admin.calls[0].split(':').slice(2).join(':')).p_restore_window_days, 30)
  assertEquals(admin.calls[1].startsWith('rpc:finalize_observation_image_purge:'), true)
  assertEquals(typeof result.claim_id, 'string')
})

Deno.test('claim-aware purge: a claim refusal sets purge_error with no R2 call', async () => {
  for (const status of ['media_key_shared', 'not_eligible']) {
    const admin = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status }, error: null }] })
    const r2 = fakeR2()
    const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, r2 as any)
    assertEquals(result.status, 'error')
    assertEquals(result.purge_error, status)
    assertEquals(r2.deleted, [])
    assertEquals(admin.updates.map(u => u.purge_error), [status])
  }
})

Deno.test('claim-aware purge: already_claimed is skipped for the sweep, no R2 call', async () => {
  const admin = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status: 'already_claimed', retirement_id: 3 }, error: null }] })
  const r2 = fakeR2()
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, r2 as any)
  assertEquals([result.status, result.skip_reason, result.retirement_id], ['skipped', 'already_claimed', 3])
  assertEquals(r2.deleted, [])
  assertEquals(admin.updates, [])
})

Deno.test('claim-aware purge: R2 failure after the claim keeps the claim and records the error', async () => {
  const admin = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status: 'claimed', delete_keys: ['user/b.webp'] }, error: null }] })
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, fakeR2({ fail: true }) as any)
  assertEquals(result.status, 'error')
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_observation_image_purge')), false)
})

Deno.test('rpc retry: 40P01 / 55P03 retried up to 3 attempts, other errors not retried', async () => {
  const sleeps: number[] = []
  const sleep = async (ms: number) => { sleeps.push(ms) }
  const admin = fakeAdmin({ f: [{ error: { code: '40P01' } }, { error: { code: '55P03' } }, { data: 'ok', error: null }] })
  const ok = await callRpcWithRetry(admin.client, 'f', {}, { sleep })
  assertEquals([ok.data, ok.attempts, sleeps.length], ['ok', 3, 2])
  assertEquals(sleeps.every(ms => ms >= 100 && ms <= 400), true)
  const failing = fakeAdmin({ f: [{ error: { code: '40001' } }] })
  const out = await callRpcWithRetry(failing.client, 'f', {}, { sleep })
  assertEquals([out.attempts, out.error?.code], [3, '40001'])
  const other = fakeAdmin({ f: [{ error: { code: 'P0001' } }] })
  assertEquals((await callRpcWithRetry(other.client, 'f', {}, { sleep })).attempts, 1)
})

Deno.test('sweep: deletes stored keys, finalizes purges, reports guard failures, records only finished rows', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [
      { retirement_id: 1, user_id: SWEEP_UID, image_id: 10, reason: 'release', status: 'ok', delete_keys: ['u/a.webp', 'u/thumb_a.webp'] },
      { retirement_id: 2, user_id: SWEEP_UID, image_id: 11, reason: 'purge', status: 'ok', delete_keys: ['u/p.webp'] },
      { retirement_id: 3, user_id: SWEEP_UID, image_id: 12, reason: 'release', status: 'guard_failed', delete_keys: ['u/g.webp'], blocking_references: [{ table: 'observations' }] },
    ], error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
    record_retired_key_sweep: [{ data: 3, error: null }],
  })
  const r2 = fakeR2()
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: r2 as any }))
  // The interrupted purge (id 2) runs first; the rest keep the order the claim returned.
  assertEquals(r2.deleted, [['u/p.webp'], ['u/a.webp', 'u/thumb_a.webp']])
  assertEquals(result.counts, { swept: 2, guard_failed: 1, errors: 0, finalized: 1 })
  const recordCall = admin.calls.find(c => c.startsWith('rpc:record_retired_key_sweep'))!
  assertEquals(JSON.parse(recordCall.split(':').slice(2).join(':')).p_retirement_ids, [2, 1, 3])
})

Deno.test('sweep: an R2 failure leaves the record unrecorded for the next sweep', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 9, user_id: SWEEP_UID, image_id: 1, reason: 'release', status: 'ok', delete_keys: ['u/x.webp'] }], error: null }],
    record_retired_key_sweep: [{ data: 0, error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: fakeR2({ fail: true }) as any }))
  assertEquals(result.counts.errors, 1)
  assertEquals(admin.calls.some(c => c.startsWith('rpc:record_retired_key_sweep')), false)
})

Deno.test('sweep: refused while purge is disabled', async () => {
  const { calls, adminClient } = purgeSpyClients()
  const response = await handleAdminAction({
    adminClient,
    adminUser: { id: 'admin', email: null },
    authHeader: '',
    requestBody: { action: 'sweep_retired_media_keys', reason: 'test' },
    env: {},
  })
  assertEquals(response.status, 409)
  assertEquals(calls, [])
})

Deno.test('sweep: a purge whose image row is gone or already purged is deleted and recorded without finalize', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [
      { retirement_id: 21, user_id: SWEEP_UID, image_id: 1, reason: 'purge', status: 'ok', delete_keys: ['u/gone.webp'], image_exists: false, image_purged_at: null },
      { retirement_id: 22, user_id: SWEEP_UID, image_id: 2, reason: 'purge', status: 'ok', delete_keys: ['u/done.webp'], image_exists: true, image_purged_at: '2026-10-01T00:00:00Z' },
    ], error: null }],
    record_retired_key_sweep: [{ data: 2, error: null }],
  })
  const r2 = fakeR2()
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: r2 as any }))
  assertEquals(r2.deleted, [['u/gone.webp'], ['u/done.webp']])
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_observation_image_purge')), false)
  assertEquals(result.counts, { swept: 2, guard_failed: 0, errors: 0, finalized: 0 })
  const recordCall = admin.calls.find(c => c.startsWith('rpc:record_retired_key_sweep'))!
  assertEquals(JSON.parse(recordCall.split(':').slice(2).join(':')).p_retirement_ids, [21, 22])
})

Deno.test('sweep: always-failing records do not stop later batches (the database rotates them)', async () => {
  const failing = Array.from({ length: 2 }, (_, i) => ({ retirement_id: 30 + i, user_id: SWEEP_UID, image_id: 1, reason: 'release', status: 'ok', delete_keys: [`u/fail${i}.webp`] }))
  const admin = fakeAdmin({
    claim_retired_key_sweep: [
      { data: failing, error: null },
      { data: [{ retirement_id: 40, user_id: SWEEP_UID, image_id: 2, reason: 'release', status: 'ok', delete_keys: ['u/new.webp'] }], error: null },
    ],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const client = {
    async deleteObjects(keys: Iterable<string>) {
      const list = [...keys]
      if (list[0].includes('fail')) throw Object.assign(new Error('temporary'), { status: 503 })
      return { logicalBytes: 1, targets: [] }
    },
  }
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 2, batches: 3 }, async () => ({ ok: true, client: client as any }))
  assertEquals([result.counts.errors, result.counts.swept], [2, 1])
  const recordCall = admin.calls.find(c => c.startsWith('rpc:record_retired_key_sweep'))!
  assertEquals(JSON.parse(recordCall.split(':').slice(2).join(':')).p_retirement_ids, [40])
})


// A clock that advances by `step` ms on every read, so "the deadline passes
// after N rows" is deterministic.
function steppingClock(start: number, step: number) {
  let t = start
  return () => {
    const value = t
    t += step
    return value
  }
}

function purgeRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({ ...PURGE_ROW, id: 100 + i }))
}

function claimingAdmin() {
  return fakeAdmin({
    claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 5, delete_keys: ['user/b.webp'] }, error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
  })
}

Deno.test('purge time budget: stops starting rows at the deadline and returns the rest as eligible', async () => {
  const admin = claimingAdmin()
  const r2 = fakeR2()
  // Reads at 0 and 10 are before the deadline (15); the read at 20 is past it.
  const { rows, notAttempted } = await runTombstonePurgeRows(
    { adminClient: admin.client, env: ENABLED },
    purgeRows(5),
    r2 as any,
    { deadline: 15, now: steppingClock(0, 10) },
  )
  assertEquals(rows.map(row => [row.id, row.status]), [[100, 'purged'], [101, 'purged'], [102, 'eligible'], [103, 'eligible'], [104, 'eligible']])
  assertEquals(notAttempted, 3)
  assertEquals(r2.deleted.length, 2)
  assertEquals(admin.calls.filter(c => c.startsWith('rpc:claim_tombstoned_image_purge')).length, 2)
})

Deno.test('purge time budget: a deadline already passed claims nothing and deletes nothing', async () => {
  const admin = claimingAdmin()
  const r2 = fakeR2()
  const { rows, notAttempted } = await runTombstonePurgeRows(
    { adminClient: admin.client, env: ENABLED },
    purgeRows(3),
    r2 as any,
    { deadline: 0, now: () => 1 },
  )
  assertEquals(notAttempted, 3)
  assertEquals(rows.map(row => row.status), ['eligible', 'eligible', 'eligible'])
  assertEquals(admin.calls, [])
  assertEquals(r2.deleted, [])
})

Deno.test('purge time budget: every row is attempted when the budget is not reached', async () => {
  const admin = claimingAdmin()
  const { rows, notAttempted } = await runTombstonePurgeRows(
    { adminClient: admin.client, env: ENABLED },
    purgeRows(3),
    fakeR2() as any,
    { deadline: 1_000, now: steppingClock(0, 1) },
  )
  assertEquals(notAttempted, 0)
  assertEquals(rows.map(row => row.status), ['purged', 'purged', 'purged'])
})

function sweepRecords(ids: number[]) {
  return ids.map(id => ({ retirement_id: id, user_id: SWEEP_UID, image_id: id, reason: 'release', status: 'ok', delete_keys: [`u/k${id}.webp`] }))
}

Deno.test('sweep time budget: unstarted records are counted, not recorded, and no further batch is claimed', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [
      { data: sweepRecords([1, 2, 3]), error: null },
      { data: sweepRecords([4]), error: null },
    ],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const r2 = fakeR2()
  // Reads: 0 (batch check), 10 (record 1), 20 (record 2: past the deadline 15).
  const result: any = await runRetiredKeySweep(
    { adminClient: admin.client, env: ENABLED },
    { limit: 3, batches: 5, deadline: 15, now: steppingClock(0, 10) },
    async () => ({ ok: true, client: r2 as any }),
  )
  assertEquals(result.stopped_early, true)
  assertEquals([result.counts.swept, result.not_attempted], [1, 2])
  assertEquals(r2.deleted, [['u/k1.webp']])
  assertEquals(admin.calls.filter(c => c.startsWith('rpc:claim_retired_key_sweep')).length, 1)
  const recordCall = admin.calls.find(c => c.startsWith('rpc:record_retired_key_sweep'))!
  assertEquals(JSON.parse(recordCall.split(':').slice(2).join(':')).p_retirement_ids, [1])
})

Deno.test('sweep time budget: an interrupted purge is processed before repeat deletes, whatever its id', async () => {
  const records = [
    ...sweepRecords([1, 2, 3]).map(r => ({ ...r, reason: 'purge', image_exists: true, image_purged_at: '2026-12-02T10:08:14Z' })),
    { retirement_id: 42, user_id: SWEEP_UID, image_id: 4897, reason: 'purge', status: 'ok', delete_keys: ['u/k42.webp'], image_exists: true, image_purged_at: null },
  ]
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: records, error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const r2 = fakeR2()
  // Reads: 0 (batch check), 10 (first record), 20 (second: past the deadline 15).
  const result: any = await runRetiredKeySweep(
    { adminClient: admin.client, env: ENABLED },
    { limit: 4, batches: 1, deadline: 15, now: steppingClock(0, 10) },
    async () => ({ ok: true, client: r2 as any }),
  )
  assertEquals(r2.deleted, [['u/k42.webp']])
  assertEquals([result.counts.swept, result.counts.finalized, result.not_attempted], [1, 1, 3])
  const recordCall = admin.calls.find(c => c.startsWith('rpc:record_retired_key_sweep'))!
  assertEquals(JSON.parse(recordCall.split(':').slice(2).join(':')).p_retirement_ids, [42])
  assertEquals(result.warnings.length, 1)
})

Deno.test('sweep time budget: a deadline already passed claims nothing', async () => {
  const admin = fakeAdmin({ claim_retired_key_sweep: [{ data: sweepRecords([1]), error: null }] })
  const result: any = await runRetiredKeySweep(
    { adminClient: admin.client, env: ENABLED },
    { limit: 3, batches: 1, deadline: 0, now: () => 1 },
    async () => ({ ok: true, client: fakeR2() as any }),
  )
  assertEquals(result.stopped_early, true)
  assertEquals(admin.calls, [])
})

Deno.test('sweep without a deadline runs every batch as before', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [
      { data: sweepRecords([1, 2]), error: null },
      { data: sweepRecords([3]), error: null },
    ],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const result: any = await runRetiredKeySweep(
    { adminClient: admin.client, env: ENABLED },
    { limit: 2, batches: 3 },
    async () => ({ ok: true, client: fakeR2() as any }),
  )
  assertEquals(result.stopped_early, false)
  assertEquals([result.counts.swept, result.not_attempted], [3, 0])
  assertEquals(result.warnings, [])
})

Deno.test('tombstone selection: preview asks only for rows not yet purged', async () => {
  const chain: string[] = []
  const query: any = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void) => resolve({ data: [], error: null })
      }
      return (...args: unknown[]) => {
        chain.push(`${String(prop)}(${args.map(a => JSON.stringify(a)).join(',')})`)
        return query
      }
    },
  })
  const response = await handleAdminAction({
    adminClient: { from: (table: string) => { chain.push(`from(${table})`); return query } },
    adminUser: { id: 'admin', email: null },
    authHeader: '',
    requestBody: { action: 'preview_purge_tombstoned_images' },
    env: ENABLED,
  })
  assertEquals(response.status, 200)
  assertEquals(chain.includes('is("purged_at",null)'), true)
  assertEquals(chain.includes('not("deleted_at","is",null)'), true)
})

Deno.test('R2_PRIVATE_BUCKET_NAME=none means no private bucket (shared with delete-account)', () => {
  const env = { R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_S3_ENDPOINT: 'https://r2.example.invalid', R2_BUCKET_NAME: 'legacy' }
  const buckets = (e: Record<string, string>) => createR2Client(e).clients.map(c => `${c.role}:${c.bucketName}`)
  assertEquals(buckets({ ...env, R2_PRIVATE_BUCKET_NAME: 'none' }), ['legacy:legacy'])
  assertEquals(buckets({ ...env, R2_PRIVATE_BUCKET_NAME: 'NONE' }), ['legacy:legacy'])
  assertEquals(buckets({ ...env }), ['legacy:legacy'])
  assertEquals(buckets({ ...env, R2_PRIVATE_BUCKET_NAME: 'private' }), ['legacy:legacy', 'private:private'])
})

Deno.test('canonicalDeleteKeys keeps stored keys verbatim and rejects any the R2 client would rewrite', () => {
  const uid = '00000000-0000-4000-8000-000000000001'
  assertEquals(canonicalDeleteKeys([`${uid}/a.webp`, `${uid}/thumb_a.webp`]), { keys: [`${uid}/a.webp`, `${uid}/thumb_a.webp`], rejected: 0 })
  assertEquals(canonicalDeleteKeys([`${uid}/a.webp\t`, ` ${uid}/b.webp`, `/${uid}/c.webp`, `${uid}/a.webp\u00a0`, '', null, 7]).rejected, 7)
  assertEquals(canonicalDeleteKeys(undefined), { keys: [], rejected: 0 })
})

Deno.test('claim-aware purge: a noncanonical claimed key deletes nothing and records the error', async () => {
  const admin = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 6, delete_keys: ['user/b.webp', 'user/b.webp\t'] }, error: null }] })
  const r2 = fakeR2()
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, r2 as any)
  assertEquals([result.status, result.purge_error, result.retirement_id], ['error', 'noncanonical_delete_key', 6])
  assertEquals(r2.deleted, [])
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_observation_image_purge')), false)
})

Deno.test('sweep: a record with a noncanonical key is reported as guard_failed, not deleted', async () => {
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 4, user_id: SWEEP_UID, image_id: 2, reason: 'release', status: 'ok', delete_keys: ['u/x.webp', ' u/y.webp'] }], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const r2 = fakeR2()
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: r2 as any }))
  assertEquals(r2.deleted, [])
  assertEquals(result.counts, { swept: 0, guard_failed: 1, errors: 0, finalized: 0 })
  assertEquals(result.rows[0].blocking_references, [{ reason: 'noncanonical_delete_key', count: 1 }])
})


// --- Finding 6: the sweep debits raw key deletes through the Worker ledger ---

function ledgerCalls(calls: string[]) {
  return calls
    .filter(c => c.startsWith('rpc:prepare_media_object_deletion') || c.startsWith('rpc:finalize_media_object_deletion'))
    .map(c => {
      const [, name] = c.split(':')
      const args = JSON.parse(c.split(':').slice(2).join(':'))
      return name === 'prepare_media_object_deletion'
        ? `prepare ${args.p_storage_key} ${args.p_storage_bytes} ${args.p_image_count}`
        : `finalize ${args.p_storage_key}`
    })
}

const U = SWEEP_UID

Deno.test('sweep ledger: a release debits each measured key once through the Worker ledger, the image on the unprefixed key only', async () => {
  const keys = [`${U}/o/cards_a.webp`, `${U}/o/a.webp`, `${U}/o/small_a.webp`, `${U}/o/thumb_a.webp`, `${U}/o/thumb_small_a.webp`]
  const legacy = fakeBucket('legacy', { [`${U}/o/a.webp`]: 100, [`${U}/o/thumb_a.webp`]: 10 })
  const priv = fakeBucket('private', { [`${U}/o/a.webp`]: 100, [`${U}/o/small_a.webp`]: 30, [`${U}/o/cards_a.webp`]: 5 })
  const client = new R2MultiBucketClient([legacy, priv] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 50, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: keys }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(result.counts, { swept: 1, guard_failed: 0, errors: 0, finalized: 0 })
  assertEquals(ledgerCalls(admin.calls), [
    `prepare ${U}/o/cards_a.webp 5 0`, `finalize ${U}/o/cards_a.webp`,
    `prepare ${U}/o/a.webp 100 1`, `finalize ${U}/o/a.webp`,
    `prepare ${U}/o/small_a.webp 30 0`, `finalize ${U}/o/small_a.webp`,
    `prepare ${U}/o/thumb_a.webp 10 0`, `finalize ${U}/o/thumb_a.webp`,
    `prepare ${U}/o/thumb_small_a.webp 0 0`, `finalize ${U}/o/thumb_small_a.webp`,
  ])
  // Every prepare precedes that key's delete.
  assertEquals(legacy.has(`${U}/o/a.webp`) || priv.has(`${U}/o/a.webp`), false)
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_observation_image_purge')), false)
})

Deno.test('sweep ledger: keys the Worker already deleted prepare 0 bytes and no image', async () => {
  const client = new R2MultiBucketClient([fakeBucket('private', {})] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 51, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [`${U}/o/a.webp`] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(ledgerCalls(admin.calls), [`prepare ${U}/o/a.webp 0 0`, `finalize ${U}/o/a.webp`])
})

Deno.test('sweep ledger: a failed prepare deletes nothing for that key and leaves the record for the next sweep', async () => {
  const key = `${U}/o/a.webp`
  const priv = fakeBucket('private', { [key]: 100 })
  const client = new R2MultiBucketClient([priv] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 52, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [key] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: { message: 'down' } }],
    record_retired_key_sweep: [{ data: 0, error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(result.counts.errors, 1)
  assertEquals(priv.has(key), true)
  assertEquals(priv.deleted, [])
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_media_object_deletion')), false)
  assertEquals(admin.calls.some(c => c.startsWith('rpc:record_retired_key_sweep')), false)
})

Deno.test('sweep ledger: a failed finalize after the delete is an error, so the next sweep finalizes the kept snapshot', async () => {
  const key = `${U}/o/a.webp`
  const priv = fakeBucket('private', { [key]: 100 })
  const client = new R2MultiBucketClient([priv] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 53, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [key] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: null, error: { message: 'down' } }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(result.counts.errors, 1)
  assertEquals(priv.has(key), false)
  assertEquals(admin.calls.some(c => c.startsWith('rpc:record_retired_key_sweep')), false)
})

Deno.test('sweep ledger: purges debit through the ledger too; the finalizer runs only for a live, unpurged row', async () => {
  const priv = fakeBucket('private', { [`${U}/o/live.webp`]: 70, [`${U}/o/gone.webp`]: 40 })
  const client = new R2MultiBucketClient([priv] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [
      { retirement_id: 54, user_id: U, image_id: 1, reason: 'purge', status: 'ok', delete_keys: [`${U}/o/live.webp`], image_exists: true, image_purged_at: null },
      { retirement_id: 55, user_id: U, image_id: 2, reason: 'purge', status: 'ok', delete_keys: [`${U}/o/gone.webp`], image_exists: false, image_purged_at: null },
      { retirement_id: 59, user_id: U, image_id: 3, reason: 'purge', status: 'ok', delete_keys: [`${U}/o/done.webp`], image_exists: true, image_purged_at: '2026-11-01T00:00:00Z' },
    ], error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    record_retired_key_sweep: [{ data: 3, error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(result.counts, { swept: 3, guard_failed: 0, errors: 0, finalized: 1 })
  assertEquals(ledgerCalls(admin.calls), [
    `prepare ${U}/o/live.webp 70 1`, `finalize ${U}/o/live.webp`,
    `prepare ${U}/o/gone.webp 40 1`, `finalize ${U}/o/gone.webp`,
    `prepare ${U}/o/done.webp 0 0`, `finalize ${U}/o/done.webp`,
  ])
  const finalizes = admin.calls.filter(c => c.startsWith('rpc:finalize_observation_image_purge'))
  assertEquals(finalizes.length, 1)
  assertEquals(JSON.parse(finalizes[0].split(':').slice(2).join(':')).p_image_id, 1)
})

Deno.test('sweep ledger: once the primary key is gone, a surviving small_ copy debits no second image', async () => {
  const small = `${U}/o/small_a.webp`
  const client = new R2MultiBucketClient([fakeBucket('private', { [small]: 30 })] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 60, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [`${U}/o/a.webp`, small] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(ledgerCalls(admin.calls), [
    `prepare ${U}/o/a.webp 0 0`, `finalize ${U}/o/a.webp`,
    `prepare ${small} 30 0`, `finalize ${small}`,
  ])
  assertEquals(isImageLedgerKey(`${U}/o/a.webp`), true)
  for (const key of [small, `${U}/o/medium_a.webp`, `${U}/o/cards_a.webp`, `${U}/o/preview_a.webp`, `${U}/o/thumb_a.webp`]) {
    assertEquals(isImageLedgerKey(key), false)
  }
})

Deno.test('direct purge: every claimed key is debited through the ledger before the finalizer marks the row', async () => {
  const keys = [`${U}/o/b.webp`, `${U}/o/thumb_b.webp`]
  const priv = fakeBucket('private', { [keys[0]]: 100, [keys[1]]: 20 })
  const client = new R2MultiBucketClient([priv] as never)
  const admin = fakeAdmin({
    claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 7, delete_keys: keys }, error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
  })
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, client as any)
  assertEquals(result.status, 'purged')
  assertEquals(ledgerCalls(admin.calls), [
    `prepare ${keys[0]} 100 1`, `finalize ${keys[0]}`,
    `prepare ${keys[1]} 20 0`, `finalize ${keys[1]}`,
  ])
  const last = admin.calls[admin.calls.length - 1]
  assertEquals(last.startsWith('rpc:finalize_observation_image_purge'), true)
  assertEquals(JSON.parse(last.split(':').slice(2).join(':')).p_storage_bytes, 120)
})

Deno.test('direct purge: a partial failure keeps a ledger snapshot per key for the sweep', async () => {
  const keys = [`${U}/o/b.webp`, `${U}/o/thumb_b.webp`]
  // The full key cannot be inspected; the thumb is deleted and debited.
  const priv = fakeBucket('private', { [keys[1]]: 20 })
  const failingHead = {
    ...priv,
    async headObject(key: string) {
      if (key === keys[0]) return { ok: false as const, status: 503, error: 'temporary', kind: 'variant' as const, role: 'private' }
      return priv.headObject(key)
    },
  }
  const client = new R2MultiBucketClient([failingHead] as never)
  const admin = fakeAdmin({
    claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 7, delete_keys: keys }, error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
  })
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, PURGE_ROW, client as any)
  assertEquals(result.status, 'error')
  assertEquals(ledgerCalls(admin.calls), [`prepare ${keys[1]} 20 0`, `finalize ${keys[1]}`])
  assertEquals(admin.calls.some(c => c.startsWith('rpc:finalize_observation_image_purge')), false)
})

Deno.test('direct purge: a row without a valid owner id deletes nothing', async () => {
  const admin = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 7, delete_keys: ['user/b.webp'] }, error: null }] })
  const r2 = fakeR2()
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, { ...PURGE_ROW, user_id: null }, r2 as any)
  assertEquals([result.status, result.purge_error], ['error', 'purge_owner_missing'])
  assertEquals(r2.deleted, [])
})

Deno.test('sweep ledger: a ledger record without a valid owner id deletes nothing', async () => {
  const r2 = fakeR2()
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 56, image_id: 1, reason: 'release', status: 'ok', delete_keys: [`${U}/o/a.webp`] }], error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: r2 as any }))
  assertEquals(result.counts.errors, 1)
  assertEquals(r2.deleted, [])
})

Deno.test('purge accounting ignores the client-written stored_bytes', async () => {
  const admin = fakeAdmin({
    claim_tombstoned_image_purge: [{ data: { status: 'claimed', retirement_id: 5, delete_keys: ['user/b.webp'] }, error: null }],
    finalize_observation_image_purge: [{ data: [{ quota_changed: true }], error: null }],
  })
  const result: any = await purgeSingleTombstoneRow({ adminClient: admin.client, env: ENABLED }, { ...PURGE_ROW, stored_bytes: 999999 }, fakeR2() as any)
  assertEquals(result.logical_bytes_deleted, 42)
  const finalize = admin.calls.find(c => c.startsWith('rpc:finalize_observation_image_purge'))!
  assertEquals(JSON.parse(finalize.split(':').slice(2).join(':')).p_storage_bytes, 42)
  assertEquals(admin.updates.map(u => u.purge_accounting_bytes), [42])

  const failing = fakeAdmin({ claim_tombstoned_image_purge: [{ data: { status: 'claimed', delete_keys: ['user/b.webp'] }, error: null }] })
  await purgeSingleTombstoneRow({ adminClient: failing.client, env: ENABLED }, { ...PURGE_ROW, stored_bytes: 999999 }, fakeR2({ fail: true }) as any)
  assertEquals(failing.updates.map(u => u.purge_accounting_bytes), [0])
})

Deno.test('sweep ledger: a key left in one bucket is not finalized, so the next sweep debits it once', async () => {
  const key = `${U}/o/a.webp`
  const legacy = fakeBucket('legacy', { [key]: 100 })
  const priv = fakeBucket('private', { [key]: 100 }, { failDelete: true })
  const client = new R2MultiBucketClient([legacy, priv] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 57, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [key] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
  })
  const result: any = await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(result.counts.errors, 1)
  assertEquals(ledgerCalls(admin.calls), [`prepare ${key} 100 1`])
  assertEquals(admin.calls.some(c => c.startsWith('rpc:record_retired_key_sweep')), false)
})

Deno.test('sweep ledger: thumbs, originals and mosaics never count as an image', async () => {
  assertEquals(isPrimaryMediaKey(`${U}/o/a.webp`), true)
  assertEquals(isPrimaryMediaKey(`${U}/o/thumb_a.webp`), false)
  assertEquals(isPrimaryMediaKey(`${U}/o/originals/7/a.heic`), false)
  assertEquals(isPrimaryMediaKey(`${U}/o/spore_mosaic_1.webp`), false)
  const thumb = `${U}/o/thumb_a.webp`
  const client = new R2MultiBucketClient([fakeBucket('private', { [thumb]: 9 })] as never)
  const admin = fakeAdmin({
    claim_retired_key_sweep: [{ data: [{ retirement_id: 58, user_id: U, image_id: 1, reason: 'release', status: 'ok', delete_keys: [`${U}/o/a.webp`, thumb] }], error: null }],
    prepare_media_object_deletion: [{ data: null, error: null }],
    finalize_media_object_deletion: [{ data: [{}], error: null }],
    record_retired_key_sweep: [{ data: 1, error: null }],
  })
  await runRetiredKeySweep({ adminClient: admin.client, env: ENABLED }, { limit: 50, batches: 1 }, async () => ({ ok: true, client: client as any }))
  assertEquals(ledgerCalls(admin.calls), [
    `prepare ${U}/o/a.webp 0 0`, `finalize ${U}/o/a.webp`,
    `prepare ${thumb} 9 0`, `finalize ${thumb}`,
  ])
})

// ── Orphan prefix sweep ──────────────────────────────────────────────

const LIVE = '00000000-0000-4000-8000-0000000000b1'
const GONE = '00000000-0000-4000-8000-0000000000b2'
const ABANDONED = '00000000-0000-4000-8000-0000000000b3'
const REVIEW = '00000000-0000-4000-8000-0000000000b4'
const UNKNOWN = '00000000-0000-4000-8000-0000000000b5'
const NO_PREFIX = '00000000-0000-4000-8000-0000000000b6'

type OwnerRow = { user_id: string; has_profile: boolean; has_auth_user: boolean; deletion_marked: boolean; sweepable: boolean }
const OWNERS: Record<string, OwnerRow> = {
  [LIVE]: { user_id: LIVE, has_profile: true, has_auth_user: true, deletion_marked: false, sweepable: false },
  [GONE]: { user_id: GONE, has_profile: false, has_auth_user: false, deletion_marked: false, sweepable: true },
  [ABANDONED]: { user_id: ABANDONED, has_profile: false, has_auth_user: true, deletion_marked: true, sweepable: true },
  [REVIEW]: { user_id: REVIEW, has_profile: false, has_auth_user: true, deletion_marked: false, sweepable: false },
  [NO_PREFIX]: { user_id: NO_PREFIX, has_profile: false, has_auth_user: false, deletion_marked: false, sweepable: true },
}

// Owner-status and foreign-reference RPCs over tables a test may change
// between calls. `foreign` maps a user id to the RPC's data value.
function ownerAdmin(owners: Record<string, OwnerRow> = OWNERS, options: { fail?: boolean; foreign?: Record<string, unknown> } = {}) {
  const calls: string[][] = []
  const foreignCalls: string[] = []
  const table = { ...owners }
  return {
    calls,
    foreignCalls,
    table,
    client: {
      async rpc(name: string, args: any) {
        if (name === 'media_prefix_foreign_references') {
          foreignCalls.push(args.p_user_id)
          const value = options.foreign && args.p_user_id in options.foreign ? options.foreign[args.p_user_id] : 0
          return { data: value, error: null }
        }
        if (name !== 'media_prefix_owner_status') throw new Error(`unexpected rpc ${name}`)
        calls.push([...args.p_user_ids])
        if (options.fail) return { data: null, error: { message: 'boom' } }
        return { data: args.p_user_ids.map((id: string) => table[id]).filter(Boolean), error: null }
      },
    },
  }
}

type Obj = { bucket: string; key: string; size: number }

// R2 fake. A live account's prefix is in both buckets, as in production.
function fakeOrphanR2(
  objects: Obj[],
  options: { failDeleteFor?: string; onList?: (prefix: string) => void; noLiveIn?: string[] } = {},
) {
  const deleted: Array<{ bucket: string; key: string }> = []
  const store: Obj[] = [
    ...['legacy', 'private'].filter(b => !options.noLiveIn?.includes(b)).map(bucket => ({ bucket, key: `${LIVE}/live.webp`, size: 1 })),
    ...objects,
  ]
  return {
    deleted,
    store,
    client: {
      buckets: ['legacy', 'private'],
      async listTopLevelPrefixes() {
        const seen = new Map<string, { bucket: string; name: string }>()
        for (const o of store) seen.set(`${o.bucket}/${o.key.split('/')[0]}`, { bucket: o.bucket, name: o.key.split('/')[0] })
        return [...seen.values()]
      },
      async listObjects(prefix: string) {
        options.onList?.(prefix)
        return store.filter(o => o.key.startsWith(prefix)).map(o => ({ ...o }))
      },
      async deleteObjects(list: Obj[]) {
        if (options.failDeleteFor && list.some(o => o.key.startsWith(options.failDeleteFor!))) {
          throw Object.assign(new Error('r2 down'), { status: 503 })
        }
        for (const o of list) {
          deleted.push({ bucket: o.bucket, key: o.key })
          const i = store.findIndex(x => x.bucket === o.bucket && x.key === o.key)
          if (i >= 0) store.splice(i, 1)
        }
      },
    },
  }
}

const ORPHAN_OBJECTS: Obj[] = [
  { bucket: 'legacy', key: `${GONE}/late.webp`, size: 20 },
  { bucket: 'private', key: `${GONE}/thumb_late.webp`, size: 3 },
  { bucket: 'private', key: `${ABANDONED}/x.webp`, size: 7 },
  { bucket: 'legacy', key: `${REVIEW}/y.webp`, size: 5 },
  { bucket: 'legacy', key: `${UNKNOWN}/z.webp`, size: 1 },
  { bucket: 'legacy', key: 'artsorakel/cache.json', size: 1 },
  { bucket: 'legacy', key: `${GONE.toUpperCase()}/upper.webp`, size: 1 },
]

const run = (
  admin: ReturnType<typeof ownerAdmin>,
  r2: ReturnType<typeof fakeOrphanR2>,
  options: { limit?: number; dryRun?: boolean; after?: string | null; userIds?: string[] | null } = {},
) =>
  runOrphanPrefixSweep(
    { adminClient: admin.client, env: {} },
    { limit: options.limit ?? 20, dryRun: options.dryRun ?? !options.userIds, after: options.after ?? null, userIds: options.userIds ?? null },
    () => r2.client as any,
  ) as Promise<any>

const keysOf = (list: Array<{ key: string }>) => list.map(o => o.key).sort()

Deno.test('orphan sweep: a dry run reports sweepable prefixes and deletes nothing', async () => {
  const admin = ownerAdmin()
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const result = await run(admin, r2, { dryRun: true })
  assertEquals(r2.deleted, [])
  assertEquals(result.counts.prefixes_scanned, 7)
  assertEquals(result.counts.non_uuid_skipped, 2)
  assertEquals([result.counts.live, result.counts.needs_review, result.counts.sweepable, result.counts.would_delete], [1, 2, 2, 2])
  const would = result.rows.filter((r: any) => r.status === 'would_delete').map((r: any) => [r.user_id, r.objects, r.bytes])
  assertEquals(would, [[GONE, 2, 23], [ABANDONED, 1, 7]])
  const review = result.rows.filter((r: any) => r.status === 'needs_review').map((r: any) => r.user_id).sort()
  assertEquals(review, [REVIEW, UNKNOWN].sort())
  assertEquals(admin.calls.length, 1) // a dry run classifies once and never re-checks
  assertEquals([result.complete, result.next_after, result.buckets_without_live], [false, null, []])
})

Deno.test('orphan sweep: a dry run pages with after, so review items do not block later prefixes', async () => {
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const admin = ownerAdmin(OWNERS, { foreign: { [GONE]: 2 } })
  const first = await run(admin, r2, { dryRun: true, limit: 1 })
  assertEquals([first.rows.find((r: any) => r.user_id === GONE)?.foreign_references, first.next_after], [2, GONE])
  const second = await run(admin, r2, { dryRun: true, limit: 1, after: first.next_after })
  assertEquals([second.rows.find((r: any) => r.status === 'would_delete')?.user_id, second.next_after], [ABANDONED, null])
})

Deno.test('orphan sweep: a real run deletes exactly the listed objects of the requested prefixes', async () => {
  const admin = ownerAdmin()
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const result = await run(admin, r2, { userIds: [GONE, ABANDONED] })
  assertEquals(keysOf(r2.deleted), [`${GONE}/late.webp`, `${GONE}/thumb_late.webp`, `${ABANDONED}/x.webp`].sort())
  assertEquals([result.counts.swept, result.counts.objects_deleted, result.counts.bytes_deleted], [2, 3, 30])
  assertEquals(keysOf(r2.store), [
    `${LIVE}/live.webp`, `${LIVE}/live.webp`, `${REVIEW}/y.webp`, `${UNKNOWN}/z.webp`, 'artsorakel/cache.json', `${GONE.toUpperCase()}/upper.webp`,
  ].sort())
  // One classification of every prefix, then one re-check per swept prefix.
  assertEquals(admin.calls.slice(1).map(c => c.join()), [GONE, ABANDONED])
  assertEquals(result.complete, true)
})

Deno.test('orphan sweep: a real run touches only the requested prefixes', async () => {
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const result = await run(ownerAdmin(), r2, { userIds: [ABANDONED] })
  assertEquals(keysOf(r2.deleted), [`${ABANDONED}/x.webp`])
  assertEquals([result.counts.swept, result.complete], [1, true])
})

Deno.test('orphan sweep: a requested prefix that is not sweepable now is reported, not deleted', async () => {
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const result = await run(ownerAdmin(), r2, { userIds: [LIVE, REVIEW, UNKNOWN, NO_PREFIX] })
  assertEquals(r2.deleted, [])
  assertEquals(result.counts.not_sweepable, 4)
  const owners = Object.fromEntries(result.rows.filter((r: any) => r.status === 'not_sweepable').map((r: any) => [r.user_id, r.owner]))
  assertEquals(owners, { [LIVE]: 'live', [REVIEW]: 'needs_review', [UNKNOWN]: 'needs_review', [NO_PREFIX]: 'no_prefix' })
})

Deno.test('orphan sweep: a real run is refused when a bucket holds no live prefix', async () => {
  // The private bucket setting points at another environment: none of its
  // prefixes belongs to a live account in this database.
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS, { noLiveIn: ['private'] })
  const dry = await run(ownerAdmin(), r2, { dryRun: true })
  assertEquals(dry.buckets_without_live, ['private'])
  await assertRejects(() => run(ownerAdmin(), r2, { userIds: [GONE, ABANDONED] }), 'different environments')
  assertEquals(r2.deleted, [])
})

Deno.test('orphan sweep: a prefix another owner still references is left for review', async () => {
  const admin = ownerAdmin(OWNERS, { foreign: { [GONE]: 1 } })
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  const result = await run(admin, r2, { userIds: [GONE, ABANDONED] })
  assertEquals(keysOf(r2.deleted), [`${ABANDONED}/x.webp`])
  assertEquals(result.counts.foreign_referenced, 1)
  assertEquals(result.rows.find((r: any) => r.user_id === GONE)?.foreign_references, 1)
  assertEquals(admin.foreignCalls, [GONE, ABANDONED])
})

Deno.test('orphan sweep: a missing or malformed foreign-reference count deletes nothing', async () => {
  for (const value of [null, undefined, 'x', -1, 1.5, {}]) {
    const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
    const result = await run(ownerAdmin(OWNERS, { foreign: { [GONE]: value } }), r2, { userIds: [GONE] })
    assertEquals(r2.deleted, [])
    assertEquals(result.rows.find((r: any) => r.user_id === GONE)?.status, 'error')
  }
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  await run(ownerAdmin(OWNERS, { foreign: { [GONE]: '0' } }), r2, { userIds: [GONE] })
  assertEquals(r2.deleted.length, 2) // a numeric string from PostgREST bigint is accepted
})

Deno.test('orphan sweep: an object written after the listing is not deleted and the prefix is incomplete', async () => {
  const admin = ownerAdmin()
  let listings = 0
  const r2 = fakeOrphanR2([{ bucket: 'legacy', key: `${GONE}/late.webp`, size: 20 }], {
    onList: prefix => {
      listings += 1
      // Lands right after the first listing returns (the listing copies the store first).
      if (listings === 1) queueMicrotask(() => r2.store.push({ bucket: 'legacy', key: `${prefix}newer.webp`, size: 4 }))
    },
  })
  const result = await run(admin, r2, { userIds: [GONE] })
  assertEquals(keysOf(r2.deleted), [`${GONE}/late.webp`])
  assertEquals(r2.store.some(o => o.key === `${GONE}/newer.webp`), true)
  assertEquals(result.rows.find((r: any) => r.user_id === GONE)?.status, 'incomplete')
  assertEquals(result.complete, false)
})

Deno.test('orphan sweep: an owner that comes back between listing and delete stops the delete', async () => {
  const admin = ownerAdmin()
  const r2 = fakeOrphanR2([{ bucket: 'legacy', key: `${ABANDONED}/x.webp`, size: 7 }], {
    onList: () => { admin.table[ABANDONED] = { ...OWNERS[ABANDONED], has_profile: true, sweepable: false } },
  })
  const result = await run(admin, r2, { userIds: [ABANDONED] })
  assertEquals(r2.deleted, [])
  assertEquals(result.counts.owner_changed, 1)
  assertEquals(result.rows.find((r: any) => r.user_id === ABANDONED)?.owner, 'live')
})

Deno.test('orphan sweep: a failed owner lookup deletes nothing', async () => {
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS)
  await assertRejects(() => run(ownerAdmin(OWNERS, { fail: true }), r2, { userIds: [GONE] }), 'media_prefix_owner_status failed')
  assertEquals(r2.deleted, [])
})

Deno.test('orphan sweep: a failed delete is reported and the next prefix still runs', async () => {
  const r2 = fakeOrphanR2(ORPHAN_OBJECTS, { failDeleteFor: `${GONE}/` })
  const result = await run(ownerAdmin(), r2, { userIds: [GONE, ABANDONED] })
  assertEquals(result.counts.errors, 1)
  assertEquals(result.rows.find((r: any) => r.user_id === GONE)?.status, 'error')
  assertEquals(keysOf(r2.deleted), [`${ABANDONED}/x.webp`])
  assertEquals(result.complete, false)
})

Deno.test('orphan sweep: the prefix limit caps the work per run', async () => {
  const result = await run(ownerAdmin(), fakeOrphanR2(ORPHAN_OBJECTS), { limit: 1, userIds: [GONE, ABANDONED] })
  assertEquals([result.counts.swept, result.complete], [1, false])
})

Deno.test('orphan sweep: a prefix over the object budget is deleted in part and finished by the next run', async () => {
  const many = Array.from({ length: 50_001 }, (_, i) => ({ bucket: 'legacy', key: `${GONE}/o${i}.webp`, size: 1 }))
  const r2 = fakeOrphanR2(many)
  const first = await run(ownerAdmin(), r2, { userIds: [GONE] })
  assertEquals([first.rows.find((r: any) => r.user_id === GONE)?.status, first.counts.objects_deleted, first.complete], ['partial', 50_000, false])
  const second = await run(ownerAdmin(), r2, { userIds: [GONE] })
  assertEquals([second.counts.swept, second.counts.objects_deleted, second.complete], [1, 1, true])
})

Deno.test('orphan sweep: a failed delete still uses up the object budget', async () => {
  const gone = Array.from({ length: 30_000 }, (_, i) => ({ bucket: 'legacy', key: `${GONE}/o${i}.webp`, size: 1 }))
  const abandoned = Array.from({ length: 30_000 }, (_, i) => ({ bucket: 'legacy', key: `${ABANDONED}/o${i}.webp`, size: 1 }))
  const r2 = fakeOrphanR2([...gone, ...abandoned], { failDeleteFor: `${GONE}/` })
  const result = await run(ownerAdmin(), r2, { userIds: [GONE, ABANDONED] })
  // The failed 30,000 count; only 20,000 of the second prefix fit the 50,000 budget.
  assertEquals(r2.deleted.length, 20_000)
  assertEquals(result.counts.errors, 1)
})

Deno.test('orphan sweep: request validation (reason, purge switch, user_ids, after)', async () => {
  const { calls, adminClient } = purgeSpyClients()
  const base = { adminClient, adminUser: { id: 'admin', email: null }, authHeader: '' }
  const body = (extra: Record<string, unknown>) => ({ action: 'sweep_orphan_media_prefixes', reason: 'test', ...extra })
  const disabled = await handleAdminAction({ ...base, env: {}, requestBody: body({ dry_run: false, user_ids: [GONE] }) })
  assertEquals([disabled.status, (disabled.body as any).error?.code], [409, TOMBSTONE_PURGE_DISABLED])
  for (const userIds of [undefined, [], ['not-a-uuid'], [GONE.toUpperCase()], Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)]) {
    const response = await handleAdminAction({ ...base, env: ENABLED, requestBody: body({ dry_run: false, user_ids: userIds }) })
    assertEquals((response.body as any).error?.code, 'user_ids_required')
  }
  const badAfter = await handleAdminAction({ ...base, env: {}, requestBody: body({ after: 'x' }) })
  assertEquals((badAfter.body as any).error?.code, 'invalid_after')
  const noReason = await handleAdminAction({ ...base, env: {}, requestBody: { action: 'sweep_orphan_media_prefixes' } })
  assertEquals(noReason.status, 400)
  assertEquals(calls, [])
})

Deno.test('orphan sweep client: fails closed without R2_PRIVATE_BUCKET_NAME and lists only <user_id>/ prefixes', async () => {
  const creds = { R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_S3_ENDPOINT: 'https://r2.example.invalid' }
  let code = ''
  try { createOrphanSweepR2Client(creds) } catch (error) { code = String((error as any)?.code) }
  assertEquals(code, 'missing_r2_configuration')
  assertEquals(createOrphanSweepR2Client({ ...creds, R2_PRIVATE_BUCKET_NAME: 'none' }).buckets, ['sporely-media'])
  assertEquals(createOrphanSweepR2Client({ ...creds, R2_PRIVATE_BUCKET_NAME: 'priv' }).buckets, ['sporely-media', 'priv'])
  const client = createOrphanSweepR2Client({ ...creds, R2_PRIVATE_BUCKET_NAME: 'none' })
  await assertRejects(() => client.listObjects(''), 'not <user_id>/')
  await assertRejects(() => client.listObjects('artsorakel/'), 'not <user_id>/')
})

// ── Admin gate ───────────────────────────────────────────────────────

Deno.test('admin gate: only an admin who is not banned', () => {
  assertEquals(isAdminAccessAllowed({ is_admin: true, is_banned: false }), true)
  for (const profile of [
    { is_admin: true, is_banned: true },
    { is_admin: false, is_banned: false },
    { is_admin: true },
    { is_admin: true, is_banned: null },
    { is_admin: 'true', is_banned: false },
    { is_admin: true, is_banned: 'false' },
    null,
    undefined,
  ]) {
    assertEquals(isAdminAccessAllowed(profile as any), false)
  }
})

Deno.test('admin gate: index.ts reads is_banned and checks the gate before the service-role client', async () => {
  const source = await Deno.readTextFile(new URL('./index.ts', import.meta.url))
  const select = source.indexOf(".select('id, is_admin, is_banned')")
  const gate = source.indexOf('if (!isAdminAccessAllowed(profile)) {')
  const adminClient = source.indexOf('const adminClient = getAdminClient()')
  assertEquals(select > 0 && gate > select && adminClient > gate, true)
  assertEquals(source.includes('profile?.is_admin'), false)
})

Deno.test('admin gate: an admin cannot ban their own profile (the gate would lock them out)', async () => {
  const admin = '00000000-0000-4000-8000-0000000000c1'
  for (const target of [admin, admin.toUpperCase()]) {
    const { calls, adminClient } = purgeSpyClients()
    const response = await handleAdminAction({
      adminClient,
      adminUser: { id: admin, email: null },
      authHeader: '',
      requestBody: { action: 'ban_profile', user_id: target, reason: 'test' },
      env: {},
    })
    assertEquals([response.status, (response.body as any).error?.code], [400, 'cannot_ban_self'])
    assertEquals(calls, [])
  }
})
