// What complete_tasks writes to tick a task off or reopen it: the stored task
// object patched as text (vtodo-edit.ts), so only the status properties and,
// for a repeating task, its dates change; every other line stays as stored.
//
// A one-off task is completed with STATUS:COMPLETED, COMPLETED and
// PERCENT-COMPLETE:100, and reopened with STATUS:NEEDS-ACTION and the other two
// removed.
//
// An occurrence of a repeating task is completed the way Apple Reminders does
// it: a completed copy of that occurrence, without RRULE or alarms, goes into
// the same list under a UID derived from the series' UID and the occurrence's
// date (`<uid>#<date>`, the id list_tasks printed for it), and the series moves
// its DTSTART and DUE to the next open occurrence, lowering a COUNT by the
// occurrences it passes. The derived UID makes a re-run find the copy and
// change nothing. On the last occurrence the series itself is completed. An
// occurrence another app ticked off with an override (RECURRENCE-ID) is
// reopened in that override.
//
// A task with an ORGANIZER or ATTENDEE is assigned: Stalwart could send
// scheduling mail for a write to it, so it is never written.
//
// Pure in/out, like tasks.ts; the tool reads and writes (tools/complete-tasks.ts).

import { type ParsedTodo, parseTodos } from '../ical/index.ts'
import {
  dueOf,
  instantOf,
  isDone,
  type OpenStep,
  occurrenceDate,
  seriesStep,
  startOf,
  wallMs,
  wallValue,
} from './tasks.ts'
import {
  type Component,
  hasProperty,
  lineHead,
  lineValue,
  parseCalendar,
  propertyLine,
  type StoredCalendar,
  serializeCalendar,
  withoutProperties,
  withoutSubcomponents,
  withProperties,
} from './vtodo-edit.ts'

export type TaskState = 'done' | 'open'

export type CompletionOutcome =
  // The task changed. `next` is the occurrence of a repeating task that is open now.
  | { kind: 'changed'; next?: { due?: string; id: string }; title: string }
  // It already was in the state asked for.
  | { kind: 'unchanged'; title: string }
  | { kind: 'not-found' }
  | { kind: 'assigned'; title: string }
  // A later occurrence than the open one; `next` is the open one's id.
  | { kind: 'not-next'; next: string; title: string }
  // The bare UID of an open repeating task: the occurrence must be named, so a
  // re-run cannot tick off the next one too. `next` is the open one's id.
  | { kind: 'occurrence-needed'; next: string; title: string }
  // A repeating task whose rule, start or zone could not be read.
  | { kind: 'unreadable'; title: string }

export interface CompletionPlan {
  // A new object for the same list: the completed copy of an occurrence.
  create?: string
  outcome: CompletionOutcome
  // The stored object rewritten, to PUT back under its ETag.
  update?: string
}

export interface CompletionParams {
  // The occurrence's date, for an id that names one (`<uid>#<date>`).
  date?: string
  // The stored object holding the task.
  ical: string
  now: Date
  state: TaskState
  timeZone: string
  uid: string
}

const DATE_PUNCTUATION_RE = /[-:]/gu

// An ISO value as tasks.ts writes it (`2026-12-10`, `2026-12-10T09:00:00`,
// `…Z`) in iCalendar form.
export const icalValue = (iso: string): string => iso.replace(DATE_PUNCTUATION_RE, '')

const utcStamp = (at: Date): string => `${icalValue(at.toISOString().slice(0, 19))}Z`

export interface Stored {
  component: Component
  todo: ParsedTodo
}

const ENVELOPE = ['BEGIN:VCALENDAR', 'END:VCALENDAR']

// The task's VTODOs in the object, each with its parsed form. Parsing one at a
// time keeps the two paired.
export const storedTodos = (cal: StoredCalendar, uid: string): Stored[] =>
  cal.components
    .filter((c) => c.name === 'VTODO')
    .flatMap((component) => {
      const [todo] = parseTodos(serializeCalendar({ components: [component], header: ENVELOPE }))
      return todo?.uid === uid ? [{ component, todo }] : []
    })

