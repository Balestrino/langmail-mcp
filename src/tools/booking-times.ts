// What move_booking, ask_booker_to_reschedule and find_booking_times share:
// reading a time the agent passes, checking times against the free starts a
// booking page offers (x:BookingSlot, under all the page's rules, with the
// booking being changed counted as free), and printing free times in the
// account's zone. Stalwart takes a host's move or suggestion without checking
// the page's rules, so these tools check first; a booking made between the
// check and the write can still overlap, as it could when the user moves the
// meeting in the web interface.

import {
  dateTimeWithOptionalOffsetSchema,
  resolveInputDateTime,
  toWallClockIso,
  UTC_TIME_ZONE,
} from '../caldav/timezone.ts'
import { type BookingPageRecord, type BookingRecord, JmapError } from '../jmap/index.ts'
import { type BookingDeps, formatBookingTime, minutes } from './booking-common.ts'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

// A start time as the event tools take one: an offset is honoured, a time
// without one is read in the account's zone.
export const bookingTimeSchema = dateTimeWithOptionalOffsetSchema

export const TIME_HELP =
  'ISO 8601 with seconds, e.g. 2026-06-19T10:00:00; without an offset it is read in the user’s time zone, ' +
  'with one (Z, +02:00) as that instant.'

export const readBookingTime = (value: string, timeZone: string | null): Date =>
  resolveInputDateTime(value, timeZone ?? UTC_TIME_ZONE, false)

export const iso = (instant: Date | number): string => new Date(instant).toISOString().replace('.000Z', 'Z')

export const bookingLengthMs = (b: BookingRecord): number => new Date(b.end).getTime() - new Date(b.start).getTime()

export const bookerLabel = (b: BookingRecord): string =>
  b.bookerEmail ? `${b.bookerName} <${b.bookerEmail}>` : b.bookerName

// "jtm… (Ben Example <ben@example.org>, Intro call, Thu, 18 Jun 2026, 10:00
// Europe/Berlin (…), 30 min)": the booking as the user knows it.
export const describeBooking = (b: BookingRecord, page: BookingPageRecord | undefined, timeZone: string | null) =>
  `${b.id} (${bookerLabel(b)}, ${page ? `${page.name}, ` : ''}${formatBookingTime(b.start, timeZone)}, ` +
  `${minutes(bookingLengthMs(b))} min)`

export interface LoadedBooking {
  booking: BookingRecord
  page: BookingPageRecord
  timeZone: string | null
}

// The booking with its page and the account's zone, or why the tools cannot
// work on it: not found, or made through a page that is gone, whose rules
// can no longer be checked.
export const loadBooking = async (
  deps: BookingDeps,
  token: string,
  id: string
): Promise<{ ok: true; value: LoadedBooking } | { ok: false; text: string }> => {
  const [found, pages, timeZone] = await Promise.all([deps.get(token, [id]), deps.pages(token), deps.timeZone(token)])
  const booking = found.bookings[0]
  if (!booking) {
    return { ok: false, text: `No booking with id ${id}. Use list_bookings for current booking ids.` }
  }
  const page = pages.find((p) => p.id === booking.pageId)
  if (!page) {
    return {
      ok: false,
      text:
        `Booking ${describeBooking(booking, undefined, timeZone)} was made through a booking page that no longer ` +
        'exists, so its free times cannot be checked. The user can change it in the mail server’s web ' +
        'interface, or cancel it with decline_or_cancel_bookings.',
    }
  }
  return { ok: true, value: { booking, page, timeZone } }
}

export type SlotsAnswer = { ok: true; starts: string[] } | { ok: false; text: string }

// The free starts of `page` for `lengthMs` between `from` and `to`; a length
// the page no longer offers is an answer, not a throw.
export const freeStarts = async (
  deps: BookingDeps,
  token: string,
  q: { excludeBookingId?: string; from: number; lengthMs: number; page: BookingPageRecord; to: number }
): Promise<SlotsAnswer> => {
  try {
    const starts = await deps.slots(token, {
      durationMs: q.lengthMs,
      from: iso(q.from),
      pageId: q.page.id,
      to: iso(q.to),
      ...(q.excludeBookingId ? { excludeBookingId: q.excludeBookingId } : {}),
    })
    return { ok: true, starts }
  } catch (error) {
    if (error instanceof JmapError && error.errorType === 'invalidArguments') {
      const offered = q.page.durations.map((d) => `${minutes(d)} min`).join(', ') || 'none'
      return {
        ok: false,
        text:
          `The booking page ${q.page.name} does not offer ${minutes(q.lengthMs)}-minute meetings (it offers: ` +
          `${offered}), so its free times for that length cannot be checked.`,
      }
    }
    throw error
  }
}

// The window searched for free times near the asked ones: a day before the
// earliest to two days after the latest, never before now, and at least two
// days long, so a time long past gets the free times from now on.
export const nearbyWindow = (times: Date[], now: Date): { from: number; to: number } => {
  const ms = times.map((t) => t.getTime())
  const from = Math.max(now.getTime(), Math.min(...ms) - DAY_MS)
  return { from, to: Math.max(Math.max(...ms) + 2 * DAY_MS, from + 2 * DAY_MS) }
}

export const NEARBY_COUNT = 10

// The free starts closest to `wanted`, in time order.
export const nearest = (starts: string[], wanted: Date, count = NEARBY_COUNT): string[] =>
  [...starts]
    .sort(
      (a, b) => Math.abs(new Date(a).getTime() - wanted.getTime()) - Math.abs(new Date(b).getTime() - wanted.getTime())
    )
    .slice(0, count)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())

export const isFree = (starts: string[], wanted: Date): boolean =>
  starts.some((s) => new Date(s).getTime() === wanted.getTime())

const dayFormat = (timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone, weekday: 'short', year: 'numeric' })
const clockFormat = (timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', minute: '2-digit', timeZone })

// One line per day in the account's zone: "- Fri, 19 Jun 2026 (2026-06-19):
// 09:00, 09:30". A time passed back without an offset is read in that zone,
// so the date and a clock time are all the next call needs; leaving out each
// instant keeps a week of a page open all day short enough to list whole.
export const formatStartsByDay = (starts: string[], timeZone: string | null): string[] => {
  const zone = timeZone ?? UTC_TIME_ZONE
  const days = new Map<string, string[]>()
  for (const start of starts) {
    const instant = new Date(start)
    const day = `${dayFormat(zone).format(instant)} (${toWallClockIso(instant, zone).slice(0, 10)})`
    days.set(day, [...(days.get(day) ?? []), clockFormat(zone).format(instant)])
  }
  return [...days].map(([day, clocks]) => `- ${day}: ${clocks.join(', ')}`)
}

// Free times as a short list after a refusal, or a pointer to a wider search.
export const nearbyLines = (starts: string[], timeZone: string | null): string =>
  starts.length > 0
    ? `Free times nearby (${timeZone ?? UTC_TIME_ZONE}):\n${formatStartsByDay(starts, timeZone).join('\n')}`
    : 'No free times from a day before to two days after. Use find_booking_times with a wider window.'
