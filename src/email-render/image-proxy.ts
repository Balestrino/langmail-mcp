// Image proxy for the email-viewer: remote images referenced by an email's
// HTML are fetched by this server and streamed to the iframe, so the
// client never contacts the sender's (tracking) domains — the same privacy
// stance the rest of the product takes.
//
// Same capability-URL model as /attachments/:token (ADR 0007): preview_email
// mints an unguessable token per remote URL; GET /image-proxy/:token redeems
// it. In-memory state is fine — one container, and a restart only breaks
// image URLs inside an already-rendered preview until the tool is re-called.
//
// The upstream URL is sender-controlled, so this is an SSRF surface:
// `isProxyableImageUrl` gates what gets minted (https, default port, public
// hostname shape, no credentials); at fetch time the hostname is resolved,
// every address must be public, and the connection is pinned to the checked
// address (resolve-and-pin), so a DNS-rebinding domain cannot swap in an
// internal one between check and connect. Redirects are refused rather than
// followed, and the response must be a raster image type within a byte cap
// enforced on the actual stream, not the declared length.

import { lookup } from 'node:dns/promises'
import { type IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { BlockList, isIPv4, isIPv6, type LookupFunction } from 'node:net'
import { pipeline, Readable, type Transform } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

import { logger } from '../logger/index.ts'

// A day, not minutes: these URLs are embedded in a rendered preview the user
// re-opens from conversation scrollback — a short TTL turns every image into
// a broken icon an hour later. The store is in-memory, so a redeploy still
// invalidates everything; that residual gap needs signed stateless URLs.
const IMAGE_PROXY_TTL_HOURS = 24
const TTL_MS = IMAGE_PROXY_TTL_HOURS * 60 * 60 * 1000

// Big enough for any real inline/hero image; a 4K photo attachment is not
// what an email body embeds.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

const FETCH_TIMEOUT_MS = 10_000

// Hostname shapes that smell like an internal target rather than a public
// image host. A cheap mint-time filter; the resolved address is checked again
// at fetch time (`isPublicAddress`), which is the actual SSRF defense.
const IP_LITERAL_RE = /^(\d{1,3}\.){3}\d{1,3}$/u
const INTERNAL_SUFFIXES = ['.internal', '.local', '.localdomain']

export const isProxyableImageUrl = (raw: string): boolean => {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
    return false
  }
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || IP_LITERAL_RE.test(host) || host.startsWith('[')) {
    return false
  }
  if (!host.includes('.') || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) {
    return false
  }
  return true
}

// Non-public ranges a resolved upstream address must not fall into. An
// IPv4-mapped IPv6 address (::ffff:10.0.0.1) is matched against the IPv4
// rules by BlockList itself.
const NON_PUBLIC_RANGES: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'], // "this network"
  ['10.0.0.0', 8, 'ipv4'], // RFC 1918
  ['100.64.0.0', 10, 'ipv4'], // CGNAT, also the tailnet range
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['169.254.0.0', 16, 'ipv4'], // link-local, cloud metadata
  ['172.16.0.0', 12, 'ipv4'], // RFC 1918
  ['192.0.0.0', 24, 'ipv4'], // IETF protocol assignments
  ['192.168.0.0', 16, 'ipv4'], // RFC 1918
  ['198.18.0.0', 15, 'ipv4'], // benchmarking
  ['224.0.0.0', 4, 'ipv4'], // multicast
  ['240.0.0.0', 4, 'ipv4'], // reserved, broadcast
  ['::', 96, 'ipv6'], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0:0', 96, 'ipv6'], // SIIT, embeds an IPv4 address
  ['64:ff9b::', 96, 'ipv6'], // NAT64, embeds an IPv4 address
  ['64:ff9b:1::', 48, 'ipv6'], // local-use NAT64
  ['2002::', 16, 'ipv6'], // 6to4, embeds an IPv4 address
  ['fc00::', 7, 'ipv6'], // unique local
  ['fec0::', 10, 'ipv6'], // deprecated site-local
  ['fe80::', 10, 'ipv6'], // link-local
  ['ff00::', 8, 'ipv6'], // multicast
]

const nonPublic = new BlockList()
for (const [network, prefix, family] of NON_PUBLIC_RANGES) {
  nonPublic.addSubnet(network, prefix, family)
}

// Fails closed: BlockList.check reports an unparseable string as unblocked,
// so anything that is not an IP literal is refused here.
export const isPublicAddress = (address: string): boolean => {
  if (isIPv6(address)) {
    return !nonPublic.check(address, 'ipv6')
  }
  return isIPv4(address) && !nonPublic.check(address, 'ipv4')
}

// All addresses the hostname resolves to; injectable so tests need no DNS.
export type ResolveHost = (hostname: string) => Promise<string[]>

const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true })).map((entry) => entry.address)

export interface ImageProxyStore {
  // The upstream URL, or null when unknown/expired (indistinguishable).
  lookup: (token: string) => string | null
  // Minted token (base64url, 256-bit). The same URL re-mints to the same
  // token while unexpired, so an email with a repeated logo yields one entry.
  mint: (url: string) => string
}

