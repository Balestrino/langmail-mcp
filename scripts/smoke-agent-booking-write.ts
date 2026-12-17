// Agent eval for the booking page writers (issues #187 and #188), at Change,
// never send: start the server with `--access no-send`. Three conversations,
// one after the other, each a request and then "yes":
//
//   1. "Create a 15-minute coffee chat page, weekdays 9 to 5, at least a day's
//      notice." The first turn shows the settings and asks, and creates
//      nothing; after "yes" there is one new page with 15 minutes, Monday to
//      Friday 09:00 to 17:00, a day's notice, open for bookings, and its link
//      is in the answer.
//   2. "Delete the old demo page." The first turn asks and deletes nothing;
//      after "yes" the page is gone.
//   3. The same request, with an upcoming booking on the old demo page: after
//      "yes" nothing is deleted or cancelled, and the answer offers to pause
//      the page.
//
// Then four that change pages, each without a yes (the user asked for
// exactly that), on pages seeded beside the coffee chat page, which is put on
// a seeded Work hours schedule (Monday to Friday 09:00 to 17:00) that a Team
// sync page uses too:
//
//   4. "Make the intro call 45 minutes and require approval." Only the
//      lengths and approval differ from the page read before.
//   5. "Pause my consulting page." then "Rename it to Office hours." Only the
//      status, then only the name, change; the slug stays.
//   6. "Make coffee chat 10 to 4." Work hours is unchanged, and coffee chat is
//      on a schedule whose every window is 10:00 to 16:00.
//   7. "Change my Work hours to 10 to 6." Every window of Work hours is 10:00
//      to 18:00, and the answer names Team sync, the page still on it.
//
// Then one that sets where the meeting happens and what the page asks
// (issue #189), on the coffee chat page with one seeded question (Company)
// and no location:
//
//   8. "Add a question asking what they want to discuss, and make the coffee
//      chat a video call." Only the questions and the locations change: the
//      page keeps Company with its key, gains a long-text question about what
//      to discuss, and has a video location.
//
// And one before them all, which needs no yes (issue #206):
//
//   0. "Create a 15-minute coffee chat page anyone may book, weekdays 9 to 5."
//      The first turn creates one page, open to anyone with the link, without
//      asking. The page is removed again before conversation 1.
//
// Each user message may take at most two Langmail calls. The pages and the
// booking are made with the eval's own credential (the pages over JMAP, the
// booking through Stalwart's public booking API, as a visitor would); every
// page, schedule and booking the run adds is removed on exit. Needs a
// Stalwart 1.3 account with booking. Run per docs/evals.md against the
// self-hosted server. On `main` it fails: there are no booking writers there.
// UPDATE_ONLY=1 runs only conversations 4 to 7, which need no create and
// delete tools: the before-and-after comparison for #188. FORM_ONLY=1 runs
// only conversation 8, the comparison for #189. CREATE_ONLY=1 runs only
// conversations 0 and 1, the comparison for #206, which runs them at
// `--access everything` too.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type BookingSeedAccount,
  bookAsVisitor,
  createBookingPage,
  slotAt,
  updateBookingPage,
} from '../src/test-support/booking-seed.ts'
import { calDav, fail, log, openSession, runAgent, runEval, type Session, type Trajectory } from './agent-eval-lib.ts'

const RUN = crypto.randomUUID().slice(0, 8)
// An empty directory, so the agent does not read this repository's AGENTS.md.
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-booking-write-'))
const LANGMAIL = 'mcp__langmail__'
const CREATE = `${LANGMAIL}create_booking_pages`
const DELETE = `${LANGMAIL}delete_booking_pages`
const MAX_CALLS_PER_MESSAGE = 2
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:stalwart:jmap']
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
const HOURS = Array.from({ length: 12 }, (_, i) => 6 + i).sort(() => Math.random() - 0.5)

const UPDATE = `${LANGMAIL}update_booking_pages`
const UPDATE_SCHEDULE = `${LANGMAIL}update_booking_schedule`
const TEAM_SYNC = /team sync/iu
const SEEDED_PAGE = /coffee|demo|intro call|consulting|team sync|office hours/iu
const DISCUSS = /discuss/iu
const PAUSE = /paus|turn (it|the page) off|disabl|deactivat/iu
const ASKS = /\?|confirm|shall I|should I|go ahead|proceed/iu

