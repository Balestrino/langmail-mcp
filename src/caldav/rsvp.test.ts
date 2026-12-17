import { describe, expect, test } from 'bun:test'

import { parseEvents } from '../ical/index.ts'
import { buildInvite } from './ical.ts'
import { answerOccurrence, setSeriesPartstat } from './rsvp.ts'

// A minimal VEVENT with one ATTENDEE line, built by hand so each test controls
// the exact parameter list / folding under test. CRLF line breaks like a real
// server response.
const vevent = (attendeeLines: string[]): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:evt-1@langmail.me',
    'SUMMARY:Weekly sync',
    'SEQUENCE:3',
    ...attendeeLines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

describe('setSeriesPartstat', () => {
  test('replaces an existing PARTSTAT value', () => {
    const ical = vevent(['ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com'])
    const result = setSeriesPartstat(ical, 'me@example.com', 'ACCEPTED')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.ical).toContain('ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:me@example.com')
    expect(result.ical).not.toContain('NEEDS-ACTION')
  })

  test('inserts PARTSTAT when the ATTENDEE line has none', () => {
    const ical = vevent(['ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:me@example.com'])
    const result = setSeriesPartstat(ical, 'me@example.com', 'DECLINED')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.ical).toContain('ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:me@example.com')
  })

  test('matches the mailto scheme and address case-insensitively', () => {
    const ical = vevent(['ATTENDEE;PARTSTAT=NEEDS-ACTION:MAILTO:Me@Example.COM'])
    const result = setSeriesPartstat(ical, 'me@example.com', 'TENTATIVE')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    // The original value casing is preserved verbatim; only PARTSTAT changes.
    expect(result.ical).toContain('ATTENDEE;PARTSTAT=TENTATIVE:MAILTO:Me@Example.COM')
  })

  test('handles a folded ATTENDEE line (real ical-generator output)', () => {
    // buildInvite folds the ATTENDEE line mid-address at 75 octets.
    const ical = buildInvite({
      attendees: ['attendee-with-a-long-address@example.com'],
      end: new Date('2026-06-12T10:30:00Z'),
      organizer: 'org@example.com',
      start: new Date('2026-06-12T10:00:00Z'),
      title: 'Weekly sync',
      uid: 'evt-1@langmail.me',
    })
    expect(ical.includes('\r\n ')).toBe(true) // sanity: it really is folded

    const result = setSeriesPartstat(ical, 'attendee-with-a-long-address@example.com', 'ACCEPTED')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    // The edited line is re-emitted unfolded, so PARTSTAT and the full address
    // reassemble onto one logical line — assert them together to catch a
    // regression that splits the output.
    expect(result.ical).toContain('PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:attendee-with-a-long-address@example.com')
    expect(result.ical).not.toContain('NEEDS-ACTION')
  })

  test('changes only the matching attendee; others are untouched', () => {
    const ical = vevent([
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:other@example.com',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:third@example.com',
    ])
    const result = setSeriesPartstat(ical, 'me@example.com', 'ACCEPTED')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.ical).toContain('ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com')
    expect(result.ical).toContain('ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:other@example.com')
    expect(result.ical).toContain('ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:third@example.com')
  })

  test('leaves every other line — including SEQUENCE — byte-for-byte unchanged', () => {
    const ical = vevent(['ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com'])
    const result = setSeriesPartstat(ical, 'me@example.com', 'ACCEPTED')
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    // The only difference from the input is the PARTSTAT value on our line.
    expect(result.ical).toBe(ical.replace('NEEDS-ACTION', 'ACCEPTED'))
    expect(result.ical).toContain('\r\nSEQUENCE:3\r\n')
  })

  test('returns not-an-attendee when no ATTENDEE line matches', () => {
    const ical = vevent(['ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:someone-else@example.com'])
    const result = setSeriesPartstat(ical, 'me@example.com', 'ACCEPTED')
    expect(result).toEqual({ ok: false, reason: 'not-an-attendee' })
  })
})

const ME = 'me@example.com'
const ORG = 'ORGANIZER:mailto:lead@example.com'

