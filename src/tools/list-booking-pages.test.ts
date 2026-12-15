import { describe, expect, test } from 'bun:test'

import { fakeBookingDeps, page } from './booking-test-fixtures.ts'
import { listBookingPages } from './list-booking-pages.ts'

describe('listBookingPages', () => {
  test('lists each page with its link, lengths and state', async () => {
    const deps = fakeBookingDeps(
      [
        page(),
        page({
          durations: [900_000],
          enabled: false,
          id: 'p2',
          name: 'Office hours',
          privateLinks: [
            {
              expiresAt: '2026-07-01T00:00:00Z',
              maxUses: 1,
              recipientEmail: 'cara@example.net',
              recipientName: 'Cara Example',
              url: 'https://mail.example.com/book/example.com/alex/office-hours#l=abc',
              uses: 0,
            },
          ],
          requireApproval: true,
          slug: 'office-hours',
          url: 'https://mail.example.com/book/example.com/alex/office-hours',
          visibility: 'unlisted',
        }),
      ],
      []
    )
    const txt = (await listBookingPages(deps, 'tok')).content[0]?.text ?? ''
    expect(txt).toContain('2 booking page(s)')
    expect(txt).toContain(
      '1. Intro call\n   slug: intro-call\n   link: https://mail.example.com/book/example.com/alex/intro-call'
    )
    expect(txt).toContain('lengths: 30 min, 60 min')
    expect(txt).toContain('audience: anyone with the link')
    expect(txt).toContain('listed on the user’s booking profile')
    expect(txt).toContain('active: open for bookings')
    expect(txt).toContain('approval: bookings are confirmed at once')
    expect(txt).toContain('lengths: 15 min')
    expect(txt).toContain('unlisted: only people given the link find it')
    expect(txt).toContain('paused: the link shows the page as not available')
    expect(txt).toContain('approval: each booking waits for the user’s approval')
    expect(txt).toContain(
      '- https://mail.example.com/book/example.com/alex/office-hours#l=abc (for Cara Example <cara@example.net>, used 0 of 1, expires 2026-07-01T00:00:00Z)'
    )
  })

  test('says when there are none', async () => {
    const result = await listBookingPages(fakeBookingDeps([], []), 'tok')
    expect(result.content[0]?.text).toBe('The user has no booking pages.')
  })
})