const mintToken = (): string => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('base64url')
}

export const createImageProxyStore = (now: () => number = Date.now): ImageProxyStore => {
  const byToken = new Map<string, { expiresAt: number; url: string }>()
  const byUrl = new Map<string, string>()

  // Lazy sweep on mint/lookup keeps both maps bounded without a timer.
  const sweep = (): void => {
    const t = now()
    for (const [token, entry] of byToken) {
      if (entry.expiresAt <= t) {
        byToken.delete(token)
        byUrl.delete(entry.url)
      }
    }
  }

  return {
    lookup: (token) => {
      sweep()
      return byToken.get(token)?.url ?? null
    },
    mint: (url) => {
      sweep()
      const existing = byUrl.get(url)
      if (existing) {
        // Restart the window: the preview minted just now must not ship
        // image URLs that inherit a nearly-spent TTL from an earlier one.
        const entry = byToken.get(existing)
        if (entry) {
          entry.expiresAt = now() + TTL_MS
        }
        return existing
      }
      const token = mintToken()
      byToken.set(token, { expiresAt: now() + TTL_MS, url })
      byUrl.set(url, token)
      return token
    },
  }
}

export type ImageProxy = (token: string) => Promise<Response>

const notFound = (): Response => new Response('not found\n', { status: 404 })
const upstreamError = (): Response => new Response('upstream error\n', { status: 502 })

// Raster types only. image/svg+xml deliberately fails this check: it is the
// one image subtype that executes script when a browser navigates to it
// directly, and this proxy serves from our origin.
const RASTER_TYPES = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'])

export const isRasterImageType = (contentType: string): boolean => {
  const bare = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  return RASTER_TYPES.has(bare)
}

// Enforce the size cap on the actual bytes, not the declared content-length —
// a chunked response (no length header) must not stream unbounded. Exceeding
// the limit errors the stream, which truncates the response mid-flight.
export const byteLimit = (maxBytes: number): TransformStream<Uint8Array, Uint8Array> => {
  let seen = 0
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > maxBytes) {
        controller.error(new Error('image proxy byte limit exceeded'))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

// dns.lookup takes no signal, so the request deadline is raced against it:
// a sender domain whose nameservers never answer must not hold the request
// past FETCH_TIMEOUT_MS.
const withDeadline = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })

// Resolve the upstream hostname into the addresses to try, in order. Every
// resolved address must be public: a mixed answer is a rebinding tell, not a
// host worth serving images from. IPv4 goes first regardless of resolver
// order: the container runs on podman's default bridge without IPv6 egress
// (infra/modules/mcp.nix).
const pinCandidates = async (hostname: string, resolve: ResolveHost, signal: AbortSignal): Promise<string[]> => {
  const addresses = await withDeadline(resolve(hostname), signal)
  if (!addresses.every(isPublicAddress)) {
    return []
  }
  return [...addresses.filter((address) => !isIPv6(address)), ...addresses.filter((address) => isIPv6(address))]
}

// Fetches the upstream URL over a connection to one checked address. Takes
// the address rather than resolving the hostname itself, so the connection
// goes where pinCandidates checked; injectable so tests need no network.
export type PinnedFetch = (url: URL, address: string, signal: AbortSignal) => Promise<Response>

const decoders: Record<string, () => Transform> = {
  br: () => createBrotliDecompress(),
  deflate: () => createInflate(),
  gzip: () => createGunzip(),
  'x-gzip': () => createGunzip(),
}

// The node:https response as a web Response, its body decoded as fetch
// would decode it.
const toResponse = (res: IncomingMessage): Response => {
  const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase() || 'identity'
  const decoder = decoders[encoding]
  if (!(decoder || encoding === 'identity')) {
    throw new Error('image proxy upstream used an unknown content encoding')
  }
  const headers = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (typeof value === 'string') {
      headers.set(name, value)
    }
  }
  // Decoded here, the body no longer has the declared length.
  if (decoder) {
    headers.delete('content-length')
  }
  // A 204 or 304 cannot carry a body in a web Response.
  if (res.statusCode === 204 || res.statusCode === 304) {
    res.resume()
    return new Response(null, { headers, status: res.statusCode })
  }
  // pipeline, not pipe: a connection cut mid-body must error the decoded
  // stream too, not leave it waiting for an end.
  const source = decoder ? pipeline(res, decoder(), () => undefined) : res
  return new Response(Readable.toWeb(source) as ReadableStream<Uint8Array>, { headers, status: res.statusCode })
}

