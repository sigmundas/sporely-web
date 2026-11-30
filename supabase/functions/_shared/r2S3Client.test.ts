import { DeleteObjectCommand, DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command } from 'npm:@aws-sdk/client-s3@3.1091.0'
import { FetchHttpHandler } from 'npm:@smithy/fetch-http-handler@5.6.8'
import { createR2S3Client } from './r2S3Client.ts'

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message)
}

function assertEquals(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`)
  }
}

Deno.test('the R2 client sends through fetch, not node:http', () => {
  const client = createR2S3Client({ endpoint: 'http://127.0.0.1:1', accessKeyId: 'a', secretAccessKey: 'b' })
  assert(client.config.requestHandler instanceof FetchHttpHandler, 'requestHandler is not a FetchHttpHandler')
})

// A small S3 stand-in with the response shapes the purge sees from R2: a HEAD
// 200 with a Content-Length and no body, a HEAD 404 whose Content-Length
// describes an error body it does not send, DELETE 204, list and batch delete.
function startMockS3() {
  const objects = new Map<string, number>([['b/u/1/6.webp', 440686], ['b/u/1/thumb_6.webp', 9000]])
  const errorXml = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>'
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen() {} }, async req => {
    const url = new URL(req.url)
    const path = decodeURIComponent(url.pathname.replace(/^\//, ''))
    if (req.method === 'HEAD') {
      const size = objects.get(path)
      if (size === undefined) {
        return new Response(null, { status: 404, headers: { 'Content-Type': 'application/xml', 'Content-Length': String(errorXml.length) } })
      }
      return new Response(null, { status: 200, headers: { 'Content-Length': String(size), 'Content-Type': 'image/webp' } })
    }
    if (req.method === 'DELETE' && path.startsWith('b/redirect/')) {
      return new Response(null, { status: 303, headers: { Location: `${url.origin}/status` } })
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      return new Response('ok', { status: 200 })
    }
    if (req.method === 'DELETE') {
      objects.delete(path)
      return new Response(null, { status: 204 })
    }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const keys = [...objects.keys()].filter(k => k.startsWith(`b/${prefix}`)).map(k => k.slice(2))
      const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys.map(k => `<Contents><Key>${k}</Key><Size>${objects.get(`b/${k}`)}</Size></Contents>`).join('')}</ListBucketResult>`
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/xml' } })
    }
    if (req.method === 'POST' && url.searchParams.has('delete')) {
      const xml = await req.text()
      const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1])
      for (const key of keys) objects.delete(`b/${key}`)
      const body = `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${keys.map(k => `<Deleted><Key>${k}</Key></Deleted>`).join('')}</DeleteResult>`
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/xml' } })
    }
    return new Response('unexpected', { status: 500 })
  })
  return { server, objects, endpoint: `http://127.0.0.1:${server.addr.port}` }
}

Deno.test('head, delete, list and batch delete work through the fetch handler', async () => {
  const mock = startMockS3()
  try {
    const client = createR2S3Client({ endpoint: mock.endpoint, accessKeyId: 'a', secretAccessKey: 'b' })
    // R2 is reached path-style through the endpoint in production; the mock
    // reads the bucket from the path too.
    client.config.forcePathStyle = true

    const present = await client.send(new HeadObjectCommand({ Bucket: 'b', Key: 'u/1/6.webp' }))
    assertEquals([present.$metadata.httpStatusCode, present.ContentLength], [200, 440686])

    await client.send(new DeleteObjectCommand({ Bucket: 'b', Key: 'u/1/6.webp' }))
    assertEquals(mock.objects.has('b/u/1/6.webp'), false)

    // The purge's sequence: a missing variant right after a delete, then the
    // next existing key. A 404 must reject the call, not end the isolate.
    for (const key of ['u/1/cards_6.webp', 'u/1/6.webp']) {
      let status: number | undefined
      try {
        await client.send(new HeadObjectCommand({ Bucket: 'b', Key: key }))
      } catch (error) {
        status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
      }
      assertEquals(status, 404)
    }
    const thumb = await client.send(new HeadObjectCommand({ Bucket: 'b', Key: 'u/1/thumb_6.webp' }))
    assertEquals(thumb.ContentLength, 9000)

    const page = await client.send(new ListObjectsV2Command({ Bucket: 'b', Prefix: 'u/' }))
    assertEquals((page.Contents ?? []).map(o => o.Key), ['u/1/thumb_6.webp'])

    const deleted = await client.send(new DeleteObjectsCommand({
      Bucket: 'b',
      Delete: { Objects: [{ Key: 'u/1/thumb_6.webp' }], Quiet: false },
    }))
    assertEquals((deleted.Deleted ?? []).map(o => o.Key), ['u/1/thumb_6.webp'])
    assertEquals(mock.objects.size, 0)

    // A redirected DELETE must fail, never read as deleted.
    let redirectFailed = false
    try {
      await client.send(new DeleteObjectCommand({ Bucket: 'b', Key: 'redirect/x.webp' }))
    } catch {
      redirectFailed = true
    }
    assertEquals(redirectFailed, true)
  } finally {
    await mock.server.shutdown()
  }
})
