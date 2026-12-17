import { describe, expect, test } from 'bun:test'

import { type FetchEventParams, type UpdateEventParams } from '../caldav/client.ts'
import { buildInvite } from '../caldav/ical.ts'
import { type CalendarObject, type DiscoveredAccount } from '../caldav/types.ts'
import { type RespondToEventArgs, respondToEvent, respondToEventInput } from './respond-to-event.ts'

const CAL = 'https://m/dav/cal/u/default/'
const UID = 'evt-1@langmail.me'
const ME = 'me@example.com'

const account = (over: Partial<DiscoveredAccount> = {}): DiscoveredAccount => ({
  calendars: [{ displayName: 'Default', url: CAL }],
  defaultCalendarUrl: CAL,
  organizer: ME,
  ...over,
})

const args = (over: Partial<RespondToEventArgs> = {}): RespondToEventArgs => ({
  response: 'accept',
  uid: UID,
  ...over,
})

// A stored invite where our user is an attendee (NEEDS-ACTION), the organizer
// is someone else — the shape respond_to_event acts on.
const storedEvent = (over: Partial<CalendarObject> = {}): CalendarObject => ({
  data: buildInvite({
    attendees: [ME],
    end: new Date('2026-06-12T10:30:00Z'),
    organizer: 'organizer@example.com',
    sequence: 3,
    start: new Date('2026-06-12T10:00:00Z'),
    title: 'Weekly sync',
    uid: UID,
  }),
  etag: '"abc"',
  url: `${CAL}${UID}.ics`,
  ...over,
})

interface Captured {
  fetched: FetchEventParams[]
  updated: UpdateEventParams[]
}

const makeDeps = (acc: DiscoveredAccount, existing: CalendarObject | null, capturedState: Captured) => ({
  discover: () => Promise.resolve(acc),
  fetchEvent: (p: FetchEventParams) => {
    capturedState.fetched.push(p)
    return Promise.resolve(existing)
  },
  updateEvent: (p: UpdateEventParams) => {
    capturedState.updated.push(p)
    return Promise.resolve()
  },
})

const captured = (): Captured => ({ fetched: [], updated: [] })

describe('respondToEventInput schema', () => {
  test('requires a uid', () => {
    const { uid: _uid, ...rest } = args()
    expect(respondToEventInput.safeParse(rest).success).toBe(false)
  })

  test('rejects an unknown response', () => {
    expect(respondToEventInput.safeParse({ response: 'maybe', uid: UID }).success).toBe(false)
  })

  test('accepts a valid RSVP', () => {
    expect(respondToEventInput.safeParse(args()).success).toBe(true)
  })
})

describe('respondToEvent', () => {
  test('happy path: PUTs the mutated iCal back with the original etag and confirms the title', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), storedEvent(), cap), { args: args(), token: 'tok' })

    expect(cap.fetched[0]).toEqual({ calendarUrl: CAL, token: 'tok', uid: UID })
    expect(cap.updated).toHaveLength(1)
    const put = cap.updated[0]
    expect(put?.url).toBe(`${CAL}${UID}.ics`)
    expect(put?.etag).toBe('"abc"')
    const ical = (put?.ical ?? '').replace(/\r\n /gu, '')
    expect(ical).toContain('PARTSTAT=ACCEPTED')
    expect(ical).not.toContain('NEEDS-ACTION')
    // A reply must not bump the organizer's SEQUENCE.
    expect(ical).toContain('SEQUENCE:3')

    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toBe('RSVP\'d accepted to "Weekly sync".')
  })

  test('maps decline → DECLINED', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), storedEvent(), cap), {
      args: args({ response: 'decline' }),
      token: 'tok',
    })
    expect((cap.updated[0]?.ical ?? '').replace(/\r\n /gu, '')).toContain('PARTSTAT=DECLINED')
    expect(result.content[0]?.text).toContain('declined')
  })

  test('maps tentative → TENTATIVE and uses "tentatively" in the confirmation', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), storedEvent(), cap), {
      args: args({ response: 'tentative' }),
      token: 'tok',
    })
    expect((cap.updated[0]?.ical ?? '').replace(/\r\n /gu, '')).toContain('PARTSTAT=TENTATIVE')
    expect(result.content[0]?.text).toContain('tentatively')
  })

  test('errors when the event does not exist, without writing', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), null, cap), { args: args(), token: 'tok' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain(UID)
    expect(cap.updated).toHaveLength(0)
  })

  test('errors when the account has no address', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account({ organizer: null }), storedEvent(), cap), {
      args: args(),
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(cap.fetched).toHaveLength(0)
    expect(cap.updated).toHaveLength(0)
  })

  test('errors when the user is not an attendee, without writing', async () => {
    const cap = captured()
    // The stored event's only attendee is someone else.
    const otherEvent = storedEvent({
      data: buildInvite({
        attendees: ['someone-else@example.com'],
        end: new Date('2026-06-12T10:30:00Z'),
        organizer: 'organizer@example.com',
        start: new Date('2026-06-12T10:00:00Z'),
        title: 'Weekly sync',
        uid: UID,
      }),
    })
    const result = await respondToEvent(makeDeps(account(), otherEvent, cap), { args: args(), token: 'tok' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('not an attendee')
    expect(cap.updated).toHaveLength(0)
  })

  test('write-through receives the organizer and attendees after a successful RSVP', async () => {
    const cap = captured()
    const collected: unknown[] = []
    const deps = {
      ...makeDeps(account(), storedEvent(), cap),
      collectAttendees: (writeThrough: unknown) => {
        collected.push(writeThrough)
        return Promise.resolve()
      },
    }
    const result = await respondToEvent(deps, { args: args(), token: 'tok' })
    expect(result.isError).toBeUndefined()
    expect(collected).toHaveLength(1)
    const input = collected[0] as {
      attendees: { email: string }[]
      organizer?: string
      selfAddress: string
      uid: string
    }
    expect(input.organizer).toBe('organizer@example.com')
    expect(input.selfAddress).toBe(ME)
    expect(input.uid).toBe(UID)
    // The user's own attendee line is in the list; extraction excludes it
    // via the self-address set downstream.
    expect(input.attendees.map((a) => a.email)).toContain(ME)
  })

  test('no write-through call when the RSVP fails', async () => {
    const cap = captured()
    const collected: unknown[] = []
    const deps = {
      ...makeDeps(account(), storedEvent(), cap),
      collectAttendees: (writeThrough: unknown) => {
        collected.push(writeThrough)
        return Promise.resolve()
      },
      updateEvent: () => Promise.reject(new Error('412')),
    }
    await respondToEvent(deps, { args: args(), token: 'tok' }).catch(() => null)
    expect(collected).toHaveLength(0)
  })
})

