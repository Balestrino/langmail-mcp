// What approve_bookings and decline_or_cancel_bookings share: the input (the
// ids list_bookings prints and an optional note to the booker), reading each
// booking's current state, one x:Booking/set for the ones that change, and
// the per-booking report. Stalwart emails the booker on every change it makes,
// so a booking is read first and set only when its status really moves: a set
// to the status it already has would be accepted without a word.

import { z } from 'zod'

import { type BookingRecord, type BookingStatusChange } from '../jmap/index.ts'
import { type BookingDeps, formatBookingTime } from './booking-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MAX_BOOKINGS = 50
const MAX_MESSAGE = 1000

// One input for both tools; only what the message is for differs.
export const bookingActionInput = (messageDescription: string) =>
  z.object({
    bookings: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(MAX_BOOKINGS)
      .transform((ids) => [...new Set(ids)])
      .describe(
        `The ids of the bookings (1–${MAX_BOOKINGS}), as list_bookings prints them, or as list_calendar_events ` +
          'prints them on a booked meeting.'
      ),
    message: z.string().trim().min(1).max(MAX_MESSAGE).optional().describe(messageDescription),
  })

export type BookingActionArgs = z.infer<ReturnType<typeof bookingActionInput>>

export interface BookingActionContext {
  args: BookingActionArgs
  // Defaults to the clock; tests pin it.
  now?: Date
  token: string
}

// What a tool does with one booking, decided from its current state.
export type BookingDecision =
  | { kind: 'change'; status: BookingStatusChange['status']; done: string }
  // Already where the call would put it: nothing is sent, and it counts as done.
  | { kind: 'unchanged'; why: string }
  | { kind: 'refused'; why: string }

export interface BookingAction {
  decide: (booking: BookingRecord, now: Date) => BookingDecision
  // "Approved", "Declined or cancelled": the summary's verb.
  verb: string
}

export const isOver = (booking: BookingRecord, now: Date): boolean => new Date(booking.end).getTime() <= now.getTime()

const label = (b: BookingRecord, timeZone: string | null): string => {
  const who = b.bookerEmail ? `${b.bookerName} <${b.bookerEmail}>` : b.bookerName
  return `${b.id} (${who}, ${formatBookingTime(b.start, timeZone)})`
}

export const runBookingAction = async (
  deps: BookingDeps,
  action: BookingAction,
  ctx: BookingActionContext
): Promise<ToolResult> => {
  const { args, token } = ctx
  const now = ctx.now ?? new Date()
  const [found, timeZone] = await Promise.all([deps.get(token, args.bookings), deps.timeZone(token)])
  const byId = new Map(found.bookings.map((b) => [b.id, b]))
  const decisions = new Map<string, BookingDecision>()
  const changes: BookingStatusChange[] = []
  for (const id of args.bookings) {
    const booking = byId.get(id)
    if (!booking) {
      continue
    }
    const decision = action.decide(booking, now)
    decisions.set(id, decision)
    if (decision.kind === 'change') {
      changes.push({ hostMessage: args.message ?? null, id, status: decision.status })
    }
  }
  const set = await deps.setStatus(token, changes)
  const updated = new Set(set.updated)
  const refusedByServer = new Map(set.notUpdated.map((e) => [e.id, e]))

  let changed = 0
  let settled = 0
  const lines = args.bookings.map((id) => {
    const booking = byId.get(id)
    const decision = decisions.get(id)
    if (!(booking && decision)) {
      return `- ${id}: not found. Use list_bookings (status: all) for current booking ids.`
    }
    const name = label(booking, timeZone)
    if (decision.kind === 'unchanged') {
      settled += 1
      return `- ${name}: ${decision.why}`
    }
    if (decision.kind === 'refused') {
      return `- ${name}: not changed, ${decision.why}`
    }
    if (updated.has(id)) {
      changed += 1
      settled += 1
      return `- ${name}: ${decision.done}`
    }
    const err = refusedByServer.get(id)
    const reason = err?.type === 'invalidProperties' ? 'its status changed meanwhile' : (err?.type ?? 'no answer')
    return `- ${name}: not changed, the server refused it (${reason}). Check it with list_bookings (status: all).`
  })
  // A line per booking, not only per refused one as the mail batch tools
  // print: the user asked about people, and each booker is told something
  // different. As there, the call is an error only when no booking is where
  // the call puts it: a re-run on bookings already there reads as done, the
  // way archiving archived mail does.
  const text = `${action.verb} ${changed} of ${args.bookings.length} booking(s).\n${lines.join('\n')}`
  return settled === 0 ? errorResult(text) : textResult(text)
}
