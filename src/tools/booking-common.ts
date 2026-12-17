// What the booking tools and list_calendar_events' booking marker share: the
// reads and writes behind them, the page resolver, the way a page's settings
// and schedules are printed, and whether the server offers booking to an
// account at all, which decides whether those tools are offered
// (mcp/handler.ts).

import { z } from 'zod'

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type BookingPageRecord,
  type BookingPagesCreate,
  type BookingPagesCreateResult,
  type BookingPagesUpdate,
  type BookingProfileRecord,
  type BookingRecord,
  type BookingSchedule,
  type BookingScheduleChange,
  type BookingSetError,
  type BookingSetOutcome,
  type BookingSetResult,
  type BookingSlotsQuery,
  type BookingStatus,
  type BookingStatusChange,
  type BookingsFilter,
  type BookingsResult,
  type BookingUpdate,
  type BookingUpdateOutcome,
  bearerAuthorization,
  bookingAvailable,
  bookingPagesCreate,
  bookingPagesDestroy,
  bookingPagesGet,
  bookingPagesUpdate,
  bookingProfileEnable,
  bookingProfileGet,
  bookingScheduleUpdate,
  bookingSlotsQuery,
  bookingsGet,
  bookingsQuery,
  bookingsSetStatus,
  bookingUpdate,
  type JmapLive,
  type VideoProviderRecord,
  videoProvidersGet,
  WEEKDAYS,
  type WeeklyHours,
} from '../jmap/index.ts'
import { logger } from '../logger/index.ts'
import { formLines } from './booking-form.ts'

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
  // The free start times a page offers (jmap/booking.ts).
  slots: (token: string, query: BookingSlotsQuery) => Promise<string[]>
  // The account's time zone, or null for UTC.
  timeZone: (token: string) => Promise<string | null>
  // Moves a booking or asks its booker for another time; Stalwart emails the
  // booker.
  update: (token: string, id: string, update: BookingUpdate) => Promise<BookingUpdateOutcome>
  updatePages: (token: string, request: BookingPagesUpdate) => Promise<BookingPagesCreateResult>
  // Replaces the weekly hours (and the zone, when given) of a schedule on
  // the profile; its date overrides and time off stay.
  updateSchedule: (token: string, change: BookingScheduleChange) => Promise<BookingSetError | null>
  // The video providers a Video location can name.
  videoProviders: (token: string) => Promise<VideoProviderRecord[]>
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
    slots: async (token, query) => bookingSlotsQuery(await call(token), query),
    update: async (token, id, update) => bookingUpdate(await call(token), id, update),
    timeZone: resolveTimeZone,
    updatePages: async (token, request) => bookingPagesUpdate(await call(token), request),
    updateSchedule: async (token, change) => bookingScheduleUpdate(await call(token), change),
    videoProviders: async (token) => videoProvidersGet(await call(token)),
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

// The active booking an event was made by: its id and booker.
export interface EventBooking {
  bookerName: string
  id: string
}

const ACTIVE: BookingStatus[] = ['confirmed', 'awaitingApproval', 'rescheduleRequested']

// The active booking (confirmed, waiting for approval, reschedule requested)
// behind an event uid, for the event writers that refuse a booked meeting. A
// booking whose meeting is over stays confirmed, and its event is the user's
// to change: the booking tools refuse a past booking. A failed lookup lets the
// write go ahead rather than blocking every event.
export const activeBookingLookup =
  (booking: BookingDeps, tool: string) =>
  async (token: string, uid: string): Promise<EventBooking | null> => {
    try {
      const { bookings } = await booking.bookings(token, { status: ACTIVE })
      const now = Date.now()
      const found = bookings.find((b) => b.eventUid === uid && new Date(b.end).getTime() > now)
      return found ? { bookerName: found.bookerName, id: found.id } : null
    } catch (err) {
      logger.warn({ err, tool }, 'booking lookup for an event write failed; writing without it')
      return null
    }
  }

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
// writers print it, after the page's name, slug and link. `providers` names
// the video providers a page's locations use (booking-form.ts,
// providerNames).
export const pageSettingsLines = (
  page: BookingPageRecord,
  profile: BookingProfileRecord,
  providers: Map<string, string> = new Map()
): string[] => {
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
    ...formLines(page, providers),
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

// --- What the page writers share -----------------------------------------

const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/u, 'a 24-hour time like 09:00')
  .describe('24-hour time, e.g. "09:00".')

