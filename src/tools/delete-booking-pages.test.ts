import { describe, expect, test } from 'bun:test'

import { booking, emptyWrites, fakeBookingDeps, page } from './booking-test-fixtures.ts'
import { deleteBookingPages } from './delete-booking-pages.ts'

const NOW = new Date('2026-06-15T08:00:00Z')
const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

describe('deleteBookingPages', () => {
  test('deletes pages by name or slug', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page(), page({ id: 'p2', name: 'Old demo', slug: 'old-demo' })],
      [booking({ end: '2026-06-01T09:30:00Z', pageId: 'p2', start: '2026-06-01T09:00:00Z' })],
      [],
      'Europe/Berlin',
      [],
      undefined,
      { writes }
    )
    const result = await deleteBookingPages(deps, { args: { pages: ['old demo', 'intro-call'] }, now: NOW, token: 't' })
    expect(result.isError).toBeUndefined()
    expect(writes.destroyed).toEqual([['p2', 'p1']])
    const txt = text(result)
    expect(txt).toStartWith('Deleted 2 of 2 booking page(s).')
    expect(txt).toContain(
      '1. Old demo (slug: old-demo): deleted. Its link no longer works; bookings already made stay on the calendar.'
    )
  })

  test('refuses a page with upcoming bookings, with their count and the last one, and cancels nothing', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page({ name: 'Old demo', slug: 'old-demo' })],
      [
        booking({ end: '2026-06-16T09:30:00Z', start: '2026-06-16T09:00:00Z' }),
        booking({ end: '2026-06-20T10:30:00Z', id: 'b2', start: '2026-06-20T10:00:00Z', status: 'awaitingApproval' }),
        booking({ end: '2026-06-25T10:30:00Z', id: 'b3', start: '2026-06-25T10:00:00Z', status: 'cancelled' }),
      ],
      [],
      'Europe/Berlin',
      [],
      undefined,
      { writes }
    )
    const result = await deleteBookingPages(deps, { args: { pages: ['Old demo'] }, now: NOW, token: 't' })
    expect(result.isError).toBe(true)
    expect(writes.destroyed).toEqual([])
    const txt = text(result)
    expect(txt).toContain(
      'not deleted: it has 2 upcoming booking(s), the last on Sat, 20 Jun 2026, 12:00 Europe/Berlin'
    )
    expect(txt).toContain(
      '   - Tue, 16 Jun 2026, 11:00 Europe/Berlin (2026-06-16T09:00:00Z): Ben Example <ben@example.org>'
    )
    expect(txt).not.toContain('2026-06-25')
    expect(txt).toContain('the page can be paused instead')
    expect(txt).toContain('This tool never cancels a booking.')
  })

  test('a miss lists every page; Stalwart’s own refusal for upcoming bookings is worded the same way', async () => {
    const deps = fakeBookingDeps([page()], [], [], 'Europe/Berlin', [], undefined, {
      destroyOutcome: () => ({
        error: {
          description: 'Booking pages with upcoming bookings cannot be deleted until those bookings are cancelled',
          existingId: null,
          properties: [],
          type: 'invalidProperties',
        },
        ok: false,
      }),
    })
    const txt = text(await deleteBookingPages(deps, { args: { pages: ['Demo', 'Intro call'] }, now: NOW, token: 't' }))
    expect(txt).toContain(
      '1. Demo: not deleted: No booking page named Demo. Booking pages: Intro call (slug: intro-call).'
    )
    expect(txt).toContain(
      '2. Intro call (slug: intro-call): not deleted: the mail server says it has upcoming bookings.'
    )
  })
})
