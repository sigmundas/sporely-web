// One S3 client for R2 in every Edge Function.
//
// The AWS SDK's default Node request handler goes through Deno's node:http
// compatibility layer. In production (2026-11-30) an admin-ops purge died
// there between two R2 calls with an uncatchable
//   event loop error: TypeError: unexpected end of file
//     at IncomingMessageForClient._read (node:http)
// after deleting the first key of a family: the error is raised on a response
// stream outside any awaited promise, so no try/catch sees it and the whole
// invocation returns 503. The fetch handler uses the runtime's own fetch and
// never touches node:http.
import { S3Client } from 'npm:@aws-sdk/client-s3@3.1091.0'
import { FetchHttpHandler } from 'npm:@smithy/fetch-http-handler@5.6.8'

export function createR2S3Client(config: { endpoint: string; accessKeyId: string; secretAccessKey: string }) {
  return new S3Client({
    region: 'auto',
    endpoint: config.endpoint,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // fetch follows redirects by default (node:http did not). A redirected
    // DELETE would come back as a GET's 200 and read as a successful delete,
    // so a redirect is an error.
    requestHandler: new FetchHttpHandler({ requestInit: () => ({ redirect: 'error' }) }),
  })
}
