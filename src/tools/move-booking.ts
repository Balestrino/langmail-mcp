// move_booking tool — moves a booking to a new start, keeping its length,
// when that time is free on the booking's page (its hours, notice, buffers,
// limits and other bookings, with the booking itself counted as free). Stalwart
// moves the meeting on the calendar and emails the booker the new time. When
// the time is not free, nothing changes and the result lists the free times
// nearby, so the agent can offer them without another lookup. Offered only
// when the server has booking (mcp/handler.ts), at Everything.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { OUTWARD_DESTRUCTIVE } from './annotations.ts'
import { isOver } from './booking-actions.ts'
import { type BookingDeps, formatBookingTime, statusWords } from './booking-common.ts'
import {
  bookerLabel,
  bookingLengthMs,
  bookingTimeSchema,
  describeBooking,
  freeStarts,
  isFree,
  iso,
  loadBooking,
  nearbyLines,
  nearbyWindow,
  nearest,
  readBookingTime,
  TIME_HELP,
} from './booking-times.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MAX_MESSAGE = 1000

const moveBookingInput = z.object({
  booking: z
    .string()
    .trim()
    .min(1)
    .describe(
      'The booking’s id, as list_bookings prints it, or as list_calendar_events prints it on a booked meeting.'
    ),
  message: z
    .string()
    .trim()
    .min(1)
    .max(MAX_MESSAGE)
    .optional()
    .describe(
      'Optional note to the booker (up to 1000 characters), sent with the new time, e.g. "Sorry, something came up".'
    ),
  start: bookingTimeSchema.describe(`The new start. ${TIME_HELP} The booking keeps its length.`),
})

type MoveBookingArgs = z.infer<typeof moveBookingInput>

export interface MoveBookingContext {
  args: MoveBookingArgs
  // Defaults to the clock; tests pin it.
  now?: Date
  token: string
}

const MOVABLE = new Set(['confirmed', 'awaitingApproval', 'rescheduleRequested'])

export const moveBooking = async (deps: BookingDeps, ctx: MoveBookingContext): Promise<ToolResult> => {
  const { args, token } = ctx
  const now = ctx.now ?? new Date()
  const loaded = await loadBooking(deps, token, args.booking)
  if (!loaded.ok) {
    return errorResult(`${loaded.text} Nothing was changed.`)
  }
  const { booking, page, timeZone } = loaded.value
  const name = describeBooking(booking, page, timeZone)
  if (!MOVABLE.has(booking.status)) {
    return errorResult(`Booking ${name} is ${statusWords(booking.status)}, so it cannot be moved. Nothing was changed.`)
  }
  if (isOver(booking, now)) {
    return errorResult(`Booking ${name} is over, so it cannot be moved. Nothing was changed.`)
  }
  const start = readBookingTime(args.start, timeZone)
  if (start.getTime() === new Date(booking.start).getTime()) {
    return textResult(`Booking ${name} already starts then. Nothing was changed or sent.`)
  }
  const lengthMs = bookingLengthMs(booking)
  const window = nearbyWindow([start], now)
  const slots = await freeStarts(deps, token, { excludeBookingId: booking.id, lengthMs, page, ...window })
  if (!slots.ok) {
    return errorResult(`${slots.text} Nothing was changed.`)
  }
  if (!isFree(slots.starts, start)) {
    const why = start.getTime() <= now.getTime() ? 'is in the past' : `is not free on ${page.name}`
    return errorResult(
      `${formatBookingTime(iso(start), timeZone)} ${why}. Nothing was changed or sent.\n` +
        nearbyLines(nearest(slots.starts, start), timeZone)
    )
  }
  const end = new Date(start.getTime() + lengthMs)
  const outcome = await deps.update(token, booking.id, {
    end: iso(end),
    // null clears an earlier note, which Stalwart would otherwise send again.
    hostMessage: args.message ?? null,
    start: iso(start),
  })
  if (!outcome.ok) {
    const reason = outcome.error.description ?? outcome.error.type
    return errorResult(
      `The server refused to move booking ${name} (${reason}). Nothing was changed. Check it with list_bookings.`
    )
  }
  const waits = booking.status === 'awaitingApproval' ? ' It still waits for the user’s approval.' : ''
  return textResult(
    `Moved booking ${booking.id} (${bookerLabel(booking)}, ${page.name}) from ` +
      `${formatBookingTime(booking.start, timeZone)} to ${formatBookingTime(iso(start), timeZone)}. ` +
      `The meeting moved on the calendar and ${booking.bookerName || 'the booker'} gets an email with the new ` +
      `time${args.message ? ' and the note' : ''}.${waits}`
  )
}

// --- MCP registration ----------------------------------------------------

export const registerMoveBooking = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'move_booking',
    {
      annotations: OUTWARD_DESTRUCTIVE,
      description:
        'Move a booking someone made through the user’s booking page to a new time: "move Anna’s intro to ' +
        'Friday at 10". Takes the booking id (list_bookings, or list_calendar_events on a booked meeting) and ' +
        'the new start; the booking keeps its length. The time is checked against the page’s free times, the ' +
        'booking’s own time counting as free: when free, the meeting moves on the calendar and the booker gets ' +
        'an email with the new time and the optional message. When not free, nothing changes and the result ' +
        'lists free times nearby to offer instead. Confirm the booking and the new time with the user first, ' +
        'unless they named exactly that. To let the booker pick a new time, use ask_booker_to_reschedule; to ' +
        'see free times first, find_booking_times. Never move a booked meeting with update_calendar_event.',
      inputSchema: moveBookingInput,
      title: 'Move booking',
    },
    (args) => moveBooking(deps, { args: moveBookingInput.parse(args), token: getToken() })
  )
}
