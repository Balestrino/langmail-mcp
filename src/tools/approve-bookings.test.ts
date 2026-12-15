import { describe, expect, test } from 'bun:test'

import { type BookingStatusChange } from '../jmap/index.ts'
import { approveBookings } from './approve-bookings.ts'
import { bookingActionInput } from './booking-actions.ts'
import { booking, fakeBookingDeps, page } from './booking-test-fixtures.ts'

const NOW = new Date('2026-06-15T12:00:00Z')
const bookings = [
  booking({ bookerEmail: 'anna@example.org', bookerName: 'Anna Example', id: 'b1', status: 'awaitingApproval' }),
  booking({ id: 'b2', status: 'confirmed' }),
  booking({ id: 'b3', status: 'declined' }),
  booking({ end: '2026-06-10T09:30:00Z', id: 'b4', start: '2026-06-10T09:00:00Z', status: 'awaitingApproval' }),
  booking({ id: 'b5', status: 'awaitingVerification' }),
]

const run = (ids: string[], message?: string, sets: BookingStatusChange[][] = []) =>
  approveBookings(fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', sets), {
    args: { bookings: ids, ...(message ? { message } : {}) },
    now: NOW,
    token: 'tok',
  })

describe('approveBookings', () => {
  test('confirms a request waiting for approval, with the note, and names the booker and time', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b1'], 'Looking forward to it', sets)
    expect(sets).toEqual([[{ hostMessage: 'Looking forward to it', id: 'b1', status: 'confirmed' }]])
    expect(result.isError).toBeUndefined()
    const txt = result.content[0]?.text ?? ''
    expect(txt).toStartWith('Approved 1 of 1 booking(s).')
    expect(txt).toContain(
      '- b1 (Anna Example <anna@example.org>, Tue, 16 Jun 2026, 11:00 Europe/Berlin (2026-06-16T09:00:00Z)): approved'
    )
  })

  test('without a message, clears any earlier note', async () => {
    const sets: BookingStatusChange[][] = []
    await run(['b1'], undefined, sets)
    expect(sets[0]?.[0]?.hostMessage).toBeNull()
  })

  test('reports each booking in a batch, and writes only the ones that change', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b1', 'b2', 'b3', 'b4', 'b5', 'nope'], undefined, sets)
    expect(sets).toEqual([[{ hostMessage: null, id: 'b1', status: 'confirmed' }]])
    const txt = result.content[0]?.text ?? ''
    expect(txt).toStartWith('Approved 1 of 6 booking(s).')
    expect(txt).toContain('b2 (Ben Example')
    expect(txt).toContain('already confirmed; nothing was sent.')
    expect(txt).toContain('not changed, it was declined.')
    expect(txt).toContain('not changed, its time has passed.')
    expect(txt).toContain('not changed, the booker has not confirmed their email address yet')
    expect(txt).toContain('- nope: not found. Use list_bookings')
    expect(result.isError).toBeUndefined()
  })

  test('is an error when nothing could be approved, and then writes nothing', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b3', 'b4'], undefined, sets)
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toStartWith('Approved 0 of 2 booking(s).')
    expect(sets).toEqual([[]])
  })

  test('a re-run on a booking already confirmed is not an error, and sends nothing', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b2'], undefined, sets)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('already confirmed; nothing was sent.')
    expect(sets).toEqual([[]])
  })

  test('the input collapses duplicate ids and caps the batch and the note', () => {
    const input = bookingActionInput('note')
    expect(input.parse({ bookings: ['b1', ' b1', 'b2'] }).bookings).toEqual(['b1', 'b2'])
    expect(input.safeParse({ bookings: Array.from({ length: 51 }, (_, i) => `b${i}`) }).success).toBe(false)
    expect(input.safeParse({ bookings: ['b1'], message: 'x'.repeat(1001) }).success).toBe(false)
    expect(input.safeParse({ bookings: [] }).success).toBe(false)
  })

  test('reports a booking the server refused', async () => {
    const result = await approveBookings(
      fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', [], (changes) => ({
        notUpdated: changes.map((c) => ({
          description: 'Invalid status transition',
          id: c.id,
          type: 'invalidProperties',
        })),
        updated: [],
      })),
      { args: { bookings: ['b1'] }, now: NOW, token: 'tok' }
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('not changed, the server refused it (its status changed meanwhile)')
  })
})