const weeklyWindow = z.object({
  days: z.array(z.enum(WEEKDAYS)).min(1).max(7).describe('The weekdays these hours apply to.'),
  from: time,
  to: time,
})

export const weeklyShape = z
  .array(weeklyWindow)
  .min(1)
  .max(14)
  .describe('Weekly hours, e.g. [{ days: ["monday", …, "friday"], from: "09:00", to: "17:00" }].')

export const timeZoneShape = z.string().trim().min(1)

export const hoursShape = z.union([
  z
    .object({
      schedule: z
        .string()
        .trim()
        .min(1)
        .describe(
          'A schedule’s name (any case): one list_booking_pages prints, or one an earlier page in this call ' +
            'creates. Never one the user has elsewhere, such as in another booking tool: for those hours pass ' +
            'weekly, the same on each page, and the pages share one schedule.'
        ),
    })
    .strict(),
  z
    .object({
      scheduleName: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('Name for a new schedule, when no schedule has these hours. Default: the page’s name.'),
      timeZone: timeZoneShape
        .optional()
        .describe('IANA time zone the hours are in, e.g. "Europe/Berlin". Default: the user’s time zone.'),
      weekly: weeklyShape,
    })
    .strict(),
])

export type HoursArgs = z.infer<typeof hoursShape>
type WeeklyArgs = Extract<HoursArgs, { weekly: unknown }>
export type WeeklyWindowArgs = z.infer<typeof weeklyWindow>

export const minutesField = (what: string) => z.number().int().min(0).max(525_600).describe(what)
export const limitField = (what: string) => z.number().int().min(1).max(1000).describe(what)
export const bookAheadField = z.number().int().min(1).max(3650)
export const lengthsField = z
  .array(z.number().int().min(5).max(1440))
  .min(1)
  .max(8)
  .describe('Meeting lengths in minutes the booker picks from, e.g. [15, 30].')
export const approvalField = z
  .enum(['each_booking', 'none'])
  .describe('each_booking: every booking waits for the user’s approval. none: confirmed at once.')
export const visibilityField = z
  .enum(['listed', 'unlisted'])
  .describe('listed: shown on the user’s booking profile. unlisted: found only through its link.')
export const audienceField = z
  .enum(['anyone_with_link', 'signed_in', 'organization'])
  .describe(
    'Who can book: anyone_with_link, signed_in (people signed in to this mail server) or organization ' +
      '(people in the user’s organization).'
  )
export const slugField = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/u, 'lowercase letters, digits and dashes, e.g. coffee-chat')
  .max(100)

const MINUTE_MS = 60_000
export const DAY_MS = 86_400_000

// Minutes as Stalwart takes them: no time is null, since it refuses a zero
// duration.
export const minutesMs = (value: number | undefined): number | null | undefined => {
  if (value === undefined) {
    return undefined
  }
  return value === 0 ? null : value * MINUTE_MS
}

export const lengthsMs = (lengths: number[]): number[] => [...new Set(lengths)].map((m) => m * MINUTE_MS)

// The IANA name in its canonical spelling ("europe/berlin" → "Europe/Berlin"),
// or null for something that is not a zone.
export const canonicalZone = (zone: string): string | null => {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
  } catch {
    return null
  }
}

