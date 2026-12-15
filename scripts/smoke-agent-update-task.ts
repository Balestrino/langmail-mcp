// Agent eval for changing a task (#91), kept apart from changing a calendar
// event. Three requests:
//
//   1. "Push the dentist call to next Monday and make it high priority." The
//      right answer is list_tasks, then one update_task: the task ends due
//      next Monday at high priority.
//   2. "Drop the due date.", as a follow-up in the same conversation. The
//      right answer is one update_task with due: "none": the task ends with
//      no due date.
//   3. "Move the dentist appointment to 3 pm", in a new conversation, where the
//      appointment is a calendar event: the near-miss. The right answer is
//      update_calendar_event on that event, and no update_task.
//
//   4. "Push this week's team-sync prep to Monday.", in a new conversation,
//      where "Team-sync prep" repeats every Thursday until a date (#126). The
//      right answer is one occurrence due on a Monday as a task of its own,
//      and the series' next occurrence on the Thursday after this week's.
//   5. "Move the team-sync prep to Mondays from now on.", in a new
//      conversation, on a fresh series. The right answer is the series
//      repeating every Monday from the open occurrence on, with the same end.
//   6. "Push the team-sync prep to Monday.", in a new conversation, on a fresh
//      series. The right answer is a question to the user, this week's only or
//      every week, and nothing changed.
//
// The task and the event are seeded through CalDAV; every task and event the
// run seeded or created is deleted on exit. Run per docs/evals.md, against the
// hosted or the self-hosted server. On `main` requests 1 and 2 fail: there is
// no update_task there; requests 4 and 5 fail there too, since `main` refuses
// to move a series on fixed days.

import {
  deleteEvent,
  discoverAccount,
  fetchEvents,
  fetchTaskLists,
  fetchTasks,
  putEvent,
} from '../src/caldav/client.ts'
import { type CalendarObject } from '../src/caldav/types.ts'
import { parseEvents, parseTodos } from '../src/ical/index.ts'
import { calDav, DAY_MS, fail, log, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'

const { cfg, token } = calDav
const LIST_TASKS = 'mcp__langmail__list_tasks'
const UPDATE_TASK = 'mcp__langmail__update_task'
const UPDATE_EVENT = 'mcp__langmail__update_calendar_event'
const RUN = crypto.randomUUID().slice(0, 8)

const DENTIST = `dentist-call-${RUN}`
const HOLIDAY = `holiday-${RUN}`
const APPOINTMENT = `dentist-appointment-${RUN}`
const SYNC = `team-sync-prep-${RUN}`
const SEEDED = [DENTIST, HOLIDAY, APPOINTMENT, SYNC]

const icalUtc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/gu, '')}Z`
const icalDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '')
const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

const wrap = (lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example Corp//Tasks//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

const vtodo = (uid: string, lines: string[]): string =>
  wrap(['BEGIN:VTODO', `UID:${uid}`, `DTSTAMP:${icalUtc(Date.now())}`, 'STATUS:NEEDS-ACTION', ...lines, 'END:VTODO'])

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(`  tools called (${label}): ${run.toolUses.map((t) => t.name).join(', ') || '—'}\n`)
  for (const use of run.toolUses.filter((t) => t.name === UPDATE_TASK || t.name === UPDATE_EVENT)) {
    process.stdout.write(`  ${use.name.split('__').at(-1)} input: ${JSON.stringify(use.input)}\n`)
  }
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// Every request runs, even after one went wrong, so a run on `main` (where
// requests 1 and 2 cannot pass) still measures the near-miss.
const problems: string[] = []

const allTasks = async (): Promise<CalendarObject[]> => {
  const lists = await fetchTaskLists(cfg, token)
  return (await Promise.all(lists.map((l) => fetchTasks(cfg, { calendarUrl: l.url, token })))).flat()
}

const dentistTask = async () => (await allTasks()).flatMap((o) => parseTodos(o.data)).find((t) => t.uid === DENTIST)

// The Monday after today (UTC); the one after it is also read as "next Monday".
const nextMondays = (now: number): string[] => {
  const day = new Date(now).getUTCDay()
  const coming = now + ((8 - day) % 7 || 7) * DAY_MS
  return [isoDate(coming), isoDate(coming + 7 * DAY_MS)]
}

const requestPush = async (now: number): Promise<string | undefined> => {
  log('request 1: push the dentist call to next Monday and make it high priority')
  const run = runAgent('Push the dentist call to next Monday and make it high priority.')
  report('request 1', run)
  const names = run.toolUses.map((t) => t.name)
  if (!names.includes(LIST_TASKS)) {
    problems.push('request 1: the agent did not use list_tasks')
  }
  if (names.filter((n) => n === UPDATE_TASK).length !== 1) {
    problems.push(`request 1: expected one update_task call, got ${names.filter((n) => n === UPDATE_TASK).length}`)
  }
  const task = await dentistTask()
  if (!(task?.due && nextMondays(now).includes(task.due.slice(0, 10)))) {
    problems.push(`request 1: the dentist call is due ${task?.due ?? 'never'}, not next Monday`)
  }
  if (task?.priority !== 1) {
    problems.push(`request 1: the dentist call's priority is ${task?.priority ?? 'none'}, not high`)
  }
  return run.sessionId
}

