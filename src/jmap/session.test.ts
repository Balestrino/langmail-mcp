import { describe, expect, mock, test } from 'bun:test'

import { bearerAuthorization, fetchSession, JmapError } from './session.ts'

const STALWART = 'https://mail.example.com'
const SESSION = {
  apiUrl: `${STALWART}/jmap/`,
  downloadUrl: `${STALWART}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct-1' },
  uploadUrl: `${STALWART}/jmap/upload/{accountId}/`,
}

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

describe('bearerAuthorization', () => {
  test('wraps a raw OAuth token into a Bearer header value', () => {
    expect(bearerAuthorization('tok')).toBe('Bearer tok')
  })
})

describe('fetchSession', () => {
  test('hits /.well-known/jmap forwarding the Authorization header verbatim', async () => {
    const f = mock((url: string, init?: RequestInit) => {
      expect(url).toBe(`${STALWART}/.well-known/jmap`)
      expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer tok')
      return Promise.resolve(
        Response.json(
          {
            apiUrl: `${STALWART}/jmap/`,
            downloadUrl: `${STALWART}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
            primaryAccounts: {
              'urn:ietf:params:jmap:mail': 'acct-1',
            },
            uploadUrl: `${STALWART}/jmap/upload/{accountId}/`,
          },
          { status: 200 }
        )
      )
    })
    const s = await withFetch(f, () => fetchSession(STALWART, bearerAuthorization('tok')))
    expect(s.apiUrl).toBe(`${STALWART}/jmap/`)
    expect(s.downloadUrl).toBe(`${STALWART}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`)
    expect(s.uploadUrl).toBe(`${STALWART}/jmap/upload/{accountId}/`)
    expect(s.primaryAccounts['urn:ietf:params:jmap:mail']).toBe('acct-1')
  })

  test('rejects a session without downloadUrl as malformed', async () => {
    const f = mock(() =>
      Promise.resolve(
        Response.json(
          {
            apiUrl: `${STALWART}/jmap/`,
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct-1' },
            uploadUrl: `${STALWART}/jmap/upload/{accountId}/`,
          },
          { status: 200 }
        )
      )
    )
    await withFetch(f, async () => {
      const err = await fetchSession(STALWART, bearerAuthorization('tok')).catch((error) => error)
      expect(err).toBeInstanceOf(JmapError)
      expect((err as JmapError).message).toContain('malformed')
    })
  })

  test('preserves a timeout while reading the session body', async () => {
    const timeout = new DOMException('Session timed out', 'TimeoutError')
    const body = new ReadableStream({ start: (controller) => controller.error(timeout) })
    const fetchImpl = () => Promise.resolve(new Response(body))
    await expect(withFetch(fetchImpl, () => fetchSession(STALWART, 'Bearer tok'))).rejects.toBe(timeout)
  })

  test('throws JmapError on non-200', async () => {
    const f = mock(() => Promise.resolve(new Response('nope', { status: 401 })))
    await withFetch(f, async () => {
      const err = await fetchSession(STALWART, bearerAuthorization('tok')).catch((error) => error)
      expect(err).toBeInstanceOf(JmapError)
      expect((err as JmapError).status).toBe(401)
    })
  })

  test('follows a same-origin discovery redirect with authorization', async () => {
    const fetchImpl = mock((url: string, init?: RequestInit) => {
      expect(init?.headers).toEqual({ authorization: 'Bearer tok' })
      expect(init?.redirect).toBe('manual')
      return Promise.resolve(
        url.endsWith('/.well-known/jmap') ? Response.redirect(`${STALWART}/jmap/session`, 307) : Response.json(SESSION)
      )
    })
    expect(await withFetch(fetchImpl, () => fetchSession(STALWART, 'Bearer tok'))).toEqual(SESSION)
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${STALWART}/.well-known/jmap`,
      `${STALWART}/jmap/session`,
    ])
  })

  test('rejects an off-origin discovery redirect before making a second request', async () => {
    const fetchImpl = mock(() => Promise.resolve(Response.redirect('https://unrelated.example/session', 307)))
    await expect(withFetch(fetchImpl, () => fetchSession(STALWART, 'Bearer tok'))).rejects.toThrow('configured origin')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  for (const key of ['apiUrl', 'downloadUrl', 'uploadUrl'] as const) {
    test(`rejects an advertised ${key} on a different origin`, async () => {
      const session = { ...SESSION, [key]: SESSION[key].replace(STALWART, `${STALWART}:8443`) }
      await expect(
        withFetch(
          () => Promise.resolve(Response.json(session)),
          () => fetchSession(STALWART, 'Bearer tok')
        )
      ).rejects.toThrow(`JMAP ${key} must be an absolute URL`)
    })
  }
})
