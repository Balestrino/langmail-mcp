// create_booking_pages tool — makes booking pages from what the user says, in
// their units (minutes, days), and gives back each page's public link and
// settings. Hours are a schedule by name (one the user has, or one an earlier
// page in the call adds) or weekly hours, which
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
  type VideoProviderRecord,
} from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import {
  AUDIENCE_TO_STALWART,
  approvalField,
  audienceField,
  type BookingDeps,
  bookAheadField,
  DAY_MS,
  formatSchedule,
  type HoursState,
  hoursShape,
  LEFT_TO_WEB,
  lengthsField,
  lengthsMs,
  limitField,
  minutesField,
  minutesMs,
  resolveHours,
  slugField,
  visibilityField,
} from './booking-common.ts'
import {
  locationsField,
  namesOf,
  needsProviders,
  planForm,
  providerNames,
  questionsField,
  readProviders,
  slugFromName,
} from './booking-form.ts'
import { formatPage } from './list-booking-pages.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const pageShape = z.strictObject({
  approval: approvalField.optional(),
  audience: audienceField,
  bookAheadDays: bookAheadField.optional().describe('How many days ahead people can book.'),
  bufferAfterMinutes: minutesField('Free time kept after each booking, in minutes.').optional(),
  bufferBeforeMinutes: minutesField('Free time kept before each booking, in minutes.').optional(),
  description: z.string().trim().min(1).max(2000).optional().describe('Shown to bookers on the page.'),
  hours: hoursShape
    .optional()
    .describe(
      'When people can book. { schedule: "<name>" } uses that schedule; { weekly: […] } reuses a ' +
        'schedule with the same hours and zone, or creates one. Existing schedules are never changed. Left ' +
        'out: the user’s default schedule, or at any time of day when there is none.'
    ),
  lengths: lengthsField.optional(),
  locations: locationsField.optional(),
  maxPerDay: limitField('Most bookings a day through this page.').optional(),
  maxPerMonth: limitField('Most bookings a month through this page.').optional(),
  maxPerWeek: limitField('Most bookings a week through this page.').optional(),
  name: z.string().trim().min(1).max(200).describe('The page’s title, e.g. "Coffee chat".'),
  noticeMinutes: minutesField('Least notice a booking needs, in minutes (a day is 1440).').optional(),
  questions: questionsField.optional(),
  slug: slugField.optional().describe('The link’s last part, e.g. "coffee-chat". Default: made from the name.'),
  visibility: visibilityField.optional(),
})

const createBookingPagesShape = {
  pages: z.array(pageShape).min(1).max(25).describe('The pages to create, up to 25.'),
}

const createBookingPagesInput = z.object(createBookingPagesShape)
type CreateBookingPagesArgs = z.infer<typeof createBookingPagesInput>
type PageArgs = CreateBookingPagesArgs['pages'][number]

interface PlanState extends HoursState {
  // Slugs on existing pages and on earlier pages of this call.
  slugs: Map<string, string>
}

interface Planned {
  create: BookingPageCreate
  // The fields left to Stalwart's defaults, in the user's words.
  defaults: string[]
  newSchedule: BookingSchedule | null
  // Said under the page, such as a video location without a provider.
  notes: string[]
  reusedSchedule: string | null
}

type PlanOutcome = { ok: true; planned: Planned } | { ok: false; reason: string }