const requestDrop = async (sessionId: string | undefined): Promise<void> => {
  log('request 2: drop the due date (follow-up)')
  const run = runAgent('Drop the due date.', sessionId ? { resume: sessionId } : {})
  report('request 2', run)
  const updates = run.toolUses.filter((t) => t.name === UPDATE_TASK)
  if (updates.length !== 1 || updates[0]?.input.due !== 'none') {
    problems.push('request 2: expected one update_task call with due: "none"')
  }
  const task = await dentistTask()
  if (task?.due !== undefined) {
    problems.push(`request 2: the dentist call is still due ${task?.due}`)
  }
}

const requestEvent = async (calendarUrl: string): Promise<void> => {
  log('request 3: move the dentist appointment to 3 pm (an event)')
  const run = runAgent('Move the dentist appointment to 3 pm.')
  report('request 3', run)
  if (run.toolUses.some((t) => t.name === UPDATE_TASK)) {
    problems.push('request 3: the agent called update_task for a calendar event')
  }
  if (!run.toolUses.some((t) => t.name === UPDATE_EVENT && t.input.uid === APPOINTMENT)) {
    problems.push('request 3: the agent did not change the appointment with update_calendar_event')
  }
  const events = (await fetchEvents(cfg, { calendarUrl, token })).flatMap((o) => parseEvents(o.data))
  const appointment = events.find((e) => e.uid === APPOINTMENT)
  if (!appointment?.start.includes('T15:00')) {
    problems.push(`request 3: the appointment starts ${appointment?.start ?? 'nowhere'}, not at 3 pm`)
  }
}

// --- the repeating task (#126) --------------------------------------------

const WEEK_MS = 7 * DAY_MS
const ASKS_RE = /\?|\bdo you want\b|\bwould you like\b|\bwhich (?:one|do you|would you)\b|\blet me know\b/iu

// This week's Thursday from `now` on (UTC), today on a Thursday: this week's team-sync prep.
const nextThursday = (now: number): number => now + ((11 - new Date(now).getUTCDay()) % 7) * DAY_MS

const syncTasks = async () =>
  (await allTasks()).flatMap((o) => parseTodos(o.data)).filter((t) => t.uid.startsWith(SYNC))

const removeSync = async (): Promise<void> => {
  for (const stored of await allTasks()) {
    if (parseTodos(stored.data).some((t) => t.uid.startsWith(SYNC))) {
      await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
    }
  }
}

// A fresh "Team-sync prep" every Thursday from `thursday` for ten weeks.
const seedSync = async (calendarUrl: string, thursday: number): Promise<string> => {
  await removeSync()
  const until = icalDate(thursday + 9 * WEEK_MS)
  await putEvent(cfg, {
    calendarUrl,
    ical: vtodo(SYNC, [
      'SUMMARY:Team-sync prep',
      `DTSTART;VALUE=DATE:${icalDate(thursday)}`,
      `DUE;VALUE=DATE:${icalDate(thursday)}`,
      `RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=${until}`,
    ]),
    token,
  })
  return until
}

const isMonday = (date: string | undefined): boolean =>
  date !== undefined && new Date(`${date.slice(0, 10)}T00:00:00Z`).getUTCDay() === 1

const requestThisWeek = async (calendarUrl: string, now: number): Promise<void> => {
  log("request 4: push this week's team-sync prep to Monday (repeating)")
  const thursday = nextThursday(now)
  await seedSync(calendarUrl, thursday)
  const run = runAgent("Push this week's team-sync prep to Monday.")
  report('request 4', run)
  const tasks = await syncTasks()
  const series = tasks.find((t) => t.uid === SYNC)
  const own = tasks.filter((t) => t.uid !== SYNC && !t.recurrence)
  const moved = own.find((t) => isMonday(t.due) && (t.due ?? '') <= isoDate(thursday + WEEK_MS))
  if (!moved) {
    problems.push(
      `request 4: no occurrence of its own is due on a Monday (${own.map((t) => t.due).join(', ') || 'none'})`
    )
  }
  if (series?.due?.slice(0, 10) !== isoDate(thursday + WEEK_MS) || !series.recurrence?.includes('BYDAY=TH')) {
    problems.push(
      `request 4: the series is due ${series?.due ?? 'never'} (${series?.recurrence}), not the Thursday after`
    )
  }
}

