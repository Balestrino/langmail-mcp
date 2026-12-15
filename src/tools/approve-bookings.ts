// approve_bookings tool — approves booking requests that wait for the user's
// approval (a page with approval on), by the ids list_bookings prints.
// Stalwart confirms the meeting on the calendar and emails the booker the
// confirmation and invitation, with the user's note if there is one. Offered
// only when the server has booking (mcp/handler.ts), at Everything.

import { type McpServer } from '@modelcontextprotocol/server'

import { type BookingRecord } from '../jmap/index.ts'
import { OUTWARD_WRITE } from './annotations.ts'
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

const approveBookingsInput = bookingActionInput(
  'Optional note to the bookers (up to 1000 characters), sent with the confirmation, e.g. "Looking forward to it".'
)

const REFUSALS: Record<string, string> = {
  awaitingVerification: 'the booker has not confirmed their email address yet, so there is nothing to approve.',
  cancelled: 'it is cancelled.',
  declined: 'it was declined.',
  expired: 'it expired before anyone approved it; the booker has to book again.',
  rescheduleRequested:
    'it is confirmed and the booker was asked for another time; nothing to approve until they answer.',
}

const decide = (booking: BookingRecord, now: Date): BookingDecision => {
  if (booking.status === 'confirmed') {
    return { kind: 'unchanged', why: 'already confirmed; nothing was sent.' }
  }
  const refusal = REFUSALS[booking.status]
  if (refusal) {
    return { kind: 'refused', why: refusal }
  }
  if (booking.status !== 'awaitingApproval') {
    return { kind: 'refused', why: `its status is ${booking.status}.` }
  }
  if (isOver(booking, now)) {
    return { kind: 'refused', why: 'its time has passed.' }
  }
  return {
    done: 'approved; the booker gets the confirmation and the invitation.',
    kind: 'change',
    status: 'confirmed',
  }
}

const APPROVE: BookingAction = { decide, verb: 'Approved' }

export const approveBookings = (deps: BookingDeps, ctx: BookingActionContext): Promise<ToolResult> =>
  runBookingAction(deps, APPROVE, ctx)

// --- MCP registration ----------------------------------------------------

export const registerApproveBookings = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'approve_bookings',
    {
      annotations: OUTWARD_WRITE,
      description:
        'Approve one or several booking requests waiting for the user’s approval: "approve Anna’s booking", ' +
        '"approve all of them". Takes the booking ids list_bookings prints (status waiting_for_approval lists ' +
        'the requests). Each approved booking is confirmed on the calendar and the booker gets the ' +
        'confirmation and the invitation by email, with the optional message as the user’s note. Confirm ' +
        'which bookings with the user first, unless they already named exactly these. The result reports ' +
        'each booking: approved, already confirmed (nothing is sent again, so re-running it is harmless), ' +
        'not found, or not changed with the reason. To decline a request or cancel a booking, use ' +
        'decline_or_cancel_bookings; respond_to_event answers invitations, not booking requests.',
      inputSchema: approveBookingsInput,
      title: 'Approve bookings',
    },
    (args) => approveBookings(deps, { args: approveBookingsInput.parse(args), token: getToken() })
  )
}
