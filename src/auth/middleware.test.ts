import { describe, expect, mock, spyOn, test } from 'bun:test'

import { logger } from '../logger/index.ts'
import { type AuthContext, createAuthMiddleware } from './middleware.ts'
import { TokenCache } from './token-cache.ts'

const AUTH = 'https://auth.example.com/api/auth'
const RESOURCE = 'https://mcp.example.com'

const withFetch = <T>(
  impl: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>
): Promise<T> => {
  const original = globalThis.fetch
  globalThis.fetch = impl as unknown as typeof fetch
  return fn().finally(() => {
    globalThis.fetch = original
  })
}

const makeMw = (opts: { cache?: TokenCache } = {}) =>
  createAuthMiddleware({
    authIssuer: AUTH,
    cache: opts.cache ?? new TokenCache(),
    publicUrl: RESOURCE,
  })

describe('auth middleware', () => {
  test('returns 401 + WWW-Authenticate when Authorization header is missing', async () => {
    const mw = makeMw()
    const out = await mw(new Request('https://mcp.example.com/mcp'))
    expect(out).toBeInstanceOf(Response)
    const res = out as Response
    expect(res.status).toBe(401)
    const wa = res.headers.get('www-authenticate') ?? ''
    expect(wa.toLowerCase()).toContain('bearer')
    expect(wa).toContain(`resource_metadata="${RESOURCE}/.well-known/oauth-protected-resource"`)
    expect(wa).toContain('scope="openid email offline_access"')
  })

  test('returns 401 when Authorization scheme is not Bearer', async () => {
    const mw = makeMw()
    const out = await mw(
      new Request('https://mcp.example.com/mcp', {
        headers: { authorization: 'Basic abc' },
      })
    )
    expect((out as Response).status).toBe(401)
  })

  test('returns 401 when userinfo rejects the token', async () => {
    const cache = new TokenCache()
    const mw = makeMw({ cache })
    const f = mock(() => Promise.resolve(new Response('nope', { status: 401 })))
    const out = await withFetch(f, () =>
      mw(
        new Request('https://mcp.example.com/mcp', {
          headers: { authorization: 'Bearer bad' },
        })
      )
    )
    expect((out as Response).status).toBe(401)
    expect(cache.size).toBe(0)
  })

  describe('when auth cannot say whether the token is good', () => {
    const respond = async (impl: () => Promise<Response>) => {
      const cache = new TokenCache()
      const mw = makeMw({ cache })
      const error = spyOn(logger, 'error').mockImplementation(() => undefined)
      try {
        const out = await withFetch(mock(impl), () =>
          mw(new Request('https://mcp.example.com/mcp', { headers: { authorization: 'Bearer maybe-good' } }))
        )
        return { cache, errors: error.mock.calls, res: out as Response }
      } finally {
        error.mockRestore()
      }
    }

    test.each([
      ['a 500', () => Promise.resolve(new Response('internal', { status: 500 }))],
      ['a timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
      ['a network error', () => Promise.reject(new TypeError('Unable to connect'))],
    ] as const)('answers 503, logs an error and caches nothing on %s', async (_, impl) => {
      const { cache, errors, res } = await respond(impl)
      expect(res).toBeInstanceOf(Response)
      expect(res.status).toBe(503)
      // No challenge: the token was not rejected, so the client must not sign in again.
      expect(res.headers.get('www-authenticate')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('retry-after')).toBe('5')
      expect(((await res.json()) as { error: string }).error).toBe('temporarily_unavailable')
      expect(errors).toHaveLength(1)
      expect(JSON.stringify(errors[0])).not.toContain('maybe-good')
      expect(cache.size).toBe(0)
    })

    test('asks auth again on the next request', async () => {
      const cache = new TokenCache()
      const mw = makeMw({ cache })
      const req = () => new Request('https://mcp.example.com/mcp', { headers: { authorization: 'Bearer good' } })
      const error = spyOn(logger, 'error').mockImplementation(() => undefined)
      try {
        const down = await withFetch(
          mock(() => Promise.resolve(new Response(null, { status: 500 }))),
          () => mw(req())
        )
        expect((down as Response).status).toBe(503)
      } finally {
        error.mockRestore()
      }
      const up = await withFetch(
        mock(() =>
          Promise.resolve(
            Response.json(
              { email: 'alice@langmail.me', langmail_access: 'everything', sub: 'user_123' },
              { status: 200 }
            )
          )
        ),
        () => mw(req())
      )
      expect((up as AuthContext).principal).toBe('alice@langmail.me')
    })
  })

  test('returns 401 when userinfo has no email claim (non-mailbox user)', async () => {
    // Better Auth suppresses the email claim for a Google identity with no
    // langmail.me mailbox; the middleware must reject it, not pass a bogus
    // principal downstream.
    const cache = new TokenCache()
    const mw = makeMw({ cache })
    const f = mock(() =>
      Promise.resolve(Response.json({ exp: Math.floor(Date.now() / 1000) + 60, sub: 'user_1' }, { status: 200 }))
    )
    const out = await withFetch(f, () =>
      mw(
        new Request('https://mcp.example.com/mcp', {
          headers: { authorization: 'Bearer nomailbox' },
        })
      )
    )
    expect((out as Response).status).toBe(401)
    expect(cache.size).toBe(0)
  })

  test('populates principal and caches on success', async () => {
    const cache = new TokenCache()
    const mw = makeMw({ cache })
    const f = mock(() =>
      Promise.resolve(
        Response.json(
          {
            email: 'alice@langmail.me',
            exp: Math.floor(Date.now() / 1000) + 60,
            langmail_access: 'read-only',
            sub: 'user_123',
          },
          { status: 200 }
        )
      )
    )
    const out = await withFetch(f, () =>
      mw(
        new Request('https://mcp.example.com/mcp', {
          headers: { authorization: 'Bearer good' },
        })
      )
    )
    expect(out).not.toBeInstanceOf(Response)
    const ctx = out as AuthContext
    expect(ctx.principal).toBe('alice@langmail.me')
    expect(ctx.token).toBe('good')
    expect(ctx.userId).toBe('user_123')
    expect(ctx.access).toBe('read-only')
    expect(cache.size).toBe(1)
  })

  test('subsequent calls within exp hit the cache, not the network', async () => {
    const cache = new TokenCache()
    cache.set('good', {
      access: 'everything',
      exp: Math.floor(Date.now() / 1000) + 60,
      principal: 'alice',
      userId: 'user_123',
    })
    const mw = makeMw({ cache })
    const f = mock(() => {
      throw new Error('network should not be called')
    })
    const out = await withFetch(f, () =>
      mw(
        new Request('https://mcp.example.com/mcp', {
          headers: { authorization: 'Bearer good' },
        })
      )
    )
    const ctx = out as AuthContext
    expect(ctx.principal).toBe('alice')
    expect(f).not.toHaveBeenCalled()
  })

  describe('a level changed at Auth', () => {
    const T0 = 1_900_000_000

    // A fake userinfo whose answer the test changes, and a cache on a clock the
    // test moves.
    const setup = (tokenExp: number) => {
      const auth = { calls: 0, level: 'everything' }
      let now = T0
      const cache = new TokenCache({ nowSec: () => now })
      const mw = makeMw({ cache })
      const f = mock(() => {
        auth.calls += 1
        return Promise.resolve(
          Response.json(
            { email: 'alice@langmail.me', exp: tokenExp, langmail_access: auth.level, sub: 'user_123' },
            { status: 200 }
          )
        )
      })
      const request = () =>
        withFetch(f, () =>
          mw(new Request('https://mcp.example.com/mcp', { headers: { authorization: 'Bearer good' } }))
        ) as Promise<AuthContext>
      const at = (t: number) => {
        now = t
      }
      return { at, auth, request }
    }

    test('holds for the next request more than 60 seconds after the change', async () => {
      const { at, auth, request } = setup(T0 + 3600)
      expect((await request()).access).toBe('everything')

      auth.level = 'read-only'
      at(T0 + 59)
      expect((await request()).access).toBe('everything')
      at(T0 + 61)
      expect((await request()).access).toBe('read-only')
      expect(auth.calls).toBe(2)
    })

    test('a token still expires at its exp when that comes sooner', async () => {
      const { at, auth, request } = setup(T0 + 10)
      await request()
      at(T0 + 9)
      await request()
      expect(auth.calls).toBe(1)
      at(T0 + 10)
      await request()
      expect(auth.calls).toBe(2)
    })
  })
})