const planPage = (
  args: PageArgs,
  state: PlanState,
  existing: BookingPageRecord[],
  providers: VideoProviderRecord[] | null
): PlanOutcome => {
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
  const hours = resolveHours(args.hours, args.name, state)
  if (!hours.ok) {
    return hours
  }
  const form = planForm(args, null, providers)
  if (!form.ok) {
    return form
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
  const create: BookingPageCreate = {
    audience: AUDIENCE_TO_STALWART[args.audience],
    name: args.name,
    settings: {
      bookAheadMs: args.bookAheadDays === undefined ? undefined : args.bookAheadDays * DAY_MS,
      bufferAfterMs: minutesMs(args.bufferAfterMinutes),
      bufferBeforeMs: minutesMs(args.bufferBeforeMinutes),
      maxPerDay: args.maxPerDay,
      maxPerMonth: args.maxPerMonth,
      maxPerWeek: args.maxPerWeek,
      noticeMs: minutesMs(args.noticeMinutes),
    },
    slug,
    ...(args.description ? { description: args.description } : {}),
    ...(args.lengths ? { durationsMs: lengthsMs(args.lengths) } : {}),
    ...(form.value.locations ? { locations: form.value.locations } : {}),
    ...(form.value.questions ? { questions: form.value.questions } : {}),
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
    planned: {
      create,
      defaults,
      newSchedule: hours.newSchedule,
      notes: form.value.notes,
      reusedSchedule: hours.reused,
    },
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
  // Names of the video providers the pages use.
  providers: Map<string, string>
}

// The pages and profile after the create; a failed read keeps what was read
// before and says so, since the pages exist either way.
const readBackSafely = async (
  deps: BookingDeps,
  token: string,
  before: AfterCreate,
  // The providers this call already read, if it did.
  known: VideoProviderRecord[] | null
): Promise<{ after: AfterCreate; notes: string[] }> => {
  try {
    const [pages, profile] = await Promise.all([deps.pages(token), deps.profile(token)])
    const providers = known ? namesOf(known) : await providerNames(deps, token, pages)
    return { after: { pages, profile, providers }, notes: [] }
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
// refusedSchedules holds the new schedules the mail server refused, with its
// reason: bookingPagesCreate sends no page that needs one of them, the page
// that adds it or a later one that reuses it.
const createdLine = (
  head: string,
  planned: Planned,
  outcome: BookingSetOutcome,
  refusedSchedules: Map<string, string>,
  after: AfterCreate
): string => {
  if (!outcome.ok) {
    const schedule = planned.create.schedule
    const why = schedule === undefined ? undefined : refusedSchedules.get(schedule)
    if (schedule !== undefined && why !== undefined) {
      return `${head}: not created: the mail server refused the new schedule ${schedule} that its hours need, so the page was not sent: ${why}.`
    }
    return `${head}: not created: ${refusalWords(outcome.error, planned.create, after.pages)}`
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
  const notes = planned.notes.map((n) => `\n   ${n}`).join('')
  return `${formatPage(`${head}: created`, record, after.profile, after.providers)}${reused}${defaults}${notes}`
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
  const providers = needsProviders(args.pages) ? await readProviders(deps, token) : null
  const outcomes = args.pages.map((page) => planPage(page, state, pages, providers))
  const toCreate = new Map<string, Planned>()
  outcomes.forEach((outcome, i) => {
    if (outcome.ok) {
      toCreate.set(String(i), outcome.planned)
    }
  })

  const lines: string[] = []
  const newSchedules: BookingSchedule[] = []
  let created = 0
  let after: AfterCreate = { pages, profile, providers: new Map() }
  const notes: string[] = []

  if (toCreate.size > 0) {
    const schedules = [...toCreate.values()].flatMap((p) => p.newSchedule ?? [])
    const result = await deps.createPages(token, {
      pages: new Map([...toCreate].map(([key, p]) => [key, p.create])),
      schedules,
    })
    const readBack = await readBackSafely(deps, token, after, providers)
    after = readBack.after
    notes.push(...readBack.notes)
    await removePaused(deps, token, result.pages, after.pages)
    created = [...result.pages.values()].filter((o) => o.ok).length
    if (created > 0 && !profile.enabled) {
      notes.push(await turnProfileOn(deps, token))
    }
    const namesAfter = new Set(after.profile.schedules.map((s) => s.name))
    newSchedules.push(...schedules.filter((s) => namesAfter.has(s.name)))
    const { profileError } = result
    const refusedSchedules = new Map(
      profileError ? schedules.map((s) => [s.name, profileError.description ?? profileError.type]) : []
    )

    args.pages.forEach((page, i) => {
      const planned = toCreate.get(String(i))
      const outcome = result.pages.get(String(i))
      if (planned && outcome) {
        lines[i] = createdLine(`${i + 1}. ${page.name}`, planned, outcome, refusedSchedules, after)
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
        'notice and buffers in minutes, how far ahead in days. locations say where the meeting happens (in ' +
        'person, phone, video, …) and questions what the booker answers. hours names an existing schedule ' +
        '(list_booking_pages lists them) or gives weekly hours, which reuse a schedule with the same hours ' +
        'or create one; existing schedules are never changed. A setting left out takes the mail server’s ' +
        'default, and the result says which. A slug already in use refuses that page, so a re-run creates ' +
        'nothing twice. A page anyone with the link can book (audience anyone_with_link) lets strangers put ' +
        'time on the user’s calendar: before creating one, show the user its settings and get their yes, ' +
        'unless they themselves said anyone may book; once for the whole batch. If the ' +
        'user’s booking profile is off (list_booking_pages says so), creating turns it on, which reopens ' +
        'their other active pages too: say so when asking. To change a page that exists, use ' +
        'update_booking_pages.',
      inputSchema: z.object(createBookingPagesShape),
      title: 'Create booking pages',
    },
    (args) => createBookingPages(deps, { args: createBookingPagesInput.parse(args), token: getToken() })
  )
}
