// The image proxy's pinned fetch against a real HTTPS server, the part the
// unit tests in image-proxy.test.ts fake. node:test, not bun:test: CI runs
// this file under Node as well (scripts/test-node.ts), where fetch could not
// pin (#194).
//
// The fetch is driven directly rather than through createImageProxy: the
// proxy refuses a loopback address before it fetches, which is the point of
// its address check.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'

import { createPinnedFetch } from './image-proxy.ts'

// A self-signed certificate for one test hostname, made per run so the
// repository carries no private key.
const HOSTNAME = 'img.example.com'
const makeCertificate = (): { cert: string; key: string } => {
  const dir = mkdtempSync(path.join(tmpdir(), 'image-proxy-tls-'))
  try {
    const result = spawnSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      path.join(dir, 'key.pem'),
      '-out',
      path.join(dir, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      `/CN=${HOSTNAME}`,
      '-addext',
      `subjectAltName=DNS:${HOSTNAME}`,
    ])
    assert.equal(result.status, 0, `openssl failed: ${result.stderr?.toString()}`)
    return {
      cert: readFileSync(path.join(dir, 'cert.pem'), 'utf8'),
      key: readFileSync(path.join(dir, 'key.pem'), 'utf8'),
    }
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

const PNG = Buffer.from('\x89PNG fake image bytes', 'latin1')

describe('createPinnedFetch', () => {
  const { cert, key } = makeCertificate()
  const hosts: string[] = []
  const agents: string[] = []
  let server: Server
  let port = 0

  before(async () => {
    server = createServer({ cert, key }, (req, res) => {
      hosts.push(req.headers.host ?? '')
      agents.push(req.headers['user-agent'] ?? '')
      if (req.url === '/redirect.png') {
        res.writeHead(302, { location: 'https://other.example.com/x.png' }).end()
        return
      }
      if (req.url === '/gzip.png') {
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'image/png' }).end(gzipSync(PNG))
        return
      }
      res.writeHead(200, { 'content-type': 'image/png' }).end(PNG)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    port = address.port
  })

  after(() => {
    server.close()
  })

  const fetchAt = (hostname: string, file: string, address = '127.0.0.1'): Promise<Response> =>
    createPinnedFetch({ ca: cert })(new URL(`https://${hostname}:${port}/${file}`), address, AbortSignal.timeout(5000))

  test('connects to the pinned address and verifies the certificate against the hostname', async () => {
    const res = await fetchAt(HOSTNAME, 'qr.png')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG)
    assert.equal(hosts.at(-1), `${HOSTNAME}:${port}`)
    assert.ok(agents.at(-1), 'sends a User-Agent')
  })

  test('fails when the certificate is for another name', async () => {
    await assert.rejects(fetchAt('other.example.com', 'qr.png'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  })

  test('hands a redirect back instead of following it', async () => {
    const res = await fetchAt(HOSTNAME, 'redirect.png')
    assert.equal(res.status, 302)
    assert.equal(res.ok, false)
  })

  test('decodes a gzip-encoded body and drops its length', async () => {
    const res = await fetchAt(HOSTNAME, 'gzip.png')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-length'), null)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG)
  })

  test('connects each request to its own pin, never to a kept-alive socket of an earlier one', async () => {
    const first = await fetchAt(HOSTNAME, 'qr.png')
    await first.arrayBuffer()
    // Nothing listens on 127.0.0.2, so only a reused socket could answer.
    await assert.rejects(fetchAt(HOSTNAME, 'qr.png', '127.0.0.2'))
  })
})