describe('respondToEvent with recurrenceIds', () => {
  // Weekly Tuesday 10:00 Berlin, the user already accepted.
  const series = (extra: string[] = []): CalendarObject =>
    storedEvent({
      data: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        `UID:${UID}`,
        'DTSTAMP:20261201T090000Z',
        'DTSTART;TZID=Europe/Berlin:20261201T100000',
        'DTEND;TZID=Europe/Berlin:20261201T110000',
        'RRULE:FREQ=WEEKLY;BYDAY=TU',
        'SUMMARY:Team sync',
        'ORGANIZER:mailto:lead@example.com',
        `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
        ...extra,
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    })
  const DEC_22 = '2026-12-22T09:00:00Z'
  const DEC_29 = '2026-12-29T10:00:00+01:00'
  const RECURRENCE_ID_LINE_RE = /^RECURRENCE-ID/gmu

  test('the schema refuses the singular recurrenceId, an empty list and more than 50', () => {
    expect(respondToEventInput.safeParse({ ...args(), recurrenceId: DEC_22 }).success).toBe(false)
    expect(respondToEventInput.safeParse({ ...args(), recurrenceIds: [] }).success).toBe(false)
    expect(respondToEventInput.safeParse({ ...args(), recurrenceIds: new Array(51).fill(DEC_22) }).success).toBe(false)
    expect(respondToEventInput.safeParse({ ...args(), recurrenceIds: [DEC_22, '2026-12-22'] }).success).toBe(true)
  })

  test('answers every named occurrence in one PUT and collapses duplicates', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), series(), cap), {
      args: args({ recurrenceIds: [DEC_22, DEC_29, '2026-12-22T10:00:00+01:00'], response: 'decline' }),
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(cap.updated).toHaveLength(1)
    const ical = cap.updated[0]?.ical ?? ''
    expect(ical.match(RECURRENCE_ID_LINE_RE)).toHaveLength(2)
    expect(ical).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261229T100000')
    expect(result.content[0]?.text).toBe(
      `RSVP'd declined to 2 occurrence(s) of "Team sync": ${DEC_22}, ${DEC_29}. The organizer is notified about ` +
        'these occurrences only; the rest of the series is unchanged.'
    )
  })

  test('answers the valid ids and lists the refused ones, without isError', async () => {
    const cap = captured()
    const result = await respondToEvent(
      makeDeps(account(), series(['EXDATE;TZID=Europe/Berlin:20270105T100000']), cap),
      {
        args: args({
          recurrenceIds: [DEC_22, '2026-12-23T09:00:00Z', '2027-01-05T09:00:00Z', '2026-12-22'],
          response: 'decline',
        }),
        token: 'tok',
      }
    )
    expect(result.isError).toBeUndefined()
    expect(cap.updated).toHaveLength(1)
    const text = result.content[0]?.text ?? ''
    expect(text).toContain(`occurrence(s) of "Team sync": ${DEC_22}.`)
    expect(text).toContain('- 2026-12-23T09:00:00Z: it does not match an occurrence of this series')
    expect(text).toContain('- 2027-01-05T09:00:00Z: the organizer cancelled this occurrence.')
    expect(text).toContain('- 2026-12-22: This series is not all-day')
  })

  test('an occurrence already answered is reported and not written', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), series(), cap), {
      args: args({ recurrenceIds: [DEC_22], response: 'accept' }),
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(cap.updated).toHaveLength(0)
    expect(result.content[0]?.text).toBe(`Already accepted, nothing sent: ${DEC_22}.`)
  })

  test('is an error, with nothing written, when every id is refused', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), series(), cap), {
      args: args({ recurrenceIds: ['2026-12-23T09:00:00Z'], response: 'decline' }),
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(cap.updated).toHaveLength(0)
    expect(result.content[0]?.text).toContain('Nothing was sent.')
  })

  test('refuses recurrenceIds on an event that does not repeat', async () => {
    const cap = captured()
    const result = await respondToEvent(makeDeps(account(), storedEvent(), cap), {
      args: args({ recurrenceIds: [DEC_22] }),
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('is not a repeating series')
    expect(cap.updated).toHaveLength(0)
  })
})
