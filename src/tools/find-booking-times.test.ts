import { describe, expect, test } from 'bun:test'

import { type BookingSlotsQuery } from '../jmap/index.ts'
import { booking, fakeBookingDeps, page } from './booking-test-fixtures.ts'
import { findBookingTimes } from './find-booking-times.ts'

const NOW = new Date('2026-06-15T12:00:00Z')
const FREE = ['2026-06-16T07:00:00Z', '2026-06-16T07:30:00Z', '2026-06-17T12:00:00Z', '2026-06-30T08:00:00Z']
const pages = [page(), page({ durations: [900_000], id: 'p2', name: 'Office hours', slug: 'office' })]

const run = (args: Record<string, unknown>, queries: BookingSlotsQuery[] = []) =>
  findBookingTimes(
    fakeBookingDeps(pages, [booking({ id: 'b1' })], [], 'Europe/Berlin', [], undefined, {
      slotQueries: queries,
      slots: FREE,
    }),
    { args, now: NOW, token: 'tok' }
  )

describe('findBookingTimes', () => {
  test('for a booking: its page and length, itself free, the next 7 days, per day in the account zone', async () => {
    const queries: BookingSlotsQuery[] = []
    const result = await run({ booking: 'b1' }, queries)
    expect(queries).toEqual([
      {
        durationMs: 1_800_000,
        excludeBookingId: 'b1',
        from: '2026-06-15T12:00:00Z',
        pageId: 'p1',
        to: '2026-06-22T12:00:00Z',
      },
    ])
    expect(result.content[0]?.text).toBe(
      'Free 30-minute start times for moving booking b1 (Ben Example <ben@example.org>, Intro call, Tue, 16 Jun ' +
        '2026, 11:00 Europe/Berlin (2026-06-16T09:00:00Z), 30 min), from 2026-06-15T12:00:00Z to ' +
        '2026-06-22T12:00:00Z (3, times in Europe/Berlin):\n' +
        '- Tue, 16 Jun 2026 (2026-06-16): 09:00, 09:30\n' +
        '- Wed, 17 Jun 2026 (2026-06-17): 14:00'
    )
  })

  test('for a page with one length, a window read in the account zone', async () => {
    const queries: BookingSlotsQuery[] = []
    const result = await run({ end: '2026-07-01T00:00:00', page: 'office', start: '2026-06-29T00:00:00' }, queries)
    expect(queries[0]).toMatchObject({ durationMs: 900_000, from: '2026-06-28T22:00:00Z', to: '2026-06-30T22:00:00Z' })
    expect(queries[0]?.excludeBookingId).toBeUndefined()
    expect(result.content[0]?.text).toContain('Free 15-minute start times on Office hours')
  })

  test('a page with several lengths needs one it offers', async () => {
    expect((await run({ page: 'Intro call' })).content[0]?.text).toBe(
      'Pass duration: Intro call offers 30 min, 60 min.'
    )
    expect((await run({ duration: 45, page: 'Intro call' })).content[0]?.text).toContain(
      'Intro call does not offer 45-minute meetings.'
    )
    expect((await run({ duration: 60, page: 'Intro call' })).isError).toBeUndefined()
  })

  test('refuses bad combinations and windows', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{}, 'Pass either booking'],
      [{ booking: 'b1', page: 'office' }, 'Pass either booking'],
      [{ booking: 'b1', duration: 30 }, 'duration goes with page'],
      [{ page: 'nope' }, 'No booking page named nope. Booking pages: Intro call (slug: intro-call)'],
      [{ booking: 'b1', end: '2026-06-20T00:00:00Z', start: '2026-06-21T00:00:00Z' }, 'end must be after start.'],
      [{ booking: 'b1', end: '2026-08-20T00:00:00Z', start: '2026-06-16T00:00:00Z' }, 'at most 31 days'],
      [{ booking: 'b1', end: '2026-06-02T00:00:00Z', start: '2026-06-01T00:00:00Z' }, 'The window is in the past'],
    ]
    for (const [args, text] of cases) {
      const result = await run(args)
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toContain(text)
    }
  })

  test('says when nothing is free', async () => {
    const result = await run({ booking: 'b1', end: '2026-06-26T00:00:00Z', start: '2026-06-25T00:00:00Z' })
    expect(result.content[0]?.text).toEndWith(': none. Try a later or longer window.')
  })
})

describe('findBookingTimes, a long list', () => {
  test('lists two weeks of a page open all day, and says where a longer list stops', async () => {
    const every = (days: number) =>
      Array.from({ length: days * 48 }, (_, i) =>
        new Date(Date.parse('2026-06-16T00:00:00Z') + i * 1_800_000).toISOString()
      )
    const text = async (slots: string[]) =>
      (
        await findBookingTimes(fakeBookingDeps(pages, [booking({ id: 'b1' })], [], 'UTC', [], undefined, { slots }), {
          args: { booking: 'b1', end: '2026-07-16T00:00:00Z', start: '2026-06-16T00:00:00Z' },
          now: NOW,
          token: 'tok',
        })
      ).content[0]?.text ?? ''
    expect(await text(every(14))).not.toContain('Only the first')
    expect(await text(every(15))).toContain(
      'Only the first 700 of 720 are listed; later times are free too but not shown: pass start 2026-06-30T13:31:00 for them.'
    )
  })
})