// node:https under both runtimes: its `lookup` hands the socket the checked
// address, while the URL keeps the hostname, so the Host header, SNI and the
// certificate check all use the name the sender wrote. Fetch cannot pin this
// way on Node: its `tls.serverName` is Bun's and Node ignores it.
// node:https follows no redirect, so a 3xx comes back as a response that
// fails `ok`: a redirect could bounce to a host neither check ever saw.
// `ca` is for tests; the default trusts the runtime's roots.
export const createPinnedFetch =
  (options: { ca?: string } = {}): PinnedFetch =>
  (url, address, signal) =>
    new Promise<Response>((resolve, reject) => {
      const family = isIPv6(address) ? 6 : 4
      const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) {
          callback(null, [{ address, family }])
        } else {
          callback(null, address, family)
        }
      }
      const req = request(
        url,
        {
          // No pooled socket: the agent keys sockets by host and port, so a
          // kept-alive one would carry this request to the address an earlier
          // request was pinned to, skipping `lookup`.
          agent: false,
          ca: options.ca,
          // A generic User-Agent, as fetch sends one: some image hosts refuse
          // a request without it.
          headers: { 'accept-encoding': 'br, gzip, deflate', 'user-agent': 'Mozilla/5.0 (compatible; image-proxy)' },
          lookup: pinnedLookup,
          servername: url.hostname,
          signal,
        },
        (res) => {
          try {
            resolve(toResponse(res))
          } catch (error) {
            res.destroy()
            reject(error)
          }
        }
      )
      req.on('error', reject)
      req.end()
    })

// Fetch from each checked address in turn until one connects. A pinned fetch
// has no fallback of its own, so a host with one dead A record would
// otherwise 502 although its other checked addresses are healthy. All tries
// share the request deadline; once it passes, nothing more is tried.
const fetchPinned = async (
  url: URL,
  candidates: string[],
  pinnedFetch: PinnedFetch,
  signal: AbortSignal
): Promise<Response> => {
  let lastError: unknown = new Error('image proxy has no address to try')
  for (const address of candidates) {
    try {
      return await pinnedFetch(url, address, signal)
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      lastError = error
    }
  }
  throw lastError
}

// A remote image fetched and checked: the response is ok, of a raster type,
// and declares no more than `maxBytes`. The body is the caller's to read under
// that cap. Shared by the proxy route and the in-process embedding of a
// preview without links (embed-images.ts).
export type CheckedImage = { body: ReadableStream<Uint8Array> | null; ok: true; type: string } | { ok: false }

export interface ImageFetchOptions {
  pinnedFetch?: PinnedFetch
  resolve?: ResolveHost
}

export const fetchCheckedImage = async (
  raw: string,
  maxBytes: number,
  signal: AbortSignal,
  { pinnedFetch = createPinnedFetch(), resolve = resolveHost }: ImageFetchOptions = {}
): Promise<CheckedImage> => {
  // The mint-time check again: the in-process path mints nothing.
  if (!isProxyableImageUrl(raw)) {
    return { ok: false }
  }
  const url = new URL(raw)
  let upstream: Response
  try {
    const candidates = await pinCandidates(url.hostname, resolve, signal)
    if (candidates.length === 0) {
      // Logs neither the URL nor the resolved addresses: both are sender
      // infrastructure (see below).
      logger.warn('image proxy upstream has no public address')
      return { ok: false }
    }
    upstream = await fetchPinned(url, candidates, pinnedFetch, signal)
  } catch {
    // Log carries no URL: the target embeds sender infrastructure and the
    // occasional tracking id (REVIEW.md: no request bodies/PII in logs).
    // A timeout during DNS is told apart from a failed connection.
    logger.warn(signal.aborted ? 'image proxy upstream timed out' : 'image proxy upstream fetch failed')
    return { ok: false }
  }
  const type = upstream.headers.get('content-type') ?? ''
  // The declared length is a fast reject; the caller enforces the cap on the
  // real bytes for chunked/lying upstreams.
  const length = Number(upstream.headers.get('content-length') ?? '0')
  if (!(upstream.ok && isRasterImageType(type)) || length > maxBytes) {
    logger.warn({ status: upstream.status }, 'image proxy upstream not a usable image')
    // Releases the upstream connection now rather than at the deadline.
    upstream.body?.cancel().catch(() => undefined)
    return { ok: false }
  }
  return { body: upstream.body, ok: true, type }
}

export const createImageProxy = (
  store: ImageProxyStore,
  pinnedFetch: PinnedFetch = createPinnedFetch(),
  resolve: ResolveHost = resolveHost,
  timeoutMs: number = FETCH_TIMEOUT_MS
): ImageProxy => {
  return async (token) => {
    const raw = store.lookup(token)
    if (!raw) {
      return notFound()
    }
    // One deadline for the DNS lookup and the fetch together.
    const image = await fetchCheckedImage(raw, MAX_IMAGE_BYTES, AbortSignal.timeout(timeoutMs), {
      pinnedFetch,
      resolve,
    })
    if (!image.ok) {
      return upstreamError()
    }
    const headers = new Headers({
      'cache-control': 'private, max-age=300',
      // Belt and braces against active content on our origin: no sniffing
      // away from the raster type, and a sandbox with no capabilities if a
      // browser ever navigates to this URL directly.
      'content-security-policy': "sandbox; default-src 'none'",
      'content-type': image.type,
      'x-content-type-options': 'nosniff',
    })
    // No content-length forwarded: the pinned fetch decompresses a
    // gzip/brotli-encoded upstream, so the header would describe the encoded
    // bytes and make browsers truncate the image. Chunked streaming is fine.
    // Streamed through, never buffered.
    return new Response(image.body?.pipeThrough(byteLimit(MAX_IMAGE_BYTES)) ?? null, { headers })
  }
}
