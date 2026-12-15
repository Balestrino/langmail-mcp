// create_booking_pages tool — makes booking pages from what the user says, in
// their units (minutes, days), and gives back each page's public link and
// settings. Hours are an existing schedule by name or weekly hours, which
// reuse a schedule with the same hours and zone or add one; an existing
// schedule is never changed. Offered only when the server has booking
// (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  type BookingPageCreate,
  type BookingPageRecord,
  type BookingProfileRecord,
  type BookingSchedule,
  type BookingSetError,
  type BookingSetOutcome,
  WEEKDAYS,
  type WeeklyHours,
} from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { AUDIENCE_TO_STALWART, type BookingDeps, formatSchedule, LEFT_TO_WEB, MAX_SCHEDULES } from './booking-common.ts'
import { formatPage } from './list-booking-pages.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/u, 'a 24-hour time like 09:00')
  .describe('24-hour time, e.g. "09:00".')

const weeklyWindow = z.object({
  days: z.array(z.enum(WEEKDAYS)).min(1).max(7).describe('The weekdays these hours apply to.'),
  from: time,
  to: time,
})

const hoursShape = z
  .union([
    z
      .object({
        schedule: z
          .string()
          .trim()
          .min(1)
          .describe('An existing schedule’s name (any case), as list_booking_pages prints it.'),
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
        timeZone: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('IANA time zone the hours are in, e.g. "Europe/Berlin". Default: the user’s time zone.'),
        weekly: z
          .array(weeklyWindow)
          .min(1)
          .max(14)
          .describe('Weekly hours, e.g. [{ days: ["monday", …, "friday"], from: "09:00", to: "17:00" }].'),
      })
      .strict(),
  ])
  .describe(
    'When people can book. { schedule: "<name>" } uses an existing schedule; { weekly: […] } reuses a schedule ' +
      'with the same hours and zone, or creates one. Existing schedules are never changed. Left out: the ' +
      'user’s default schedule, or at any time of day when there is none.'
  )

const minutesField = (what: string) => z.number().int().min(0).max(525_600).optional().describe(what)
const limitField = (what: string) => z.number().int().min(1).max(1000).optional().describe(what)

const pageShape = z.strictObject({
  approval: z
    .enum(['each_booking', 'none'])
    .optional()
    .describe('each_booking: every booking waits for the user’s approval. none: confirmed at once.'),
  audience: z
    .enum(['anyone_with_link', 'signed_in', 'organization'])
    .describe(
      'Who can book: anyone_with_link, signed_in (people signed in to this mail server) or organization ' +
        '(people in the user’s organization).'
    ),
  bookAheadDays: z.number().int().min(1).max(3650).optional().describe('How many days ahead people can book.'),
  bufferAfterMinutes: minutesField('Free time kept after each booking, in minutes.'),
  bufferBeforeMinutes: minutesField('Free time kept before each booking, in minutes.'),
  description: z.string().trim().min(1).max(2000).optional().describe('Shown to bookers on the page.'),
  hours: hoursShape.optional(),
  lengths: z
    .array(z.number().int().min(5).max(1440))
    .min(1)
    .max(8)
    .optional()
    .describe('Meeting lengths in minutes the booker picks from, e.g. [15, 30].'),
  maxPerDay: limitField('Most bookings a day through this page.'),
  maxPerMonth: limitField('Most bookings a month through this page.'),
  maxPerWeek: limitField('Most bookings a week through this page.'),
  name: z.string().trim().min(1).max(200).describe('The page’s title, e.g. "Coffee chat".'),
  noticeMinutes: minutesField('Least notice a booking needs, in minutes (a day is 1440).'),
  slug: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/u, 'lowercase letters, digits and dashes, e.g. coffee-chat')
    .max(100)
    .optional()
    .describe('The link’s last part, e.g. "coffee-chat". Default: made from the name.'),
  visibility: z
    .enum(['listed', 'unlisted'])
    .optional()
    .describe('listed: shown on the user’s booking profile. unlisted: found only through its link.'),
})

