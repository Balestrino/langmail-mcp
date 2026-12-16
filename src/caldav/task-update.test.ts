import { describe, expect, test } from 'bun:test'

import { parseTodos } from '../ical/index.ts'
import { planUpdate, type TaskChanges } from './task-update.ts'
import { taskEntries } from './tasks.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const ZONE = 'Europe/Berlin'

const calendar = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example Corp//Tasks//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

const todo = (...lines: string[]): string => calendar('BEGIN:VTODO', ...lines, 'END:VTODO')

const plan = (ical: string, changes: TaskChanges, uid = 'dentist') =>
  planUpdate({ changes, ical, now: NOW, timeZone: ZONE, uid })

const written = (ical: string, changes: TaskChanges, uid = 'dentist'): string => {
  const result = plan(ical, changes, uid)
  expect(result.outcome.kind).toBe('changed')
  return result.update ?? ''
}

const STAMPS = ['DTSTAMP:20261208T100000Z', 'LAST-MODIFIED:20261208T100000Z']

const APPLE = todo(
  'UID:dentist',
  'DTSTAMP:20261201T080000Z',
  'SUMMARY:Call the dentist',
  'DESCRIPTION:Ask about the cleaning',
  'CATEGORIES:health',
  'X-APPLE-SORT-ORDER:740000000',
  'DTSTART;VALUE=DATE:20261210',
  'DUE;VALUE=DATE:20261210',
  'PRIORITY:9',
  'STATUS:NEEDS-ACTION',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'X-WR-ALARMUID:abc',
  'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
  'END:VALARM'
)

