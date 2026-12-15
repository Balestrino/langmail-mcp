// decline_or_cancel_bookings tool — declines booking requests that wait for
// the user's approval and cancels confirmed bookings, by the ids list_bookings
// prints. One tool for both: the same risk, and for the user the same act
// ("I can't take this one"). Which of the two a booking gets follows from its
// current state. Stalwart emails the booker, with the user's reason if there
// is one, takes the meeting off the calendar and frees the time. Offered only
// when the server has booking (mcp/handler.ts), at Everything.

import { type McpServer } from '@modelcontextprotocol/server'

import { type BookingRecord } from '../jmap/index.ts'
import { OUTWARD_DESTRUCTIVE } from './annotations.ts'
import {
  type BookingAction,
  type BookingActionContext,
  type BookingDecision,
  bookingActionInput,
  isOver,
  runBookingAction,
} from './booking-actions.ts'
import { type BookingDeps } from './booking-common.ts'
import { type ToolResult } from './result.ts'

const declineOrCancelBookingsInput = bookingActionInput(
  'Optional reason for the bookers (up to 1000 characters), sent with the decline or the cancellation, e.g. ' +
    '"I’m ill, sorry".'
)

const REFUSALS: Record<string, string> = {
  awaitingVerification: 'the booker has not confirmed their email address yet; it expires on its own if they never do.',
  cancelled: 'it is already cancelled.',
  declined: 'it is already declined.',
  expired: 'it expired; nothing is booked.',
}

const FREED = 'the meeting is off the calendar and the time can be booked again.'

const decide = (booking: BookingRecord, now: Date): BookingDecision => {
  const refusal = REFUSALS[booking.status]
  if (refusal) {
    return { kind: 'refused', why: refusal }
  }
  if (isOver(booking, now)) {
    return { kind: 'refused', why: 'its time has passed.' }
  }
  if (booking.status === 'awaitingApproval') {
    return { done: `request declined; the booker is told, and ${FREED}`, kind: 'change', status: 'declined' }
  }
  if (booking.status === 'confirmed' || booking.status === 'rescheduleRequested') {
    return { done: `cancelled; the booker is told, and ${FREED}`, kind: 'change', status: 'cancelled' }
  }
  return { kind: 'refused', why: `its status is ${booking.status}.` }
}

const DECLINE_OR_CANCEL: BookingAction = { decide, verb: 'Declined or cancelled' }

export const declineOrCancelBookings = (deps: BookingDeps, ctx: BookingActionContext): Promise<ToolResult> =>
  runBookingAction(deps, DECLINE_OR_CANCEL, ctx)

// --- MCP registration ----------------------------------------------------

export const registerDeclineOrCancelBookings = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'decline_or_cancel_bookings',
    {
      annotations: OUTWARD_DESTRUCTIVE,
      description:
        'Decline booking requests or cancel booked meetings, one or several: "decline that request", "cancel ' +
        'my call with Ben on Thursday". A request waiting for the user’s approval is declined; a confirmed ' +
        'booking, or one waiting for the booker to pick another time, is cancelled. Takes the booking ids ' +
        'list_bookings prints. The booker is emailed, with the optional message as the user’s reason; the ' +
        'meeting leaves the calendar and the time can be booked again. This cannot be undone: confirm which ' +
        'bookings and the message with the user first, unless they already asked for exactly that. The ' +
        'result reports each booking: declined, cancelled, not found, or not changed with the reason (already ' +
        'declined or cancelled, expired, or in the past). To approve a request, use approve_bookings. For a ' +
        'booked meeting use this, not delete_calendar_event; respond_to_event answers invitations, not ' +
        'booking requests.',
      inputSchema: declineOrCancelBookingsInput,
      title: 'Decline or cancel bookings',
    },
    (args) => declineOrCancelBookings(deps, { args: declineOrCancelBookingsInput.parse(args), token: getToken() })
  )
}