export const isAssigned = (c: Component): boolean => hasProperty(c, 'ORGANIZER') || hasProperty(c, 'ATTENDEE')

export const stamped = (c: Component, now: Date, changes: Record<string, string | null>): Component =>
  withProperties(c, {
    ...changes,
    DTSTAMP: `DTSTAMP:${utcStamp(now)}`,
    'LAST-MODIFIED': `LAST-MODIFIED:${utcStamp(now)}`,
  })

const withState = (c: Component, state: TaskState, now: Date): Component =>
  state === 'done'
    ? stamped(c, now, {
        COMPLETED: `COMPLETED:${utcStamp(now)}`,
        'PERCENT-COMPLETE': 'PERCENT-COMPLETE:100',
        STATUS: 'STATUS:COMPLETED',
      })
    : stamped(c, now, { COMPLETED: null, 'PERCENT-COMPLETE': null, STATUS: 'STATUS:NEEDS-ACTION' })

export const replacedCalendar = (cal: StoredCalendar, from: Component, to: Component | null): StoredCalendar => ({
  ...cal,
  components: cal.components.flatMap((c) => {
    if (c !== from) {
      return [c]
    }
    return to ? [to] : []
  }),
})

const replaced = (cal: StoredCalendar, from: Component, to: Component | null): string =>
  serializeCalendar(replacedCalendar(cal, from, to))

// A date-time property of the master moved to `wall` (the anchor's wall clock),
// in the form it is stored in.
const movedLine = (c: Component, name: 'DTSTART' | 'DUE', value: string): string | null => {
  const line = propertyLine(c, name)
  return line ? `${lineHead(line)}:${icalValue(value)}` : null
}

export const COUNT_RE = /(^|;)COUNT=(\d+)/iu

export const lowerCount = (rrule: string, by: number): string =>
  rrule.replace(COUNT_RE, (_all, lead: string, n: string) => `${lead}COUNT=${Math.max(1, Number(n) - by)}`)

// Where the occurrence on `wall` (the anchor's wall clock) has its start and due.
export const occurrenceTimes = (master: ParsedTodo, step: OpenStep, wall: number): { due?: string; start?: string } => {
  const start = startOf(master)
  const due = dueOf(master)
  return {
    ...(start ? { start: wallValue(wall, start) } : {}),
    ...(due ? { due: wallValue(wall + (wallMs(due.value) - step.anchorWall), due) } : {}),
  }
}

const COPY_DROPS = [
  'UID',
  'RRULE',
  'RDATE',
  'EXDATE',
  'RECURRENCE-ID',
  'DTSTART',
  'DUE',
  'STATUS',
  'COMPLETED',
  'PERCENT-COMPLETE',
  'DTSTAMP',
  'CREATED',
  'LAST-MODIFIED',
  'SEQUENCE',
]

