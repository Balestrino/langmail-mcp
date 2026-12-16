import { describe, expect, test } from 'bun:test'

import { rewriteRule } from './rule-rewrite.ts'

const at = (wall: string): number => Date.parse(`${wall}Z`)
const moved = (rule: string, from: string, to: string) => rewriteRule(rule, at(from), at(to))

describe('rewriteRule', () => {
  test('weekly days shift by as many weekdays as the occurrence moved', () => {
    expect(moved('FREQ=WEEKLY;BYDAY=TH', '2026-12-17T09:00:00', '2026-12-21T09:00:00')).toEqual({
      rule: 'FREQ=WEEKLY;BYDAY=MO',
    })
    expect(moved('FREQ=WEEKLY;BYDAY=TU,TH;COUNT=8', '2026-12-17T09:00:00', '2026-12-18T09:00:00')).toEqual({
      rule: 'FREQ=WEEKLY;BYDAY=WE,FR;COUNT=8',
    })
  })

  test('a day of the month, an nth weekday and a month take the new date’s', () => {
    expect(moved('FREQ=MONTHLY;BYMONTHDAY=1', '2027-01-01T00:00:00', '2027-01-03T00:00:00')).toEqual({
      rule: 'FREQ=MONTHLY;BYMONTHDAY=3',
    })
    expect(moved('FREQ=MONTHLY;BYDAY=-1TH', '2027-01-28T00:00:00', '2027-01-25T00:00:00')).toEqual({
      rule: 'FREQ=MONTHLY;BYDAY=-1MO',
    })
    expect(moved('FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=10', '2027-03-10T00:00:00', '2027-04-02T00:00:00')).toEqual({
      rule: 'FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=2',
    })
  })

  test('a time of day takes the new time; UNTIL stays', () => {
    expect(
      moved('FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20270101T000000Z', '2026-12-17T09:00:00', '2026-12-17T14:30:00')
    ).toEqual({ rule: 'FREQ=DAILY;BYHOUR=14;BYMINUTE=30;UNTIL=20270101T000000Z' })
  })

  test('a filter stays when it lets the new date through, and is refused when not', () => {
    const weekdays = 'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR'
    expect(moved(weekdays, '2026-12-17T09:00:00', '2026-12-21T09:00:00')).toEqual({ rule: weekdays })
    expect(moved(weekdays, '2026-12-17T09:00:00', '2026-12-19T09:00:00')).toEqual({ refused: { kind: 'other' } })
  })

  test('BYSETPOS, BYYEARDAY and BYWEEKNO are refused, naming the part', () => {
    for (const [rule, part] of [
      ['FREQ=MONTHLY;BYDAY=TH;BYSETPOS=1', 'BYSETPOS'],
      ['FREQ=YEARLY;BYYEARDAY=1', 'BYYEARDAY'],
      ['FREQ=YEARLY;BYWEEKNO=1', 'BYWEEKNO'],
    ] as const) {
      expect(moved(rule, '2027-01-07T00:00:00', '2027-01-04T00:00:00')).toEqual({ refused: { part } })
    }
  })

  describe('every other week on several days', () => {
    const biweekly = 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH'

    test('moves when every day stays in its week, so the gaps stay', () => {
      // Thursday 17 December to Friday: Tuesday and Thursday become Wednesday and Friday.
      expect(moved(biweekly, '2026-12-17T00:00:00', '2026-12-18T00:00:00')).toEqual({
        rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=WE,FR',
      })
      // Tuesday 15 December back to Monday.
      expect(moved(biweekly, '2026-12-15T00:00:00', '2026-12-14T00:00:00')).toEqual({
        rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE',
      })
      // Thursday and Sunday moved four days on keep their pairs: Monday and Thursday.
      expect(moved('FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,SU', '2026-12-10T00:00:00', '2026-12-14T00:00:00')).toEqual({
        rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH',
      })
    })

    test('is refused when a day would cross the week start, naming it', () => {
      expect(moved(biweekly, '2026-12-17T00:00:00', '2026-12-21T00:00:00')).toEqual({
        refused: { days: ['TH'], interval: 2, kind: 'week-start' },
      })
      // Moved back two days, Tuesday would fall into the week before.
      expect(moved(biweekly, '2026-12-17T00:00:00', '2026-12-15T00:00:00')).toEqual({
        refused: { days: ['TU'], interval: 2, kind: 'week-start' },
      })
    })

    test('a move by whole weeks or within the day needs no check, BYMONTH too', () => {
      const months = `${biweekly};BYMONTH=1,2,12`
      expect(moved(months, '2026-12-17T00:00:00', '2026-12-31T00:00:00')).toEqual({ rule: months })
      expect(moved(months, '2026-12-17T09:00:00', '2026-12-17T14:00:00')).toEqual({ rule: months })
      expect(moved(months, '2026-12-17T00:00:00', '2026-12-18T00:00:00')).toEqual({ refused: { kind: 'other' } })
    })

    test('reads the week start from WKST', () => {
      // With weeks from Sunday, Saturday is still in Thursday's week.
      expect(moved(`${biweekly};WKST=SU`, '2026-12-17T00:00:00', '2026-12-19T00:00:00')).toEqual({
        rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,SA;WKST=SU',
      })
      expect(moved(`${biweekly};WKST=SU`, '2026-12-17T00:00:00', '2026-12-20T00:00:00')).toMatchObject({
        refused: { kind: 'week-start' },
      })
    })
  })
})
