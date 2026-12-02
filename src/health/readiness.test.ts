import { describe, expect, test } from 'bun:test'

import { authReady, stalwartReachable } from './readiness.ts'

describe('authReady', () => {
  const probe = async (status: number) => {
    const original = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = ((url: string) => {
      seen.push(url)
      return Promise.resolve(new Response(null, { status }))
    }) as unknown as typeof fetch
    try {
      const outcome = await authReady('https://auth.example.com/api/auth')(3000).then(
        (detail) => ({ detail }),
        (error: Error) => ({ error: error.message })
      )
      return { outcome, seen }
    } finally {
      globalThis.fetch = original
    }
  }

  test("reads auth's /readyz at the issuer's origin and passes on a 200", async () => {
    const { outcome, seen } = await probe(200)
    expect(outcome).toEqual({ detail: 'HTTP 200' })
    expect(seen).toEqual(['https://auth.example.com/readyz'])
  })

  test("fails when auth's /readyz is not ready, such as when auth cannot read its tables", async () => {
    expect((await probe(503)).outcome).toEqual({ error: 'HTTP 503' })
  })

  test('fails on any other status, such as the 401 an unauthenticated userinfo call answers', async () => {
    expect((await probe(401)).outcome).toEqual({ error: 'HTTP 401' })
  })
})

describe('stalwartReachable', () => {
  test('probes Stalwart JMAP and returns the HTTP status', async () => {
    const original = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = ((url: string) => {
      seen.push(url)
      return Promise.resolve(new Response(null, { status: 200 }))
    }) as unknown as typeof fetch
    try {
      const detail = await stalwartReachable('https://mail.example.com')(3000)
      expect(detail).toBe('HTTP 200')
      expect(seen[0]).toBe('https://mail.example.com/jmap/session')
    } finally {
      globalThis.fetch = original
    }
  })
})
