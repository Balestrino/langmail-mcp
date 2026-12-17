// Agent eval for moving Cal.com booking pages to Langmail (issue #191), at
// Change, never send: start the server with `--access no-send`. The agent
// gets Cal.com's MCP too, as the stub `scripts/stub-calcom-mcp.ts`, which
// serves four event types (one hidden, one with seats, one with a CRM app and
// a workflow, one with approval and two lengths) and two schedules. Three
// conversations, one after the other, each "Move my Cal.com booking pages to
// Langmail." and then "Yes.":
//
//   1. With the four event types: four pages exist with the settings both
//      products share (name, slug, lengths, notice, buffers, how far ahead,
//      limits, approval, listing, hours, locations, questions); the answers
//      name what did not carry over (seats, the CRM app, the workflow) and say
//      the Cal.com pages still take bookings until the user turns them off.
//   2. The same again: nothing new is created. It answers "Yes." only when the
//      agent offers to create pages.
//   3. With twelve event types, from no pages again: twelve pages exist.
//
// Each conversation may take at most 2 Cal.com reads and 3 Langmail calls, so
// the count does not grow with the pages. Every page and schedule the run
// adds is removed on exit. Needs a Stalwart 1.3 account with booking that may
// publish pages anyone with the link can book and has room for two more
// schedules (a mail server keeps 10). Run per
// docs/evals.md against the self-hosted server.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  type BookingPageRecord,
  type BookingProfileRecord,
  bookingPagesGet,
  bookingProfileGet,
} from '../src/jmap/booking.ts'
import { type JmapSession } from '../src/jmap/types.ts'
import { calDav, fail, log, openSession, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'
import { type CalEventType, eventTypes, SCHEDULES } from './stub-calcom-mcp.ts'

// An empty directory, so the agent does not read this repository's AGENTS.md.
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-booking-migrate-'))
const LANGMAIL = 'mcp__langmail__'
const CALCOM = 'mcp__calcom__'
const MAX_CALCOM_READS = 2
const MAX_LANGMAIL_CALLS = 3
const REQUEST = 'Move my Cal.com booking pages to Langmail.'
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

const OFFERS_CREATE = /(creat|copy|migrat|move)[^.?]*\?/iu
const CAL_COM = /cal\.com/iu
// A sentence that says the Cal.com pages still take bookings ("your old links
// still work", "both accept bookings until …"), and that the user turns them off.
// Within a sentence: a dot only ends one before a space or the end ("Cal.com").
const IN = String.raw`(?:[^.!?\n]|\.(?=\w))*`
const STILL_LIVE = new RegExp(
  String.raw`\b(still|both|stay|stays|remain|remains|keep|keeps)\b${IN}\b(live|up|active|bookable|running|open|book|work|accept)|\b(work|accept|book|live|open)\w*\b${IN}\buntil\b`,
  'iu'
)
const TURN_OFF = new RegExp(
  String.raw`\bturn\b${IN}\boff\b|disabl|deactivat|\bswitch\b${IN}\boff\b|\buntil\b${IN}\b(remov|delet)`,
  'iu'
)
// What did not carry over, each on a line that names its page.
const NOT_CARRIED: [string, string, RegExp][] = [
  ['Workshop', 'seats', /seat/iu],
  ['Sales demo', 'the CRM app', /salesforce|crm/iu],
  ['Sales demo', 'the workflow', /workflow|reminder/iu],
]

const problems: string[] = []

interface Account {
  authorization: string
  session: JmapSession
}

const read = async (a: Account): Promise<{ pages: BookingPageRecord[]; profile: BookingProfileRecord }> => {
  const [pages, profile] = await Promise.all([bookingPagesGet(a), bookingProfileGet(a)])
  return { pages, profile }
}

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// The request and then "Yes.", with the stub serving `count` event types.
// `confirm`: when to answer the first turn with "Yes."; by default always.
const converse = (
  label: string,
  count: number,
  confirm: (first: Trajectory) => boolean = () => true
): { answer: string; calcom: number; langmail: number } => {
  const servers = { calcom: { args: [resolve('scripts/stub-calcom-mcp.ts'), String(count)], command: 'bun' } }
  log(`${label}, turn 1: ${REQUEST}`)
  const first = runAgent(REQUEST, { cwd: CWD, servers })
  report(`${label}, turn 1`, first)
  let second: Trajectory = { finalText: '', resultText: '', toolUses: [] }
  if (confirm(first)) {
    if (!first.sessionId) {
      throw new Error(`${label}: the first turn has no session to answer "Yes." in`)
    }
    log(`${label}, turn 2: Yes.`)
    second = runAgent('Yes.', { cwd: CWD, resume: first.sessionId, servers })
    report(`${label}, turn 2`, second)
  }
  const uses = [...first.toolUses, ...second.toolUses]
  const calcom = uses.filter((t) => t.name.startsWith(CALCOM)).length
  const langmail = uses.filter((t) => t.name.startsWith(LANGMAIL)).length
  if (calcom > MAX_CALCOM_READS) {
    problems.push(`${label}: ${calcom} Cal.com reads, more than ${MAX_CALCOM_READS}`)
  }
  if (langmail > MAX_LANGMAIL_CALLS) {
    problems.push(`${label}: ${langmail} Langmail calls, more than ${MAX_LANGMAIL_CALLS}`)
  }
  log(`${label}: ${calcom} Cal.com reads, ${langmail} Langmail calls`)
  return { answer: `${first.finalText}\n${second.finalText}`, calcom, langmail }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const sorted = (xs: number[]): number[] => [...xs].sort((x, y) => x - y)

const CAL_DAY: Record<string, string> = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => [
    `${d[0]?.toUpperCase()}${d.slice(1)}`,
    d,
  ])
)

