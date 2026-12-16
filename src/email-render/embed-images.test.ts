// The images of a preview without links (embed-images.ts). node:test, not
// bun:test: the package runs this path under Node, so CI runs this file there
// too (scripts/test-node.ts).

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { createRemoteImageSource, EMBED_LIMITS, type EmbedSources, embedEmailImages } from './embed-images.ts'

const png = (size: number): Uint8Array => new Uint8Array(size).fill(7)
const srcs = (html: string): string[] => [...html.matchAll(/src="([^"]*)"/gu)].map((m) => m[1] ?? '')

const sources = (overrides: Partial<EmbedSources> = {}): EmbedSources => ({
  cid: () => Promise.resolve({ bytes: png(4), type: 'image/png' }),
  remote: () => Promise.resolve({ bytes: png(4), type: 'image/jpeg' }),
  ...overrides,
})

describe('embedEmailImages', () => {
  test('embeds cid and remote images as data: images and drops the rest', async () => {
    const html =
      '<img src="cid:a@x.example"><img src="https://cdn.example.com/b.jpg">' +
      '<img src="https://cdn.example.com/b.jpg"><img src="/relative.png">'
    const out = await embedEmailImages(html, sources())
    const found = srcs(out.html)
    assert.equal(found.length, 3)
    assert.ok(found[0]?.startsWith('data:image/png;base64,'))
    assert.ok(found[1]?.startsWith('data:image/jpeg;base64,'))
    const jpg = await embedEmailImages(
      '<img src="cid:j@x.example">',
      sources({ cid: () => Promise.resolve({ bytes: png(4), type: 'image/jpg' }) })
    )
    assert.ok(srcs(jpg.html)[0]?.startsWith('data:image/jpeg;base64,'))
    // A repeated source counts once; the relative src was never an image source.
    assert.equal(out.imagesLeftOut, 0)
  })

  test('drops and counts an image over the per-image cap, not raster, or failing', async () => {
    const html =
      '<img src="cid:big@x.example"><img src="cid:svg@x.example">' +
      '<img src="https://cdn.example.com/fail.png"><img src="cid:ok@x.example">'
    const out = await embedEmailImages(
      html,
      sources({
        cid: (cid) =>
          Promise.resolve(
            cid.startsWith('big')
              ? { bytes: png(EMBED_LIMITS.maxImageBytes + 1), type: 'image/png' }
              : { bytes: png(4), type: cid.startsWith('svg') ? 'image/svg+xml' : 'image/gif' }
          ),
        remote: () => Promise.reject(new Error('unreachable')),
      })
    )
    assert.equal(out.imagesLeftOut, 3)
    assert.equal(srcs(out.html).length, 1)
  })

  test('keeps the total under its cap', async () => {
    const html = Array.from({ length: 8 }, (_, i) => `<img src="cid:${i}@x.example">`).join('')
    let calls = 0
    const out = await embedEmailImages(
      html,
      sources({
        cid: () => {
          calls += 1
          return Promise.resolve({ bytes: png(calls === 3 ? 600 : 400), type: 'image/png' })
        },
      }),
      { ...EMBED_LIMITS, concurrency: 1, maxTotalBytes: 1000 }
    )
    // 400 + 400 fit; the third (600) and the rest (400) would overflow it.
    // 200 bytes stay free, so a smaller image could still fit: all eight run.
    assert.equal(srcs(out.html).length, 2)
    assert.equal(out.imagesLeftOut, 6)
    assert.equal(calls, 8)
  })

  test('runs at most the given number of fetches at once', async () => {
    const html = Array.from({ length: 12 }, (_, i) => `<img src="cid:${i}@x.example">`).join('')
    let running = 0
    let peak = 0
    await embedEmailImages(
      html,
      sources({
        cid: async () => {
          running += 1
          peak = Math.max(peak, running)
          await new Promise((resolve) => setTimeout(resolve, 5))
          running -= 1
          return { bytes: png(4), type: 'image/png' }
        },
      })
    )
    assert.equal(peak, EMBED_LIMITS.concurrency)
  })

  test('gives up on what has not arrived by the deadline', async () => {
    const html = '<img src="cid:slow@x.example"><img src="cid:fast@x.example">'
    const started = Date.now()
    const out = await embedEmailImages(
      html,
      sources({
        cid: (cid) =>
          cid.startsWith('slow') ? new Promise(() => undefined) : Promise.resolve({ bytes: png(4), type: 'image/png' }),
      }),
      { ...EMBED_LIMITS, timeoutMs: 50 }
    )
    assert.ok(Date.now() - started < 1000)
    assert.equal(out.imagesLeftOut, 1)
    assert.equal(srcs(out.html).length, 1)
  })
})