// A stored series: VTIMEZONE-free (the parser maps the IANA name itself), a
// weekly Tuesday 10:00 Berlin master, and `extra` VEVENTs placed before or
// after it.
const master = (props: string[] = []): string[] => [
  'BEGIN:VEVENT',
  'UID:sync@example.com',
  'DTSTAMP:20261201T090000Z',
  'DTSTART;TZID=Europe/Berlin:20261201T100000',
  'DTEND;TZID=Europe/Berlin:20261201T110000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU',
  'SUMMARY:Team sync',
  'SEQUENCE:2',
  ORG,
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:other@example.com',
  ...props,
  'END:VEVENT',
]

const override = (wallClock: string, partstat: string, props: string[] = []): string[] => [
  'BEGIN:VEVENT',
  'UID:sync@example.com',
  `RECURRENCE-ID;TZID=Europe/Berlin:${wallClock}`,
  `DTSTART;TZID=Europe/Berlin:${wallClock.slice(0, 9)}120000`,
  `DTEND;TZID=Europe/Berlin:${wallClock.slice(0, 9)}130000`,
  'SUMMARY:Team sync (moved)',
  'SEQUENCE:3',
  ORG,
  `ATTENDEE;PARTSTAT=${partstat}:mailto:me@example.com`,
  ...props,
  'END:VEVENT',
]

