// The booking tools are offered only to an account the server has booking
// for, in both modes; without it, the tool surface and the instructions are
// what they were.

import { describe, expect, test } from 'bun:test'

import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { createMcpHandler } from './handler.ts'

const rpc = async (
  bookingAvailable: ((token: string) => Promise<boolean>) | undefined,
  selfHosted: boolean,
  method: string,
  params: Record<string, unknown>
): Promise<unknown> => {
  const handler = createMcpHandler({
    ...(bookingAvailable ? { bookingAvailable } : {}),
    ...(selfHosted ? { mode: 'self-hosted' as const } : {}),
    imageTokens: createImageProxyStore(),
    live: makeJmapLive('https://mail.example.com'),
    publicUrl: 'https://mcp.example.com',
    recordAgentActivity: async () => undefined,
    stalwartUrl: 'https://mail.example.com',
    tickets: createTicketStore(),
    uploadTickets: createUploadTicketStore(),
  })
  const res = await handler(
    new Request('https://mcp.example.com/mcp', {
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      method: 'POST',
    }),
    { access: 'read-only', exp: 0, principal: 'user@example.com', token: 'token', userId: 'user_123' }
  )
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '))
  if (!data) {
    throw new Error(`No JSON-RPC response to ${method}`)
  }
  return (JSON.parse(data.slice('data: '.length)) as { result: unknown }).result
}

const surface = async (bookingAvailable: ((token: string) => Promise<boolean>) | undefined, selfHosted: boolean) => {
  const init = (await rpc(bookingAvailable, selfHosted, 'initialize', {
    capabilities: {},
    clientInfo: { name: 'booking-gate-test', version: '0' },
    protocolVersion: '2025-06-18',
  })) as { instructions: string }
  const list = (await rpc(bookingAvailable, selfHosted, 'tools/list', {})) as {
    tools: { description: string; name: string }[]
  }
  return { instructions: init.instructions, tools: list.tools }
}

const BOOKING_TOOLS = ['list_booking_pages', 'list_bookings']
const LANGMAIL_RE = /langmail/iu

describe('booking gate', () => {
  for (const selfHosted of [false, true]) {
    const label = selfHosted ? 'self-hosted' : 'hosted'

    test(`offers the booking tools when the account has booking (${label})`, async () => {
      const tokens: string[] = []
      const on = await surface((token) => {
        tokens.push(token)
        return Promise.resolve(true)
      }, selfHosted)
      expect(on.tools.map((t) => t.name)).toEqual(expect.arrayContaining(BOOKING_TOOLS))
      expect(on.tools.find((t) => t.name === 'list_calendar_events')?.description).toContain('list_bookings')
      expect(tokens).toContain('token')
      if (selfHosted) {
        const named = on.tools.filter((t) => LANGMAIL_RE.test(t.description)).map((t) => t.name)
        expect(named).toEqual([])
      }
    })

    test(`leaves the surface as it was without booking (${label})`, async () => {
      const off = await surface(() => Promise.resolve(false), selfHosted)
      const absent = await surface(undefined, selfHosted)
      expect(off.tools.map((t) => t.name)).not.toContain('list_bookings')
      expect(off.tools.map((t) => t.name)).not.toContain('list_booking_pages')
      expect(off.tools.find((t) => t.name === 'list_calendar_events')?.description).not.toContain('booking')
      expect(off).toEqual(absent)
      const on = await surface(() => Promise.resolve(true), selfHosted)
      expect(on.instructions).toBe(off.instructions)
    })
  }
})
