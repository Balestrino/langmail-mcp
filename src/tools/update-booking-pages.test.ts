import { describe, expect, test } from 'bun:test'

import { type BookingSchedule } from '../jmap/index.ts'
import { emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { updateBookingPages } from './update-booking-pages.ts'

const workHours: BookingSchedule = {
  name: 'Work hours',
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' }],
}

const setup = (
  over: {
    keptPaused?: boolean
    profileError?: boolean
    pages?: ReturnType<typeof page>[]
    profileEnabled?: boolean
    schedules?: BookingSchedule[]
  } = {}
) => {
  const writes = emptyWrites()
  const prof = profile({ enabled: over.profileEnabled ?? true, schedules: [...(over.schedules ?? [])] })
  const pages = over.pages ?? [
    page(),
    page({ id: 'p2', name: 'Coffee chat', schedule: 'Work hours', slug: 'coffee-chat' }),
    page({ id: 'p3', name: 'Consulting', schedule: 'Work hours', slug: 'consulting' }),
  ]
  const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, {
    keptPaused: over.keptPaused,
    profile: prof,
    ...(over.profileError
      ? {
          profileError: {
            description: 'too many schedules',
            existingId: null,
            properties: [],
            type: 'invalidProperties',
          },
        }
      : {}),
    writes,
  })
  return { deps, pages, prof, writes }
}

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