describe('planUpdate', () => {
  test('changes only the named properties and keeps every other line as stored', () => {
    const out = written(APPLE, { due: { date: '2026-12-14' }, priority: 1 })
    expect(out).toBe(
      todo(
        'UID:dentist',
        STAMPS[0] as string,
        'SUMMARY:Call the dentist',
        'DESCRIPTION:Ask about the cleaning',
        'CATEGORIES:health',
        'X-APPLE-SORT-ORDER:740000000',
        'DTSTART;VALUE=DATE:20261214',
        'DUE;VALUE=DATE:20261214',
        'PRIORITY:1',
        'STATUS:NEEDS-ACTION',
        STAMPS[1] as string,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'X-WR-ALARMUID:abc',
        'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
        'END:VALARM'
      )
    )
  })

  test('the result names the fixed-time alerts the task keeps', () => {
    const result = plan(APPLE, { due: { date: '2026-12-14' } })
    expect(result.outcome).toEqual({
      alerts: [new Date('2026-12-10T08:00:00Z')],
      kind: 'changed',
      title: 'Call the dentist',
    })
  })

  test('removes the due date, its DTSTART twin and DURATION; clears notes and priority', () => {
    const out = written(APPLE, { due: null, notes: '', priority: null })
    const [parsed] = parseTodos(out)
    expect(parsed?.due).toBeUndefined()
    expect(parsed?.start).toBeUndefined()
    expect(parsed?.description).toBeUndefined()
    expect(parsed?.priority).toBeUndefined()
    expect(out).toContain('X-APPLE-SORT-ORDER:740000000')
    expect(out).toContain('TRIGGER;VALUE=DATE-TIME:20261210T080000Z')
  })

  test('a start date of its own stays when the due date goes or moves later', () => {
    const ical = todo('UID:dentist', 'SUMMARY:Call', 'DTSTART;VALUE=DATE:20261201', 'DUE;VALUE=DATE:20261210')
    expect(written(ical, { due: null })).toContain('DTSTART;VALUE=DATE:20261201')
    expect(written(ical, { due: { date: '2026-12-20' } })).toContain('DTSTART;VALUE=DATE:20261201')
    // A due date before the start takes the start with it.
    expect(written(ical, { due: { date: '2026-11-20' } })).toContain('DTSTART;VALUE=DATE:20261120')
  })

  test('a due time is written on the wall clock with its VTIMEZONE, added once', () => {
    const at = new Date('2026-12-14T08:00:00Z')
    const out = written(APPLE, { due: { at, timeZone: ZONE } })
    expect(out).toContain('DUE;TZID=Europe/Berlin:20261214T090000')
    // A date start cannot go with a date-time due: it follows.
    expect(out).toContain('DTSTART;TZID=Europe/Berlin:20261214T090000')
    expect(out.match(/BEGIN:VTIMEZONE/gu)?.length).toBe(1)
    expect(parseTodos(out)[0]).toMatchObject({ due: '2026-12-14T09:00:00', dueTzid: ZONE })
    const again = written(out, { due: { at: new Date('2026-12-15T08:00:00Z'), timeZone: ZONE } })
    expect(again.match(/BEGIN:VTIMEZONE/gu)?.length).toBe(1)
  })

  test('DUE replaces DURATION', () => {
    const ical = todo('UID:dentist', 'SUMMARY:Call', 'DTSTART:20261210T080000Z', 'DURATION:PT1H')
    const out = written(ical, { due: { at: new Date('2026-12-10T12:00:00Z'), timeZone: 'UTC' } })
    expect(out).not.toContain('DURATION')
    expect(out).toContain('DUE:20261210T120000Z')
    expect(out).toContain('DTSTART:20261210T080000Z')
  })

  test('an alert replaces every alarm; none removes them', () => {
    const out = written(APPLE, { alertAt: new Date('2026-12-14T07:30:00Z') })
    expect(out).not.toContain('X-WR-ALARMUID:abc')
    expect(out).toContain('TRIGGER;VALUE=DATE-TIME:20261214T073000Z')
    expect(out.match(/BEGIN:VALARM/gu)?.length).toBe(1)
    expect(written(APPLE, { alertAt: null })).not.toContain('VALARM')
  })

  test('removing the due date of a task with a relative alarm needs remindAt', () => {
    const ical = todo(
      'UID:dentist',
      'SUMMARY:Call',
      'DUE:20261210T090000Z',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;RELATED=END:-PT15M',
      'END:VALARM'
    )
    expect(plan(ical, { due: null }).outcome.kind).toBe('relative-alarm')
    expect(written(ical, { alertAt: null, due: null })).not.toContain('VALARM')
  })

  test('an alarm relative to the due date needs it even when a start date stays', () => {
    const alarm = (trigger: string) =>
      todo(
        'UID:dentist',
        'SUMMARY:Call',
        'DTSTART:20261209T080000Z',
        'DUE:20261210T080000Z',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        trigger,
        'END:VALARM'
      )
    expect(plan(alarm('TRIGGER;RELATED=END:-PT15M'), { due: null }).outcome.kind).toBe('relative-alarm')
    // One relative to the start still has it.
    expect(written(alarm('TRIGGER:-PT15M'), { due: null })).toContain('TRIGGER:-PT15M')
  })

  test('title and notes are escaped', () => {
    const out = written(APPLE, { notes: 'Line one\nwith, comma', title: 'Call; the dentist' })
    expect(out).toContain('SUMMARY:Call\\; the dentist')
    expect(out).toContain('DESCRIPTION:Line one\\nwith\\, comma')
    expect(parseTodos(out)[0]).toMatchObject({ description: 'Line one\nwith, comma', title: 'Call; the dentist' })
  })

  test('an assigned task is refused, and an unknown uid is not found', () => {
    const assigned = todo('UID:dentist', 'SUMMARY:Call', 'ATTENDEE:mailto:robin@example.com')
    expect(plan(assigned, { title: 'x' }).outcome.kind).toBe('assigned')
    expect(plan(APPLE, { title: 'x' }, 'other').outcome.kind).toBe('not-found')
  })

  describe('a repeating task', () => {
    const series = todo(
      'UID:dentist',
      'SUMMARY:Call the dentist',
      'DTSTART;VALUE=DATE:20261210',
      'DUE;VALUE=DATE:20261210',
      'RRULE:FREQ=MONTHLY;COUNT=6',
      'X-OTHER-APP:kept'
    )
    const following = (ical: string, due: TaskChanges['due'], extra: Partial<TaskChanges> = {}, uid = 'dentist') =>
      plan(ical, { due, occurrences: 'this-and-following', ...extra }, uid)
    const followed = (ical: string, due: TaskChanges['due'], uid = 'dentist'): string => {
      const result = following(ical, due, {}, uid)
      expect(result.outcome.kind).toBe('changed')
      return result.update ?? ''
    }
    // The open occurrences list_tasks shows afterwards, by id and due.
    const open = (ical: string): [string, string | undefined][] =>
      taskEntries(parseTodos(ical), 'open', ZONE).map((e) => [e.id, e.due?.value])

    test('a due change needs occurrences, for a plain series too; removing it is refused', () => {
      expect(plan(series, { due: { date: '2026-12-14' } }).outcome).toMatchObject({ reason: 'which' })
      expect(plan(series, { due: null, occurrences: 'this' }).outcome).toMatchObject({ reason: 'remove' })
      expect(plan(series, { occurrences: 'this', title: 'x' }).outcome).toMatchObject({ reason: 'no-due' })
      // Everything but the due date changes without it.
      expect(written(series, { title: 'Call the clinic' })).toContain('SUMMARY:Call the clinic')
    })

    describe('this-and-following', () => {
      test('a plain series moves as a whole, its rule kept', () => {
        const out = followed(series, { date: '2026-12-14' })
        expect(out).toContain('DTSTART;VALUE=DATE:20261214')
        expect(out).toContain('DUE;VALUE=DATE:20261214')
        expect(out).toContain('RRULE:FREQ=MONTHLY;COUNT=6')
        expect(out).toContain('X-OTHER-APP:kept')
      })

      test('a separate start moves by as much as the due date', () => {
        const ical = todo(
          'UID:dentist',
          'SUMMARY:Call',
          'DTSTART;VALUE=DATE:20261208',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY'
        )
        expect(followed(ical, { date: '2026-12-14' })).toContain('DTSTART;VALUE=DATE:20261212')
      })

      test('every Thursday becomes every Monday, its fixed-time alert moving with it', () => {
        const ical = todo(
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DTSTART;TZID=Europe/Berlin:20261210T090000',
          'DUE;TZID=Europe/Berlin:20261210T090000',
          'RRULE:FREQ=WEEKLY;BYDAY=TH',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER;VALUE=DATE-TIME:20261210T074500Z',
          'END:VALARM'
        )
        const result = following(ical, { at: new Date('2026-12-14T08:00:00Z'), timeZone: ZONE }, {}, 'sync')
        expect(result.outcome).toMatchObject({ alerts: [new Date('2026-12-14T07:45:00Z')], alertsMoved: true })
        expect(result.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO')
        expect(open(result.update ?? '')).toEqual([['sync#2026-12-14', '2026-12-14T09:00:00']])
      })

      test('on the 1st becomes on the 3rd; the first Thursday becomes the first Monday', () => {
        const byDate = todo('UID:rent', 'SUMMARY:Rent', 'DUE;VALUE=DATE:20270101', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1')
        expect(followed(byDate, { date: '2027-01-03' }, 'rent')).toContain('RRULE:FREQ=MONTHLY;BYMONTHDAY=3')
        const byDay = todo('UID:rent', 'SUMMARY:Rent', 'DUE;VALUE=DATE:20270107', 'RRULE:FREQ=MONTHLY;BYDAY=1TH')
        expect(followed(byDay, { date: '2027-01-04' }, 'rent')).toContain('RRULE:FREQ=MONTHLY;BYDAY=1MO')
      })

      test('an UNTIL series keeps its end while as many occurrences fit before it', () => {
        const ical = todo(
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270201'
        )
        const result = following(ical, { date: '2026-12-14' }, {}, 'sync')
        expect(result.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201')
        expect(result.outcome).not.toHaveProperty('endMoved')
      })

      test('moved past its end, the end moves so as many occurrences are left', () => {
        // Eight Thursdays from 10 December to 28 January; the 24th skipped.
        const ical = todo(
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270128',
          'EXDATE;VALUE=DATE:20261224'
        )
        // A day later: the eighth Friday is 29 January.
        const later = following(ical, { date: '2026-12-11' }, {}, 'sync')
        expect(later.outcome).toMatchObject({ endMoved: '2027-01-29' })
        expect(later.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270129')
        expect(later.update).toContain('EXDATE;VALUE=DATE:20261225')
        // Past the end itself: eight Mondays from 1 February.
        const past = following(ical, { date: '2027-02-01' }, {}, 'sync')
        expect(past.outcome).toMatchObject({ endMoved: '2027-03-22' })
        expect(past.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270322')
        expect(past.update).toContain('EXDATE;VALUE=DATE:20270215')
        expect(open(past.update ?? '')).toEqual([['sync#2027-02-01', '2027-02-01']])
      })

      test('a COUNT series loses the occurrences before the open one', () => {
        // Thursdays from 3 December; the one on 3 December was ticked off in an override.
        const ical = calendar(
          'BEGIN:VTODO',
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DUE;VALUE=DATE:20261203',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=4',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:sync',
          'RECURRENCE-ID;VALUE=DATE:20261203',
          'STATUS:COMPLETED',
          'END:VTODO'
        )
        const result = following(ical, { date: '2026-12-14' }, {}, 'sync')
        expect(result.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3')
        expect(open(result.update ?? '')).toEqual([['sync#2026-12-14', '2026-12-14']])
        // A new date on or before the occurrence ticked off would skip the ones up to it.
        expect(following(ical, { date: '2026-11-30' }, {}, 'sync').outcome).toMatchObject({ reason: 'before-done' })
      })

      test('later changed and skipped occurrences move to their place in the new series', () => {
        const ical = calendar(
          'BEGIN:VTODO',
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=MONTHLY;BYDAY=2TH',
          'EXDATE;VALUE=DATE:20270114',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:sync',
          'RECURRENCE-ID;VALUE=DATE:20270211',
          'SUMMARY:Team-sync prep (February)',
          'DUE;VALUE=DATE:20270212',
          'END:VTODO'
        )
        // The second Thursday becomes the second Monday: 14 Jan → 11 Jan, 11 Feb → 8 Feb.
        const out = followed(ical, { date: '2026-12-14' }, 'sync')
        expect(out).toContain('RRULE:FREQ=MONTHLY;BYDAY=2MO')
        expect(out).toContain('EXDATE;VALUE=DATE:20270111')
        expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20270208')
        expect(out).toContain('DUE;VALUE=DATE:20270209')
        const todos = parseTodos(out)
        expect(taskEntries(todos, 'open', ZONE).map((e) => e.id)).toEqual(['sync#2026-12-14'])
      })

      test('a whole-day series’ UTC end is read as its date in the account’s zone', () => {
        // Three Thursdays to the 31st, written by an app east of UTC.
        const ical = todo(
          'UID:sync',
          'SUMMARY:Sync',
          'DUE;VALUE=DATE:20261217',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20261230T230000Z'
        )
        const result = following(ical, { date: '2026-12-21' }, {}, 'sync')
        expect(result.outcome).toMatchObject({ endMoved: '2027-01-04' })
        // Written as a date, as RFC 5545 asks for a series of whole days.
        expect(result.update).toContain('UNTIL=20270104')
      })

      test('an end it cannot reach is refused, offering this', () => {
        // The open occurrence is the second of more than a thousand left.
        const ical = calendar(
          'BEGIN:VTODO',
          'UID:sync',
          'SUMMARY:Sync',
          'DUE;VALUE=DATE:20261209',
          'RRULE:FREQ=DAILY;UNTIL=20300101',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:sync',
          'RECURRENCE-ID;VALUE=DATE:20261209',
          'STATUS:COMPLETED',
          'END:VTODO'
        )
        expect(following(ical, { date: '2030-06-01' }, {}, 'sync').outcome).toMatchObject({ reason: 'until' })
      })

      test('changed and skipped occurrences at the end move with it', () => {
        // Daily to the 20th, moved a day later: the old 19th becomes the 20th, the old 20th the 21st.
        const ical = calendar(
          'BEGIN:VTODO',
          'UID:sync',
          'SUMMARY:Sync',
          'DUE;VALUE=DATE:20261217',
          'RRULE:FREQ=DAILY;UNTIL=20261220',
          'EXDATE;VALUE=DATE:20261220',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:sync',
          'RECURRENCE-ID;VALUE=DATE:20261219',
          'SUMMARY:S19',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:sync',
          'RECURRENCE-ID;VALUE=DATE:20261220',
          'SUMMARY:S20',
          'END:VTODO'
        )
        const out = followed(ical, { date: '2026-12-18' }, 'sync')
        expect(out).toContain('RRULE:FREQ=DAILY;UNTIL=20261221')
        expect(out).toContain('EXDATE;VALUE=DATE:20261221')
        expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20261220\r\nSUMMARY:S19')
        expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20261221\r\nSUMMARY:S20')
      })

      test('a fixed-time alert moves by as much as the occurrence, in a series stored in another zone', () => {
        const ical = todo(
          'UID:sync',
          'SUMMARY:Sync',
          'DTSTART;TZID=America/New_York:20261210T090000',
          'DUE;TZID=America/New_York:20261210T090000',
          'RRULE:FREQ=WEEKLY;BYDAY=TH',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER;VALUE=DATE-TIME:20261210T134500Z',
          'END:VALARM'
        )
        // 09:00 in Berlin: 15 minutes before it.
        const result = following(ical, { at: new Date('2026-12-14T08:00:00Z'), timeZone: ZONE }, {}, 'sync')
        expect(result.outcome).toMatchObject({ alerts: [new Date('2026-12-14T07:45:00Z')] })
      })

      test('a fixed-time alert moves from the series start, also when the open occurrence is later', () => {
        // Starts Thursday 3 December, the 3rd and 10th skipped: the open occurrence is the 17th.
        const ical = todo(
          'UID:sync',
          'SUMMARY:Sync',
          'DTSTART;TZID=Europe/Berlin:20261203T090000',
          'DUE;TZID=Europe/Berlin:20261203T090000',
          'RRULE:FREQ=WEEKLY;BYDAY=TH',
          'EXDATE;TZID=Europe/Berlin:20261203T090000,20261210T090000',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER;VALUE=DATE-TIME:20261203T074500Z',
          'END:VALARM'
        )
        const result = following(ical, { at: new Date('2026-12-21T08:00:00Z'), timeZone: ZONE }, {}, 'sync')
        expect(result.outcome).toMatchObject({ alerts: [new Date('2026-12-21T07:45:00Z')] })
      })

      test('a new time is written in the series’ own zone, so a series with an end keeps its type', () => {
        const ical = todo(
          'UID:sync',
          'SUMMARY:Sync',
          'DTSTART;TZID=America/New_York:20261210T090000',
          'DUE;TZID=America/New_York:20261210T090000',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270201T000000Z'
        )
        // 15:00 in Berlin is 09:00 in New York.
        const out = followed(ical, { at: new Date('2026-12-14T14:00:00Z'), timeZone: ZONE }, 'sync')
        expect(out).toContain('DUE;TZID=America/New_York:20261214T090000')
        // Eight Thursdays were left, so the end moves to the eighth Monday.
        expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201T140000Z')
      })

      describe('between a date and a time', () => {
        // The weekly review: whole days on Thursdays to 4 March, New Year's Eve
        // skipped, the first Thursday ticked off and the 7 January one renamed.
        const review = calendar(
          'BEGIN:VTODO',
          'UID:review',
          'SUMMARY:Weekly review',
          'DTSTART;VALUE=DATE:20261210',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270304',
          'EXDATE;VALUE=DATE:20261231',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:review',
          'RECURRENCE-ID;VALUE=DATE:20261210',
          'STATUS:COMPLETED',
          'COMPLETED:20261210T170000Z',
          'END:VTODO',
          'BEGIN:VTODO',
          'UID:review',
          'RECURRENCE-ID;VALUE=DATE:20270107',
          'SUMMARY:Weekly review (with Q1 plan)',
          'END:VTODO'
        )
        const at9 = { at: new Date('2026-12-21T08:00:00Z'), timeZone: ZONE }

        test('a date series becomes Mondays at 9, every value a time in the zone', () => {
          const result = following(review, at9, {}, 'review')
          expect(result.outcome).toMatchObject({ endMoved: '2027-03-08', form: 'timed', kind: 'changed' })
          const out = result.update ?? ''
          expect(out).toContain('DTSTART;TZID=Europe/Berlin:20261221T090000')
          expect(out).toContain('DUE;TZID=Europe/Berlin:20261221T090000')
          // RFC 5545: UNTIL is UTC once the start has a zone; twelve occurrences are kept.
          expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270308T080000Z')
          expect(out).toContain('EXDATE;TZID=Europe/Berlin:20270104T090000')
          // The ticked-off one keeps its date, as a time; the renamed one moves to its Monday.
          expect(out).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261210T090000\r\nSTATUS:COMPLETED')
          expect(out).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270111T090000\r\nSUMMARY:Weekly review (with Q1')
          expect(open(out)).toEqual([['review#2026-12-21', '2026-12-21T09:00:00']])
          expect(taskEntries(parseTodos(out), 'completed', ZONE).map((e) => e.id)).toEqual(['review#2026-12-10'])
        })

        test('and back to whole days, each value its date in the series’ zone', () => {
          const timed = followed(review, at9, 'review')
          const result = following(timed, { date: '2026-12-22' }, {}, 'review')
          expect(result.outcome).toMatchObject({ form: 'dates' })
          const out = result.update ?? ''
          expect(out).toContain('DUE;VALUE=DATE:20261222')
          expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270309')
          expect(out).toContain('EXDATE;VALUE=DATE:20270105')
          expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20261210')
          expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20270112')
          expect(open(out)).toEqual([['review#2026-12-22', '2026-12-22']])
        })

        test('a changed occurrence’s own times take the new type, its offset kept', () => {
          const ical = calendar(
            'BEGIN:VTODO',
            'UID:sync',
            'SUMMARY:Sync',
            'DTSTART;TZID=Europe/Berlin:20261210T090000',
            'DUE;TZID=Europe/Berlin:20261210T090000',
            'RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=6',
            'END:VTODO',
            'BEGIN:VTODO',
            'UID:sync',
            'RECURRENCE-ID;TZID=Europe/Berlin:20261231T090000',
            'DTSTART;TZID=Europe/Berlin:20270101T100000',
            'DUE;TZID=Europe/Berlin:20270101T100000',
            'END:VTODO'
          )
          // To whole days on Fridays: 31 December becomes 1 January, moved a day on to the 2nd.
          const dates = followed(ical, { date: '2026-12-11' }, 'sync')
          expect(dates).toContain(
            'RECURRENCE-ID;VALUE=DATE:20270101\r\nDTSTART;VALUE=DATE:20270102\r\nDUE;VALUE=DATE:20270102'
          )
          // And back to times at 9.
          const times = followed(dates, { at: new Date('2026-12-11T08:00:00Z'), timeZone: ZONE }, 'sync')
          expect(times).toContain(
            'RECURRENCE-ID;TZID=Europe/Berlin:20270101T090000\r\nDTSTART;TZID=Europe/Berlin:20270102T090000\r\nDUE;TZID=Europe/Berlin:20270102T090000'
          )
        })

        test('a UTC value turns into its date in the series’ zone', () => {
          const ical = todo(
            'UID:sync',
            'SUMMARY:Sync',
            'DTSTART;TZID=Europe/Berlin:20261210T003000',
            'DUE;TZID=Europe/Berlin:20261210T003000',
            'RRULE:FREQ=WEEKLY;BYDAY=TH',
            // 00:30 in Berlin on 17 December, still the 16th in UTC.
            'EXDATE:20261216T233000Z'
          )
          const out = followed(ical, { date: '2026-12-10' }, 'sync')
          expect(out).toContain('EXDATE;VALUE=DATE:20261217')
        })

        test('a floating time takes the zone', () => {
          const ical = todo(
            'UID:sync',
            'SUMMARY:Sync',
            'DUE:20261210T090000',
            'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20261231T090000',
            'EXDATE:20261217T090000'
          )
          const out = followed(ical, { at: new Date('2026-12-10T09:00:00Z'), timeZone: ZONE }, 'sync')
          expect(out).toContain('DUE;TZID=Europe/Berlin:20261210T100000')
          expect(out).toContain('EXDATE;TZID=Europe/Berlin:20261217T100000')
          expect(out).toContain('UNTIL=20261231T090000Z')
        })

        test('two values on one date, or a rule within a day, are refused', () => {
          const twice = todo(
            'UID:sync',
            'SUMMARY:Sync',
            'DUE;TZID=Europe/Berlin:20261210T090000',
            'RRULE:FREQ=DAILY',
            'RDATE;TZID=Europe/Berlin:20261220T090000,20261220T180000'
          )
          expect(following(twice, { date: '2026-12-10' }, {}, 'sync').outcome).toMatchObject({ reason: 'form' })
          const hourly = todo('UID:sync', 'SUMMARY:Sync', 'DUE:20261210T090000Z', 'RRULE:FREQ=HOURLY;COUNT=3')
          expect(following(hourly, { date: '2026-12-10' }, {}, 'sync').outcome).toMatchObject({ reason: 'form' })
        })
      })

      test('rules it cannot move faithfully are refused', () => {
        for (const rule of [
          'FREQ=MONTHLY;BYDAY=TH;BYSETPOS=2',
          'FREQ=YEARLY;BYYEARDAY=344',
          'FREQ=YEARLY;BYWEEKNO=50;BYDAY=TH',
          'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH',
        ]) {
          const ical = todo('UID:sync', 'SUMMARY:Sync', 'DUE;VALUE=DATE:20261210', `RRULE:${rule}`)
          expect(following(ical, { date: '2026-12-14' }, {}, 'sync').outcome).toMatchObject({
            reason: 'rule',
            rule: expect.any(Object),
          })
        }
      })
    })

    describe('this', () => {
      const weekly = calendar(
        'BEGIN:VTODO',
        'UID:sync',
        'SUMMARY:Team-sync prep',
        'DTSTART;VALUE=DATE:20261210',
        'DUE;VALUE=DATE:20261210',
        'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270131',
        'EXDATE;VALUE=DATE:20261224',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:sync',
        'RECURRENCE-ID;VALUE=DATE:20270107',
        'SUMMARY:Team-sync prep (January)',
        'END:VTODO'
      )

      test('splits the open occurrence off; the series moves on, its rule, end and changes as they were', () => {
        const result = plan(weekly, { due: { date: '2026-12-14' }, occurrences: 'this' }, 'sync')
        expect(result.outcome).toMatchObject({
          kind: 'changed',
          split: { id: 'sync#2026-12-10', next: { id: 'sync#2026-12-17' } },
        })
        const [copy] = parseTodos(result.create ?? '')
        expect(copy).toMatchObject({
          due: '2026-12-14',
          start: '2026-12-14',
          status: 'NEEDS-ACTION',
          uid: 'sync#2026-12-10',
        })
        expect(copy?.recurrence).toBeUndefined()
        expect(result.create).not.toContain('RECURRENCE-ID')
        const out = result.update ?? ''
        expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270131')
        expect(out).toContain('EXDATE;VALUE=DATE:20261224')
        expect(out).toContain('RECURRENCE-ID;VALUE=DATE:20270107')
        expect(out).toContain('DUE;VALUE=DATE:20261217')
      })

      test('a COUNT series counts the occurrence split off', () => {
        const ical = todo('UID:sync', 'SUMMARY:Sync', 'DUE;VALUE=DATE:20261210', 'RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=3')
        const result = plan(ical, { due: { date: '2026-12-14' }, occurrences: 'this' }, 'sync')
        expect(result.update).toContain('RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=2')
      })

      test('the last in the rule with an added date after it is refused, and another than the open one is named', () => {
        const last = todo(
          'UID:sync',
          'SUMMARY:Sync',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;COUNT=1',
          'RDATE;VALUE=DATE:20261224'
        )
        expect(plan(last, { due: { date: '2026-12-14' }, occurrences: 'this' }, 'sync').outcome).toMatchObject({
          reason: 'last',
        })
        const later = planUpdate({
          changes: { due: { date: '2026-12-14' }, occurrences: 'this' },
          date: '2026-12-17',
          ical: weekly,
          now: NOW,
          timeZone: ZONE,
          uid: 'sync',
        })
        expect(later.outcome).toEqual({ kind: 'not-open', next: 'sync#2026-12-10', title: 'Team-sync prep' })
      })
    })

    describe('the last occurrence', () => {
      // Water the plants on Saturdays to 19 December: the 5th skipped, the 12th
      // ticked off in an override, the 19th renamed in one, and an alert at 8
      // on the first.
      const plants = calendar(
        'BEGIN:VTODO',
        'UID:plants',
        'SUMMARY:Water the plants',
        'CREATED:20261101T080000Z',
        'DTSTART;VALUE=DATE:20261205',
        'DUE;VALUE=DATE:20261205',
        'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20261219',
        'EXDATE;VALUE=DATE:20261205',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;VALUE=DATE-TIME:20261205T070000Z',
        'END:VALARM',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:plants',
        'RECURRENCE-ID;VALUE=DATE:20261212',
        'STATUS:COMPLETED',
        'COMPLETED:20261212T090000Z',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:plants',
        'RECURRENCE-ID;VALUE=DATE:20261219',
        'SUMMARY:Water the plants and the herbs',
        'END:VTODO'
      )

      test('becomes a one-off on the new date, whichever occurrences is given or none', () => {
        for (const occurrences of [undefined, 'this', 'this-and-following'] as const) {
          const result = plan(
            plants,
            { due: { date: '2026-12-21' }, ...(occurrences ? { occurrences } : {}) },
            'plants'
          )
          expect(result.outcome).toMatchObject({ kind: 'changed', oneOff: true })
          const out = result.update ?? ''
          const [task, ...rest] = parseTodos(out)
          expect(rest).toEqual([])
          expect(task).toMatchObject({
            created: '2026-11-01T08:00:00Z',
            due: '2026-12-21',
            start: '2026-12-21',
            title: 'Water the plants and the herbs',
            uid: 'plants',
          })
          expect(task?.recurrence).toBeUndefined()
          expect(out).not.toContain('EXDATE')
          expect(out).not.toContain('RECURRENCE-ID')
          // The alert went to the occurrence on the 19th, and stays there.
          expect(result.outcome).toMatchObject({ alerts: [new Date('2026-12-19T07:00:00Z')] })
          expect(open(out)).toEqual([['plants', '2026-12-21']])
        }
      })

      test('an occurrence ticked off becomes a completed record of its own', () => {
        const result = plan(plants, { due: { date: '2026-12-21' } }, 'plants')
        expect(result.records?.map((r) => r.id)).toEqual(['plants#2026-12-12'])
        const record = result.records?.[0]?.ical ?? ''
        expect(parseTodos(record)[0]).toMatchObject({
          completed: '2026-12-12T09:00:00Z',
          due: '2026-12-12',
          status: 'COMPLETED',
          uid: 'plants#2026-12-12',
        })
        expect(taskEntries(parseTodos(record), 'completed', ZONE).map((e) => e.id)).toEqual(['plants#2026-12-12'])
      })

      test('works for a rule that cannot be rewritten; removing the due date stays refused', () => {
        const ical = todo(
          'UID:report',
          'SUMMARY:Report',
          'DUE;VALUE=DATE:20261231',
          'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=1'
        )
        expect(plan(ical, { due: { date: '2027-01-04' } }, 'report').outcome).toMatchObject({ oneOff: true })
        expect(plan(ical, { due: null }, 'report').outcome).toMatchObject({ reason: 'remove' })
      })
    })

    test('title, notes and priority reach the overrides that carry their own, and alerts leave them', () => {
      const ical = calendar(
        'BEGIN:VTODO',
        'UID:dentist',
        'SUMMARY:Call the dentist',
        'DTSTART;VALUE=DATE:20261210',
        'DUE;VALUE=DATE:20261210',
        'RRULE:FREQ=MONTHLY',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:dentist',
        'RECURRENCE-ID;VALUE=DATE:20270110',
        'SUMMARY:Call the dentist (January)',
        'DUE;VALUE=DATE:20270112',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;VALUE=DATE-TIME:20270112T080000Z',
        'END:VALARM',
        'END:VTODO'
      )
      const out = written(ical, { alertAt: new Date('2026-12-10T08:00:00Z'), priority: 1, title: 'Call the clinic' })
      const todos = parseTodos(out)
      expect(todos.map((t) => t.title)).toEqual(['Call the clinic', 'Call the clinic'])
      // The override had no PRIORITY of its own, so it takes the master's.
      expect(todos.map((t) => t.priority)).toEqual([1, undefined])
      expect(out.match(/BEGIN:VALARM/gu)?.length).toBe(1)
      expect(out).toContain('DUE;VALUE=DATE:20270112')
    })
  })
})