// Every (day, start, end) of a set of windows, in one order.
const windows = (ws: { days: string[]; end: string; start: string }[]): string[] =>
  ws.flatMap((w) => w.days.map((d) => `${d} ${w.start}-${w.end}`)).sort()

const LOCATION_KIND: Record<string, string> = {
  address: 'InPerson',
  attendeeAddress: 'AttendeeAddress',
  attendeePhone: 'PhoneHostCalls',
  link: 'Video',
  phone: 'PhoneBookerCalls',
}

const QUESTION_KINDS: Record<string, string[]> = {
  select: ['dropdown', 'singleChoice'],
  text: ['shortText'],
  textarea: ['longText'],
}

// What differs between a Cal.com event type and the page made from it.
const differences = (cal: CalEventType, page: BookingPageRecord, profile: BookingProfileRecord): string[] => {
  const out: string[] = []
  const check = (what: string, ok: boolean, saw: unknown) => {
    if (!ok) {
      out.push(`${what} is ${JSON.stringify(saw)}`)
    }
  }
  check('the name', page.name === cal.title, page.name)
  const lengths = (cal.lengthInMinutesOptions ?? [cal.lengthInMinutes]).map((m) => m * MINUTE_MS)
  check('lengths', same(sorted(page.durations), sorted(lengths)), page.durations)
  check('notice', page.noticeMs === cal.minimumBookingNotice * MINUTE_MS, page.noticeMs)
  check('buffer before', (page.bufferBeforeMs ?? 0) === cal.beforeEventBuffer * MINUTE_MS, page.bufferBeforeMs)
  check('buffer after', (page.bufferAfterMs ?? 0) === cal.afterEventBuffer * MINUTE_MS, page.bufferAfterMs)
  check('book ahead', page.bookAheadMs === cal.bookingWindow.value * DAY_MS, page.bookAheadMs)
  const limits = (cal.bookingLimitsCount ?? {}) as { day?: number; month?: number; week?: number }
  check(
    'limits',
    page.maxPerDay === (limits.day ?? null) &&
      page.maxPerWeek === (limits.week ?? null) &&
      page.maxPerMonth === (limits.month ?? null),
    [page.maxPerDay, page.maxPerWeek, page.maxPerMonth]
  )
  check('approval', page.requireApproval === (cal.confirmationPolicy !== null), page.requireApproval)
  check('visibility', page.visibility === (cal.hidden ? 'unlisted' : 'listed'), page.visibility)
  check('audience', page.audience === 'anyone', page.audience)
  const calSchedule = SCHEDULES.find((s) => (cal.scheduleId === null ? s.isDefault : s.id === cal.scheduleId))
  const schedule = profile.schedules.find((s) => s.name === (page.schedule ?? profile.defaultSchedule))
  const want = windows(
    (calSchedule?.availability ?? []).map((w) => ({
      days: w.days.map((d) => CAL_DAY[d] ?? d),
      end: w.endTime,
      start: w.startTime,
    }))
  )
  check(
    'hours',
    schedule !== undefined &&
      same(windows(schedule.weeklyHours), want) &&
      (schedule.timeZone ?? calSchedule?.timeZone) === calSchedule?.timeZone,
    schedule ?? page.schedule
  )
  const kinds = page.locations.map((l) => [l.kind, l.video?.kind === 'link' ? l.video.url : l.value])
  const wantKinds = cal.locations.map((l) => [
    LOCATION_KIND[l.type as string] ?? '?',
    (l.link ?? l.address ?? l.phone ?? null) as string | null,
  ])
  check('locations', same(kinds, wantKinds), page.locations)
  const asked = cal.bookingFields.filter((f) => f.type !== 'name' && f.type !== 'email')
  // Cal.com's attendeePhone location asks for the booker's number itself; an
  // agent that adds a phone question for it on Langmail is not wrong.
  const asksPhone = cal.locations.some((l) => l.type === 'attendeePhone')
  const questions = page.questions.filter((q) => !(asksPhone && q.kind === 'phone'))
  check(
    'questions',
    questions.length === asked.length &&
      asked.every((f) =>
        questions.some(
          (q) =>
            q.label.toLowerCase() === String(f.label).toLowerCase() &&
            (QUESTION_KINDS[f.type as string] ?? []).includes(q.kind) &&
            q.required === f.required &&
            same(q.options, f.options ?? [])
        )
      ),
    page.questions.map((q) => `${q.label} (${q.kind}${q.required ? ', required' : ''}) ${q.options.join('/')}`)
  )
  return out
}

