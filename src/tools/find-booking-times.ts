// find_booking_times tool — the free start times a booking page offers, under
// all its rules (hours, notice, buffers, limits, other bookings), for a
// booking being moved (its page and length, its own time counted as free) or
// for a page and a length. What an agent reads before it proposes times to a
// booker (ask_booker_to_reschedule) or picks one to move to (move_booking).
// Offered only when the server has booking (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { toWallClockIso } from '../caldav/timezone.ts'
import { type BookingPageRecord } from '../jmap/index.ts'
import { READ_ONLY } from './annotations.ts'
import { type BookingDeps, minutes, resolvePage } from './booking-common.ts'
import {
  bookingLengthMs,
  bookingTimeSchema,
  describeBooking,
  formatStartsByDay,
  freeStarts,
  iso,
  loadBooking,
  readBookingTime,
} from './booking-times.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const DEFAULT_DAYS = 7
const MAX_DAYS = 31
// A page open all day offers 48 half-hour starts a day: two weeks of it fit.
const MAX_LISTED = 700

const findBookingTimesShape = {
  booking: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'A booking’s id (list_bookings): its page and length, with its own time counted as free, as for moving ' +
        'it. Pass this or page, not both.'
    ),
  duration: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('With page: the meeting length in minutes, one the page offers. Needed when the page offers several.'),
  end: bookingTimeSchema
    .optional()
    .describe('End of the window, exclusive; same form as start. Defaults to 7 days after start; at most 31 days.'),
  page: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('A booking page: its name (any case) or its slug, as list_booking_pages prints them.'),
  start: bookingTimeSchema
    .optional()
    .describe(
      'Start of the window, ISO 8601 with seconds, e.g. 2026-06-22T00:00:00; without an offset it is read in ' +
        'the user’s time zone. Defaults to now. For "next week", pass that week’s Monday and the Monday after.'
    ),
}

const findBookingTimesInput = z.object(findBookingTimesShape)
type FindBookingTimesArgs = z.infer<typeof findBookingTimesInput>

export interface FindBookingTimesContext {
  args: FindBookingTimesArgs
  // Defaults to the clock; tests pin it.
  now?: Date
  token: string
}

interface Target {
  excludeBookingId?: string
  label: string
  lengthMs: number
  page: BookingPageRecord
  timeZone: string | null
}

const resolveTarget = async (
  deps: BookingDeps,
  { args, token }: FindBookingTimesContext
): Promise<{ ok: true; value: Target } | { ok: false; text: string }> => {
  if (args.booking) {
    const loaded = await loadBooking(deps, token, args.booking)
    if (!loaded.ok) {
      return loaded
    }
    const { booking, page, timeZone } = loaded.value
    return {
      ok: true,
      value: {
        excludeBookingId: booking.id,
        label: `for moving booking ${describeBooking(booking, page, timeZone)}`,
        lengthMs: bookingLengthMs(booking),
        page,
        timeZone,
      },
    }
  }
  const [pages, timeZone] = await Promise.all([deps.pages(token), deps.timeZone(token)])
  const match = resolvePage(pages, args.page as string)
  if (!match.ok) {
    return match
  }
  const { page } = match
  const offered = page.durations.map(minutes)
  const length = args.duration ?? (offered.length === 1 ? offered[0] : undefined)
  if (length === undefined || !offered.includes(length)) {
    return {
      ok: false,
      text:
        `${args.duration === undefined ? 'Pass duration: ' : `${page.name} does not offer ${args.duration}-minute meetings. `}` +
        `${page.name} offers ${offered.map((m) => `${m} min`).join(', ') || 'no lengths'}.`,
    }
  }
  return { ok: true, value: { label: `on ${page.name}`, lengthMs: length * 60_000, page, timeZone } }
}

export const findBookingTimes = async (deps: BookingDeps, ctx: FindBookingTimesContext): Promise<ToolResult> => {
  const { args, token } = ctx
  if ((args.booking === undefined) === (args.page === undefined)) {
    return errorResult(
      'Pass either booking (to move it) or page (with duration), not both and not neither. list_bookings gives ' +
        'booking ids; list_booking_pages gives pages.'
    )
  }
  if (args.booking && args.duration !== undefined) {
    return errorResult('duration goes with page; a booking keeps its own length. Leave duration out.')
  }
  const target = await resolveTarget(deps, ctx)
  if (!target.ok) {
    return errorResult(target.text)
  }
  const { label, lengthMs, page, timeZone } = target.value
  const now = (ctx.now ?? new Date()).getTime()
  const from = args.start ? readBookingTime(args.start, timeZone).getTime() : now
  const to = args.end ? readBookingTime(args.end, timeZone).getTime() : from + DEFAULT_DAYS * DAY_MS
  if (to <= from) {
    return errorResult('end must be after start. Pass a later end, or leave it out for 7 days after start.')
  }
  // An hour more, for a month that ends after the clocks go back.
  if (to - from > MAX_DAYS * DAY_MS + HOUR_MS) {
    return errorResult(`The window is at most ${MAX_DAYS} days; pass a shorter one.`)
  }
  if (to <= now) {
    return errorResult('The window is in the past; nothing can be booked then.')
  }
  const slots = await freeStarts(deps, token, {
    lengthMs,
    page,
    ...(target.value.excludeBookingId ? { excludeBookingId: target.value.excludeBookingId } : {}),
    from: Math.max(from, now),
    to,
  })
  if (!slots.ok) {
    return errorResult(slots.text)
  }
  const zone = timeZone ?? 'UTC'
  const head = `Free ${minutes(lengthMs)}-minute start times ${label}, from ${iso(Math.max(from, now))} to ${iso(to)}`
  if (slots.starts.length === 0) {
    return textResult(`${head}: none. Try a later or longer window.`)
  }
  const listed = slots.starts.slice(0, MAX_LISTED)
  // The next start to ask from, a minute after the last listed one, in the
  // form the list is printed in: wall clock in the account's zone.
  const next = toWallClockIso(new Date(new Date(listed.at(-1) as string).getTime() + 60_000), zone)
  const more =
    slots.starts.length > listed.length
      ? `\nOnly the first ${listed.length} of ${slots.starts.length} are listed; later times are free too but not ` +
        `shown: pass start ${next} for them.`
      : ''
  return textResult(
    `${head} (${slots.starts.length}, times in ${zone}):\n${formatStartsByDay(listed, timeZone).join('\n')}${more}`
  )
}

// --- MCP registration ----------------------------------------------------

export const registerFindBookingTimes = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'find_booking_times',
    {
      annotations: READ_ONLY,
      description:
        'Find the free times on the user’s booking page: when a booking could move to, or which times to ' +
        'propose to a booker ("suggest a few times next week"). Pass a booking id (list_bookings) to get the ' +
        'free starts for that booking’s page and length, its own time counted as free, or a page and a ' +
        'duration. The window defaults to the next 7 days; pass start and end for another. Returns the free ' +
        'start times per day in the user’s time zone, to pass on as date and time without an offset. The times ' +
        'follow the page’s hours, notice, buffers, limits and other bookings, unlike the calendar. To move the ' +
        'booking, use move_booking; to have the booker pick, ask_booker_to_reschedule.',
      inputSchema: findBookingTimesInput,
      title: 'Find booking times',
    },
    (args) => findBookingTimes(deps, { args: findBookingTimesInput.parse(args), token: getToken() })
  )
}