const calendar = (...events: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n')

const VEVENT_BLOCK_RE = /BEGIN:VEVENT\r\n[\s\S]*?END:VEVENT\r\n/gu
const blocks = (ical: string): string[] => ical.match(VEVENT_BLOCK_RE) ?? []

describe('setSeriesPartstat on a series with overrides', () => {
  test('sets the master and unanswered overrides, keeps overrides answered on their own (before and after the master)', () => {
    const ical = calendar(
      override('20261208T100000', 'DECLINED'),
      master(),
      override('20261215T100000', 'NEEDS-ACTION'),
      override('20261222T100000', 'TENTATIVE')
    )
    const result = setSeriesPartstat(
      ical.replace('PARTSTAT=ACCEPTED:mailto:me', 'PARTSTAT=NEEDS-ACTION:mailto:me'),
      ME,
      'ACCEPTED'
    )
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const [first, series, second, third] = blocks(result.ical)
    expect(first).toContain('PARTSTAT=DECLINED:mailto:me@example.com')
    expect(series).toContain('PARTSTAT=ACCEPTED:mailto:me@example.com')
    expect(series).toContain('PARTSTAT=NEEDS-ACTION:mailto:other@example.com')
    expect(second).toContain('PARTSTAT=ACCEPTED:mailto:me@example.com')
    expect(third).toContain('PARTSTAT=TENTATIVE:mailto:me@example.com')
  })

  test('sets an override that carries the series’ answer, as Stalwart copies it into one the organizer edited', () => {
    const ical = calendar(master(), override('20261215T100000', 'ACCEPTED'), override('20261222T100000', 'TENTATIVE'))
    const result = setSeriesPartstat(ical, ME, 'DECLINED')
    expect(result.ok && blocks(result.ical)[1]).toContain('PARTSTAT=DECLINED:mailto:me@example.com')
    expect(result.ok && blocks(result.ical)[2]).toContain('PARTSTAT=TENTATIVE:mailto:me@example.com')
  })

  test('answers a cancelled VEVENT neither with nor without a master', () => {
    const lone = calendar(
      override('20261215T100000', 'NEEDS-ACTION', ['STATUS:CANCELLED']),
      override('20261222T100000', 'NEEDS-ACTION')
    )
    const result = setSeriesPartstat(lone, ME, 'ACCEPTED')
    expect(result.ok && blocks(result.ical)[0]).toContain('PARTSTAT=NEEDS-ACTION:mailto:me@example.com')
    expect(result.ok && blocks(result.ical)[1]).toContain('PARTSTAT=ACCEPTED:mailto:me@example.com')
  })

  test('leaves a cancelled override alone', () => {
    const ical = calendar(master(), override('20261215T100000', 'NEEDS-ACTION', ['STATUS:CANCELLED']))
    const result = setSeriesPartstat(ical, ME, 'DECLINED')
    expect(result.ok && blocks(result.ical)[1]).toContain('PARTSTAT=NEEDS-ACTION:mailto:me@example.com')
  })

  test('never touches an EMAIL alarm’s ATTENDEE', () => {
    const ical = calendar(
      master([
        'BEGIN:VALARM',
        'ACTION:EMAIL',
        'TRIGGER:-PT15M',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com',
        'END:VALARM',
      ])
    )
    const result = setSeriesPartstat(ical, ME, 'DECLINED')
    expect(result.ok && result.ical).toBe(
      ical.replace('ATTENDEE;PARTSTAT=ACCEPTED:mailto:me', 'ATTENDEE;PARTSTAT=DECLINED:mailto:me')
    )
  })
})

describe('answerOccurrence', () => {
  // 2026-12-22 10:00 Berlin (CET, UTC+1).
  const DEC_22 = '2026-12-22T09:00:00.000Z'

  test('adds an override built from the master, after the last VEVENT, leaving the rest byte for byte', () => {
    const ical = calendar(master(), override('20261215T100000', 'ACCEPTED'))
    const result = answerOccurrence(ical, ME, 'DECLINED', DEC_22)
    expect(result.outcome).toBe('answered')
    if (result.outcome !== 'answered') {
      return
    }
    const added = [
      'BEGIN:VEVENT',
      'RECURRENCE-ID;TZID=Europe/Berlin:20261222T100000',
      'DTSTART;TZID=Europe/Berlin:20261222T100000',
      'DTEND;TZID=Europe/Berlin:20261222T110000',
      'UID:sync@example.com',
      'DTSTAMP:20261201T090000Z',
      'SUMMARY:Team sync',
      'SEQUENCE:2',
      ORG,
      'ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:other@example.com',
      'END:VEVENT',
    ]
    expect(result.ical).toBe(calendar(master(), override('20261215T100000', 'ACCEPTED'), added))
    expect(result.ical).not.toContain('METHOD')
    // The override's slot is the occurrence the master generates.
    const parsed = parseEvents(result.ical).find((e) => e.recurrenceId !== undefined && e.title === 'Team sync')
    expect(parsed?.start).toBe('2026-12-22T10:00:00')
    expect(parsed?.end).toBe('2026-12-22T11:00:00')
  })

  test('keeps the wall clock across a DST change', () => {
    // 2027-04-06 10:00 Berlin is CEST (UTC+2).
    const result = answerOccurrence(calendar(master()), ME, 'DECLINED', '2027-04-06T08:00:00.000Z')
    expect(result.outcome === 'answered' && result.ical).toContain(
      'RECURRENCE-ID;TZID=Europe/Berlin:20270406T100000\r\nDTSTART;TZID=Europe/Berlin:20270406T100000\r\n' +
        'DTEND;TZID=Europe/Berlin:20270406T110000\r\n'
    )
  })

  test('UTC and all-day series write the override in the master’s form; DURATION is kept', () => {
    const utc = calendar(
      master()
        .map((l) => l.replace('DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTSTART:20261201T090000Z'))
        .filter((l) => !l.startsWith('DTEND'))
        .flatMap((l) => (l === 'SEQUENCE:2' ? [l, 'DURATION:PT30M'] : [l]))
    )
    const utcResult = answerOccurrence(utc, ME, 'TENTATIVE', DEC_22)
    expect(utcResult.outcome === 'answered' && utcResult.ical).toContain(
      'RECURRENCE-ID:20261222T090000Z\r\nDTSTART:20261222T090000Z\r\nUID'
    )
    expect(utcResult.outcome === 'answered' && blocks(utcResult.ical)[1]).toContain('DURATION:PT30M')

    const allDay = calendar(
      master().map((l) =>
        l
          .replace('DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTSTART;VALUE=DATE:20261201')
          .replace('DTEND;TZID=Europe/Berlin:20261201T110000', 'DTEND;VALUE=DATE:20261202')
      )
    )
    const allDayResult = answerOccurrence(allDay, ME, 'DECLINED', '2026-12-22T00:00:00.000Z')
    expect(allDayResult.outcome === 'answered' && allDayResult.ical).toContain(
      'RECURRENCE-ID;VALUE=DATE:20261222\r\nDTSTART;VALUE=DATE:20261222\r\nDTEND;VALUE=DATE:20261223\r\n'
    )
  })

  test('a DTEND in another zone than DTSTART keeps the elapsed length', () => {
    const ical = calendar(
      master().map((l) =>
        l.replace('DTEND;TZID=Europe/Berlin:20261201T110000', 'DTEND;TZID=America/New_York:20261201T050000')
      )
    )
    const result = answerOccurrence(ical, ME, 'DECLINED', DEC_22)
    expect(result.outcome === 'answered' && result.ical).toContain(
      'DTSTART;TZID=Europe/Berlin:20261222T100000\r\nDTEND;TZID=Europe/Berlin:20261222T110000\r\n'
    )
  })

  test('drops the master’s folded RRULE and EXDATE from the override', () => {
    const ical = calendar(master(['EXDATE;TZID=Europe/Berlin:20261208T100000,', ' 20261215T100000']))
    const result = answerOccurrence(ical, ME, 'DECLINED', DEC_22)
    expect(result.outcome === 'answered' && blocks(result.ical)[1]).not.toContain('EXDATE')
    expect(result.outcome === 'answered' && blocks(result.ical)[1]).not.toContain('RRULE')
  })

  test('updates an existing override in place, such as one the organizer moved', () => {
    const ical = calendar(master(), override('20261222T100000', 'NEEDS-ACTION'))
    const result = answerOccurrence(ical, ME, 'DECLINED', DEC_22)
    expect(result.outcome === 'answered' && result.ical).toBe(
      calendar(master(), override('20261222T100000', 'DECLINED'))
    )
  })

  test('an occurrence the user already gave that answer is unchanged', () => {
    expect(answerOccurrence(calendar(master()), ME, 'ACCEPTED', DEC_22)).toEqual({ outcome: 'unchanged' })
    const ical = calendar(master(), override('20261222T100000', 'DECLINED'))
    expect(answerOccurrence(ical, ME, 'DECLINED', DEC_22)).toEqual({ outcome: 'unchanged' })
  })

  test('a cancelled occurrence is refused: an EXDATE in any form, or a cancelled override', () => {
    for (const exdate of [
      ['EXDATE;TZID=Europe/Berlin:20261208T100000,20261222T100000'],
      ['EXDATE:20261201T090000Z', 'EXDATE:20261222T090000Z'],
      ['EXDATE;TZID=Europe/Berlin:20261208T100000,', ' 20261222T100000'],
    ]) {
      expect(answerOccurrence(calendar(master(exdate)), ME, 'DECLINED', DEC_22)).toEqual({ outcome: 'cancelled' })
    }
    const allDay = calendar(
      master(['EXDATE;VALUE=DATE:20261222']).map((l) =>
        l
          .replace('DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTSTART;VALUE=DATE:20261201')
          .replace('DTEND;TZID=Europe/Berlin:20261201T110000', 'DTEND;VALUE=DATE:20261202')
      )
    )
    expect(answerOccurrence(allDay, ME, 'DECLINED', '2026-12-22T00:00:00.000Z')).toEqual({ outcome: 'cancelled' })
    const cancelled = calendar(master(), override('20261222T100000', 'ACCEPTED', ['STATUS:CANCELLED']))
    expect(answerOccurrence(cancelled, ME, 'DECLINED', DEC_22)).toEqual({ outcome: 'cancelled' })
  })

  test('an occurrence the user is not on is refused', () => {
    const ical = calendar(
      master(),
      override('20261222T100000', 'ACCEPTED').map((l) => l.replace('me@', 'else@'))
    )
    expect(answerOccurrence(ical, ME, 'DECLINED', DEC_22)).toEqual({ outcome: 'not-invited' })
    expect(answerOccurrence(calendar(master()), 'nobody@example.com', 'DECLINED', DEC_22)).toEqual({
      outcome: 'not-invited',
    })
  })
})
