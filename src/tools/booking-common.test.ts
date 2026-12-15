import { afterEach, describe, expect, test } from 'bun:test'

import { type JmapLive } from '../jmap/index.ts'
import { makeBookingAvailability } from './booking-common.ts'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const live: JmapLive = {
  getSession: () =>
    Promise.resolve({
      apiUrl: 'https://mail.example.com/jmap/',
      downloadUrl: 'https://mail.example.com/d',
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'a' },
      uploadUrl: 'https://mail.example.com/u',
    }),
  resolveAccountId: () => Promise.resolve('a'),
}

// Answers each JMAP POST with the next canned response.
const answer = (...responses: (() => Response)[]): { calls: number } => {
  const counter = { calls: 0 }
  globalThis.fetch = (() => {
    const next = responses[Math.min(counter.calls, responses.length - 1)]
    counter.calls += 1
    return Promise.resolve(next ? next() : new Response(null, { status: 500 }))
  }) as unknown as typeof fetch
  return counter
}

const query = () => Response.json({ methodResponses: [['x:BookingPage/query', { ids: [] }, '0']] })
const unknownMethod = () => Response.json({ methodResponses: [['error', { type: 'unknownMethod' }, '0']] })

describe('makeBookingAvailability', () => {
  test('yes when Stalwart answers the booking-page query, and asks once per token', async () => {
    const counter = answer(query)
    const available = makeBookingAvailability(live)
    expect(await available('t1')).toBe(true)
    expect(await available('t1')).toBe(true)
    expect(counter.calls).toBe(1)
  })

  test('no, kept, for a method error (Stalwart before 1.3, booking off)', async () => {
    const counter = answer(unknownMethod)
    const available = makeBookingAvailability(live)
    expect(await available('t1')).toBe(false)
    expect(await available('t1')).toBe(false)
    expect(counter.calls).toBe(1)
  })

  test('no, kept, when the server refuses the capability', async () => {
    const counter = answer(() => new Response('unknown capability', { status: 400 }))
    const available = makeBookingAvailability(live)
    expect(await available('t1')).toBe(false)
    expect(await available('t1')).toBe(false)
    expect(counter.calls).toBe(1)
  })

  test('a rate limit or a server failure is no answer, not a no', async () => {
    answer(query, () => new Response(null, { status: 429 }))
    const available = makeBookingAvailability(live, 0)
    expect(await available('t1')).toBe(true)
    expect(await available('t1')).toBe(true)

    answer(query, () => Response.json({ methodResponses: [['error', { type: 'serverFail' }, '0']] }))
    const again = makeBookingAvailability(live, 0)
    expect(await again('t2')).toBe(true)
    expect(await again('t2')).toBe(true)
  })

  test('a failed check is kept for a minute, so an outage is not asked again per request', async () => {
    const counter = answer(() => new Response(null, { status: 503 }))
    const available = makeBookingAvailability(live)
    expect(await available('t1')).toBe(false)
    expect(await available('t1')).toBe(false)
    expect(counter.calls).toBe(1)
  })

  test('a failed check keeps the last answer, or says no without one', async () => {
    answer(() => new Response(null, { status: 503 }))
    expect(await makeBookingAvailability(live)('t1')).toBe(false)

    answer(query, () => new Response(null, { status: 503 }))
    // A zero TTL makes every call ask again.
    const available = makeBookingAvailability(live, 0)
    expect(await available('t1')).toBe(true)
    expect(await available('t1')).toBe(true)
  })
})
