// The booking tools are offered only to an account the server has booking
// for, in both modes; without it, the tool surface and the instructions are
// what they were.

import { describe, expect, test } from 'bun:test'

import { type AccessLevel } from '../access/levels.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { createMcpHandler } from './handler.ts'

const rpc = async (
  bookingAvailable: ((token: string) => Promise<boolean>) | undefined,
  selfHosted: boolean,
  method: string,
  params: Record<string, unknown>,
  access: AccessLevel = 'read-only'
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
    { access, exp: 0, principal: 'user@example.com', token: 'token', userId: 'user_123' }
  )
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '))
  if (!data) {
    throw new Error(`No JSON-RPC response to ${method}`)
  }
  return (JSON.parse(data.slice('data: '.length)) as { result: unknown }).result
}

const surface = async (
  bookingAvailable: ((token: string) => Promise<boolean>) | undefined,
  selfHosted: boolean,
  access: AccessLevel = 'read-only'
) => {
  const init = (await rpc(
    bookingAvailable,
    selfHosted,
    'initialize',
    {
      capabilities: {},
      clientInfo: { name: 'booking-gate-test', version: '0' },
      protocolVersion: '2025-06-18',
    },
    access
  )) as { instructions: string }
  const list = (await rpc(bookingAvailable, selfHosted, 'tools/list', {}, access)) as {
    tools: { description: string; name: string }[]
  }
  return { instructions: init.instructions, tools: list.tools }
}

const BOOKING_TOOLS = ['find_booking_times', 'list_booking_pages', 'list_bookings']
const BOOKING_WRITERS = ['approve_bookings', 'ask_booker_to_reschedule', 'decline_or_cancel_bookings', 'move_booking']
// The page writers change only the account, so Change, never send offers them.
const PAGE_WRITERS = ['create_booking_pages', 'update_booking_pages', 'update_booking_schedule', 'delete_booking_pages']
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
      expect(off.tools.map((t) => t.name)).not.toContain('find_booking_times')
      expect(off.tools.find((t) => t.name === 'list_calendar_events')?.description).not.toContain('booking')
      expect(off).toEqual(absent)
      const on = await surface(() => Promise.resolve(true), selfHosted)
      expect(on.instructions).toBe(off.instructions)
    })

    test(`at Everything, offers the writers and points the calendar tools at them, only with booking (${label})`, async () => {
      const on = await surface(() => Promise.resolve(true), selfHosted, 'everything')
      const off = await surface(() => Promise.resolve(false), selfHosted, 'everything')
      const names = (s: typeof on) => s.tools.map((t) => t.name)
      const description = (s: typeof on, name: string) => s.tools.find((t) => t.name === name)?.description ?? ''
      expect(names(on)).toEqual(expect.arrayContaining([...BOOKING_TOOLS, ...BOOKING_WRITERS]))
      expect(description(on, 'respond_to_event')).toContain('decline_or_cancel_bookings')
      expect(description(on, 'respond_to_event')).toContain('approve_bookings')
      expect(description(on, 'delete_calendar_event')).toContain('decline_or_cancel_bookings')
      expect(description(on, 'update_calendar_event')).toContain('move_booking')
      expect(on.instructions).toContain('approve_bookings')
      expect(on.instructions).toContain('move_booking')
      expect(on.instructions).toContain('ask_booker_to_reschedule')
      for (const name of BOOKING_WRITERS) {
        expect(names(off)).not.toContain(name)
      }
      expect(description(off, 'respond_to_event')).not.toContain('booking')
      expect(description(off, 'delete_calendar_event')).not.toContain('booking')
      expect(description(off, 'update_calendar_event')).not.toContain('booking')
      expect(off.instructions).not.toContain('booking')
    })

    test(`from Change, never send, offers the page writers and their confirm rules, only with booking (${label})`, async () => {
      for (const access of ['no-send', 'everything'] as const) {
        const on = await surface(() => Promise.resolve(true), selfHosted, access)
        const off = await surface(() => Promise.resolve(false), selfHosted, access)
        expect(on.tools.map((t) => t.name)).toEqual(expect.arrayContaining(PAGE_WRITERS))
        expect(on.instructions).toContain('delete_booking_pages')
        expect(on.instructions).toContain('create_booking_pages')
        for (const name of PAGE_WRITERS) {
          expect(off.tools.map((t) => t.name)).not.toContain(name)
        }
      }
      const readOnly = await surface(() => Promise.resolve(true), selfHosted, 'read-only')
      for (const name of PAGE_WRITERS) {
        expect(readOnly.tools.map((t) => t.name)).not.toContain(name)
      }
    })

    test(`below Everything, the writers are not offered (${label})`, async () => {
      for (const access of ['read-only', 'no-send'] as const) {
        const on = await surface(() => Promise.resolve(true), selfHosted, access)
        for (const name of BOOKING_WRITERS) {
          expect(on.tools.map((t) => t.name)).not.toContain(name)
        }
      }
    })
  }
})