// The open occurrence as one task: the master's lines, with the override's in
// their place when another app changed that occurrence, at the occurrence's
// dates (`dates`, the lines to set), without the series' and the record's own
// properties (COPY_DROPS).
// Done, it has no alarms; open, it keeps the occurrence's (fixed-time ones
// moved to it).
export const occurrenceTask = (
  master: Stored,
  source: Stored,
  step: OpenStep,
  state: TaskState,
  timeZone: string
): { dates: Record<'DTSTART' | 'DUE', string | null>; task: Component } => {
  const times = occurrenceTimes(master.todo, step, step.current.wall)
  const own = (name: 'DTSTART' | 'DUE', value: string | undefined): string | null => {
    const line = propertyLine(source.component, name)
    if (source !== master && line) {
      return line
    }
    return value ? movedLine(master.component, name, value) : null
  }
  const overrideAlarms = source !== master && source.component.entries.some((e) => e.key === 'BEGIN:VALARM')
  const alarmsFrom = (): Component => {
    const { anchor } = step
    const byMs =
      instantOf({ ...anchor, value: wallValue(step.current.wall, anchor) }, timeZone) -
      instantOf({ ...anchor, value: wallValue(step.anchorWall, anchor) }, timeZone)
    return shiftedAlarms(master.component, Number.isNaN(byMs) ? 0 : byMs)
  }
  const keepAlarms = state === 'open' && !overrideAlarms
  const masterPart = withoutProperties(keepAlarms ? alarmsFrom() : master.component, COPY_DROPS)
  const fromMaster = keepAlarms ? masterPart : withoutSubcomponents(masterPart)
  const overridePart = source === master ? [] : withoutProperties(source.component, COPY_DROPS).entries
  const fromOverride = state === 'open' ? overridePart : overridePart.filter((e) => !e.key.startsWith('BEGIN:'))
  const overridden = new Set(fromOverride.filter((e) => !e.key.startsWith('BEGIN:')).map((e) => e.key))
  const properties = [
    ...fromMaster.entries.filter((e) => !(overridden.has(e.key) || e.key.startsWith('BEGIN:'))),
    ...fromOverride.filter((e) => !e.key.startsWith('BEGIN:')),
  ]
  const alarms = [
    ...fromMaster.entries.filter((e) => e.key.startsWith('BEGIN:')),
    ...fromOverride.filter((e) => e.key.startsWith('BEGIN:')),
  ]
  return {
    dates: { DTSTART: own('DTSTART', times.start), DUE: own('DUE', times.due) },
    task: { ...fromMaster, entries: [...properties, ...alarms] },
  }
}

// A copy of the open occurrence as a task of its own (occurrenceTask). Its own
// RELATED-TO lines (a subtask's parent) stay, and a SIBLING one links it to the
// series. complete_tasks writes it completed and without alarms; update_task's
// `occurrences: "this"` writes it open, with the occurrence's alarms. A copy of
// an occurrence another app ticked off already keeps when that was.
export const occurrenceCopy = (
  cal: StoredCalendar,
  master: Stored,
  source: Stored,
  step: OpenStep,
  now: Date,
  state: TaskState,
  timeZone: string
): string => {
  const { dates, task } = occurrenceTask(master, source, step, state, timeZone)
  const firstAlarm = task.entries.findIndex((e) => e.key.startsWith('BEGIN:'))
  const at = firstAlarm === -1 ? task.entries.length : firstAlarm
  const sibling = { key: 'RELATED-TO', lines: [`RELATED-TO;RELTYPE=SIBLING:${master.todo.uid}`] }
  const base = { ...task, entries: [...task.entries.slice(0, at), sibling, ...task.entries.slice(at)] }
  const completed = (source !== master && propertyLine(source.component, 'COMPLETED')) || `COMPLETED:${utcStamp(now)}`
  const status: Record<string, string> =
    state === 'done'
      ? {
          STATUS: 'STATUS:COMPLETED',
          COMPLETED: completed,
          'PERCENT-COMPLETE': 'PERCENT-COMPLETE:100',
        }
      : { STATUS: 'STATUS:NEEDS-ACTION' }
  const copy = withProperties(base, {
    UID: `UID:${master.todo.uid}#${step.current.date}`,
    DTSTART: dates.DTSTART,
    DUE: dates.DUE,
    CREATED: `CREATED:${utcStamp(now)}`,
    DTSTAMP: `DTSTAMP:${utcStamp(now)}`,
    'LAST-MODIFIED': `LAST-MODIFIED:${utcStamp(now)}`,
    ...status,
  })
  return serializeCalendar({
    components: [...cal.components.filter((c) => c.name === 'VTIMEZONE'), copy],
    header: cal.header.filter((l) => !l.toUpperCase().startsWith('METHOD')),
  })
}

const formatDue = (value: string | undefined, tzid: string | undefined): string | undefined =>
  value && (tzid ? `${value} (${tzid})` : value)