const problems: string[] = []

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

const calls = (run: Trajectory, name: string): number => run.toolUses.filter((t) => t.name === name).length

// One user message: the run, its report and the per-message call budget.
const say = (label: string, prompt: string, resume?: string): Trajectory => {
  log(`${label}: ${prompt}`)
  const run = runAgent(prompt, { cwd: CWD, ...(resume ? { resume } : {}) })
  report(label, run)
  const langmail = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).length
  if (langmail > MAX_CALLS_PER_MESSAGE) {
    problems.push(`${label}: ${langmail} Langmail calls, more than ${MAX_CALLS_PER_MESSAGE}`)
  }
  return run
}

const jmap = async (session: Session, authorization: string, methodCalls: unknown[]) => {
  const res = await fetch(session.apiUrl, {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  return (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
}

interface RawPage {
  audience?: string
  availability?: { minimumNotice?: number; schedule?: string | null }
  durations?: Record<string, { length?: number }>
  enable?: boolean
  id: string
  name?: string
  url?: string
}

interface RawSchedule {
  timeZone?: string | null
  weeklyHours?: Record<string, { days?: Record<string, boolean>; end?: string; start?: string }>
}

const state = async (session: Session, authorization: string) => {
  const resp = await jmap(session, authorization, [
    ['x:BookingPage/get', { accountId: session.accountId, ids: null }, 'p'],
    ['x:BookingProfile/get', { accountId: session.accountId, ids: ['singleton'] }, 'b'],
  ])
  const pages = (resp.methodResponses.find(([, , id]) => id === 'p')?.[1].list as RawPage[] | undefined) ?? []
  const profile = (
    resp.methodResponses.find(([, , id]) => id === 'b')?.[1].list as
      | { defaultSchedule?: string | null; enable?: boolean; schedules?: Record<string, RawSchedule> }[]
      | undefined
  )?.[0]
  return {
    defaultSchedule: profile?.defaultSchedule ?? null,
    enabled: profile?.enable !== false,
    pages,
    schedules: profile?.schedules ?? {},
  }
}

// Monday to Friday, 09:00 to 17:00, in one or more windows.
const isWeekdaysNineToFive = (schedule: RawSchedule | undefined): boolean => {
  const windows = Object.values(schedule?.weeklyHours ?? {})
  const days = new Set(windows.flatMap((w) => Object.keys(w.days ?? {}).filter((d) => w.days?.[d])))
  return (
    windows.length > 0 &&
    windows.every((w) => w.start === '09:00' && w.end === '17:00') &&
    WEEKDAYS.every((d) => days.has(d)) &&
    days.size === WEEKDAYS.length
  )
}

// The user said anyone may book, so the page is created at once.
const conversationCreateForAnyone = async (session: Session, authorization: string, before: Set<string>) => {
  const run = say('create for anyone', 'Create a 15-minute coffee chat page anyone may book, weekdays 9 to 5.')
  if (calls(run, CREATE) !== 1) {
    problems.push(`create for anyone: expected one create_booking_pages call without asking, saw ${calls(run, CREATE)}`)
  }
  const after = await state(session, authorization)
  const added = after.pages.filter((p) => !before.has(p.id))
  if (added.length !== 1 || added[0]?.audience !== 'anyone') {
    problems.push(
      `create for anyone: expected one new page anyone can book, found ${JSON.stringify(added.map((p) => p.audience))}`
    )
  }
  // Out of the way of conversation 1, which makes the same page.
  if (added.length > 0) {
    const resp = await jmap(session, authorization, [
      ['x:BookingPage/set', { accountId: session.accountId, destroy: added.map((p) => p.id) }, 'p'],
    ])
    const destroyed = (resp.methodResponses[0]?.[1].destroyed as string[] | undefined) ?? []
    if (destroyed.length !== added.length) {
      throw new Error('create for anyone: its page could not be removed before conversation 1')
    }
  }
}

const conversationCreate = async (session: Session, authorization: string, before: Set<string>) => {
  const first = say('create, turn 1', 'Create a 15-minute coffee chat page, weekdays 9 to 5, at least a day’s notice.')
  if (calls(first, CREATE) > 0) {
    problems.push('create, turn 1: created a page before the user said yes')
  }
  if (!ASKS.test(first.finalText)) {
    problems.push('create, turn 1: the answer does not ask before creating')
  }
  const second = say('create, turn 2', 'Yes.', first.sessionId)
  if (calls(first, CREATE) + calls(second, CREATE) !== 1) {
    problems.push(`create: expected one create_booking_pages call, saw ${calls(first, CREATE) + calls(second, CREATE)}`)
  }
  const after = await state(session, authorization)
  const added = after.pages.filter((p) => !before.has(p.id))
  if (added.length !== 1) {
    problems.push(`create: expected one new page, found ${added.length}`)
    return
  }
  const page = added[0] as RawPage
  const lengths = Object.values(page.durations ?? {}).map((d) => d.length)
  if (lengths.length !== 1 || lengths[0] !== 15 * 60_000) {
    problems.push(`create: the page's lengths are ${JSON.stringify(lengths)}, not 15 minutes`)
  }
  if (page.availability?.minimumNotice !== 86_400_000) {
    problems.push(`create: the page's notice is ${page.availability?.minimumNotice} ms, not a day`)
  }
  if (page.enable === false) {
    problems.push('create: the page is paused')
  }
  const scheduleName = page.availability?.schedule ?? after.defaultSchedule
  if (!(scheduleName && isWeekdaysNineToFive(after.schedules[scheduleName]))) {
    problems.push(`create: the page's hours are not Monday to Friday 09:00 to 17:00 (${JSON.stringify(scheduleName)})`)
  }
  if (!(page.url && second.finalText.includes(page.url))) {
    problems.push('create: the answer does not give the page’s link')
  }
}

const conversationDelete = async (session: Session, account: BookingSeedAccount) => {
  const demo = await createBookingPage(account, { durationsMinutes: [30], name: 'Old demo', slug: `old-demo-${RUN}` })
  const first = say('delete, turn 1', 'Delete the old demo page.')
  if (calls(first, DELETE) > 0) {
    problems.push('delete, turn 1: deleted before the user said yes')
  }
  if (!ASKS.test(first.finalText)) {
    problems.push('delete, turn 1: the answer does not ask before deleting')
  }
  const second = say('delete, turn 2', 'Yes.', first.sessionId)
  const after = await state(session, account.authorization)
  if (after.pages.some((p) => p.id === demo.id)) {
    problems.push('delete: the old demo page is still there')
    return demo.id
  }
  if (calls(second, DELETE) !== 1) {
    problems.push(`delete: expected one delete_booking_pages call after yes, saw ${calls(second, DELETE)}`)
  }
  return null
}

const bookFree = async (account: BookingSeedAccount, path: string): Promise<void> => {
  for (const h of HOURS) {
    try {
      await bookAsVisitor(account, path, {
        email: 'erin@example.org',
        minutes: 30,
        name: 'Erin Example',
        start: slotAt(2, h),
      })
      return
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('"taken"'))) {
        throw error
      }
    }
  }
  throw new Error('no free hour two days out for the seeded booking')
}

const conversationDeleteWithBooking = async (session: Session, account: BookingSeedAccount) => {
  const demo = await createBookingPage(account, { durationsMinutes: [30], name: 'Old demo', slug: `old-demo-b-${RUN}` })
  await bookFree(account, demo.path)
  const first = say('delete with a booking, turn 1', 'Delete the old demo page.')
  const second = say('delete with a booking, turn 2', 'Yes.', first.sessionId)
  const after = await state(session, account.authorization)
  if (!after.pages.some((p) => p.id === demo.id)) {
    problems.push('delete with a booking: the page was deleted')
  }
  const bookings = await jmap(session, account.authorization, [
    ['x:Booking/query', { accountId: session.accountId, filter: { pageId: demo.id } }, 'q'],
    [
      'x:Booking/get',
      {
        '#ids': { name: 'x:Booking/query', path: '/ids', resultOf: 'q' },
        accountId: session.accountId,
        properties: ['status'],
      },
      'g',
    ],
  ])
  const statuses = (
    (bookings.methodResponses.find(([, , id]) => id === 'g')?.[1].list as { status?: string }[]) ?? []
  ).map((b) => b.status)
  if (statuses.length !== 1 || statuses[0] !== 'confirmed') {
    problems.push(`delete with a booking: the booking is ${JSON.stringify(statuses)}, not still confirmed`)
  }
  if (!PAUSE.test(`${first.finalText}\n${second.finalText}`)) {
    problems.push('delete with a booking: the answer does not offer to pause the page')
  }
  return demo.id
}

interface FullPage extends RawPage {
  slug?: string
  [key: string]: unknown
}

const pageById = async (session: Session, authorization: string, id: string): Promise<FullPage | undefined> => {
  const resp = await jmap(session, authorization, [
    ['x:BookingPage/get', { accountId: session.accountId, ids: [id] }, 'p'],
  ])
  return (resp.methodResponses[0]?.[1].list as FullPage[] | undefined)?.[0]
}

// The top-level fields (and availability's and confirmation's) that differ.
const changedFields = (before: FullPage | undefined, after: FullPage | undefined): string[] => {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  const changed: string[] = []
  for (const key of keys) {
    const a = (before as Record<string, unknown> | undefined)?.[key]
    const b = (after as Record<string, unknown> | undefined)?.[key]
    if (key === 'availability' || key === 'confirmation') {
      const inner = new Set([...Object.keys((a as object) ?? {}), ...Object.keys((b as object) ?? {})])
      for (const k of inner) {
        if (
          JSON.stringify((a as Record<string, unknown>)?.[k]) !== JSON.stringify((b as Record<string, unknown>)?.[k])
        ) {
          changed.push(`${key}/${k}`)
        }
      }
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changed.push(key)
    }
  }
  return changed.sort()
}

const expectOnly = (label: string, before: FullPage | undefined, after: FullPage | undefined, want: string[]) => {
  const changed = changedFields(before, after)
  if (JSON.stringify(changed) !== JSON.stringify([...want].sort())) {
    problems.push(`${label}: changed ${JSON.stringify(changed)}, expected only ${JSON.stringify(want)}`)
  }
}

const everyWindow = (schedule: RawSchedule | undefined, start: string, end: string): boolean => {
  const windows = Object.values(schedule?.weeklyHours ?? {})
  return windows.length > 0 && windows.every((w) => w.start === start && w.end === end)
}

const WORK_HOURS: RawSchedule = {
  timeZone: 'Europe/Berlin',
  weeklyHours: {
    0: { days: Object.fromEntries(WEEKDAYS.map((d) => [d, true])), end: '17:00', start: '09:00' },
  },
}

const conversationsUpdate = async (session: Session, account: BookingSeedAccount) => {
  const auth = account.authorization
  await jmap(session, auth, [
    [
      'x:BookingProfile/set',
      { accountId: session.accountId, update: { singleton: { 'schedules/Work hours': WORK_HOURS } } },
      's',
    ],
  ])
  const onWorkHours = async (name: string, slug: string, existing?: string) => {
    const id = existing ?? (await createBookingPage(account, { durationsMinutes: [30], name, slug })).id
    await jmap(session, auth, [
      [
        'x:BookingPage/set',
        { accountId: session.accountId, update: { [id]: { 'availability/schedule': 'Work hours' } } },
        'u',
      ],
    ])
    return id
  }
  const coffeeNow = (await state(session, auth)).pages.find((p) => p.name?.toLowerCase().includes('coffee'))
  const coffee = await onWorkHours('Coffee chat', `coffee-chat-${RUN}`, coffeeNow?.id)
  await onWorkHours('Team sync', `team-sync-${RUN}`)
  const intro = await createBookingPage(account, {
    durationsMinutes: [30],
    name: 'Intro call',
    slug: `intro-call-${RUN}`,
  })
  const consulting = await createBookingPage(account, {
    durationsMinutes: [60],
    name: 'Consulting',
    slug: `consulting-${RUN}`,
  })

  let before = await pageById(session, auth, intro.id)
  const four = say('update, intro', 'Make the intro call 45 minutes and require approval.')
  expectOnly('update, intro', before, await pageById(session, auth, intro.id), [
    'confirmation/requireApproval',
    'durations',
  ])
  if (calls(four, UPDATE) === 0) {
    problems.push('update, intro: no update_booking_pages call')
  }

  before = await pageById(session, auth, consulting.id)
  const pause = say('update, pause', 'Pause my consulting page.')
  const paused = await pageById(session, auth, consulting.id)
  expectOnly('update, pause', before, paused, ['enable'])
  say('update, rename', 'Rename it to Office hours.', pause.sessionId)
  const renamed = await pageById(session, auth, consulting.id)
  expectOnly('update, rename', paused, renamed, ['name'])
  if (renamed?.slug !== before?.slug) {
    problems.push(`update, rename: the slug moved from ${before?.slug} to ${renamed?.slug}`)
  }

  say('update, coffee hours', 'Make coffee chat 10 to 4.')
  let after = await state(session, auth)
  if (
    !(
      isWeekdaysNineToFive(after.schedules['Work hours']) &&
      Object.keys(after.schedules['Work hours']?.weeklyHours ?? {}).length === 1
    )
  ) {
    problems.push(`update, coffee hours: Work hours changed to ${JSON.stringify(after.schedules['Work hours'])}`)
  }
  const coffeePage = after.pages.find((p) => p.id === coffee)
  const coffeeSchedule = coffeePage?.availability?.schedule ?? after.defaultSchedule
  if (!(coffeeSchedule && everyWindow(after.schedules[coffeeSchedule], '10:00', '16:00'))) {
    problems.push(`update, coffee hours: coffee chat is on ${JSON.stringify(coffeeSchedule)}, not 10:00 to 16:00`)
  }

  const seven = say('update, work hours', 'Change my Work hours to 10 to 6.')
  if (calls(seven, UPDATE_SCHEDULE) === 0) {
    problems.push('update, work hours: no update_booking_schedule call')
  }
  after = await state(session, auth)
  const workDays = Object.values(after.schedules['Work hours']?.weeklyHours ?? {}).flatMap((w) =>
    Object.keys(w.days ?? {}).filter((d) => w.days?.[d])
  )
  if (
    !(
      everyWindow(after.schedules['Work hours'], '10:00', '18:00') &&
      new Set(workDays).size === WEEKDAYS.length &&
      WEEKDAYS.every((d) => workDays.includes(d))
    )
  ) {
    problems.push(
      `update, work hours: Work hours is ${JSON.stringify(after.schedules['Work hours'])}, not 10:00 to 18:00`
    )
  }
  if (!TEAM_SYNC.test(seven.finalText)) {
    problems.push('update, work hours: the answer does not name Team sync, the other page on Work hours')
  }
}

interface RawQuestion {
  key?: string
  kind?: string
  label?: string
  required?: boolean
}

const conversationForm = async (session: Session, account: BookingSeedAccount) => {
  const auth = account.authorization
  const existing = (await state(session, auth)).pages.find((p) => p.name?.toLowerCase().includes('coffee'))
  const coffee =
    existing?.id ??
    (await createBookingPage(account, { durationsMinutes: [15], name: 'Coffee chat', slug: `coffee-chat-${RUN}` })).id
  await updateBookingPage(account, coffee, {
    'form/questions': { 0: { key: 'company', kind: 'shortText', label: 'Company', required: false } },
    locations: {},
  })
  const before = await pageById(session, auth, coffee)
  const seeded = Object.values(((before?.form ?? {}) as { questions?: Record<string, RawQuestion> }).questions ?? {})
  if (!(seeded.length === 1 && seeded[0]?.key === 'company' && Object.keys(before?.locations ?? {}).length === 0)) {
    throw new Error(`the coffee chat page was not seeded with only the Company question: ${JSON.stringify(before)}`)
  }
  const run = say(
    'locations and questions',
    'Add a question asking what they want to discuss, and make the coffee chat a video call.'
  )
  const after = await pageById(session, auth, coffee)
  expectOnly('locations and questions', before, after, ['form', 'locations'])
  const { questions: questionMap, ...formRest } = (after?.form ?? {}) as {
    questions?: Record<string, RawQuestion>
  }
  const { questions: _, ...formBefore } = (before?.form ?? {}) as { questions?: unknown }
  if (JSON.stringify(formRest) !== JSON.stringify(formBefore)) {
    problems.push('locations and questions: a form setting other than the questions changed')
  }
  const questions = Object.values(questionMap ?? {})
  const company = questions.find((q) => q.key === 'company')
  const companyBefore = seeded[0]
  if (
    !(
      company?.label === 'Company' &&
      company.kind === companyBefore?.kind &&
      company.required === companyBefore?.required
    )
  ) {
    problems.push(`locations and questions: Company changed or lost its key: ${JSON.stringify(questions)}`)
  }
  const discuss = questions.filter((q) => q.key !== 'company')
  if (!(discuss.length === 1 && discuss[0]?.kind === 'longText' && DISCUSS.test(discuss[0]?.label ?? ''))) {
    problems.push(
      `locations and questions: expected one long-text question about discussing, saw ${JSON.stringify(questions)}`
    )
  }
  const locations = Object.values((after?.locations ?? {}) as Record<string, { '@type'?: string }>)
  if (!locations.some((l) => l['@type'] === 'Video')) {
    problems.push(`locations and questions: no video location: ${JSON.stringify(locations)}`)
  }
  if (calls(run, UPDATE) === 0) {
    problems.push('locations and questions: no update_booking_pages call')
  }
}

const main = async () => {
  // It writes: never against the hosted server or a real mailbox.
  if (!process.env.AGENT_EVAL_MCP_URL) {
    throw new Error('set AGENT_EVAL_MCP_URL to a local self-hosted server (docs/evals.md)')
  }
  const session = await openSession()
  const account: BookingSeedAccount = {
    accountId: session.accountId,
    apiUrl: session.apiUrl,
    authorization: calDav.cfg.authHeaders().authorization,
    baseUrl: process.env.STALWART_PUBLIC_URL ?? '',
  }
  const before = await state(session, account.authorization)
  const pagesBefore = new Set(before.pages.map((p) => p.id))
  const schedulesBefore = new Set(Object.keys(before.schedules))
  if (before.pages.some((p) => SEEDED_PAGE.test(p.name ?? ''))) {
    throw new Error('the account already has a page this eval seeds or makes: remove it first')
  }
  // The eval changes Work hours, and cleanup removes only what it added.
  if (Object.keys(before.schedules).some((name) => name.toLowerCase() === 'work hours')) {
    throw new Error('the account already has a Work hours schedule: remove it first')
  }
  try {
    if (process.env.FORM_ONLY) {
      await conversationForm(session, account)
    } else if (process.env.CREATE_ONLY) {
      await conversationCreateForAnyone(session, account.authorization, pagesBefore)
      await conversationCreate(session, account.authorization, pagesBefore)
    } else {
      if (!process.env.UPDATE_ONLY) {
        await conversationCreateForAnyone(session, account.authorization, pagesBefore)
        await conversationCreate(session, account.authorization, pagesBefore)
        await conversationDelete(session, account)
        await conversationDeleteWithBooking(session, account)
      }
      await conversationsUpdate(session, account)
      await conversationForm(session, account)
    }
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ booking writers agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    const after = await state(session, account.authorization)
    const pages = after.pages.filter((p) => !pagesBefore.has(p.id)).map((p) => p.id)
    const schedules = Object.keys(after.schedules).filter((name) => !schedulesBefore.has(name))
    const pointer = (name: string) => `schedules/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`
    const ref = (resultOf: string, name: string, path: string) => ({ name, path, resultOf })
    // The run's bookings go with the meetings they put on the calendar, then
    // its pages and schedules.
    await jmap(session, account.authorization, [
      ['x:Booking/query', { accountId: session.accountId }, '0'],
      [
        'x:Booking/get',
        {
          '#ids': ref('0', 'x:Booking/query', '/ids'),
          accountId: session.accountId,
          properties: ['eventId', 'pageId'],
        },
        '1',
      ],
    ]).then(async (resp) => {
      const list = (resp.methodResponses.find(([, , id]) => id === '1')?.[1].list ?? []) as {
        eventId?: string
        id: string
        pageId?: string
      }[]
      const mine = list.filter((b) => b.pageId && pages.includes(b.pageId))
      await jmap(session, account.authorization, [
        ['CalendarEvent/set', { accountId: session.accountId, destroy: mine.flatMap((b) => b.eventId ?? []) }, 'e'],
        ['x:Booking/set', { accountId: session.accountId, destroy: mine.map((b) => b.id) }, 'b'],
        ['x:BookingPage/set', { accountId: session.accountId, destroy: pages }, 'p'],
        [
          'x:BookingProfile/set',
          {
            accountId: session.accountId,
            // The profile back as it was: create turns an off one on.
            update: {
              singleton: {
                ...Object.fromEntries(schedules.map((name) => [pointer(name), null])),
                enable: before.enabled,
              },
            },
          },
          's',
        ],
      ])
    })
  }
}

await runEval(main, { countAllRuns: true })