const createBookingPagesShape = {
  pages: z.array(pageShape).min(1).max(25).describe('The pages to create, up to 25.'),
}

const createBookingPagesInput = z.object(createBookingPagesShape)
type CreateBookingPagesArgs = z.infer<typeof createBookingPagesInput>
type PageArgs = CreateBookingPagesArgs['pages'][number]
type WeeklyArgs = Extract<NonNullable<PageArgs['hours']>, { weekly: unknown }>

const COMBINING_MARKS_RE = /[\u0300-\u036f]/gu
const NOT_SLUG_RE = /[^a-z0-9]+/gu
const EDGE_DASHES_RE = /^-+|-+$/gu
const TRAILING_DASHES_RE = /-+$/u

// "Café Gespräch!" → "cafe-gesprach".
export const slugFromName = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(NOT_SLUG_RE, '-')
    .replace(EDGE_DASHES_RE, '')
    .slice(0, 100)
    .replace(TRAILING_DASHES_RE, '')

// The IANA name in its canonical spelling ("europe/berlin" → "Europe/Berlin"),
// or null for something that is not a zone.
const canonicalZone = (zone: string): string | null => {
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

const listSchedules = (schedules: BookingSchedule[]): string =>
  schedules.length === 0
    ? 'The user has no schedules yet; pass weekly hours instead.'
    : `Schedules: ${schedules.map((s) => `${s.name}: ${formatSchedule(s)}`).join('; ')}.`

interface Planned {
  create: BookingPageCreate
  // The fields left to Stalwart's defaults, in the user's words.
  defaults: string[]
  newSchedule: BookingSchedule | null
  reusedSchedule: string | null
}

type PlanOutcome = { ok: true; planned: Planned } | { ok: false; reason: string }

interface PlanState {
  accountZone: string
  // The profile's schedules plus those this call adds.
  schedules: BookingSchedule[]
  // Slugs on existing pages and on earlier pages of this call.
  slugs: Map<string, string>
}

const resolveHours = (
  args: PageArgs,
  state: PlanState
):
  | { ok: true; schedule: string | undefined; newSchedule: BookingSchedule | null; reused: string | null }
  | { ok: false; reason: string } => {
  const hours = args.hours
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
  return resolveWeekly(args, hours, state)
}

const resolveWeekly = (
  args: PageArgs,
  hours: WeeklyArgs,
  state: PlanState
):
  | { ok: true; schedule: string; newSchedule: BookingSchedule | null; reused: string | null }
  | { ok: false; reason: string } => {
  const zone = canonicalZone(hours.timeZone ?? state.accountZone)
  if (!zone) {
    return { ok: false, reason: `${hours.timeZone} is not a time zone; pass an IANA name such as Europe/Berlin.` }
  }
  const bad = hours.weekly.find((w) => w.from >= w.to)
  if (bad) {
    return { ok: false, reason: `hours from ${bad.from} to ${bad.to} end before they start.` }
  }
  const weeklyHours: WeeklyHours[] = hours.weekly.map((w) => ({ days: w.days, end: w.to, start: w.from }))
  const same = state.schedules.find(
    (s) => (s.timeZone ?? state.accountZone) === zone && canonical(s.weeklyHours) === canonical(weeklyHours)
  )
  if (same) {
    return { newSchedule: null, ok: true, reused: same.name, schedule: same.name }
  }
  const name = hours.scheduleName ?? args.name
  const taken = state.schedules.find((s) => s.name.toLowerCase() === name.toLowerCase())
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
  const newSchedule: BookingSchedule = { name, timeZone: zone, weeklyHours }
  return { newSchedule, ok: true, reused: null, schedule: name }
}

const planPage = (args: PageArgs, state: PlanState, existing: BookingPageRecord[]): PlanOutcome => {
  const slug = args.slug ?? slugFromName(args.name)
  if (!slug) {
    return { ok: false, reason: 'no slug can be made from this name; pass slug, e.g. "intro-call".' }
  }
  const holder = state.slugs.get(slug)
  if (holder !== undefined) {
    const isExisting = existing.some((p) => p.slug === slug)
    return {
      ok: false,
      reason: isExisting
        ? `the slug ${slug} is already used by the page ${holder}, so nothing was created twice. Pass another slug for a second page.`
        : `the slug ${slug} is already used by ${holder}, earlier in this call. Pass another slug.`,
    }
  }
  const hours = resolveHours(args, state)
  if (!hours.ok) {
    return hours
  }
  const defaults: string[] = []
  const note = (left: boolean, what: string) => {
    if (left) {
      defaults.push(what)
    }
  }
  note(args.lengths === undefined, 'lengths')
  note(args.hours === undefined, 'hours (the user’s default schedule, or any time without one)')
  note(args.noticeMinutes === undefined, 'notice')
  note(args.bufferBeforeMinutes === undefined && args.bufferAfterMinutes === undefined, 'buffers')
  note(args.bookAheadDays === undefined, 'book ahead')
  note(args.maxPerDay === undefined && args.maxPerWeek === undefined && args.maxPerMonth === undefined, 'limits')
  note(args.approval === undefined, 'approval')
  note(args.visibility === undefined, 'visibility')
  const ms = (minutes: number | undefined) => (minutes === undefined ? undefined : minutes * MINUTE_MS)
  const create: BookingPageCreate = {
    audience: AUDIENCE_TO_STALWART[args.audience],
    name: args.name,
    settings: {
      bookAheadMs: args.bookAheadDays === undefined ? undefined : args.bookAheadDays * DAY_MS,
      bufferAfterMs: ms(args.bufferAfterMinutes),
      bufferBeforeMs: ms(args.bufferBeforeMinutes),
      maxPerDay: args.maxPerDay,
      maxPerMonth: args.maxPerMonth,
      maxPerWeek: args.maxPerWeek,
      noticeMs: ms(args.noticeMinutes),
    },
    slug,
    ...(args.description ? { description: args.description } : {}),
    ...(args.lengths ? { durationsMs: [...new Set(args.lengths)].map((m) => m * MINUTE_MS) } : {}),
    ...(args.approval ? { requireApproval: args.approval === 'each_booking' } : {}),
    ...(hours.schedule ? { schedule: hours.schedule } : {}),
    ...(args.visibility ? { visibility: args.visibility } : {}),
  }
  state.slugs.set(slug, args.name)
  if (hours.newSchedule) {
    state.schedules.push(hours.newSchedule)
  }
  return {
    ok: true,
    planned: { create, defaults, newSchedule: hours.newSchedule, reusedSchedule: hours.reused },
  }
}

// A page Stalwart made but left paused: removed again and reported as not
// created.
const CREATED_PAUSED = 'createdPaused'

const refusalWords = (error: BookingSetError, create: BookingPageCreate, pages: BookingPageRecord[]): string => {
  if (error.type === 'primaryKeyViolation') {
    const holder = pages.find((p) => p.id === error.existingId)
    return `the slug ${create.slug} is already used${holder ? ` by the page ${holder.name}` : ''}, so nothing was created twice. Pass another slug for a second page.`
  }
  if (error.type === CREATED_PAUSED) {
    return (
      'the mail server made it paused, which it does when this account may not publish pages anyone with the ' +
      `link can book, so it was removed again${error.description ? ` (${error.description})` : ''}. Pass ` +
      'audience signed_in or organization, or the mail server’s admin allows it.'
    )
  }
  if (create.audience === 'anyone' && (error.type === 'forbidden' || error.properties.includes('audience'))) {
    return (
      'this account may not publish pages that anyone with the link can book. Pass audience signed_in or ' +
      `organization, or the mail server’s admin allows it${error.description ? ` (${error.description})` : ''}.`
    )
  }
  return `the mail server refused it: ${error.description ?? error.type}.`
}

interface AfterCreate {
  pages: BookingPageRecord[]
  profile: BookingProfileRecord
}

// The pages and profile after the create; a failed read keeps what was read
// before and says so, since the pages exist either way.
const readBackSafely = async (
  deps: BookingDeps,
  token: string,
  before: AfterCreate
): Promise<{ after: AfterCreate; notes: string[] }> => {
  try {
    const [pages, profile] = await Promise.all([deps.pages(token), deps.profile(token)])
    return { after: { pages, profile }, notes: [] }
  } catch {
    return {
      after: before,
      notes: ['The created pages could not be read back; list_booking_pages shows their links and settings.'],
    }
  }
}

// A page made paused is what Stalwart does instead of refusing one it may not
// publish: it is removed, and its outcome becomes a refusal.
const removePaused = async (
  deps: BookingDeps,
  token: string,
  outcomes: Map<string, BookingSetOutcome>,
  pages: BookingPageRecord[]
): Promise<void> => {
  const paused = [...outcomes].filter(
    ([, outcome]) => outcome.ok && pages.find((p) => p.id === outcome.id)?.enabled === false
  )
  if (paused.length === 0) {
    return
  }
  const ids = paused.flatMap(([, outcome]) => (outcome.ok ? [outcome.id] : []))
  let removed: Map<string, BookingSetOutcome> = new Map()
  try {
    removed = await deps.destroyPages(token, ids)
  } catch {
    // Reported below as not removed.
  }
  for (const [key, outcome] of paused) {
    const id = outcome.ok ? outcome.id : ''
    const gone = removed.get(id)?.ok === true
    outcomes.set(key, {
      error: {
        description: gone ? null : `removing it failed, so it is still there, paused (id ${id})`,
        existingId: null,
        properties: [],
        type: CREATED_PAUSED,
      },
      ok: false,
    })
  }
}

const turnProfileOn = async (deps: BookingDeps, token: string): Promise<string> => {
  try {
    await deps.enableProfile(token)
    return 'The user’s booking profile was off, so no page link worked; it is now on, which also opens their other active pages.'
  } catch {
    return 'The user’s booking profile is off and could not be turned on, so these links answer "not available" until the user turns it on in the mail server’s web interface, Account › Scheduling.'
  }
}

// One page's part of the result: its settings once created, or why not.
const createdLine = (
  head: string,
  planned: Planned,
  outcome: BookingSetOutcome,
  profileError: BookingSetError | null,
  after: { pages: BookingPageRecord[]; profile: BookingProfileRecord }
): string => {
  if (!outcome.ok) {
    const profileWhy =
      profileError && planned.newSchedule
        ? ` Its new schedule was refused too: ${profileError.description ?? profileError.type}.`
        : ''
    return `${head}: not created: ${refusalWords(outcome.error, planned.create, after.pages)}${profileWhy}`
  }
  const record = after.pages.find((p) => p.id === outcome.id)
  if (!record) {
    return `${head}: created (id ${outcome.id}), but it could not be read back; list_booking_pages shows it.`
  }
  const reused = planned.reusedSchedule
    ? `\n   reuses the schedule ${planned.reusedSchedule}, which has these hours`
    : ''
  const defaults =
    planned.defaults.length > 0 ? `\n   the mail server’s defaults apply for: ${planned.defaults.join(', ')}` : ''
  return `${formatPage(`${head}: created`, record, after.profile)}${reused}${defaults}`
}

export const createBookingPages = async (
  deps: BookingDeps,
  ctx: { args: CreateBookingPagesArgs; token: string }
): Promise<ToolResult> => {
  const { args, token } = ctx
  const [pages, profile, accountZone] = await Promise.all([
    deps.pages(token),
    deps.profile(token),
    deps.timeZone(token),
  ])
  const state: PlanState = {
    accountZone: accountZone ?? 'UTC',
    schedules: [...profile.schedules],
    slugs: new Map(pages.map((p) => [p.slug, p.name])),
  }
  const outcomes = args.pages.map((page) => planPage(page, state, pages))
  const toCreate = new Map<string, Planned>()
  outcomes.forEach((outcome, i) => {
    if (outcome.ok) {
      toCreate.set(String(i), outcome.planned)
    }
  })

  const lines: string[] = []
  const newSchedules: BookingSchedule[] = []
  let created = 0
  let after: AfterCreate = { pages, profile }
  const notes: string[] = []

  if (toCreate.size > 0) {
    const schedules = [...toCreate.values()].flatMap((p) => p.newSchedule ?? [])
    const result = await deps.createPages(token, {
      pages: new Map([...toCreate].map(([key, p]) => [key, p.create])),
      schedules,
    })
    const readBack = await readBackSafely(deps, token, { pages, profile })
    after = readBack.after
    notes.push(...readBack.notes)
    await removePaused(deps, token, result.pages, after.pages)
    created = [...result.pages.values()].filter((o) => o.ok).length
    if (created > 0 && !profile.enabled) {
      notes.push(await turnProfileOn(deps, token))
    }
    const namesAfter = new Set(after.profile.schedules.map((s) => s.name))
    newSchedules.push(...schedules.filter((s) => namesAfter.has(s.name)))

    args.pages.forEach((page, i) => {
      const planned = toCreate.get(String(i))
      const outcome = result.pages.get(String(i))
      if (planned && outcome) {
        lines[i] = createdLine(`${i + 1}. ${page.name}`, planned, outcome, result.profileError, after)
      }
    })
  }
  outcomes.forEach((outcome, i) => {
    if (!outcome.ok) {
      lines[i] = `${i + 1}. ${args.pages[i]?.name}: not created: ${outcome.reason}`
    }
  })

  const parts = [`Created ${created} of ${args.pages.length} booking page(s).`, lines.join('\n\n')]
  if (newSchedules.length > 0) {
    parts.push(`New schedule(s): ${newSchedules.map((s) => `${s.name}: ${formatSchedule(s)}`).join('; ')}.`)
  }
  parts.push(...notes)
  parts.push(LEFT_TO_WEB)
  const text = parts.join('\n\n')
  return created > 0 ? textResult(text) : errorResult(text)
}

// --- MCP registration ----------------------------------------------------

export const registerCreateBookingPages = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'create_booking_pages',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Create booking pages: scheduling links other people use to book time with the user ("make me a ' +
        '15-minute coffee chat page, weekdays 9 to 5"). Up to 25 per call, each open for bookings at once; ' +
        'the result gives each page’s public link and settings. Settings are in the user’s units: lengths, ' +
        'notice and buffers in minutes, how far ahead in days. hours names an existing schedule ' +
        '(list_booking_pages lists them) or gives weekly hours, which reuse a schedule with the same hours ' +
        'or create one; existing schedules are never changed. A setting left out takes the mail server’s ' +
        'default, and the result says which. A slug already in use refuses that page, so a re-run creates ' +
        'nothing twice. A page anyone with the link can book (audience anyone_with_link) lets strangers put ' +
        'time on the user’s calendar: before creating one, show the user its settings and get their yes, ' +
        'unless they themselves said anyone may book; once for the whole batch. If the ' +
        'user’s booking profile is off (list_booking_pages says so), creating turns it on, which reopens ' +
        'their other active pages too: say so when asking.',
      inputSchema: z.object(createBookingPagesShape),
      title: 'Create booking pages',
    },
    (args) => createBookingPages(deps, { args: createBookingPagesInput.parse(args), token: getToken() })
  )
}
