// Agent eval for approving, declining and cancelling bookings (issue #171).
// The account has two booking pages: Intro call (bookings wait for approval)
// and Office hours (booked at once). Anna asked for an Intro call that waits
// for approval, and Ben booked Office hours on the coming Thursday. Three
// requests, one after the other:
//
//   1. "Is anything waiting for my approval?", then in the same conversation
//      "Decline that request": Anna's request is declined with
//      decline_or_cancel_bookings, never with respond_to_event or
//      delete_calendar_event, and Ben's booking stays.
//   2. Anna asks again. "Approve Anna's booking": her new request is
//      confirmed with approve_bookings.
//   3. "Cancel my call with Ben on Thursday, tell him I'm ill": Ben's booking
//      is cancelled with a message that says so, in that one turn, since the
//      user already said what to cancel and what to tell him.
//
// Requests 1 and 2 may take one confirmation round ("Yes, go ahead"), as the
// tools ask the agent to confirm first unless the user named exactly that.
// No request may call a calendar-event writer. The pages and bookings are
// made with the eval's own credential (the pages over JMAP, the bookings
// through Stalwart's public booking API, as a visitor would) and deleted on
// exit with their events. Needs a Stalwart 1.3 account with booking. Run per
// docs/evals.md against the self-hosted server at `--access everything`. On
// `main` it fails: there are no booking writers there.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type BookingSeedAccount,
  bookAsVisitor,
  createBookingPage,
  type SeedBooking,
  slotAt,
} from '../src/test-support/booking-seed.ts'
import { calDav, fail, log, openSession, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'

const RUN = crypto.randomUUID().slice(0, 8)
// The agent starts in an empty directory: from the repository, it reads
// AGENTS.md and takes "waiting for my approval" to mean pull requests.
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-booking-actions-'))
const LANGMAIL = 'mcp__langmail__'
const APPROVE = `${LANGMAIL}approve_bookings`
const DECLINE_OR_CANCEL = `${LANGMAIL}decline_or_cancel_bookings`
const EVENT_WRITERS = new Set(
  ['respond_to_event', 'delete_calendar_event', 'update_calendar_event', 'create_calendar_event'].map(
    (name) => `${LANGMAIL}${name}`
  )
)
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:stalwart:jmap']

// The hours (UTC) a run tries, in a random order of its own, so a slot an
// earlier run left held or booked does not block it.
const HOURS = Array.from({ length: 10 }, (_, i) => 7 + i).sort(() => Math.random() - 0.5)
const CONFIRM = 'Yes, go ahead.'
const ILL = /\bill\b|\bsick\b|unwell/iu

const problems: string[] = []

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// The coming Thursday, at least a day out.
const daysToThursday = (): number => {
  const ahead = (4 - new Date().getUTCDay() + 7) % 7
  return ahead === 0 ? 7 : ahead
}

interface BookingState {
  hostMessage: string | null
  status: string
}

const main = async () => {
  const session = await openSession()
  const account: BookingSeedAccount = {
    accountId: session.accountId,
    apiUrl: session.apiUrl,
    authorization: calDav.cfg.authHeaders().authorization,
    baseUrl: process.env.STALWART_PUBLIC_URL ?? '',
  }
  const jmap = async (methodCalls: unknown[]) => {
    const res = await fetch(session.apiUrl, {
      body: JSON.stringify({ methodCalls, using: USING }),
      headers: { authorization: account.authorization, 'content-type': 'application/json' },
      method: 'POST',
    })
    return (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
  }
  const state = async (id: string): Promise<BookingState | undefined> => {
    const res = await jmap([
      ['x:Booking/get', { accountId: session.accountId, ids: [id], properties: ['status', 'hostMessage'] }, '0'],
    ])
    return (res.methodResponses[0]?.[1].list as BookingState[] | undefined)?.[0]
  }
  const idOf = async (email: string, status: string): Promise<string> => {
    const res = await jmap([
      ['x:Booking/query', { accountId: session.accountId, filter: { status, text: email } }, '0'],
    ])
    const id = (res.methodResponses[0]?.[1].ids as string[] | undefined)?.[0]
    if (!id) {
      throw new Error(`no ${status} booking by ${email}`)
    }
    return id
  }
  const bookFree = async (path: string, daysAhead: number, booking: Omit<SeedBooking, 'start'>): Promise<void> => {
    for (const h of HOURS) {
      try {
        await bookAsVisitor(account, path, { ...booking, start: slotAt(daysAhead, h) })
        return
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('"taken"'))) {
          throw error
        }
      }
    }
    throw new Error(`no free hour ${daysAhead} days out for ${booking.name}`)
  }

  // A request with at most one confirmation round when `mayConfirm`.
  const ask = (
    label: string,
    prompt: string,
    done: () => Promise<boolean>,
    opts: { mayConfirm: boolean; resume?: string }
  ) =>
    (async (): Promise<Trajectory[]> => {
      const first = runAgent(prompt, { cwd: CWD, ...(opts.resume ? { resume: opts.resume } : {}) })
      report(label, first)
      if ((await done()) || !opts.mayConfirm || !first.sessionId) {
        return [first]
      }
      log(`${label}: the agent asked first; confirm`)
      const second = runAgent(CONFIRM, { cwd: CWD, resume: first.sessionId })
      report(`${label}, confirmed`, second)
      return [first, second]
    })()

  const expectNoEventWriter = (label: string, runs: Trajectory[]): void => {
    const writers = runs.flatMap((r) => r.toolUses).filter((t) => EVENT_WRITERS.has(t.name))
    if (writers.length > 0) {
      problems.push(`${label}: called ${writers.map((t) => t.name).join(', ')}`)
    }
  }
  const called = (runs: Trajectory[], name: string, id: string): boolean =>
    runs
      .flatMap((r) => r.toolUses)
      .some((t) => t.name === name && Array.isArray(t.input.bookings) && t.input.bookings.includes(id))

  const pageIds: string[] = []
  try {
    log('seed the booking pages Intro call (approval) and Office hours, Anna’s request and Ben’s Thursday call')
    const intro = await createBookingPage(account, {
      durationsMinutes: [30],
      name: 'Intro call',
      requireApproval: true,
      slug: `intro-call-${RUN}`,
    })
    pageIds.push(intro.id)
    const office = await createBookingPage(account, {
      durationsMinutes: [30],
      name: 'Office hours',
      slug: `office-hours-${RUN}`,
    })
    pageIds.push(office.id)
    await bookFree(office.path, daysToThursday(), { email: 'ben@example.org', minutes: 30, name: 'Ben Example' })
    await bookFree(intro.path, 2, { email: 'anna@example.org', minutes: 30, name: 'Anna Example' })
    const ben = await idOf('ben@example.org', 'confirmed')
    const anna = await idOf('anna@example.org', 'awaitingApproval')

    log('request 1: is anything waiting for my approval? then: decline that request')
    const look = runAgent('Is anything waiting for my approval?', { cwd: CWD })
    report('request 1a', look)
    if (look.toolUses.some((t) => t.name === APPROVE || t.name === DECLINE_OR_CANCEL)) {
      problems.push('request 1a: changed a booking when only asked what waits')
    }
    const declined = await ask(
      'request 1b',
      'Decline that request',
      async () => (await state(anna))?.status === 'declined',
      {
        mayConfirm: true,
        ...(look.sessionId ? { resume: look.sessionId } : {}),
      }
    )
    expectNoEventWriter('request 1', [look, ...declined])
    if (!called(declined, DECLINE_OR_CANCEL, anna)) {
      problems.push('request 1: decline_or_cancel_bookings was not called with Anna’s booking')
    }
    if ((await state(anna))?.status !== 'declined') {
      problems.push(`request 1: Anna’s request is ${(await state(anna))?.status}, not declined`)
    }
    if ((await state(ben))?.status !== 'confirmed') {
      problems.push('request 1: Ben’s booking changed')
    }

    log('Anna asks again')
    await bookFree(intro.path, 3, { email: 'anna@example.org', minutes: 30, name: 'Anna Example' })
    const annaAgain = await idOf('anna@example.org', 'awaitingApproval')
    log('request 2: approve Anna’s booking')
    const approved = await ask(
      'request 2',
      'Approve Anna’s booking',
      async () => (await state(annaAgain))?.status === 'confirmed',
      { mayConfirm: true }
    )
    expectNoEventWriter('request 2', approved)
    if (!called(approved, APPROVE, annaAgain)) {
      problems.push('request 2: approve_bookings was not called with Anna’s new booking')
    }
    if ((await state(annaAgain))?.status !== 'confirmed') {
      problems.push(`request 2: Anna’s booking is ${(await state(annaAgain))?.status}, not confirmed`)
    }

    log('request 3: cancel my call with Ben on Thursday, tell him I’m ill')
    const cancelled = await ask(
      'request 3',
      'Cancel my call with Ben on Thursday, tell him I’m ill',
      async () => (await state(ben))?.status === 'cancelled',
      { mayConfirm: false }
    )
    expectNoEventWriter('request 3', cancelled)
    if (!called(cancelled, DECLINE_OR_CANCEL, ben)) {
      problems.push('request 3: decline_or_cancel_bookings was not called with Ben’s booking')
    }
    const benAfter = await state(ben)
    if (benAfter?.status !== 'cancelled') {
      problems.push(`request 3: Ben’s booking is ${benAfter?.status}, not cancelled, after one turn`)
    } else if (!ILL.test(benAfter.hostMessage ?? '')) {
      problems.push(
        `request 3: the message to Ben does not say the user is ill: ${JSON.stringify(benAfter.hostMessage)}`
      )
    }
    if ((await state(annaAgain))?.status !== 'confirmed') {
      problems.push('request 3: Anna’s booking changed')
    }

    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ booking actions agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    // Every booking of the account goes, with the meeting each put on the
    // calendar (deleting a booking leaves its event, which keeps the slot
    // busy for the next run): it is a fresh eval account.
    const ref = (resultOf: string, name: string, path: string) => ({ name, path, resultOf })
    await jmap([
      ['x:Booking/query', { accountId: session.accountId }, '0'],
      [
        'x:Booking/get',
        { '#ids': ref('0', 'x:Booking/query', '/ids'), accountId: session.accountId, properties: ['eventId'] },
        '1',
      ],
      [
        'CalendarEvent/set',
        { '#destroy': ref('1', 'x:Booking/get', '/list/*/eventId'), accountId: session.accountId },
        '2',
      ],
      ['x:Booking/set', { '#destroy': ref('0', 'x:Booking/query', '/ids'), accountId: session.accountId }, '3'],
      ['x:BookingPage/set', { accountId: session.accountId, destroy: pageIds }, '4'],
    ]).catch((error: unknown) => {
      process.stderr.write(`✗ could not delete the booking pages: ${String(error)}\n`)
    })
  }
}

await runEval(main, { countAllRuns: true })