// Completes the open occurrence of a repeating task: the copy, and the series
// moved on, or completed when it was the last.
export const ABSOLUTE_TRIGGER_RE = /^(TRIGGER;[^:]*VALUE=DATE-TIME[^:]*:)(\d{8}T\d{6}Z)\s*$/iu
export const ICAL_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u

// Alarms at a fixed time (an absolute TRIGGER, as Apple Reminders writes
// them) moved by `byMs` with the series; relative ones follow its dates.
export const shiftedAlarms = (c: Component, byMs: number): Component => ({
  ...c,
  entries: c.entries.map((e) =>
    e.key === 'BEGIN:VALARM'
      ? {
          ...e,
          lines: e.lines.map((line) => {
            const match = ABSOLUTE_TRIGGER_RE.exec(line)
            const at = ICAL_UTC_RE.exec(match?.[2] ?? '')
            if (!(match && at)) {
              return line
            }
            const [, y, mo, d, h, mi, sec] = at
            const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${sec}Z`) + byMs
            return `${match[1]}${utcStamp(new Date(ms))}`
          }),
        }
      : e
  ),
})

const completeOccurrence = (
  cal: StoredCalendar,
  master: Stored,
  all: Stored[],
  step: OpenStep,
  p: CompletionParams
): CompletionPlan => {
  const { now, timeZone } = p
  const title = step.current.override?.title || master.todo.title
  const following = step.following
  const source = all.find((s) => s.todo === step.current.override) ?? master
  if (!following) {
    // The last occurrence: the task itself is done, and an override another
    // app wrote for that occurrence is ticked off with it.
    const last =
      source === master ? cal : replacedCalendar(cal, source.component, withState(source.component, 'done', now))
    return {
      outcome: { kind: 'changed', title },
      update: replaced(last, master.component, withState(master.component, 'done', now)),
    }
  }
  const series = movedOn({ cal, master, now, source, step, timeZone })
  return {
    create: occurrenceCopy(cal, master, source, step, now, 'done', timeZone),
    outcome: { kind: 'changed', ...(series.next ? { next: series.next } : {}), title },
    update: series.update,
  }
}

export interface MovedOnParams {
  cal: StoredCalendar
  master: Stored
  now: Date
  // The open occurrence: the master, or the override another app wrote for it.
  source: Stored
  step: OpenStep
  timeZone: string
}

// The series moved on past its open occurrence, which a copy takes over: its
// DTSTART, DUE and fixed-time alarms at the next open occurrence, a COUNT
// lowered by the occurrences it passes, and the open occurrence's own override
// gone. `next` is the occurrence open afterwards; the caller makes sure there is one.
export const movedOn = (p: MovedOnParams): { next?: { due?: string; id: string }; update: string } => {
  const { cal, master, now, source, step, timeZone } = p
  const following = step.following
  if (!following) {
    return { update: serializeCalendar(cal) }
  }
  const times = occurrenceTimes(master.todo, step, following.wall)
  const rrule = propertyLine(master.component, 'RRULE') ?? ''
  const { anchor } = step
  const byMs =
    instantOf({ ...anchor, value: wallValue(following.wall, anchor) }, timeZone) -
    instantOf({ ...anchor, value: wallValue(step.anchorWall, anchor) }, timeZone)
  const moved = stamped(shiftedAlarms(master.component, Number.isNaN(byMs) ? 0 : byMs), now, {
    ...(times.start ? { DTSTART: movedLine(master.component, 'DTSTART', times.start) } : {}),
    ...(times.due ? { DUE: movedLine(master.component, 'DUE', times.due) } : {}),
    ...(COUNT_RE.test(lineValue(rrule))
      ? { RRULE: `${lineHead(rrule)}:${lowerCount(lineValue(rrule), following.passed)}` }
      : {}),
  })
  // The open occurrence's own override is in the copy now.
  const kept = { ...cal, components: cal.components.filter((c) => c !== source.component || source === master) }
  const nextDate = new Date(following.wall).toISOString().slice(0, 10)
  const due = formatDue(times.due, master.todo.dueTzid)
  return {
    next: { id: `${master.todo.uid}#${nextDate}`, ...(due ? { due } : {}) },
    update: replaced(kept, master.component, moved),
  }
}

// The override another app wrote for the occurrence on `date`, if any.
const overrideOn = (master: Stored, overrides: Stored[], date: string): Stored | undefined => {
  const anchor = startOf(master.todo) ?? dueOf(master.todo)
  return overrides.find((o) => {
    const key = Date.parse(o.todo.recurrenceId ?? '')
    return anchor ? occurrenceDate(key, anchor) === date : new Date(key).toISOString().slice(0, 10) === date
  })
}

// The open repeating task's occurrence an id names, against the open one.
const planOccurrence = (
  p: CompletionParams,
  cal: StoredCalendar,
  master: Stored,
  all: Stored[],
  step: OpenStep
): CompletionPlan => {
  const title = master.todo.title
  if (p.date === undefined) {
    return p.state === 'open'
      ? { outcome: { kind: 'unchanged', title } }
      : { outcome: { kind: 'occurrence-needed', next: `${p.uid}#${step.current.date}`, title } }
  }
  const date = p.date
  if (p.state === 'open') {
    // Open already, or completed without a record of its own to reopen.
    return date >= step.current.date ? { outcome: { kind: 'unchanged', title } } : { outcome: { kind: 'not-found' } }
  }
  if (date < step.current.date) {
    return { outcome: { kind: 'unchanged', title } }
  }
  if (date > step.current.date) {
    return { outcome: { kind: 'not-next', next: `${p.uid}#${step.current.date}`, title } }
  }
  return completeOccurrence(cal, master, all, step, p)
}

const planRepeating = (p: CompletionParams, cal: StoredCalendar, master: Stored, all: Stored[]): CompletionPlan => {
  const overrides = all.filter((s) => s !== master)
  const title = master.todo.title
  const done = p.date === undefined ? undefined : overrideOn(master, overrides, p.date)
  if (done && isDone(done.todo)) {
    const doneTitle = done.todo.title || title
    return p.state === 'done'
      ? { outcome: { kind: 'unchanged', title: doneTitle } }
      : {
          outcome: { kind: 'changed', title: doneTitle },
          update: replaced(cal, done.component, withState(done.component, 'open', p.now)),
        }
  }
  if (isDone(master.todo)) {
    // The series is over: reopening it reopens the task itself.
    return p.state === 'done'
      ? { outcome: { kind: 'unchanged', title } }
      : {
          outcome: { kind: 'changed', title },
          update: replaced(cal, master.component, withState(master.component, 'open', p.now)),
        }
  }
  const step = seriesStep(
    master.todo,
    overrides.map((o) => o.todo),
    p.timeZone
  )
  if (step.kind === 'unreadable') {
    return { outcome: { kind: 'unreadable', title } }
  }
  if (step.kind === 'closed') {
    return { outcome: p.state === 'done' ? { kind: 'unchanged', title } : { kind: 'not-found' } }
  }
  return planOccurrence(p, cal, master, all, step)
}

export const planCompletion = (p: CompletionParams): CompletionPlan => {
  const cal = parseCalendar(p.ical)
  const all = storedTodos(cal, p.uid)
  const master = all.find((s) => s.todo.recurrenceId === undefined)
  if (!master) {
    return { outcome: { kind: 'not-found' } }
  }
  if (all.some((s) => isAssigned(s.component))) {
    return { outcome: { kind: 'assigned', title: master.todo.title } }
  }
  if (master.todo.recurrence) {
    return planRepeating(p, cal, master, all)
  }
  if (p.date !== undefined) {
    return { outcome: { kind: 'not-found' } }
  }
  const title = master.todo.title
  if (isDone(master.todo) === (p.state === 'done')) {
    return { outcome: { kind: 'unchanged', title } }
  }
  return {
    outcome: { kind: 'changed', title },
    update: replaced(cal, master.component, withState(master.component, p.state, p.now)),
  }
}