test('starts no fetch once the total is reached', async () => {
  const html = Array.from({ length: 5 }, (_, i) => `<img src="cid:${i}@x.example">`).join('')
  let calls = 0
  const out = await embedEmailImages(
    html,
    sources({
      cid: () => {
        calls += 1
        return Promise.resolve({ bytes: png(500), type: 'image/png' })
      },
    }),
    { ...EMBED_LIMITS, concurrency: 1, maxTotalBytes: 1000 }
  )
  assert.equal(calls, 2)
  assert.equal(out.imagesLeftOut, 3)
})

test('budgets a repeated image per occurrence, not per source', async () => {
  const html = '<img src="cid:a@x.example">'.repeat(10)
  const out = await embedEmailImages(
    html,
    sources({ cid: () => Promise.resolve({ bytes: png(300), type: 'image/png' }) }),
    { ...EMBED_LIMITS, maxTotalBytes: 3000 }
  )
  // 300 bytes are 400 in base64; a 3000-byte budget holds about ten of them
  // with the header allowance, so the HTML stays near the cap however often
  // the image repeats.
  assert.ok(out.html.length < 3000 * 2 + 4096)
  const many = await embedEmailImages(
    '<img src="cid:a@x.example">'.repeat(200),
    sources({ cid: () => Promise.resolve({ bytes: png(300), type: 'image/png' }) }),
    { ...EMBED_LIMITS, maxTotalBytes: 3000 }
  )
  assert.ok(many.html.length < 3000 * 2 + 4096 + 200 * 10)
  assert.ok(srcs(many.html).length < 200)
  assert.equal(many.imagesLeftOut, 1)
})

describe('createRemoteImageSource', () => {
  const signal = (): AbortSignal => AbortSignal.timeout(5000)
  const publicHost = () => Promise.resolve(['93.184.216.34'])
  const respond =
    (body: Uint8Array, type: string, status = 200) =>
    () =>
      Promise.resolve(new Response(body, { headers: { 'content-type': type }, status }))

  test('returns the bytes of a raster image from a public address', async () => {
    const remote = createRemoteImageSource({ pinnedFetch: respond(png(10), 'image/png'), resolve: publicHost })
    const image = await remote('https://cdn.example.com/a.png', 100, signal())
    assert.equal(image?.type, 'image/png')
    assert.equal(image?.bytes.byteLength, 10)
  })

  test('refuses a URL the proxy would not mint, an internal address, a non-raster type or an oversized body', async () => {
    const ok = respond(png(10), 'image/png')
    assert.equal(
      await createRemoteImageSource({ pinnedFetch: ok, resolve: publicHost })(
        'http://cdn.example.com/a.png',
        100,
        signal()
      ),
      null
    )
    const internal = () => Promise.resolve(['10.0.0.5'])
    assert.equal(
      await createRemoteImageSource({ pinnedFetch: ok, resolve: internal })(
        'https://cdn.example.com/a.png',
        100,
        signal()
      ),
      null
    )
    const svg = respond(png(10), 'image/svg+xml')
    assert.equal(
      await createRemoteImageSource({ pinnedFetch: svg, resolve: publicHost })(
        'https://cdn.example.com/a.svg',
        100,
        signal()
      ),
      null
    )
    assert.equal(
      await createRemoteImageSource({ pinnedFetch: ok, resolve: publicHost })(
        'https://cdn.example.com/a.png',
        5,
        signal()
      ),
      null
    )
  })
})