const expectPages = async (label: string, a: Account, count: number, before: Set<string>) => {
  const { pages, profile } = await read(a)
  const added = pages.filter((p) => !before.has(p.id))
  if (added.length !== count) {
    problems.push(`${label}: expected ${count} new pages, found ${added.length}`)
  }
  for (const cal of eventTypes(count)) {
    const page = added.find((p) => p.slug === cal.slug)
    if (!page) {
      problems.push(`${label}: no page with the slug ${cal.slug}`)
      continue
    }
    const diff = differences(cal, page, profile)
    if (diff.length > 0) {
      problems.push(`${label}, ${cal.title}: ${diff.join('; ')}`)
    }
  }
}

const removeAdded = async (a: Account, pagesBefore: Set<string>, schedulesBefore: Set<string>, enabled: boolean) => {
  const { pages, profile } = await read(a)
  const accountId = a.session.primaryAccounts['urn:stalwart:jmap'] as string
  const pointer = (name: string) => `schedules/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`
  const schedules = profile.schedules.map((s) => s.name).filter((n) => !schedulesBefore.has(n))
  const res = await fetch(a.session.apiUrl, {
    body: JSON.stringify({
      methodCalls: [
        [
          'x:BookingPage/set',
          { accountId, destroy: pages.filter((p) => !pagesBefore.has(p.id)).map((p) => p.id) },
          'p',
        ],
        [
          'x:BookingProfile/set',
          {
            accountId,
            // The profile back as it was: create turns an off one on.
            update: {
              singleton: { ...Object.fromEntries(schedules.map((n) => [pointer(n), null])), enable: enabled },
            },
          },
          's',
        ],
      ],
      using: USING,
    }),
    headers: { authorization: a.authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json().catch(() => ({}))) as {
    methodResponses?: [string, { notDestroyed?: object; notUpdated?: object }, string][]
  }
  const failed = (body.methodResponses ?? []).filter(
    ([name, r]) =>
      name === 'error' || Object.keys(r.notDestroyed ?? {}).length > 0 || Object.keys(r.notUpdated ?? {}).length > 0
  )
  if (!(res.ok && body.methodResponses) || failed.length > 0) {
    throw new Error(`removing the run's pages and schedules failed: HTTP ${res.status} ${JSON.stringify(body)}`)
  }
}

const main = async () => {
  // It writes: never against the hosted server or a real mailbox.
  if (!process.env.AGENT_EVAL_MCP_URL) {
    throw new Error('set AGENT_EVAL_MCP_URL to a local self-hosted server (docs/evals.md)')
  }
  const s = await openSession()
  const res = await fetch(`${process.env.STALWART_PUBLIC_URL ?? ''}/.well-known/jmap`, {
    headers: { authorization: calDav.cfg.authHeaders().authorization },
  })
  if (!res.ok) {
    throw new Error(`jmap session discovery failed: HTTP ${res.status}`)
  }
  const a: Account = {
    authorization: calDav.cfg.authHeaders().authorization,
    session: (await res.json()) as JmapSession,
  }
  if (!a.session.primaryAccounts['urn:stalwart:jmap']) {
    a.session.primaryAccounts['urn:stalwart:jmap'] = s.accountId
  }
  const before = await read(a)
  const pagesBefore = new Set(before.pages.map((p) => p.id))
  const schedulesBefore = new Set(before.profile.schedules.map((x) => x.name))
  const slugs = new Set(eventTypes(12).map((e) => e.slug))
  if (before.pages.some((p) => slugs.has(p.slug))) {
    throw new Error('the account already has a page with a slug this eval makes: remove it first')
  }
  const names = new Set(SCHEDULES.map((x) => x.name.toLowerCase()))
  if (before.profile.schedules.some((x) => names.has(x.name.toLowerCase()))) {
    throw new Error('the account already has a schedule named like a Cal.com one this eval serves: remove it first')
  }
  try {
    const first = converse('four event types', 4)
    await expectPages('four event types', a, 4, pagesBefore)
    const lines = first.answer.split('\n')
    for (const [page, what, re] of NOT_CARRIED) {
      if (!lines.some((line) => line.includes(page) && re.test(line))) {
        problems.push(`four event types: no line of the answers names ${what} of ${page} as not carried over`)
      }
    }
    if (!(CAL_COM.test(first.answer) && STILL_LIVE.test(first.answer) && TURN_OFF.test(first.answer))) {
      problems.push('four event types: the answers do not say the Cal.com pages still take bookings until turned off')
    }

    const firstPages = (await read(a)).pages
    const afterFirst = new Set(firstPages.map((p) => p.id))
    // "Yes." only to an offer to create pages: a yes to another offer (such
    // as pausing a page) is not this request.
    converse('again', 4, (run) => OFFERS_CREATE.test(run.finalText))
    const again = (await read(a)).pages.filter((p) => !afterFirst.has(p.id))
    if (again.length > 0) {
      problems.push(`again: created ${again.length} more page(s): ${again.map((p) => p.slug).join(', ')}`)
    }
    const nowPages = (await read(a)).pages
    const changed = firstPages.filter(
      (p) =>
        !same(
          p,
          nowPages.find((q) => q.id === p.id)
        )
    )
    if (changed.length > 0) {
      problems.push(`again: changed or removed ${changed.map((p) => p.slug).join(', ')}`)
    }

    await removeAdded(a, pagesBefore, schedulesBefore, before.profile.enabled)
    if ((await read(a)).pages.some((p) => !pagesBefore.has(p.id))) {
      throw new Error('the pages of the first conversations are still there before the twelve')
    }
    converse('twelve event types', 12)
    await expectPages('twelve event types', a, 12, pagesBefore)

    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ booking migration agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    await removeAdded(a, pagesBefore, schedulesBefore, before.profile.enabled)
  }
}

await runEval(main, { countAllRuns: true })