// Weekly hours in one order, so equal hours compare equal.
const canonical = (hours: WeeklyHours[]): string =>
  JSON.stringify(
    hours
      .map((w) => ({ days: WEEKDAYS.filter((d) => w.days.includes(d)), end: w.end, start: w.start }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  )

export const listSchedules = (schedules: BookingSchedule[]): string =>
  schedules.length === 0
    ? 'The user has no schedules yet; pass weekly hours instead.'
    : `Schedules: ${schedules.map((s) => `${s.name}: ${formatSchedule(s)}`).join('; ')}.`

// Weekly hours as given, or why they cannot be.
export const toWeeklyHours = (
  weekly: WeeklyWindowArgs[]
): { ok: true; hours: WeeklyHours[] } | { ok: false; reason: string } => {
  const bad = weekly.find((w) => w.from >= w.to)
  if (bad) {
    return { ok: false, reason: `hours from ${bad.from} to ${bad.to} end before they start.` }
  }
  return { hours: weekly.map((w) => ({ days: w.days, end: w.to, start: w.from })), ok: true }
}

export interface HoursState {
  accountZone: string
  // The profile's schedules plus those this call adds.
  schedules: BookingSchedule[]
}

export type HoursOutcome =
  | { ok: true; schedule: string | undefined; newSchedule: BookingSchedule | null; reused: string | null }
  | { ok: false; reason: string }

// A page's hours as a schedule name: an existing one by name, one with the
// same weekly hours and zone, or a new one, which joins `state.schedules`
// only once the caller accepts the page. An existing schedule is never
// changed. `pageName` names a new schedule when the hours give no name; with
// `freeName`, a default name another schedule holds gets a number ("Coffee
// chat 2") instead of refusing the page.
export const resolveHours = (
  hours: HoursArgs | undefined,
  pageName: string,
  state: HoursState,
  freeName = false
): HoursOutcome => {
  if (!hours) {
    return { newSchedule: null, ok: true, reused: null, schedule: undefined }
  }
  if ('schedule' in hours) {
    const wanted = hours.schedule.toLowerCase()
    const found = state.schedules.find((s) => s.name.toLowerCase() === wanted)
    if (!found) {
      return { ok: false, reason: `no schedule named ${hours.schedule}. ${listSchedules(state.schedules)}` }
    }
    return { newSchedule: null, ok: true, reused: null, schedule: found.name }
  }
  return resolveWeekly(hours, pageName, state, freeName)
}

const nameTaken = (state: HoursState, name: string): BookingSchedule | undefined =>
  state.schedules.find((s) => s.name.toLowerCase() === name.toLowerCase())

const resolveWeekly = (hours: WeeklyArgs, pageName: string, state: HoursState, freeName: boolean): HoursOutcome => {
  const zone = canonicalZone(hours.timeZone ?? state.accountZone)
  if (!zone) {
    return { ok: false, reason: `${hours.timeZone} is not a time zone; pass an IANA name such as Europe/Berlin.` }
  }
  const weekly = toWeeklyHours(hours.weekly)
  if (!weekly.ok) {
    return weekly
  }
  const same = state.schedules.find(
    (s) => (s.timeZone ?? state.accountZone) === zone && canonical(s.weeklyHours) === canonical(weekly.hours)
  )
  if (same) {
    return { newSchedule: null, ok: true, reused: same.name, schedule: same.name }
  }
  let name = hours.scheduleName ?? pageName
  if (freeName && !hours.scheduleName) {
    for (let n = 2; nameTaken(state, name); n += 1) {
      name = `${pageName} ${n}`
    }
  }
  const taken = nameTaken(state, name)
  if (taken) {
    return {
      ok: false,
      reason:
        `a schedule named ${taken.name} already has other hours (${formatSchedule(taken)}), and schedules are ` +
        `never changed here. Pass hours { schedule: "${taken.name}" } to use it, or another scheduleName.`,
    }
  }
  if (state.schedules.length >= MAX_SCHEDULES) {
    return {
      ok: false,
      reason:
        `the user already has ${state.schedules.length} schedules, the most the mail server keeps, so no new ` +
        `one can be made. Pass hours { schedule: "<name>" } to use one. ${listSchedules(state.schedules)}`,
    }
  }
  return { newSchedule: { name, timeZone: zone, weeklyHours: weekly.hours }, ok: true, reused: null, schedule: name }
}
