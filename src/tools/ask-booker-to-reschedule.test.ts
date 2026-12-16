import { describe, expect, test } from 'bun:test'

import { type BookingSlotsQuery, type BookingUpdate } from '../jmap/index.ts'
import { askBookerToReschedule } from './ask-booker-to-reschedule.ts'
import { booking, fakeBookingDeps, page } from './booking-test-fixtures.ts'

const NOW = new Date('2026-06-15T12:00:00Z')
const bookings = [
  booking({ id: 'b1' }),
  booking({ id: 'b2', status: 'awaitingApproval' }),
  booking({ id: 'b3', status: 'declined' }),
  booking({ id: 'b4', status: 'rescheduleRequested' }),
]
const FREE = ['2026-06-22T08:00:00Z', '2026-06-22T08:30:00Z', '2026-06-23T12:00:00Z']

const run = (
  args: { booking: string; message?: string; suggested_times?: string[] },
  updates: { id: string; update: BookingUpdate }[] = [],
  slotQueries: BookingSlotsQuery[] = []
) =>
  askBookerToReschedule(
    fakeBookingDeps([page()], bookings, [], 'Europe/Berlin', [], undefined, { slotQueries, slots: FREE, updates }),
    { args, now: NOW, token: 'tok' }
  )

describe('askBookerToReschedule', () => {
  test('asks with the proposed free times, in order and without duplicates, and the note', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const queries: BookingSlotsQuery[] = []
    const result = await run(
      {
        booking: 'b1',
        message: 'Something came up',
        suggested_times: ['2026-06-23T14:00:00', '2026-06-22T10:00:00', '2026-06-22T08:00:00Z'],
      },
      updates,
      queries
    )
    expect(queries).toEqual([
      {
        durationMs: 1_800_000,
        excludeBookingId: 'b1',
        from: '2026-06-21T08:00:00Z',
        pageId: 'p1',
        to: '2026-06-25T12:00:00Z',
      },
    ])
    expect(result.isError).toBeUndefined()
    expect(updates).toEqual([
      {
        id: 'b1',
        update: {
          hostMessage: 'Something came up',
          status: 'rescheduleRequested',
          suggestedTimes: ['2026-06-22T08:00:00Z', '2026-06-23T12:00:00Z'],
        },
      },
    ])
    expect(result.content[0]?.text).toBe(
      'Asked Ben Example <ben@example.org> to pick a new time for booking b1 (Intro call, Tue, 16 Jun 2026, 11:00 ' +
        'Europe/Berlin (2026-06-16T09:00:00Z)) with 2 proposed time(s): Mon, 22 Jun 2026, 10:00 Europe/Berlin ' +
        '(2026-06-22T08:00:00Z); Tue, 23 Jun 2026, 14:00 Europe/Berlin (2026-06-23T12:00:00Z). Ben Example gets an ' +
        'email with a link to choose and the note; the meeting keeps its time until then.'
    )
  })

  test('without times, lets the booker pick any, and clears an earlier note', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const result = await run({ booking: 'b4' }, updates)
    expect(updates[0]?.update).toEqual({ hostMessage: null, status: 'rescheduleRequested', suggestedTimes: [] })
    expect(result.content[0]?.text).toContain(', to pick any free time on the page.')
  })

  test('one time that is not free refuses the whole call, with free times near it', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const result = await run(
      { booking: 'b1', suggested_times: ['2026-06-22T08:00:00Z', '2026-06-22T09:00:00Z'] },
      updates
    )
    expect(result.isError).toBe(true)
    expect(updates).toEqual([])
    const txt = result.content[0]?.text ?? ''
    expect(txt).toStartWith(
      'Not free on Intro call: Mon, 22 Jun 2026, 11:00 Europe/Berlin (2026-06-22T09:00:00Z). The request is one ' +
        'email, so nothing was sent.'
    )
    expect(txt).toContain('- Mon, 22 Jun 2026 (2026-06-22): 10:00, 10:30')
  })

  test('refuses a booking waiting for approval or a declined one, sending nothing', async () => {
    const updates: { id: string; update: BookingUpdate }[] = []
    const waiting = await run({ booking: 'b2' }, updates)
    expect(waiting.isError).toBe(true)
    expect(waiting.content[0]?.text).toContain('it still waits for the user’s approval: move it with move_booking')
    const declined = await run({ booking: 'b3' }, updates)
    expect(declined.content[0]?.text).toContain('cannot be rescheduled: it is declined. Nothing was sent.')
    expect((await run({ booking: 'nope' })).content[0]?.text).toContain('No booking with id nope.')
    expect(updates).toEqual([])
  })
})
