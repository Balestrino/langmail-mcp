import { describe, expect, test } from 'bun:test'

import { type BookingSchedule } from '../jmap/index.ts'
import { MAX_SCHEDULES } from './booking-common.ts'
import { slugFromName } from './booking-form.ts'
import { emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { createBookingPages } from './create-booking-pages.ts'

const weekdays: BookingSchedule = {
  name: 'Work hours',
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' }],
}

const setup = (over: { pages?: ReturnType<typeof page>[]; schedules?: BookingSchedule[]; enabled?: boolean } = {}) => {
  const writes = emptyWrites()
  const prof = profile({ enabled: over.enabled ?? true, schedules: [...(over.schedules ?? [])] })
  const deps = fakeBookingDeps(over.pages ?? [], [], [], 'Europe/Berlin', [], undefined, { profile: prof, writes })
  return { deps, prof, writes }
}

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

const coffee = {
  audience: 'anyone_with_link' as const,
  hours: {
    weekly: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as const, from: '09:00', to: '17:00' }],
  },
  lengths: [15],
  name: 'Coffee chat',
  noticeMinutes: 1440,
}

describe('slugFromName', () => {
  test('lowercases, strips accents and joins words with dashes', () => {
    expect(slugFromName('Café Gespräch!')).toBe('cafe-gesprach')
    expect(slugFromName('  30 min — Intro  ')).toBe('30-min-intro')
    expect(slugFromName('会议')).toBe('')
  })
})

