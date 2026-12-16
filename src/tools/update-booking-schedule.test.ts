import { describe, expect, test } from 'bun:test'

import { type BookingSchedule } from '../jmap/index.ts'
import { emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { updateBookingSchedule } from './update-booking-schedule.ts'

const workHours = (): BookingSchedule => ({
  name: 'Work hours',
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' }],
})

const setup = (defaultSchedule: string | null = null) => {
  const writes = emptyWrites()
  const prof = profile({ defaultSchedule, schedules: [workHours()] })
  const pages = [
    page(),
    page({ id: 'p2', name: 'Coffee chat', schedule: 'Work hours', slug: 'coffee-chat' }),
    page({ id: 'p3', name: 'Consulting', schedule: 'Work hours', slug: 'consulting' }),
  ]
  const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, { profile: prof, writes })
  return { deps, writes }
}

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''
const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as ('monday' | 'friday')[]

describe('updateBookingSchedule', () => {
  test('changes the named schedule and names every page that uses it', async () => {
    const { deps, writes } = setup()
    const result = await updateBookingSchedule(deps, {
      args: { schedule: 'work HOURS', weekly: [{ days: weekdays, from: '10:00', to: '18:00' }] },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    expect(writes.scheduleChanges).toEqual([
      { name: 'Work hours', weeklyHours: [{ days: weekdays, end: '18:00', start: '10:00' }] },
    ])
    const txt = text(result)
    expect(txt).toStartWith(
      'Changed the schedule Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin) → Mon–Fri 10:00–18:00 (Europe/Berlin).'
    )
    expect(txt).toContain(
      'It is the hours of 2 page(s), which all changed: Coffee chat (slug: coffee-chat), Consulting (slug: consulting).'
    )
  })

  test('as the default schedule, it names the pages without their own', async () => {
    const { deps } = setup('Work hours')
    const txt = text(
      await updateBookingSchedule(deps, {
        args: {
          schedule: 'Work hours',
          timeZone: 'europe/london',
          weekly: [{ days: ['monday'], from: '08:00', to: '12:00' }],
        },
        token: 't',
      })
    )
    expect(txt).toContain('Work hours (the default schedule)')
    expect(txt).toContain('→ Mon 08:00–12:00 (Europe/London)')
    expect(txt).toContain('3 page(s)')
  })

  test('a miss lists the schedules and changes nothing', async () => {
    const { deps, writes } = setup()
    const result = await updateBookingSchedule(deps, {
      args: { schedule: 'Evenings', weekly: [{ days: ['monday'], from: '18:00', to: '20:00' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe(
      'No schedule named Evenings. Nothing was changed. Schedules: Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin).'
    )
    expect(writes.scheduleChanges).toEqual([])
  })

  test('refuses hours that end before they start', async () => {
    const { deps, writes } = setup()
    const result = await updateBookingSchedule(deps, {
      args: { schedule: 'Work hours', weekly: [{ days: ['monday'], from: '18:00', to: '10:00' }] },
      token: 't',
    })
    expect(text(result)).toBe('The hours from 18:00 to 10:00 end before they start. Nothing was changed.')
    expect(writes.scheduleChanges).toEqual([])
  })
})
