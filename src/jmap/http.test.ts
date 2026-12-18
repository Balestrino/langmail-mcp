import { describe, expect, mock, test } from 'bun:test'

import { fetchJmapOnOrigin } from './http.ts'

const ORIGIN = 'https://mail.example.com'
const POST = { body: '{"test":true}', headers: { authorization: 'Bearer tok' }, method: 'POST' }

describe('fetchJmapOnOrigin', () => {
  test('replays a POST body on a same-origin 307', async () => {
    const impl = mock((url: string, init?: RequestInit) => {
      expect(init).toEqual({ ...POST, redirect: 'manual' })
      return Promise.resolve(url.endsWith('/old') ? Response.redirect(`${ORIGIN}/new`, 307) : new Response('ok'))
    })
    await expect(fetchJmapOnOrigin(`${ORIGIN}/old`, POST, impl)).resolves.toHaveProperty('status', 200)
    expect(impl.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/old`, `${ORIGIN}/new`])
  })

  test('rejects an off-origin 308 without replaying the POST', async () => {
    const impl = mock(() => Promise.resolve(Response.redirect('https://unrelated.example/new', 308)))
    await expect(fetchJmapOnOrigin(`${ORIGIN}/old`, POST, impl)).rejects.toThrow('configured origin')
    expect(impl).toHaveBeenCalledTimes(1)
  })
})