describe('createBookingPages', () => {
  test('creates a page in the user’s units and reuses a schedule with the same hours', async () => {
    const { deps, writes } = setup({ schedules: [weekdays] })
    const result = await createBookingPages(deps, {
      args: {
        pages: [{ ...coffee, hours: { weekly: [...coffee.hours.weekly].map((w) => ({ ...w, days: [...w.days] })) } }],
      },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const create = writes.created[0]?.pages.get('0')
    expect(create).toMatchObject({
      audience: 'anyone',
      durationsMs: [900_000],
      schedule: 'Work hours',
      settings: { noticeMs: 86_400_000 },
      slug: 'coffee-chat',
    })
    expect(writes.created[0]?.schedules).toEqual([])
    const txt = text(result)
    expect(txt).toStartWith('Created 1 of 1 booking page(s).')
    expect(txt).toContain(
      '1. Coffee chat: created\n   slug: coffee-chat\n   link: https://mail.example.com/book/example.com/alex/coffee-chat'
    )
    expect(txt).toContain('lengths: 15 min')
    expect(txt).toContain('hours: schedule Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin)')
    expect(txt).toContain('notice: at least 1 day')
    expect(txt).toContain('reuses the schedule Work hours')
    expect(txt).toContain('the mail server’s defaults apply for: buffers, book ahead, limits, approval, visibility')
    expect(txt).toContain('active: open for bookings')
    expect(txt).toEndWith('Account › Scheduling › Booking Pages.')
  })

  test('sends no notice or buffer as none, since the mail server refuses a zero duration', async () => {
    const { deps, writes } = setup()
    await createBookingPages(deps, {
      args: { pages: [{ ...coffee, bufferBeforeMinutes: 0, hours: undefined, noticeMinutes: 0 }] },
      token: 't',
    })
    expect(writes.created[0]?.pages.get('0')?.settings).toMatchObject({ bufferBeforeMs: null, noticeMs: null })
  })

  test('makes a new schedule named after the page, in the user’s zone, when none has those hours', async () => {
    const { deps, writes } = setup()
    const txt = text(
      await createBookingPages(deps, {
        args: { pages: [{ ...coffee, hours: { weekly: [{ days: ['monday'], from: '10:00', to: '12:00' }] } }] },
        token: 't',
      })
    )
    expect(writes.created[0]?.schedules).toEqual([
      {
        name: 'Coffee chat',
        timeZone: 'Europe/Berlin',
        weeklyHours: [{ days: ['monday'], end: '12:00', start: '10:00' }],
      },
    ])
    expect(txt).toContain('New schedule(s): Coffee chat: Mon 10:00–12:00 (Europe/Berlin).')
  })

  test('a batch shares a new schedule between pages with the same hours', async () => {
    const { deps, writes } = setup()
    const hours = { scheduleName: 'Mornings', weekly: [{ days: ['monday' as const], from: '08:00', to: '12:00' }] }
    await createBookingPages(deps, {
      args: {
        pages: [
          { audience: 'signed_in', hours, name: 'A' },
          { audience: 'signed_in', hours, name: 'B' },
        ],
      },
      token: 't',
    })
    expect(writes.created[0]?.schedules.map((s) => s.name)).toEqual(['Mornings'])
    expect(writes.created[0]?.pages.get('1')?.schedule).toBe('Mornings')
  })

  test('an existing schedule by name, in any case; a miss lists every schedule with its hours', async () => {
    const { deps, writes } = setup({ schedules: [weekdays] })
    await createBookingPages(deps, {
      args: { pages: [{ audience: 'organization', hours: { schedule: 'work HOURS' }, name: 'Team sync' }] },
      token: 't',
    })
    expect(writes.created[0]?.pages.get('0')?.schedule).toBe('Work hours')

    const miss = await createBookingPages(deps, {
      args: { pages: [{ audience: 'organization', hours: { schedule: 'Evenings' }, name: 'Late' }] },
      token: 't',
    })
    expect(miss.isError).toBe(true)
    expect(text(miss)).toContain(
      '1. Late: not created: no schedule named Evenings. Schedules: Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin).'
    )
  })

  test('never changes a schedule: a new one under a taken name with other hours is refused', async () => {
    const { deps, writes } = setup({ schedules: [weekdays] })
    const result = await createBookingPages(deps, {
      args: {
        pages: [
          {
            audience: 'signed_in',
            hours: { scheduleName: 'work hours', weekly: [{ days: ['saturday'], from: '10:00', to: '12:00' }] },
            name: 'Weekend',
          },
        ],
      },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('a schedule named Work hours already has other hours')
    expect(writes.created).toEqual([])
  })

  test('refuses a new schedule past the server’s limit, naming the schedules', async () => {
    const schedules = Array.from({ length: MAX_SCHEDULES }, (_, i) => ({ ...weekdays, name: `S${i}`, timeZone: 'UTC' }))
    const { deps } = setup({ schedules })
    const txt = text(await createBookingPages(deps, { args: { pages: [coffee as never] }, token: 't' }))
    expect(txt).toContain('the user already has 10 schedules')
    expect(txt).toContain('S0: Mon–Fri 09:00–17:00 (UTC)')
  })

  test('a slug in use refuses that page, so a re-run creates nothing twice', async () => {
    const { deps, writes } = setup({ pages: [page({ name: 'Coffee chat', slug: 'coffee-chat' })] })
    const result = await createBookingPages(deps, {
      args: {
        pages: [
          { audience: 'signed_in', name: 'Coffee chat' },
          { audience: 'signed_in', name: 'Lunch' },
        ],
      },
      token: 't',
    })
    const txt = text(result)
    expect(txt).toStartWith('Created 1 of 2 booking page(s).')
    expect(txt).toContain('1. Coffee chat: not created: the slug coffee-chat is already used by the page Coffee chat')
    expect([...(writes.created[0]?.pages.keys() ?? [])]).toEqual(['1'])
  })

  test('a name with no letters a slug can take asks for a slug', async () => {
    const { deps } = setup()
    const txt = text(
      await createBookingPages(deps, { args: { pages: [{ audience: 'signed_in', name: '会议' }] }, token: 't' })
    )
    expect(txt).toContain('no slug can be made from this name; pass slug')
  })

  test('left out, hours fall to the default schedule, or any time when there is none, and the result says so', async () => {
    const { deps } = setup()
    const txt = text(
      await createBookingPages(deps, { args: { pages: [{ audience: 'signed_in', name: 'Open' }] }, token: 't' })
    )
    expect(txt).toContain('hours: no schedule: bookable at any time of day, every day')
    expect(txt).toContain(
      'defaults apply for: lengths, hours (the user’s default schedule, or any time without one), notice'
    )
  })

  test('a page Stalwart refuses to publish to anyone is reported as not created', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps([], [], [], 'Europe/Berlin', [], undefined, {
      createOutcome: () => ({
        error: { description: 'Not allowed', existingId: null, properties: [], type: 'forbidden' },
        ok: false,
      }),
      profile: profile(),
      writes,
    })
    const result = await createBookingPages(deps, {
      args: { pages: [{ audience: 'anyone_with_link', name: 'Public' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      '1. Public: not created: this account may not publish pages that anyone with the link can book'
    )
  })

  test('a page Stalwart makes paused is removed again and reported as not created', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps([], [], [], 'Europe/Berlin', [], undefined, {
      createdPaused: true,
      profile: profile(),
      writes,
    })
    const result = await createBookingPages(deps, {
      args: { pages: [{ audience: 'anyone_with_link', name: 'Public' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(writes.destroyed).toEqual([['new-0']])
    expect(text(result)).toContain('1. Public: not created: the mail server made it paused')
  })

  test('a refused schedule refuses each page that needs it, naming the schedule and the reason', async () => {
    const deps = fakeBookingDeps([], [], [], 'Europe/Berlin', [], undefined, {
      profile: profile(),
      profileError: { description: 'Too many schedules', existingId: null, properties: [], type: 'validationFailed' },
    })
    const txt = text(
      await createBookingPages(deps, {
        args: {
          pages: [coffee as never, { ...coffee, name: 'Tea chat' } as never, { audience: 'signed_in', name: 'Intro' }],
        },
        token: 't',
      })
    )
    // The second page reuses the schedule the first adds.
    for (const name of ['1. Coffee chat', '2. Tea chat']) {
      expect(txt).toContain(
        `${name}: not created: the mail server refused the new schedule Coffee chat that its hours need, so the page was not sent: Too many schedules.\n`
      )
    }
    expect(txt).toContain('3. Intro: created')
    expect(txt).not.toContain('refused it')
    expect(txt).not.toContain('refused too')
    expect(txt).not.toContain('New schedule(s)')
  })

  test('a profile that cannot be turned on still reports the created page', async () => {
    const deps = fakeBookingDeps([], [], [], 'Europe/Berlin', [], undefined, {
      enableFails: true,
      profile: profile({ enabled: false }),
    })
    const result = await createBookingPages(deps, {
      args: { pages: [{ audience: 'signed_in', name: 'Intro' }] },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain('1. Intro: created')
    expect(text(result)).toContain('could not be turned on')
  })

  test('a zone in any case is the same zone', async () => {
    const { deps, writes } = setup({ schedules: [weekdays] })
    await createBookingPages(deps, {
      args: {
        pages: [
          {
            audience: 'signed_in',
            hours: {
              timeZone: 'europe/berlin',
              weekly: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], from: '09:00', to: '17:00' }],
            },
            name: 'Zoned',
          },
        ],
      },
      token: 't',
    })
    expect(writes.created[0]?.pages.get('0')?.schedule).toBe('Work hours')
  })

  test('turns an off booking profile on once a page is created, and says so', async () => {
    const { deps, prof, writes } = setup({ enabled: false })
    const txt = text(
      await createBookingPages(deps, { args: { pages: [{ audience: 'signed_in', name: 'Intro' }] }, token: 't' })
    )
    expect(writes.enabled).toBe(1)
    expect(prof.enabled).toBe(true)
    expect(txt).toContain('The user’s booking profile was off')

    const none = setup({ enabled: false, pages: [page({ slug: 'intro' })] })
    await createBookingPages(none.deps, { args: { pages: [{ audience: 'signed_in', name: 'Intro' }] }, token: 't' })
    expect(none.writes.enabled).toBe(0)
  })

  test('hours that end before they start, or an unknown zone, refuse the page', async () => {
    const { deps } = setup()
    const txt = text(
      await createBookingPages(deps, {
        args: {
          pages: [
            { audience: 'signed_in', hours: { weekly: [{ days: ['monday'], from: '17:00', to: '09:00' }] }, name: 'A' },
            {
              audience: 'signed_in',
              hours: { timeZone: 'Mars/Olympus', weekly: [{ days: ['monday'], from: '09:00', to: '17:00' }] },
              name: 'B',
            },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain('1. A: not created: hours from 17:00 to 09:00 end before they start.')
    expect(txt).toContain('2. B: not created: Mars/Olympus is not a time zone')
  })

  test('creates a page with locations and questions, and says when video has no provider', async () => {
    const { deps, writes } = setup()
    const result = await createBookingPages(deps, {
      args: {
        pages: [
          {
            ...coffee,
            hours: undefined,
            locations: [{ address: 'Example Street 1, Berlin', type: 'in_person' }, { type: 'video' }],
            questions: [{ label: 'Team size', options: ['1-10', '11-50'], required: true, type: 'dropdown' }],
          },
        ],
      },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const create = writes.created[0]?.pages.get('0')
    expect(create?.questions).toEqual([
      { key: 'team-size', kind: 'dropdown', label: 'Team size', options: ['1-10', '11-50'], raw: {}, required: true },
    ])
    expect(create?.locations?.map((l) => l.key)).toEqual(['in-person', 'video'])
    const txt = text(result)
    expect(txt).toContain(
      '   locations: in person at Example Street 1, Berlin; video (the user’s default provider)\n' +
        '   questions: Team size (dropdown: 1-10 / 11-50, required)'
    )
    expect(txt).toContain('   the account has no video provider, so bookers of the video location get no meeting link')
  })
})
