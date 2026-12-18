// Blob download via the session's RFC 8620 §6.2 `downloadUrl` URI template.
//
// The template carries `{accountId}`, `{blobId}`, `{name}`, and `{type}`
// placeholders (Stalwart: `/jmap/download/{accountId}/{blobId}/{name}?accept={type}`).
// Expansion URI-encodes every value so filenames with spaces, slashes, or
// unicode and media types with `/` stay one path/query segment.

import { fetchJmapOnOrigin } from './http.ts'
import { JmapError } from './session.ts'
import { fetchWithHeadersDeadline, jmapTimeoutSignal } from './timeout.ts'

export interface BlobDownloadParams {
  accountId: string
  // Full Authorization header value — same seam as every other wrapper.
  authorization: string
  blobId: string
  // The session's `downloadUrl` URI template.
  downloadUrl: string
  name: string
  // Aborts the download, body included; the headers deadline applies either way.
  signal?: AbortSignal
  type: string
}

export const blobDownloadUrl = (
  template: string,
  p: Omit<BlobDownloadParams, 'authorization' | 'downloadUrl' | 'signal'>
): string =>
  template
    .replaceAll('{accountId}', encodeURIComponent(p.accountId))
    .replaceAll('{blobId}', encodeURIComponent(p.blobId))
    .replaceAll('{name}', encodeURIComponent(p.name))
    .replaceAll('{type}', encodeURIComponent(p.type))

// Fetch the blob and hand back the *streamed* Response — the body is never
// buffered here, so a large attachment can be piped straight through to the
// consumer (the MCP `/attachments/:token` route) without memory pressure.
export const blobDownload = async (p: BlobDownloadParams): Promise<Response> => {
  const url = blobDownloadUrl(p.downloadUrl, p)
  // Headers-only deadline: the body is piped straight through to the consumer,
  // so a whole-exchange timeout would cut a slow attachment off mid-transfer.
  const res = await fetchWithHeadersDeadline(url, { headers: { authorization: p.authorization }, signal: p.signal })
  if (res.status !== 200) {
    throw new JmapError(res.status, `jmap blob download returned ${res.status}`)
  }
  return res
}

// The body's bytes up to `limit`, and whether it holds more. Stops reading
// once past the limit, so an oversized body is never buffered whole.
// `timeoutMs` bounds the whole read, so a body that stalls fails the call
// instead of hanging it.
export const readBounded = async (
  res: Response,
  limit: number,
  timeoutMs?: number
): Promise<{ bytes: Uint8Array; more: boolean }> => {
  const reader = res.body?.getReader()
  if (!reader) {
    return { bytes: new Uint8Array(), more: false }
  }
  let timedOut = false
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          reader.cancel().catch(() => undefined)
        }, timeoutMs)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total <= limit) {
      const { done, value } = await reader.read()
      if (timedOut) {
        throw new Error(`the body did not arrive within ${timeoutMs} ms`)
      }
      if (done) {
        break
      }
      chunks.push(value)
      total += value.length
    }
  } finally {
    clearTimeout(timer)
  }
  await reader.cancel()
  return { bytes: Buffer.concat(chunks).subarray(0, limit), more: total > limit }
}

// How long a blob read may take, body included: a 25 MB attachment at a slow
// link's pace, with room to spare.
const BLOB_READ_TIMEOUT_MS = 120_000

export interface BlobReadParams extends Omit<BlobDownloadParams, 'downloadUrl'> {
  limit: number
}

// A blob's bytes up to `limit`, for a caller that writes them somewhere else
// (save_attachments) rather than piping them through.
export const blobRead = async (
  p: BlobReadParams & { downloadUrl: string }
): Promise<{ bytes: Uint8Array; more: boolean }> => readBounded(await blobDownload(p), p.limit, BLOB_READ_TIMEOUT_MS)

// Blob upload via the session's RFC 8620 §6.1 `uploadUrl` URI template
// (single `{accountId}` placeholder). Returns the server-assigned blobId,
// the handle a subsequent set call (e.g. SieveScript/set) references.

export interface BlobUploadParams {
  accountId: string
  // Full Authorization header value — same seam as every other wrapper.
  authorization: string
  content: string | Uint8Array
  // Media type of the uploaded bytes (e.g. "application/sieve").
  type: string
  // The session's `uploadUrl` URI template.
  uploadUrl: string
}

export const blobUpload = async (p: BlobUploadParams): Promise<string> => {
  const url = p.uploadUrl.replaceAll('{accountId}', encodeURIComponent(p.accountId))
  const res = await fetchJmapOnOrigin(url, {
    body: p.content,
    headers: { authorization: p.authorization, 'content-type': p.type },
    method: 'POST',
    signal: jmapTimeoutSignal(),
  })
  // RFC 8620 leaves the success code to the server; Stalwart answers 200.
  if (res.status !== 200 && res.status !== 201) {
    throw new JmapError(res.status, `jmap blob upload returned ${res.status}`)
  }
  const body = (await res.json()) as { blobId?: unknown }
  if (typeof body.blobId !== 'string') {
    throw new JmapError(res.status, 'malformed jmap blob upload response')
  }
  return body.blobId
}
