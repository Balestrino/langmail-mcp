import { describe, expect, test } from 'bun:test'

import { type BookingStatusChange } from '../jmap/index.ts'
import { booking, fakeBookingDeps, page } from './booking-test-fixtures.ts'
import { declineOrCancelBookings } from './decline-or-cancel-bookings.ts'

const NOW = new Date('2026-06-15T12:00:00Z')
const bookings = [
  booking({ bookerEmail: 'anna@example.org', bookerName: 'Anna Example', id: 'b1', status: 'awaitingApproval' }),
  booking({ id: 'b2', status: 'confirmed' }),
  booking({ id: 'b3', status: 'rescheduleRequested' }),
  booking({ id: 'b4', status: 'cancelled' }),
  booking({ id: 'b5', status: 'declined' }),
  booking({ id: 'b6', status: 'expired' }),
  booking({ end: '2026-06-10T09:30:00Z', id: 'b7', start: '2026-06-10T09:00:00Z' }),
  booking({ id: 'b8', status: 'awaitingVerification' }),
]

const run = (ids: string[], message?: string, sets: BookingStatusChange[][] = []) =>
  declineOrCancelBookings(fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', sets), {
    args: { bookings: ids, ...(message ? { message } : {}) },
    now: NOW,
    token: 'tok',
  })

describe('declineOrCancelBookings', () => {
  test('declines a request and cancels a confirmed booking or one waiting for a new time, with the reason', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b1', 'b2', 'b3'], 'I’m ill, sorry', sets)
    expect(sets).toEqual([
      [
        { hostMessage: 'I’m ill, sorry', id: 'b1', status: 'declined' },
        { hostMessage: 'I’m ill, sorry', id: 'b2', status: 'cancelled' },
        { hostMessage: 'I’m ill, sorry', id: 'b3', status: 'cancelled' },
      ],
    ])
    const txt = result.content[0]?.text ?? ''
    expect(result.isError).toBeUndefined()
    expect(txt).toStartWith('Declined or cancelled 3 of 3 booking(s).')
    expect(txt).toContain('- b1 (Anna Example <anna@example.org>, Tue, 16 Jun 2026, 11:00 Europe/Berlin')
    expect(txt).toContain('request declined; the booker is told')
    expect(txt).toContain('cancelled; the booker is told, and the meeting is off the calendar')
  })

  test('refuses what cannot change, per booking, with the reason, and writes nothing for it', async () => {
    const sets: BookingStatusChange[][] = []
    const result = await run(['b4', 'b5', 'b6', 'b7', 'b8', 'nope'], undefined, sets)
    expect(sets).toEqual([[]])
    expect(result.isError).toBe(true)
    const txt = result.content[0]?.text ?? ''
    expect(txt).toStartWith('Declined or cancelled 0 of 6 booking(s).')
    expect(txt).toContain('not changed, it is already cancelled.')
    expect(txt).toContain('not changed, it is already declined.')
    expect(txt).toContain('not changed, it expired')
    expect(txt).toContain('not changed, its time has passed.')
    expect(txt).toContain('not changed, the booker has not confirmed their email address yet')
    expect(txt).toContain('- nope: not found.')
  })

  test('a partial batch is not an error', async () => {
    const result = await run(['b2', 'b4'])
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toStartWith('Declined or cancelled 1 of 2 booking(s).')
  })
})
