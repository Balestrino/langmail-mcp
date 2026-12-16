import { describe, expect, test } from 'bun:test'

import { fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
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
    expect(txt).toContain('audience: anyone_with_link (anyone who has the link can book)')
    expect(txt).toContain('visibility: listed (on the user’s booking profile)')
    expect(txt).toContain('active: open for bookings')
    expect(txt).toContain('approval: bookings are confirmed at once')
    expect(txt).toContain('lengths: 15 min')
    expect(txt).toContain('visibility: unlisted (only people given the link find it)')
    expect(txt).toContain('paused: the link shows the page as not available')
    expect(txt).toContain('approval: each booking waits for the user’s approval')
    expect(txt).toContain(
      '- https://mail.example.com/book/example.com/alex/office-hours#l=abc (for Cara Example <cara@example.net>, used 0 of 1, expires 2026-07-01T00:00:00Z)'
    )
  })

  test('prints every setting the writers take, and each schedule with the pages that use it', async () => {
    const deps = fakeBookingDeps(
      [
        page({
          audience: 'signedIn',
          bookAheadMs: 14 * 86_400_000,
          bufferAfterMs: 600_000,
          bufferBeforeMs: 300_000,
          description: 'A first chat.',
          locations: [
            {
              key: 'office',
              kind: 'InPerson',
              label: 'Office',
              raw: {},
              value: 'Example Street 1, Berlin',
              video: null,
            },
            {
              key: 'video',
              kind: 'Video',
              label: null,
              raw: {},
              value: null,
              video: { kind: 'provider', providerId: 'v1' },
            },
            { key: 'phone', kind: 'PhoneHostCalls', label: null, raw: {}, value: null, video: null },
          ],
          maxPerDay: 3,
          maxPerWeek: 10,
          noticeMs: 86_400_000,
          questions: [
            {
              key: 'size',
              kind: 'singleChoice',
              label: 'Team size',
              options: ['1-10', '11-50'],
              raw: {},
              required: true,
            },
          ],
          schedule: 'Mornings',
        }),
        page({ id: 'p2', name: 'Office hours', slug: 'office-hours' }),
      ],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      {
        videoProviders: [{ description: 'Team calls', enabled: true, id: 'v1', type: 'Jitsi' }],
        profile: profile({
          defaultSchedule: 'Work hours',
          enabled: false,
          schedules: [
            {
              name: 'Work hours',
              timeZone: 'Europe/Berlin',
              weeklyHours: [
                { days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' },
              ],
            },
            {
              name: 'Mornings',
              timeZone: null,
              weeklyHours: [{ days: ['monday', 'wednesday'], end: '12:00', start: '08:00' }],
            },
            {
              name: 'Unused',
              timeZone: 'UTC',
              weeklyHours: [{ days: ['saturday', 'sunday'], end: '12:00', start: '10:00' }],
            },
          ],
        }),
      }
    )
    const txt = (await listBookingPages(deps, 'tok')).content[0]?.text ?? ''
    expect(txt).toContain(
      [
        '   description: A first chat.',
        '   lengths: 30 min, 60 min',
        '   hours: schedule Mornings: Mon, Wed 08:00–12:00 (the server’s time zone)',
        '   notice: at least 1 day',
        '   buffers: 5 min before, 10 min after',
        '   book ahead: up to 14 days',
        '   limits: 3 a day, 10 a week',
        '   approval: bookings are confirmed at once',
        '   locations: Office: in person at Example Street 1, Berlin; video via Team calls (Jitsi); phone: the user calls the booker',
        '   questions: Team size (single_choice: 1-10 / 11-50, required)',
        '   audience: signed_in (only people signed in to this mail server can book)',
      ].join('\n')
    )
    expect(txt).toContain('   hours: the default schedule, Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin)')
    expect(txt).toContain(
      [
        'Schedules (3 of 10):',
        '- Work hours (default): Mon–Fri 09:00–17:00 (Europe/Berlin); used by Office hours',
        '- Mornings: Mon, Wed 08:00–12:00 (the server’s time zone); used by Intro call',
        '- Unused: Sat, Sun 10:00–12:00 (UTC); used by no page',
      ].join('\n')
    )
    expect(txt).toContain('The user’s booking profile is off')
  })

  test('says when there are none', async () => {
    const result = await listBookingPages(fakeBookingDeps([], []), 'tok')
    expect(result.content[0]?.text).toBe(
      'The user has no booking pages.\n\nSchedules: none. A page without a schedule is bookable at any time of day, every day.'
    )
  })
})