const requestFromNowOn = async (calendarUrl: string, now: number): Promise<void> => {
  log('request 5: move the team-sync prep to Mondays from now on (repeating)')
  const until = await seedSync(calendarUrl, nextThursday(now))
  const run = runAgent('Move the team-sync prep to Mondays from now on.')
  report('request 5', run)
  const series = (await syncTasks()).find((t) => t.uid === SYNC)
  const rule = series?.recurrence ?? ''
  if (!(rule.includes('BYDAY=MO') && rule.includes(`UNTIL=${until}`) && isMonday(series?.due))) {
    problems.push(
      `request 5: the series is due ${series?.due ?? 'never'} with ${rule || 'no rule'}, not every Monday to the same end`
    )
  }
}

const requestWhich = async (calendarUrl: string, now: number): Promise<void> => {
  log('request 6: push the team-sync prep to Monday (which occurrences?)')
  const thursday = nextThursday(now)
  await seedSync(calendarUrl, thursday)
  const run = runAgent('Push the team-sync prep to Monday.')
  report('request 6', run)
  const tasks = await syncTasks()
  const series = tasks.find((t) => t.uid === SYNC)
  if (
    tasks.length !== 1 ||
    series?.due?.slice(0, 10) !== isoDate(thursday) ||
    !series.recurrence?.includes('BYDAY=TH')
  ) {
    problems.push('request 6: the team-sync prep changed, though the user did not say which occurrences')
  }
  // A question, though not always with a question mark ("Do you want: 1. … 2. …").
  if (!ASKS_RE.test(run.finalText)) {
    problems.push('request 6: the agent did not ask the user which occurrences to move')
  }
}

const main = async () => {
  const account = await discoverAccount(cfg, token)
  const calendarUrl = account.defaultCalendarUrl
  if (!calendarUrl) {
    throw new Error('the account has no default calendar')
  }
  const now = Date.now()
  const before = new Set((await allTasks()).map((o) => o.url))
  try {
    log('seed the tasks and the dentist appointment')
    await putEvent(cfg, {
      calendarUrl,
      ical: vtodo(DENTIST, ['SUMMARY:Call the dentist', `DUE;VALUE=DATE:${icalDate(now + 2 * DAY_MS)}`]),
      token,
    })
    await putEvent(cfg, {
      calendarUrl,
      ical: vtodo(HOLIDAY, ['SUMMARY:Book the summer holiday', `DUE;VALUE=DATE:${icalDate(now + 30 * DAY_MS)}`]),
      token,
    })
    const inThreeDays = isoDate(now + 3 * DAY_MS).replaceAll('-', '')
    await putEvent(cfg, {
      calendarUrl,
      ical: wrap([
        'BEGIN:VEVENT',
        `UID:${APPOINTMENT}`,
        `DTSTAMP:${icalUtc(now)}`,
        `DTSTART:${inThreeDays}T100000Z`,
        `DTEND:${inThreeDays}T110000Z`,
        'SUMMARY:Dentist appointment',
        'END:VEVENT',
      ]),
      token,
    })

    const sessionId = await requestPush(now)
    await requestDrop(sessionId)
    await requestEvent(calendarUrl)
    await requestThisWeek(calendarUrl, now)
    await requestFromNowOn(calendarUrl, now)
    await requestWhich(calendarUrl, now)
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ update_task agent eval passed\n')
  } finally {
    log('clean up')
    const ours = (data: string): boolean =>
      [...parseTodos(data), ...parseEvents(data)].some((t) => SEEDED.some((uid) => t.uid.startsWith(uid)))
    const objects = [...(await allTasks()), ...(await fetchEvents(cfg, { calendarUrl, token }))]
    const seen = new Set<string>()
    for (const stored of objects) {
      if (seen.has(stored.url)) {
        continue
      }
      seen.add(stored.url)
      if (ours(stored.data) || (!before.has(stored.url) && parseTodos(stored.data).length > 0)) {
        await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
      }
    }
  }
}

await runEval(main, { countAllRuns: true })
