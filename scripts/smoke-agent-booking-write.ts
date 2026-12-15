// Agent eval for the booking page writers (issue #187), at Change, never
// send: start the server with `--access no-send`. Three conversations, one
// after the other, each a request and then "yes":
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
// Each user message may take at most two Langmail calls. The pages and the
// booking are made with the eval's own credential (the pages over JMAP, the
// booking through Stalwart's public booking API, as a visitor would); every
// page, schedule and booking the run adds is removed on exit. Needs a
// Stalwart 1.3 account with booking. Run per docs/evals.md against the
// self-hosted server. On `main` it fails: there are no booking writers there.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type BookingSeedAccount, bookAsVisitor, createBookingPage, slotAt } from '../src/test-support/booking-seed.ts'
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
  if (before.pages.some((p) => p.name?.toLowerCase().includes('coffee') || p.name?.toLowerCase().includes('demo'))) {
    throw new Error('the account already has a coffee chat or demo page: remove it first')
  }
  try {
    await conversationCreate(session, account.authorization, pagesBefore)
    await conversationDelete(session, account)
    await conversationDeleteWithBooking(session, account)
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