describe('updateBookingPages', () => {
  test('changes only the settings given and reports each from → to', async () => {
    const { deps, writes } = setup({ schedules: [workHours] })
    const result = await updateBookingPages(deps, {
      args: { pages: [{ approval: 'each_booking', lengths: [45], page: 'intro call' }] },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const update = writes.updated[0]?.pages.get('p1')
    expect(update).toEqual({
      durationsMs: [2_700_000],
      requireApproval: true,
      settings: {
        bookAheadMs: undefined,
        bufferAfterMs: undefined,
        bufferBeforeMs: undefined,
        maxPerDay: undefined,
        maxPerMonth: undefined,
        maxPerWeek: undefined,
        noticeMs: undefined,
      },
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 1 booking page(s).')
    expect(txt).toContain('1. Intro call (slug: intro-call): updated')
    expect(txt).toContain('   lengths: 30 min, 60 min → 45 min')
    expect(txt).toContain('   approval: bookings are confirmed at once → each booking waits for the user’s approval')
    expect(txt).toContain('   link: https://mail.example.com/book/example.com/alex/intro-call')
    expect(txt).not.toContain('notice:')
    expect(txt).toEndWith('Account › Scheduling › Booking Pages.')
  })

  test('pauses one page and renames another, keeping the slug', async () => {
    const { deps, pages } = setup({ schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { page: 'consulting', status: 'paused' },
            { newName: 'Office hours', page: 'coffee-chat' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain(
      '1. Consulting (slug: consulting): updated\n   active: open for bookings → paused: the link shows the page as not available'
    )
    expect(txt).toContain('2. Coffee chat (slug: coffee-chat): updated\n   name: Coffee chat → Office hours\n   link:')
    expect(pages.find((p) => p.id === 'p2')).toMatchObject({ name: 'Office hours', slug: 'coffee-chat' })
  })

  test('weekly hours move the page to a new schedule and leave the shared one alone', async () => {
    const { deps, prof, writes } = setup({ schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { hours: { weekly: [{ days: ['monday', 'friday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' },
          ],
        },
        token: 't',
      })
    )
    expect(writes.updated[0]?.schedules).toEqual([
      {
        name: 'Coffee chat',
        timeZone: 'Europe/Berlin',
        weeklyHours: [{ days: ['monday', 'friday'], end: '16:00', start: '10:00' }],
      },
    ])
    expect(writes.updated[0]?.pages.get('p2')?.schedule).toBe('Coffee chat')
    expect(prof.schedules.find((s) => s.name === 'Work hours')).toEqual(workHours)
    expect(writes.scheduleChanges).toEqual([])
    expect(txt).toContain(
      'hours: schedule Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin) → schedule Coffee chat: Mon, Fri 10:00–16:00 (Europe/Berlin)'
    )
    expect(txt).toContain('on a new schedule, Coffee chat; no other page’s hours changed')
  })

  test('a refused new schedule keeps that page as it was and lists no new schedule', async () => {
    const { deps, pages } = setup({ profileError: true, schedules: [workHours] })
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          { hours: { weekly: [{ days: ['monday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' },
          { newName: 'Office hours', page: 'Consulting' },
        ],
      },
      token: 't',
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 2 booking page(s).')
    expect(txt).toContain(
      '1. Coffee chat (slug: coffee-chat): not changed: the mail server refused its new schedule: too many schedules.'
    )
    expect(txt).not.toContain('New schedule(s)')
    expect(pages.find((p) => p.id === 'p2')?.schedule).toBe('Work hours')
  })

  test('a new schedule whose default name is taken gets a number', async () => {
    const taken: BookingSchedule = { ...workHours, name: 'Coffee chat' }
    const { deps, writes } = setup({ schedules: [workHours, taken] })
    await updateBookingPages(deps, {
      args: { pages: [{ hours: { weekly: [{ days: ['monday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' }] },
      token: 't',
    })
    expect(writes.updated[0]?.schedules.map((s) => s.name)).toEqual(['Coffee chat 2'])
  })

  test('weekly hours equal to a schedule reuse it unchanged', async () => {
    const { deps, writes } = setup({ pages: [page()], schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            {
              hours: {
                weekly: [
                  { days: ['friday', 'monday', 'tuesday', 'wednesday', 'thursday'], from: '09:00', to: '17:00' },
                ],
              },
              page: 'intro-call',
            },
          ],
        },
        token: 't',
      })
    )
    expect(writes.updated[0]?.schedules).toEqual([])
    expect(writes.updated[0]?.pages.get('p1')?.schedule).toBe('Work hours')
    expect(txt).toContain('now uses the schedule Work hours, which has these hours; it was not changed')
  })

  test('null removes a limit and book ahead; 0 minutes is no notice', async () => {
    const { deps, writes } = setup({ pages: [page({ maxPerDay: 3 })] })
    const txt = text(
      await updateBookingPages(deps, {
        args: { pages: [{ bookAheadDays: null, maxPerDay: null, noticeMinutes: 0, page: 'Intro call' }] },
        token: 't',
      })
    )
    expect(writes.updated[0]?.pages.get('p1')?.settings).toMatchObject({
      bookAheadMs: null,
      maxPerDay: null,
      noticeMs: null,
    })
    expect(txt).toContain('limits: 3 a day → none')
    expect(txt).toContain('book ahead: up to 60 days → no limit')
    expect(txt).toContain('notice: at least 4 h → none')
  })

  test('a new slug moves the link; one in use is refused', async () => {
    const { deps, writes } = setup()
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { newSlug: 'intro-chat', page: 'Intro call' },
            { newSlug: 'consulting', page: 'Coffee chat' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain(
      'slug: intro-call → intro-chat\n   link: https://mail.example.com/book/example.com/alex/intro-chat'
    )
    expect(txt).toContain(
      '2. Coffee chat: not changed: the slug consulting is already used by the page Consulting. Pass another.'
    )
    expect([...(writes.updated[0]?.pages.keys() ?? [])]).toEqual(['p1'])
  })

  test('a page not found lists every page, and nothing is written', async () => {
    const { deps, writes } = setup()
    const result = await updateBookingPages(deps, {
      args: { pages: [{ page: 'Demo', status: 'paused' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      '1. Demo: not changed: No booking page named Demo. Booking pages: Intro call (slug: intro-call); Coffee chat (slug: coffee-chat); Consulting (slug: consulting).'
    )
    expect(writes.updated).toEqual([])
  })

  test('refuses an entry with nothing to change and a page named twice', async () => {
    const { deps } = setup()
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { page: 'Consulting' },
            { page: 'Intro call', status: 'paused' },
            { lengths: [15], page: 'intro-call' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain('1. Consulting: not changed: no setting to change was given; list_booking_pages shows')
    expect(txt).toContain('3. intro-call: not changed: Intro call is named twice in this call')
  })

  test('says when the mail server keeps an opened page paused', async () => {
    const { deps } = setup({ keptPaused: true, pages: [page({ enabled: false })] })
    const txt = text(
      await updateBookingPages(deps, { args: { pages: [{ page: 'Intro call', status: 'open' }] }, token: 't' })
    )
    expect(txt).toContain('nothing changed; it already had these settings')
    expect(txt).toContain('still paused: the mail server keeps it paused')
  })

  test('opening a page while the profile is off says no link works', async () => {
    const { deps } = setup({ pages: [page({ enabled: false })], profileEnabled: false })
    const txt = text(
      await updateBookingPages(deps, { args: { pages: [{ page: 'Intro call', status: 'open' }] }, token: 't' })
    )
    expect(txt).toContain('The user’s booking profile is off, so no page link works')
  })

  test('replaces the questions and locations, keeping the key of a question whose label stays', async () => {
    const writes = emptyWrites()
    const pages = [page()]
    const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, {
      profile: profile(),
      videoProviders: [{ description: 'Team calls', enabled: true, id: 'v1', type: 'Jitsi' }],
      writes,
    })
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          {
            locations: [{ type: 'video' }],
            page: 'intro-call',
            questions: [
              { label: 'What is it about?', type: 'short_text' },
              { label: 'What would you like to discuss?', type: 'long_text' },
            ],
          },
        ],
      },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const update = writes.updated[0]?.pages.get('p1')
    expect(update?.questions?.map((q) => [q.key, q.kind])).toEqual([
      ['topic', 'shortText'],
      ['what-would-you-like-to-discuss', 'longText'],
    ])
    expect(update?.locations?.map((l) => [l.kind, l.video])).toEqual([['Video', { kind: 'default' }]])
    expect(Object.keys(update ?? {}).sort()).toEqual(['locations', 'questions', 'settings'])
    const txt = text(result)
    expect(txt).toContain('   locations: none → video (the user’s default provider)')
    expect(txt).toContain(
      '   questions: What is it about? (short_text, optional) → What is it about? (short_text, optional); ' +
        'What would you like to discuss? (long_text, optional)'
    )
  })

  test('a provider the account does not have refuses that page only, naming the providers', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page(), page({ id: 'p2', name: 'Coffee chat', slug: 'coffee-chat' })],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      {
        profile: profile(),
        videoProviders: [{ description: 'Team calls', enabled: true, id: 'v1', type: 'Jitsi' }],
        writes,
      }
    )
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          { locations: [{ provider: 'Zoom', type: 'video' }], page: 'intro call' },
          { locations: [{ provider: 'jitsi', type: 'video' }], page: 'coffee chat' },
        ],
      },
      token: 't',
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 2 booking page(s).')
    expect(txt).toContain(
      '1. intro call: not changed: the account has no video provider named Zoom. Video providers: Team calls (Jitsi).'
    )
    expect(txt).toContain('   locations: none → video via Team calls (Jitsi)')
    expect([...(writes.updated[0]?.pages.keys() ?? [])]).toEqual(['p2'])
  })
})
