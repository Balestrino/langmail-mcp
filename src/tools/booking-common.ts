// What the booking tools and list_calendar_events' booking marker share: the
// reads and writes behind them, the page resolver, the way a page's settings
// and schedules are printed, and whether the server offers booking to an
// account at all, which decides whether those tools are offered
// (mcp/handler.ts).

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type BookingPageRecord,
  type BookingPagesCreate,
  type BookingPagesCreateResult,
  type BookingProfileRecord,
  type BookingRecord,
  type BookingSchedule,
  type BookingSetOutcome,
  type BookingSetResult,
  type BookingStatusChange,
  type BookingsFilter,
  type BookingsResult,
  bearerAuthorization,
  bookingAvailable,
  bookingPagesCreate,
  bookingPagesDestroy,
  bookingPagesGet,
  bookingProfileEnable,
  bookingProfileGet,
  bookingsGet,
  bookingsQuery,
  bookingsSetStatus,
  type JmapLive,
  type WeeklyHours,
} from '../jmap/index.ts'
import { logger } from '../logger/index.ts'

export interface BookingDeps {
  bookings: (token: string, filter?: BookingsFilter) => Promise<BookingsResult>
  createPages: (token: string, request: BookingPagesCreate) => Promise<BookingPagesCreateResult>
  destroyPages: (token: string, ids: string[]) => Promise<Map<string, BookingSetOutcome>>
  enableProfile: (token: string) => Promise<void>
  get: (token: string, ids: string[]) => Promise<{ bookings: BookingRecord[]; notFound: string[] }>
  pages: (token: string) => Promise<BookingPageRecord[]>
  profile: (token: string) => Promise<BookingProfileRecord>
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
    createPages: async (token, request) => bookingPagesCreate(await call(token), request),
    destroyPages: async (token, ids) => bookingPagesDestroy(await call(token), ids),
    enableProfile: async (token) => bookingProfileEnable(await call(token)),
    profile: async (token) => bookingProfileGet(await call(token)),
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

// Stalwart keeps at most this many schedules on a booking profile.
export const MAX_SCHEDULES = 10

// "4 h", "1 day", "90 min": a setting in the unit the user would say.
export const formatMinutes = (total: number): string => {
  if (total > 0 && total % 1440 === 0) {
    return `${total / 1440} day${total === 1440 ? '' : 's'}`
  }
  if (total > 0 && total % 60 === 0) {
    return `${total / 60} h`
  }
  return `${total} min`
}

const DAY_WORDS: Record<string, string> = {
  friday: 'Fri',
  monday: 'Mon',
  saturday: 'Sat',
  sunday: 'Sun',
  thursday: 'Thu',
  tuesday: 'Tue',
  wednesday: 'Wed',
}
const DAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

// "Mon–Fri", "Mon, Wed, Fri": runs of three or more days collapse.
const formatDays = (days: string[]): string => {
  const sorted = DAY_ORDER.filter((d) => days.includes(d))
  const runs: string[][] = []
  for (const day of sorted) {
    const run = runs.at(-1)
    const last = run?.at(-1)
    if (run && last && DAY_ORDER.indexOf(day) === DAY_ORDER.indexOf(last) + 1) {
      run.push(day)
    } else {
      runs.push([day])
    }
  }
  return runs
    .flatMap((run) =>
      run.length >= 3
        ? [`${DAY_WORDS[run[0] as string]}–${DAY_WORDS[run.at(-1) as string]}`]
        : run.map((d) => DAY_WORDS[d] ?? d)
    )
    .join(', ')
}

export const formatWeeklyHours = (hours: WeeklyHours[]): string =>
  hours.length === 0 ? 'no weekly hours' : hours.map((w) => `${formatDays(w.days)} ${w.start}–${w.end}`).join('; ')

export const formatSchedule = (schedule: BookingSchedule): string =>
  `${formatWeeklyHours(schedule.weeklyHours)} (${schedule.timeZone ?? 'the server’s time zone'})`

// Stalwart's audience values in the words create_booking_pages takes.
export const AUDIENCE_TO_STALWART = {
  anyone_with_link: 'anyone',
  organization: 'organization',
  signed_in: 'signedIn',
} as const

const AUDIENCE_WORDS: Record<string, string> = {
  anyone: 'anyone_with_link (anyone who has the link can book)',
  organization: 'organization (only people in the user’s organization can book)',
  signedIn: 'signed_in (only people signed in to this mail server can book)',
}

const scheduleNamed = (profile: BookingProfileRecord, name: string): BookingSchedule | undefined =>
  profile.schedules.find((s) => s.name === name)

// Where the page's hours come from, and what they are.
const hoursLine = (page: BookingPageRecord, profile: BookingProfileRecord): string => {
  const name = page.schedule ?? profile.defaultSchedule
  if (name === null) {
    return 'hours: no schedule: bookable at any time of day, every day'
  }
  const schedule = scheduleNamed(profile, name)
  const source = page.schedule ? `schedule ${name}` : `the default schedule, ${name}`
  return `hours: ${source}${schedule ? `: ${formatSchedule(schedule)}` : ''}`
}

const msMinutes = (ms: number | null): number | null => (ms === null ? null : minutes(ms))

// Every setting create_booking_pages takes, as list_booking_pages and the
// writers print it, after the page's name, slug and link.
export const pageSettingsLines = (page: BookingPageRecord, profile: BookingProfileRecord): string[] => {
  const notice = msMinutes(page.noticeMs)
  const before = msMinutes(page.bufferBeforeMs)
  const after = msMinutes(page.bufferAfterMs)
  const ahead = msMinutes(page.bookAheadMs)
  const limits = [
    page.maxPerDay === null ? null : `${page.maxPerDay} a day`,
    page.maxPerWeek === null ? null : `${page.maxPerWeek} a week`,
    page.maxPerMonth === null ? null : `${page.maxPerMonth} a month`,
  ].filter(Boolean)
  return [
    ...(page.description ? [`description: ${page.description}`] : []),
    `lengths: ${page.durations.length > 0 ? page.durations.map((d) => `${minutes(d)} min`).join(', ') : '(none)'}`,
    hoursLine(page, profile),
    `notice: ${notice ? `at least ${formatMinutes(notice)}` : 'none'}`,
    `buffers: ${before ? formatMinutes(before) : 'none'} before, ${after ? formatMinutes(after) : 'none'} after`,
    `book ahead: ${ahead === null ? 'no limit' : `up to ${formatMinutes(ahead)}`}`,
    `limits: ${limits.length > 0 ? limits.join(', ') : 'none'}`,
    `approval: ${page.requireApproval ? 'each booking waits for the user’s approval' : 'bookings are confirmed at once'}`,
    `audience: ${AUDIENCE_WORDS[page.audience] ?? page.audience}`,
    page.visibility === 'unlisted'
      ? 'visibility: unlisted (only people given the link find it)'
      : 'visibility: listed (on the user’s booking profile)',
    page.enabled ? 'active: open for bookings' : 'paused: the link shows the page as not available',
  ]
}

// The last line of every write result: what the tools leave to the web
// interface.
export const LEFT_TO_WEB =
  'Seats, team pages, templates, the target calendar, reminders, private links, start and end dates, slot interval, date overrides and time off are not set here: the user changes them in the mail server’s web interface, Account › Scheduling › Booking Pages.'

const listPagesInline = (pages: BookingPageRecord[]): string =>
  pages.length === 0
    ? 'The user has no booking pages.'
    : `Booking pages: ${pages.map((p) => `${p.name} (slug: ${p.slug})`).join('; ')}.`

export type PageMatch = { ok: true; page: BookingPageRecord } | { ok: false; text: string }

// Strict: a name in any case or the exact slug; a miss or two matches lists
// every page so the next call can name one.
export const resolvePage = (pages: BookingPageRecord[], wanted: string): PageMatch => {
  const bySlug = pages.filter((p) => p.slug === wanted)
  const matches = bySlug.length > 0 ? bySlug : pages.filter((p) => p.name.toLowerCase() === wanted.toLowerCase())
  if (matches.length === 1 && matches[0]) {
    return { ok: true, page: matches[0] }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      text: `More than one booking page is named ${wanted}: pass its slug. ${listPagesInline(pages)}`,
    }
  }
  return { ok: false, text: `No booking page named ${wanted}. ${listPagesInline(pages)}` }
}
