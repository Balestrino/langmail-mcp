// What the booking tools and list_calendar_events' booking marker share: the
// reads and writes behind them, and whether the server offers booking
// to an account at all, which decides whether those tools are offered
// (mcp/handler.ts).

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type BookingPageRecord,
  type BookingRecord,
  type BookingSetResult,
  type BookingStatusChange,
  type BookingsFilter,
  type BookingsResult,
  bearerAuthorization,
  bookingAvailable,
  bookingPagesGet,
  bookingsGet,
  bookingsQuery,
  bookingsSetStatus,
  type JmapLive,
} from '../jmap/index.ts'
import { logger } from '../logger/index.ts'

export interface BookingDeps {
  bookings: (token: string, filter?: BookingsFilter) => Promise<BookingsResult>
  get: (token: string, ids: string[]) => Promise<{ bookings: BookingRecord[]; notFound: string[] }>
  pages: (token: string) => Promise<BookingPageRecord[]>
  // Stalwart emails the booker on each change.
  setStatus: (token: string, changes: BookingStatusChange[]) => Promise<BookingSetResult>
  // The account's time zone, or null for UTC.
  timeZone: (token: string) => Promise<string | null>
}

export const makeLiveDeps = (live: JmapLive, resolveTimeZone: AccountTimeZoneResolver): BookingDeps => {
  const call = async (token: string) => {
    const authorization = bearerAuthorization(token)
    return { authorization, session: await live.getSession(authorization) }
  }
  return {
    bookings: async (token, filter) => bookingsQuery(await call(token), filter),
    get: async (token, ids) => bookingsGet(await call(token), ids),
    pages: async (token) => bookingPagesGet(await call(token)),
    setStatus: async (token, changes) => bookingsSetStatus(await call(token), changes),
    timeZone: resolveTimeZone,
  }
}

// Booking statuses in the words the tools print.
export const STATUS_WORDS: Record<string, string> = {
  awaitingApproval: 'waiting for the user’s approval',
  awaitingVerification: 'waiting for the booker to confirm their email',
  cancelled: 'cancelled',
  confirmed: 'confirmed',
  declined: 'declined',
  expired: 'expired',
  rescheduleRequested: 'reschedule requested',
}

export const statusWords = (status: string): string => STATUS_WORDS[status] ?? status

export type BookingAvailability = (token: string) => Promise<boolean>

const DEFAULT_TTL_SECONDS = 300
const FAILURE_TTL_SECONDS = 60

// Per-token answer to "does this account have booking?", kept for a few
// minutes so each MCP request does not ask Stalwart again. When Stalwart does
// not answer, the last answer for the token stands, so a hiccup does not take
// the tools away mid-session; with none yet, the tools are left out. Either is
// kept for a minute, so an outage does not make every request wait on a check.
export const makeBookingAvailability = (
  live: JmapLive,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): BookingAvailability => {
  const cache = new Map<string, { available: boolean; exp: number }>()
  return async (token) => {
    const nowSec = Math.floor(Date.now() / 1000)
    const hit = cache.get(token)
    if (hit && hit.exp > nowSec) {
      return hit.available
    }
    for (const [key, entry] of cache) {
      // An expired answer stays a little longer as the fallback for a failed check.
      if (entry.exp + ttlSeconds <= nowSec) {
        cache.delete(key)
      }
    }
    try {
      const authorization = bearerAuthorization(token)
      const available = await bookingAvailable({ authorization, session: await live.getSession(authorization) })
      cache.set(token, { available, exp: nowSec + ttlSeconds })
      return available
    } catch (err) {
      logger.warn({ err }, 'booking availability check failed; keeping the last answer')
      const available = hit?.available ?? false
      cache.set(token, { available, exp: nowSec + Math.min(ttlSeconds, FAILURE_TTL_SECONDS) })
      return available
    }
  }
}

// "Wed, 16 Dec 2026, 07:00 Europe/Berlin (2026-12-16T06:00:00Z)": the wall
// clock in the account's zone, with the exact instant beside it.
export const formatBookingTime = (iso: string, timeZone: string | null): string => {
  const instant = new Date(iso)
  if (Number.isNaN(instant.getTime())) {
    return iso
  }
  const zone = timeZone ?? 'UTC'
  const local = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    month: 'short',
    timeZone: zone,
    weekday: 'short',
    year: 'numeric',
  }).format(instant)
  return `${local} ${zone} (${instant.toISOString().replace('.000Z', 'Z')})`
}

export const minutes = (ms: number): number => Math.round(ms / 60_000)
