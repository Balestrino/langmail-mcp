import { describe, expect, test } from 'bun:test'

import { type BookingSlotsQuery, type BookingUpdate } from '../jmap/index.ts'
import { booking, fakeBookingDeps, page } from './booking-test-fixtures.ts'
import { moveBooking } from './move-booking.ts'

const NOW = new Date('2026-06-15T12:00:00Z')
const bookings = [
  booking({ bookerEmail: 'anna@example.org', bookerName: 'Anna Example', id: 'b1' }),
  booking({ id: 'b2', status: 'cancelled' }),
  booking({ end: '2026-06-10T09:30:00Z', id: 'b3', start: '2026-06-10T09:00:00Z' }),
  booking({ id: 'b4', status: 'awaitingApproval' }),
  booking({ id: 'b5', status: 'rescheduleRequested' }),
  booking({ end: '2026-06-16T09:45:00Z', id: 'b6' }),
  booking({ id: 'b7', pageId: 'gone' }),
]
// Free on Friday 19 June: 08:00 to 12:00 UTC every half hour, except 08:00.
const FREE = ['08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30'].map((t) => `2026-06-19T${t}:00Z`)

const run = (
  args: { booking: string; message?: string; start: string },
  updates: { id: string; update: BookingUpdate }[] = [],
  slotQueries: BookingSlotsQuery[] = []
) =>
  moveBooking(
    fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', [], undefined, { slotQueries, slots: FREE, updates }),
    { args, now: NOW, token: 'tok' }
  )

describe('moveBooking', () => {
  test('moves to a free time read in the account zone, keeping the length, with the note', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const queries: BookingSlotsQuery[] = []
    const result = await run({ booking: 'b1', message: 'Sorry', start: '2026-06-19T12:00:00' }, updates, queries)
    expect(result.isError).toBeUndefined()
    expect(updates).toEqual([
      { id: 'b1', update: { end: '2026-06-19T10:30:00Z', hostMessage: 'Sorry', start: '2026-06-19T10:00:00Z' } },
    ])
    expect(queries[0]).toMatchObject({ durationMs: 1_800_000, excludeBookingId: 'b1', pageId: 'p1' })
    expect(result.content[0]?.text).toBe(
      'Moved booking b1 (Anna Example <anna@example.org>, Intro call) from Tue, 16 Jun 2026, 11:00 Europe/Berlin ' +
        '(2026-06-16T09:00:00Z) to Fri, 19 Jun 2026, 12:00 Europe/Berlin (2026-06-19T10:00:00Z). The meeting moved ' +
        'on the calendar and Anna Example gets an email with the new time and the note.'
    )
  })

  test('takes an offset as that instant, and clears an earlier note without a message', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    await run({ booking: 'b1', start: '2026-06-19T09:00:00Z' }, updates)
    expect(updates[0]?.update).toEqual({
      end: '2026-06-19T09:30:00Z',
      hostMessage: null,
      start: '2026-06-19T09:00:00Z',
    })
  })

  test('a time that is not free changes nothing and lists the free times nearby', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const result = await run({ booking: 'b1', start: '2026-06-19T10:00:00' }, updates)
    expect(result.isError).toBe(true)
    expect(updates).toEqual([])
    expect(result.content[0]?.text).toBe(
      'Fri, 19 Jun 2026, 10:00 Europe/Berlin (2026-06-19T08:00:00Z) is not free on Intro call. Nothing was changed ' +
        'or sent.\nFree times nearby (Europe/Berlin):\n- Fri, 19 Jun 2026 (2026-06-19): 10:30, 11:00, 11:30, 12:00, ' +
        '12:30, 13:00, 13:30'
    )
  })

  test('a past time is refused as in the past', async () => {
    const result = await run({ booking: 'b1', start: '2026-06-14T10:00:00Z' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('is in the past. Nothing was changed or sent.')
  })

  test('a time long past gets the free times from now on', async () => {
    const queries: BookingSlotsQuery[] = []
    const result = await run({ booking: 'b1', start: '2026-06-01T10:00:00Z' }, [], queries)
    expect(result.content[0]?.text).toContain('is in the past.')
    expect(queries[0]).toMatchObject({ from: '2026-06-15T12:00:00Z', to: '2026-06-17T12:00:00Z' })
  })

  test('with nothing free nearby, points at find_booking_times', async () => {
    const result = await run({ booking: 'b1', start: '2026-06-25T10:00:00Z' })
    expect(result.content[0]?.text).toContain('Use find_booking_times with a wider window.')
  })

  test('the same time sends nothing', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const result = await run({ booking: 'b1', start: '2026-06-16T09:00:00Z' }, updates)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('already starts then. Nothing was changed or sent.')
    expect(updates).toEqual([])
  })

  test('moves a booking waiting for approval, which still waits', async () => {
    const result = await run({ booking: 'b4', start: '2026-06-19T09:00:00Z' })
    expect(result.content[0]?.text).toEndWith('It still waits for the user’s approval.')
    expect((await run({ booking: 'b5', start: '2026-06-19T09:00:00Z' })).isError).toBeUndefined()
  })

  test('refuses a missing, cancelled or past booking, one on a deleted page, or a length the page dropped', async () => {
    const cases: [string, string][] = [
      ['nope', 'No booking with id nope. Use list_bookings'],
      ['b2', 'is cancelled, so it cannot be moved. Nothing was changed.'],
      ['b3', 'is over, so it cannot be moved. Nothing was changed.'],
      ['b7', 'a booking page that no longer exists'],
      ['b6', 'does not offer 45-minute meetings (it offers: 30 min, 60 min)'],
    ]
    for (const [id, text] of cases) {
      const updates: { id: string; update: BookingUpdate }[] = []
      const result = await run({ booking: id, start: '2026-06-19T09:00:00Z' }, updates)
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toContain(text)
      expect(updates).toEqual([])
    }
  })

  test('reports a refusal by the server', async () => {
    const result = await moveBooking(
      fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', [], undefined, {
        slots: FREE,
        bookingUpdateOutcome: () => ({
          error: {
            description: 'Booking cannot be changed in this status',
            existingId: null,
            properties: [],
            type: 'x',
          },
          ok: false,
        }),
      }),
      { args: { booking: 'b1', start: '2026-06-19T09:00:00Z' }, now: NOW, token: 'tok' }
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('(Booking cannot be changed in this status). Nothing was changed.')
  })
})
