// ask_booker_to_reschedule tool — asks the person who booked a meeting to
// pick a new time, optionally proposing up to 10. Stalwart marks the booking
// "reschedule requested" and emails the booker a link to choose, with the
// proposed times and the user's note; the meeting keeps its time until they
// do. Every proposed time is checked against the page's free times first: the
// request is one email, so one time that is not free refuses the whole call,
// with the free times nearby. Offered only when the server has booking
// (mcp/handler.ts), at Everything.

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
// Stalwart takes at most 10.
const MAX_SUGGESTIONS = 10

const askBookerInput = z.object({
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
    .describe('Optional note to the booker (up to 1000 characters), e.g. "Something came up on Friday, sorry".'),
  suggested_times: z
    .array(bookingTimeSchema)
    .max(MAX_SUGGESTIONS)
    .optional()
    .describe(
      `Optional start times to propose, 0 to ${MAX_SUGGESTIONS}, each free on the booking’s page ` +
        `(find_booking_times lists them). ${TIME_HELP} Left out, the booker picks any free time.`
    ),
})

type AskBookerArgs = z.infer<typeof askBookerInput>

export interface AskBookerContext {
  args: AskBookerArgs
  // Defaults to the clock; tests pin it.
  now?: Date
  token: string
}

const REFUSALS: Record<string, string> = {
  awaitingApproval:
    'it still waits for the user’s approval: move it with move_booking, or decline it with ' +
    'decline_or_cancel_bookings and a note asking them to book another time.',
}

export const askBookerToReschedule = async (deps: BookingDeps, ctx: AskBookerContext): Promise<ToolResult> => {
  const { args, token } = ctx
  const now = ctx.now ?? new Date()
  const loaded = await loadBooking(deps, token, args.booking)
  if (!loaded.ok) {
    return errorResult(`${loaded.text} Nothing was sent.`)
  }
  const { booking, page, timeZone } = loaded.value
  const name = describeBooking(booking, page, timeZone)
  if (booking.status !== 'confirmed' && booking.status !== 'rescheduleRequested') {
    const why = REFUSALS[booking.status] ?? `it is ${statusWords(booking.status)}.`
    return errorResult(`Booking ${name} cannot be rescheduled: ${why} Nothing was sent.`)
  }
  if (isOver(booking, now)) {
    return errorResult(`Booking ${name} is over, so it cannot be rescheduled. Nothing was sent.`)
  }

  const wanted = [
    ...new Map(
      (args.suggested_times ?? []).map((t) => readBookingTime(t, timeZone)).map((d) => [d.getTime(), d])
    ).values(),
  ].sort((a, b) => a.getTime() - b.getTime())
  if (wanted.length > 0) {
    const slots = await freeStarts(deps, token, {
      excludeBookingId: booking.id,
      lengthMs: bookingLengthMs(booking),
      page,
      ...nearbyWindow(wanted, now),
    })
    if (!slots.ok) {
      return errorResult(`${slots.text} Nothing was sent.`)
    }
    const taken = wanted.filter((t) => !isFree(slots.starts, t))
    if (taken.length > 0) {
      const nearby = [...new Set(taken.flatMap((t) => nearest(slots.starts, t)))].sort(
        (a, b) => new Date(a).getTime() - new Date(b).getTime()
      )
      return errorResult(
        `Not free on ${page.name}: ${taken.map((t) => formatBookingTime(iso(t), timeZone)).join('; ')}. ` +
          'The request is one email, so nothing was sent. Propose only free times.\n' +
          nearbyLines(nearby, timeZone)
      )
    }
  }

  const outcome = await deps.update(token, booking.id, {
    hostMessage: args.message ?? null,
    status: 'rescheduleRequested',
    suggestedTimes: wanted.map(iso),
  })
  if (!outcome.ok) {
    const reason = outcome.error.description ?? outcome.error.type
    return errorResult(
      `The server refused the reschedule request for booking ${name} (${reason}). Nothing was sent. Check it ` +
        'with list_bookings.'
    )
  }
  const who = booking.bookerName || 'The booker'
  const proposed =
    wanted.length > 0
      ? ` with ${wanted.length} proposed time(s): ${wanted.map((t) => formatBookingTime(iso(t), timeZone)).join('; ')}`
      : ', to pick any free time on the page'
  return textResult(
    `Asked ${bookerLabel(booking)} to pick a new time for booking ${booking.id} (${page.name}, ` +
      `${formatBookingTime(booking.start, timeZone)})${proposed}. ${who} gets an email with a link to choose` +
      `${args.message ? ' and the note' : ''}; the meeting keeps its time until then.`
  )
}

// --- MCP registration ----------------------------------------------------

export const registerAskBookerToReschedule = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'ask_booker_to_reschedule',
    {
      annotations: OUTWARD_DESTRUCTIVE,
      description:
        'Ask the person who booked a meeting through the user’s booking page to pick another time: "ask Ben ' +
        'to pick another time", "suggest a few times next week". Takes the booking id (list_bookings, or ' +
        'list_calendar_events on a booked meeting), optionally up to 10 proposed start times (find_booking_times ' +
        'lists the free ones) and a message. Every proposed time is checked first; if one is not free, nothing ' +
        'is sent and the result lists free times nearby. Otherwise the booker gets an email with a link to ' +
        'choose, and the meeting keeps its time until they do. Confirm the booking and the proposed times with ' +
        'the user first, unless they named exactly that. To move the booking to a time yourself, use ' +
        'move_booking; to cancel it, decline_or_cancel_bookings.',
      inputSchema: askBookerInput,
      title: 'Ask booker to reschedule',
    },
    (args) => askBookerToReschedule(deps, { args: askBookerInput.parse(args), token: getToken() })
  )
}
