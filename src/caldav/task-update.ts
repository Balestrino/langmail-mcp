// What update_task writes to change a task: the stored task object patched as
// text (vtodo-edit.ts), so only the properties the call names change and every
// other line, `X-` properties, categories, the repeat rule and alarms included,
// stays as stored.
//
// - Title, notes and priority are set on the task, and on each override of a
//   repeating task's occurrence that carries its own value, so the whole
//   series shows the change.
// - A due date is written in create_task's forms (vtodo.ts). DURATION goes,
//   since DUE replaces it. DTSTART follows the due date when it was the same
//   moment (the form Apple Reminders writes), when its value type would
//   differ, or when it would fall after the new due date; a separate start
//   date stays, or on a series moves by as much as the due date.
// - A repeating task's due date moves only with `occurrences`:
//   - `this` splits the open occurrence off as a task of its own, the way
//     complete_tasks splits off a completed one (`<uid>#<date>`), and the
//     series moves on to its next occurrence, its rule, end, overrides and
//     skipped and added dates as they were. No override is written: most task
//     apps do not read one (#90). The call's other changes go to the copy.
//   - `this-and-following` moves the series from its open occurrence on: the
//     rule is rewritten for the new day (rule-rewrite.ts), a COUNT loses the
//     occurrences before, later overrides and skipped dates move to the same
//     place in the new series, and fixed-time alarms move with it. Added dates
//     (RDATE) stay. UNTIL stays, unless the moved series would have fewer
//     occurrences up to it: then it moves to the last of as many as were left.
//     A move between a date and a time (or off a floating time) writes every
//     RECURRENCE-ID, EXDATE, RDATE and UNTIL in the new form.
//   - On the series' last occurrence (no later one in the rule or an added
//     date), whatever `occurrences` says, the task becomes a one-off at the new
//     date: no rule is left to tell the app it repeats. Each occurrence an
//     override ticked off becomes a completed record of its own, as
//     complete_tasks writes one, so it stays ticked off.
// - An alert replaces every alarm of the task with one at a fixed time, the
//   form create_task writes, and overrides lose theirs; "none" removes them all.
//
// Pure in/out, like task-completion.ts; the tool reads and writes
// (tools/update-task.ts).

import { type ParsedTodo } from '../ical/index.ts'
import { foldLine } from './ical.ts'
import { splitUtcUntil } from './recurrence.ts'
import { seriesRule } from './rule-occurs.ts'
import { type RuleRefusal, rewriteRule } from './rule-rewrite.ts'
import {
  ABSOLUTE_TRIGGER_RE,
  COUNT_RE,
  ICAL_UTC_RE,
  icalValue,
  isAssigned,
  lowerCount,
  movedOn,
  occurrenceCopy,
  occurrenceTask,
  occurrenceTimes,
  replacedCalendar,
  type Stored,
  shiftedAlarms,
  stamped,
  storedTodos,
} from './task-completion.ts'
import {
  dueOf,
  excludedKey,
  instantOf,
  isDone,
  type OpenStep,
  occurrenceDate,
  occurrenceKey,
  seriesStep,
  startOf,
  type TaskTime,
  wallMs,
  wallValue,
} from './tasks.ts'
import { isValidTimeZone, toWallClockIso, UTC_TIME_ZONE } from './timezone.ts'
import { alarmLines, dueLine, escapeText, type TodoDue, writableDue } from './vtodo.ts'
import {
  type Component,
  type Entry,
  hasProperty,
  lineHead,
  lineValue,
  parseCalendar,
  propertyLine,
  type StoredCalendar,
  serializeCalendar,
  withProperties,
} from './vtodo-edit.ts'

const CRLF = '\r\n'
const UNTIL_RE = /(?:^|;)UNTIL=/iu
const ICAL_VALUE_RE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/u
// How many occurrences are walked to map a changed or skipped one to its place
// in the moved series; one further out keeps its date.
const MAX_MAPPED = 1000
const WALK_END = new Date(Date.UTC(9999, 11, 31))
const UNTIL_VALUE_RE = /((?:^|;)UNTIL=)([^;]*)/iu
const TYPE_PARAM_RE = /^(?:VALUE|TZID)=/iu
const UNTIL_PART_RE = /^UNTIL=/iu
const FREQ_RE = /(?:^|;)FREQ=(\w+)/iu
const BYTIME_RE = /(?:^|;)BY(?:HOUR|MINUTE|SECOND)=/iu
const PERIOD_RE = /VALUE=PERIOD/iu
const FINER_THAN_DAILY = new Set(['HOURLY', 'MINUTELY', 'SECONDLY'])
const RELATIVE_TRIGGER_RE = /^TRIGGER(?![^:]*VALUE=DATE-TIME)[;:]/imu
const END_TRIGGER_RE = /^TRIGGER[^:]*RELATED=END/imu
const TZID_RE = /^TZID:(.+)$/imu

export type Occurrences = 'this' | 'this-and-following'

export interface TaskChanges {
  // The new alert, or null to remove every alert.
  alertAt?: Date | null
  // The new due date, or null to remove it.
  due?: TodoDue | null
  // The new notes; '' removes them.
  notes?: string
  // Which occurrences of a repeating task a due change moves.
  occurrences?: Occurrences
  // PRIORITY 1, 5 or 9, or null to remove it.
  priority?: number | null
  title?: string
}

// Why a repeating task's due date does not move as asked.
export type RepeatingReason =
  // `occurrences` was not given.
  | 'which'
  // `occurrences` without a due change.
  | 'no-due'
  // Removing the due date: a series needs a date to repeat from.
  | 'remove'
  // The rule, start or zone cannot be read, or nothing is open.
  | 'unreadable'
  // `this` on the series' last occurrence in its rule, with an added date
  // (RDATE) after it.
  | 'last'
  // `this-and-following`: the rule cannot be moved faithfully.
  | 'rule'
  // `this-and-following`: the new date is after the series' end, and the end
  // could not move with it.
  | 'until'
  // `this-and-following`: the new date is on or before an occurrence ticked off.
  | 'before-done'
  // `this-and-following`: a date for a timed series or the other way round,
  // where the rule repeats more often than daily or within a day, an added
  // date is a period, or two changed, skipped or added occurrences would fall
  // on one date.
  | 'form'

export type UpdateOutcome =
  | { kind: 'not-found' }
  | { kind: 'assigned'; title: string }
  // `last`: the open occurrence is the series' last in its rule. `rule`: why
  // the rule cannot be moved, for `rule`.
  | { kind: 'repeating-due'; last?: true; reason: RepeatingReason; rule?: RuleRefusal; title: string }
  // The id names another occurrence than the open one, `next`.
  | { kind: 'not-open'; next: string; title: string }
  // Removing the due date would leave an alarm set relative to it.
  | { kind: 'relative-alarm'; title: string }
  // `alerts`: the fixed-time alerts the task has afterwards; `alertsMoved`
  // when they moved with a series. `split`: the open occurrence became a task
  // of its own with id `id`, and the series goes on at `next`. `oneOff`: it was
  // the series' last occurrence, and the task no longer repeats. `endMoved`:
  // the series now ends on that date, so as many occurrences are left.
  // `form`: the series turned from dates into times, or the other way round.
  | {
      alerts: Date[]
      alertsMoved?: true
      endMoved?: string
      form?: 'dates' | 'timed'
      kind: 'changed'
      oneOff?: true
      split?: { id: string; next?: { due?: string; id: string } }
      title: string
    }

export interface UpdatePlan {
  // A new object for the task list: the occurrence `this` split off.
  create?: string
  outcome: UpdateOutcome
  // New objects for the task list, written before `update`: the records of
  // occurrences ticked off, when the series' last occurrence became a one-off.
  // `id` is the record's id, which list_tasks printed for the occurrence.
  records?: { ical: string; id: string }[]
  // The stored object rewritten, to PUT back under its ETag.
  update?: string
}

export interface UpdateParams {
  changes: TaskChanges
  // The occurrence's date, for an id that names one (`<uid>#<date>`).
  date?: string
  // The stored object holding the task.
  ical: string
  now: Date
  // The account's zone, for reading floating and date values.
  timeZone: string
  uid: string
}

// The moment and form of a due value, as tasks.ts reads one.
const dueTime = (due: TodoDue): TaskTime => {
  if ('date' in due) {
    return { allDay: true, value: due.date }
  }
  if (due.timeZone === UTC_TIME_ZONE) {
    return { value: `${due.at.toISOString().slice(0, 19)}Z` }
  }
  return { tzid: due.timeZone, value: toWallClockIso(due.at, due.timeZone).slice(0, 19) }
}

const sameMoment = (a: TaskTime, b: TaskTime, timeZone: string): boolean =>
  Boolean(a.allDay) === Boolean(b.allDay) && instantOf(a, timeZone) === instantOf(b, timeZone)

const sameForm = (a: TaskTime, b: TaskTime): boolean =>
  Boolean(a.allDay) === Boolean(b.allDay) && a.tzid === b.tzid && a.value.endsWith('Z') === b.value.endsWith('Z')

const isAlarm = (e: Entry): boolean => e.key === 'BEGIN:VALARM'

const hasAlarmLine = (c: Component, re: RegExp): boolean =>
  c.entries.some((e) => isAlarm(e) && e.lines.some((l) => re.test(l)))

const withAlarm = (c: Component, alarm: string[] | null): Component => {
  const entries = c.entries.filter((e) => !isAlarm(e))
  return alarm
    ? { ...c, entries: [...entries, { key: 'BEGIN:VALARM', lines: alarm.flatMap((l) => foldLine(l).split(CRLF)) }] }
    : { ...c, entries }
}

// The fixed-time alerts of a component.
const absoluteAlerts = (c: Component): Date[] =>
  c.entries.filter(isAlarm).flatMap((e) =>
    e.lines.flatMap((line) => {
      const at = ICAL_UTC_RE.exec(ABSOLUTE_TRIGGER_RE.exec(line)?.[2] ?? '')
      if (!at) {
        return []
      }
      const [, y, mo, d, h, mi, s] = at
      return [new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`)]
    })
  )

interface DueChange {
  alertsMoved?: true
  changes: Record<string, string | null>
  endMoved?: string
  form?: 'dates' | 'timed'
  // The master to apply `changes` to, when the move rewrote more of it.
  master?: Component
  // Overrides rewritten by the move, by the component they replace; null
  // drops one whose occurrence the moved series no longer has.
  overrides?: Map<Component, Component | null>
  vtimezone?: string
}

type DueEdit = DueChange | { refused: UpdateOutcome }

// DTSTART on the new due date, in its form.
const startOnDue = (line: string): string => `DTSTART${line.slice('DUE'.length)}`

// A task's (or an occurrence's) start and due before the change.
interface Slot {
  due?: TaskTime
  start?: TaskTime
  startLine?: string
}

const slotOf = (s: Stored): Slot => {
  const due = dueOf(s.todo)
  const start = startOf(s.todo)
  const startLine = propertyLine(s.component, 'DTSTART')
  return { ...(due ? { due } : {}), ...(start ? { start } : {}), ...(startLine ? { startLine } : {}) }
}

const removedDue = (master: Stored, all: Stored[], p: UpdateParams): DueEdit => {
  const oldDue = dueOf(master.todo)
  const start = startOf(master.todo)
  const startGoes = start !== undefined && oldDue !== undefined && sameMoment(start, oldDue, p.timeZone)
  const anchorLeft = start !== undefined && !startGoes
  // An alarm relative to the end needs DUE; one relative to the start, DTSTART.
  const stranded = (s: Stored): boolean =>
    hasAlarmLine(s.component, END_TRIGGER_RE) || (!anchorLeft && hasAlarmLine(s.component, RELATIVE_TRIGGER_RE))
  if (p.changes.alertAt === undefined && all.some(stranded)) {
    return { refused: { kind: 'relative-alarm', title: master.todo.title } }
  }
  return { changes: { DUE: null, DURATION: null, ...(startGoes ? { DTSTART: null } : {}) } }
}

// The DTSTART that goes with a new due date (its line and value), or undefined
// to keep it. On a series (`moves`) a separate start moves by as much as the
// due date.
const startFor = (
  slot: Slot,
  next: TaskTime,
  line: string,
  timeZone: string,
  moves: boolean
): { line: string; time: TaskTime } | undefined => {
  const { due: oldDue, start, startLine } = slot
  if (!(start && startLine)) {
    return
  }
  const onDue = { line: startOnDue(line), time: next }
  const follows =
    (oldDue !== undefined && sameMoment(start, oldDue, timeZone)) ||
    Boolean(start.allDay) !== Boolean(next.allDay) ||
    instantOf(start, timeZone) > instantOf(next, timeZone)
  if (follows) {
    return onDue
  }
  if (!moves) {
    return
  }
  if (oldDue && sameForm(start, next) && sameForm(oldDue, next)) {
    const time = { ...start, value: wallValue(wallMs(start.value) + wallMs(next.value) - wallMs(oldDue.value), start) }
    return { line: `${lineHead(startLine)}:${icalValue(time.value)}`, time }
  }
  return onDue
}

const oneOffDue = (master: Stored, p: UpdateParams, due: TodoDue): DueEdit => {
  const written = writableDue(due)
  const line = dueLine(written.due)
  const start = startFor(slotOf(master), dueTime(written.due), line, p.timeZone, false)
  return {
    changes: { DUE: line, DURATION: null, ...(start ? { DTSTART: start.line } : {}) },
    ...(written.vtimezone ? { vtimezone: written.vtimezone } : {}),
  }
}

// `last`: the open occurrence is the series' last in its rule, so `this` is no way out.
const refusedAs = (
  reason: RepeatingReason,
  title: string,
  last = false,
  rule?: RuleRefusal
): { refused: UpdateOutcome } => ({
  refused: {
    kind: 'repeating-due',
    reason,
    title,
    ...(last ? { last: true as const } : {}),
    ...(rule ? { rule } : {}),
  },
})

// The values of every line of a multi-valued property (EXDATE, RDATE).
const listValues = (c: Component, name: string): { head: string; values: string[] }[] =>
  c.entries
    .filter((e) => e.key === name)
    .map((e) => {
      const line = e.lines.map((l, i) => (i === 0 ? l : l.slice(1))).join('')
      return { head: lineHead(line), values: lineValue(line).split(',') }
    })

// The series' open occurrence, which the id must name when it names one.
const openStepOf = (master: Stored, all: Stored[], p: UpdateParams): OpenStep | UpdateOutcome => {
  const title = master.todo.title
  const overrides = all.filter((s) => s !== master).map((s) => s.todo)
  const step = seriesStep(master.todo, overrides, p.timeZone)
  if (step.kind !== 'open') {
    return { kind: 'repeating-due', reason: 'unreadable', title }
  }
  if (p.date !== undefined && p.date !== step.current.date) {
    return { kind: 'not-open', next: `${p.uid}#${step.current.date}`, title }
  }
  return step
}

const icalWall = (ms: number): string => icalValue(new Date(ms).toISOString().slice(0, 19))

// The rule's occurrences (wall clock read as UTC) from `fromWall` on, for a
// series starting at `anchorWall`; at most MAX_MAPPED.
const ruleWalls = (rule: string, anchorWall: number, fromWall: number, before = WALK_END.getTime()): number[] => {
  const walls: number[] = []
  try {
    const series = seriesRule(`DTSTART:${icalWall(anchorWall)}\nRRULE:${splitUtcUntil(rule).rule}`)
    series.between(new Date(fromWall), new Date(before), true, (date) => {
      if (walls.length >= MAX_MAPPED || date.getTime() >= before) {
        return false
      }
      walls.push(date.getTime())
      return true
    })
  } catch {
    return walls
  }
  return walls
}

// An iCalendar date or date-time value as an ISO string (`…Z` for UTC).
const isoOf = (raw: string): string | undefined => {
  const m = ICAL_VALUE_RE.exec(raw.trim())
  if (!m) {
    return
  }
  const [, y, mo, d, h, mi, sec, z] = m
  return h === undefined ? `${y}-${mo}-${d}` : `${y}-${mo}-${d}T${h}:${mi}:${sec}${z ?? ''}`
}

// `raw` moved to the occurrence at `wall` (the anchor's wall clock), in the
// form `raw` is written in.
const valueAt = (raw: string, wall: number, anchor: TaskTime, timeZone: string): string => {
  const iso = isoOf(raw) ?? ''
  if (iso.length === 10) {
    return icalValue(new Date(wall).toISOString().slice(0, 10))
  }
  if (iso.endsWith('Z')) {
    const at = instantOf({ ...anchor, value: wallValue(wall, anchor) }, timeZone)
    return `${icalWall(at)}Z`
  }
  return icalWall(wall)
}

// `raw` moved by `wallBy` on its wall clock, or `utcBy` when it is UTC.
const shiftedValue = (raw: string, wallBy: number, utcBy: number): string => {
  const iso = isoOf(raw)
  if (!iso) {
    return raw
  }
  if (iso.length === 10) {
    return icalValue(new Date(wallMs(iso) + wallBy).toISOString().slice(0, 10))
  }
  return iso.endsWith('Z') ? `${icalWall(Date.parse(iso) + utcBy)}Z` : icalWall(wallMs(iso) + wallBy)
}

// --- a series moved between dates and times ------------------------------

const zoneOf = (time: TaskTime, timeZone: string): string =>
  time.tzid && isValidTimeZone(time.tzid) ? time.tzid : timeZone

// An occurrence's wall clock (the anchor's) as a value in `form`'s type: a
// date, UTC, or a wall clock (zoned or floating).
const valueIn = (form: TaskTime, wall: number): string => {
  if (form.allDay) {
    return icalValue(new Date(wall).toISOString().slice(0, 10))
  }
  return form.value.endsWith('Z') ? `${icalWall(wall)}Z` : icalWall(wall)
}

// A value written for the series `from` in the type of the series `to`: a
// date takes the new start's time of day, a time its date in the series' own
// zone, a floating time the new zone.
const convertedValue = (raw: string, from: TaskTime, to: TaskTime, timeZone: string): string => {
  const iso = isoOf(raw)
  if (!iso) {
    return raw
  }
  if (to.allDay) {
    if (iso.length === 10) {
      return icalValue(iso)
    }
    return icalValue(
      iso.endsWith('Z') ? toWallClockIso(new Date(iso), zoneOf(from, timeZone)).slice(0, 10) : iso.slice(0, 10)
    )
  }
  const utc = to.value.endsWith('Z')
  if (iso.length === 10) {
    const wall = icalValue(`${iso}T${to.value.slice(11, 19)}`)
    return utc ? `${wall}Z` : wall
  }
  if (iso.endsWith('Z')) {
    return utc
      ? `${icalValue(iso.slice(0, 19))}Z`
      : icalValue(toWallClockIso(new Date(iso), zoneOf(to, timeZone)).slice(0, 19))
  }
  if (utc) {
    return `${icalWall(instantOf({ ...(from.tzid ? { tzid: from.tzid } : {}), value: iso }, timeZone))}Z`
  }
  // A floating time keeps its wall clock, now in the new zone.
  return icalValue(iso)
}

// A line's name and parameters with the value type of `to`: VALUE=DATE for a
// date, the TZID of a zoned time, neither for UTC or floating.
const headIn = (head: string, to: TaskTime): string => {
  const [name = '', ...params] = head.split(';')
  const kept = params.filter((p) => !TYPE_PARAM_RE.test(p))
  let typed: string[] = []
  if (to.allDay) {
    typed = ['VALUE=DATE']
  } else if (to.tzid) {
    typed = [`TZID=${to.tzid}`]
  }
  return [name, ...kept, ...typed].join(';')
}

// The rule's UNTIL in the type of the series `to` (RFC 5545 §3.3.10): a date
// for dates, UTC for a time.
const untilIn = (rule: string, from: TaskTime, to: TaskTime, timeZone: string): string =>
  rule.replace(UNTIL_VALUE_RE, (_all, lead: string, raw: string) => {
    if (to.allDay) {
      return `${lead}${convertedValue(raw, from, to, timeZone)}`
    }
    const iso = isoOf(raw)
    if (!iso || iso.endsWith('Z')) {
      return `${lead}${raw}`
    }
    // A date ends at the new time of day on it; a floating time is read in its zone.
    const at =
      iso.length === 10
        ? instantOf({ ...to, value: `${iso}T${to.value.slice(11)}` }, timeZone)
        : instantOf({ ...(from.tzid ? { tzid: from.tzid } : {}), value: iso }, timeZone)
    return Number.isNaN(at) ? `${lead}${raw}` : `${lead}${icalWall(at)}Z`
  })

// Why the series cannot turn between dates and times, if it cannot.
const formBlocked = (master: Stored, rule: string, to: TaskTime): boolean => {
  const freq = FREQ_RE.exec(rule)?.[1]?.toUpperCase() ?? ''
  if (FINER_THAN_DAILY.has(freq) || (to.allDay && BYTIME_RE.test(rule))) {
    return true
  }
  return listValues(master.component, 'RDATE').some((l) => PERIOD_RE.test(l.head))
}

const hasDuplicate = (values: string[]): boolean => new Set(values).size !== values.length

// Whether two values of one kind now fall on one date (or moment).
const collides = (master: Component, overrides: Component[]): boolean => {
  const ids = overrides.map((c) => lineValue(propertyLine(c, 'RECURRENCE-ID') ?? ''))
  const of = (name: string): string[] => listValues(master, name).flatMap((l) => l.values)
  return hasDuplicate(ids) || hasDuplicate(of('EXDATE')) || hasDuplicate(of('RDATE'))
}

const withLine = (c: Component, name: string, line: (old: string) => string): Component => {
  const old = propertyLine(c, name)
  return old ? withProperties(c, { [name]: line(old) }) : c
}

interface Mapping {
  anchor: TaskTime
  // The occurrence's key → its wall clock before and after; `gone` when the
  // moved series ends before it; undefined when it does not move (before the
  // open occurrence, or not one of the rule's).
  place: (key: number) => { from: number; to: number } | 'gone' | undefined
  // The moved series' start, when its value type differs from `anchor`'s:
  // every value is written in its type, the ones that do not move too.
  retyped?: TaskTime
  timeZone: string
}

const instantBy = (m: Mapping, from: number, to: number): number => {
  const by =
    instantOf({ ...m.anchor, value: wallValue(to, m.anchor) }, m.timeZone) -
    instantOf({ ...m.anchor, value: wallValue(from, m.anchor) }, m.timeZone)
  return Number.isNaN(by) ? 0 : by
}

// A value of the series at `to` (its wall clock) after the move: in the moved
// series' type when it changes, else in the value's own.
const placedValue = (raw: string, to: number, m: Mapping): string =>
  m.retyped ? valueIn(m.retyped, to) : valueAt(raw, to, m.anchor, m.timeZone)

// A value that does not move, in the moved series' type.
const keptValue = (raw: string, m: Mapping): string =>
  m.retyped ? convertedValue(raw, m.anchor, m.retyped, m.timeZone) : raw

const keptHead = (head: string, m: Mapping): string => (m.retyped ? headIn(head, m.retyped) : head)

// The EXDATE entries with their values from the open occurrence on moved to
// their place in the moved series; one past its end goes. RDATE values stay on
// their dates, in the moved series' type.
const mappedDates = (c: Component, m: Mapping): Component => ({
  ...c,
  entries: c.entries.flatMap((e) => {
    if (e.key !== 'EXDATE' && e.key !== 'RDATE') {
      return [e]
    }
    if (e.key === 'RDATE' && !m.retyped) {
      return [e]
    }
    const line = e.lines.map((l, i) => (i === 0 ? l : l.slice(1))).join('')
    const values = lineValue(line)
      .split(',')
      .flatMap((raw) => {
        const iso = isoOf(raw)
        const at = iso === undefined || e.key === 'RDATE' ? undefined : m.place(excludedKey(iso, m.anchor, m.timeZone))
        if (at === 'gone') {
          return []
        }
        return [at ? placedValue(raw, at.to, m) : keptValue(raw, m)]
      })
    return values.length > 0
      ? [{ key: e.key, lines: foldLine(`${keptHead(lineHead(line), m)}:${values.join(',')}`).split(CRLF) }]
      : []
  }),
})

// An override from the open occurrence on, moved to its place in the moved
// series: its RECURRENCE-ID, and its own start and due by as much. null when
// the moved series ends before it, so it goes.
// An override that does not move takes the moved series' type, if it changes.
const mappedOverride = (o: Stored, m: Mapping): Component | null | undefined => {
  const at = m.place(Date.parse(o.todo.recurrenceId ?? ''))
  if (at === 'gone') {
    return null
  }
  if (!at) {
    return m.retyped
      ? withLine(o.component, 'RECURRENCE-ID', (l) => `${keptHead(lineHead(l), m)}:${keptValue(lineValue(l), m)}`)
      : undefined
  }
  const wallBy = at.to - at.from
  const by = instantBy(m, at.from, at.to)
  let c = withLine(
    o.component,
    'RECURRENCE-ID',
    (l) => `${keptHead(lineHead(l), m)}:${placedValue(lineValue(l), at.to, m)}`
  )
  const retyped = m.retyped
  for (const name of ['DTSTART', 'DUE'] as const) {
    c = withLine(c, name, (l) => {
      if (!retyped) {
        return `${lineHead(l)}:${shiftedValue(lineValue(l), wallBy, by)}`
      }
      // A new type: a date or a new time of day moves by whole days, a
      // floating time by as much as the occurrence; then it takes the type.
      const days =
        wallMs(new Date(at.to).toISOString().slice(0, 10)) - wallMs(new Date(at.from).toISOString().slice(0, 10))
      const raw = lineValue(l)
      const timeOnly = !retyped.allDay && (isoOf(raw) ?? '').length > 10
      const shifted = timeOnly ? shiftedValue(raw, wallBy, by) : shiftedValue(raw, days, days)
      return `${headIn(lineHead(l), retyped)}:${convertedValue(shifted, m.anchor, retyped, m.timeZone)}`
    })
  }
  return c
}

// The open occurrence's start and due, before the move.
const openSlot = (master: Stored, step: OpenStep): Slot => {
  const times = occurrenceTimes(master.todo, step, step.current.wall)
  const stored = slotOf(master)
  return {
    ...(stored.due && times.due ? { due: { ...stored.due, value: times.due } } : {}),
    ...(stored.start && times.start ? { start: { ...stored.start, value: times.start } } : {}),
    ...(stored.startLine ? { startLine: stored.startLine } : {}),
  }
}

// The rule's occurrences from `fromWall` to its end, for a series starting at
// `anchorWall`; at most MAX_MAPPED. ruleWalls leaves a UTC UNTIL to the
// caller, which reads it as the walk in tasks.ts does: for a series of whole
// days, as the date it is in the account's zone.
const wallsToEnd = (
  rule: string,
  anchorWall: number,
  fromWall: number,
  anchor: TaskTime,
  timeZone: string
): number[] => {
  const utc = splitUtcUntil(rule).until
  let until = utc?.getTime() ?? Number.POSITIVE_INFINITY
  if (utc && anchor.allDay) {
    until = wallMs(toWallClockIso(utc, timeZone).slice(0, 10))
  }
  return ruleWalls(rule, anchorWall, fromWall).filter((w) => occurrenceKey(w, anchor, timeZone) <= until)
}

// The moved rule with its UNTIL moved to the last of as many occurrences as
// the series had left, when it would have fewer up to the old one. Rule
// occurrences are counted, skipped ones too, since they keep their place.
// `endMoved`: the date it ends on now.
const keptCount = (
  rules: { from: string; to: string },
  step: OpenStep,
  to: { anchor: TaskTime; wall: number },
  timeZone: string
): { endMoved?: string; rule: string } => {
  const unchanged = { rule: rules.to }
  if (!UNTIL_RE.test(rules.to)) {
    return unchanged
  }
  const left = wallsToEnd(rules.from, step.anchorWall, step.current.wall, step.anchor, timeZone).length
  const after = wallsToEnd(rules.to, to.wall, to.wall, to.anchor, timeZone).length
  if (left >= MAX_MAPPED || after >= left) {
    return unchanged
  }
  const open = rules.to
    .split(';')
    .filter((part) => !UNTIL_PART_RE.test(part.trim()))
    .join(';')
  const last = ruleWalls(open, to.wall, to.wall)[left - 1]
  if (last === undefined) {
    return unchanged
  }
  const until = to.anchor.allDay
    ? valueIn(to.anchor, last)
    : `${icalWall(instantOf({ ...to.anchor, value: wallValue(last, to.anchor) }, timeZone))}Z`
  return {
    endMoved: new Date(last).toISOString().slice(0, 10),
    rule: rules.to.replace(UNTIL_VALUE_RE, (_all, lead: string) => `${lead}${until}`),
  }
}

// Each occurrence from the open one on, by its key, at its place in the new
// series: the nth of the old rule becomes the nth of the new one.
const mappingFor = (
  step: OpenStep,
  rules: { from: string; to: string },
  to: { anchor: TaskTime; retyped: boolean; wall: number },
  timeZone: string
): Mapping => {
  const { anchor } = step
  const currentKey = occurrenceKey(step.current.wall, anchor, timeZone)
  const oldWalls = ruleWalls(rules.from, step.anchorWall, step.current.wall)
  const newWalls = wallsToEnd(rules.to, to.wall, to.wall, to.anchor, timeZone)
  return {
    anchor,
    ...(to.retyped ? { retyped: to.anchor } : {}),
    place: (key) => {
      const i = oldWalls.findIndex((w) => occurrenceKey(w, anchor, timeZone) === key)
      const from = oldWalls[i]
      if (key < currentKey || from === undefined) {
        return
      }
      const moved = newWalls[i]
      return moved === undefined ? 'gone' : { from, to: moved }
    },
    timeZone,
  }
}

// The overrides from the open occurrence on, moved; the open occurrence's own
// takes the new due date and start.
const movedOverrides = (
  later: Stored[],
  m: Mapping,
  open: ParsedTodo | undefined,
  lines: { due: string; start?: string }
): Map<Component, Component | null> => {
  const mapped = new Map<Component, Component | null>()
  for (const o of later) {
    const moved = mappedOverride(o, m)
    if (moved === undefined) {
      continue
    }
    if (moved === null) {
      mapped.set(o.component, null)
      continue
    }
    const own =
      o.todo === open
        ? withProperties(moved, {
            ...(hasProperty(moved, 'DUE') ? { DUE: lines.due } : {}),
            ...(lines.start && hasProperty(moved, 'DTSTART') ? { DTSTART: lines.start } : {}),
          })
        : moved
    mapped.set(o.component, own)
  }
  return mapped
}

interface MoveCheck {
  cal: StoredCalendar
  changes: Record<string, string | null>
  master: Stored
  masterBase: Component
  overrides: Map<Component, Component | null>
  p: UpdateParams
}

// Whether the moved series has its open occurrence at `toWall`.
const opensAt = (c: MoveCheck, toWall: number): boolean => {
  let check = replacedCalendar(c.cal, c.master.component, withProperties(c.masterBase, c.changes))
  for (const [from, to] of c.overrides) {
    check = replacedCalendar(check, from, to)
  }
  const checked = storedTodos(check, c.p.uid)
  const master = checked.find((s) => s.todo.recurrenceId === undefined)
  if (!master) {
    return false
  }
  const others = checked.filter((s) => s !== master).map((s) => s.todo)
  const after = seriesStep(master.todo, others, c.p.timeZone)
  return after.kind === 'open' && after.current.wall === toWall
}

// Why the moved series does not open on the new date.
const notOpenReason = (overrides: Stored[], newKey: number, rule: string): RepeatingReason => {
  const done = overrides.filter((o) => isDone(o.todo)).map((o) => Date.parse(o.todo.recurrenceId ?? ''))
  if (done.some((k) => k >= newKey)) {
    return 'before-done'
  }
  return UNTIL_RE.test(rule) ? 'until' : 'rule'
}

// A due time written in the series' own zone (UTC for a UTC series), so the
// moved series keeps one form; a date, or a floating series, as it is.
const inSeriesZone = (due: TodoDue, series: TaskTime): TodoDue => {
  if (!('at' in due) || series.allDay) {
    return due
  }
  if (series.tzid && isValidTimeZone(series.tzid)) {
    return { at: due.at, timeZone: series.tzid }
  }
  return series.value.endsWith('Z') ? { at: due.at, timeZone: UTC_TIME_ZONE } : due
}

// The rewritten rule with its bounds: a COUNT less the occurrences before the
// open one, an UNTIL moved when fewer occurrences would be left (keptCount).
const movedRule = (
  rule: string,
  rewritten: string,
  step: OpenStep,
  to: { anchor: TaskTime; wall: number },
  timeZone: string
): { endMoved?: string; rule: string } => {
  const before = COUNT_RE.test(rule) ? ruleWalls(rule, step.anchorWall, step.anchorWall, step.current.wall).length : 0
  return keptCount({ from: rule, to: before > 0 ? lowerCount(rewritten, before) : rewritten }, step, to, timeZone)
}

// The overrides after the move: each as moved, or as it was; dropped ones out.
const remaining = (overrides: Stored[], mapped: Map<Component, Component | null>): Component[] =>
  overrides.flatMap((o) => {
    const moved = mapped.get(o.component)
    return moved === null ? [] : [moved ?? o.component]
  })

// Whether the series turned from dates into times, or back.
const formOf = (from: TaskTime, to: TaskTime): 'dates' | 'timed' | undefined => {
  if (Boolean(from.allDay) === Boolean(to.allDay)) {
    return
  }
  return to.allDay ? 'dates' : 'timed'
}

// `this-and-following`: the series moved from its open occurrence on.
const followingDue = (cal: StoredCalendar, master: Stored, all: Stored[], p: UpdateParams, due: TodoDue): DueEdit => {
  const { timeZone } = p
  const title = master.todo.title
  const step = openStepOf(master, all, p)
  if (!('anchor' in step)) {
    return { refused: step }
  }
  const { anchor } = step
  const written = writableDue(inSeriesZone(due, dueOf(master.todo) ?? anchor))
  const line = dueLine(written.due)
  const start = startFor(openSlot(master, step), dueTime(written.due), line, timeZone, true)
  const newAnchor = start?.time ?? dueTime(written.due)
  const rruleLine = propertyLine(master.component, 'RRULE') ?? ''
  const rule = lineValue(rruleLine)
  const currentKey = occurrenceKey(step.current.wall, anchor, timeZone)
  const overrides = all.filter((s) => s !== master)
  const later = overrides.filter((o) => Date.parse(o.todo.recurrenceId ?? '') >= currentKey)
  const last = step.following === undefined
  const oldAnchor = { ...anchor, value: wallValue(step.current.wall, anchor) }
  // Every RECURRENCE-ID, EXDATE, RDATE and UNTIL has the value type of the
  // series' start: a move that changes it writes them all anew.
  const retyped = !sameForm(oldAnchor, newAnchor)
  if (retyped && formBlocked(master, rule, newAnchor)) {
    return refusedAs('form', title, last)
  }
  const toWall = wallMs(newAnchor.value)
  const rewritten = rewriteRule(retyped ? untilIn(rule, anchor, newAnchor, timeZone) : rule, step.current.wall, toWall)
  if ('refused' in rewritten) {
    return refusedAs('rule', title, last, rewritten.refused)
  }
  const to = { anchor: newAnchor, retyped, wall: toWall }
  const kept = movedRule(rule, rewritten.rule, step, to, timeZone)
  const newRule = kept.rule
  const mapping = mappingFor(step, { from: rule, to: newRule }, to, timeZone)
  // Fixed-time alarms move by as much as the occurrence, each anchor read in its own zone.
  // The master's alarms belong to its own start, which can be before the open occurrence.
  const alarmBy =
    instantOf(newAnchor, timeZone) - instantOf({ ...anchor, value: wallValue(step.anchorWall, anchor) }, timeZone)
  const masterBase = shiftedAlarms(mappedDates(master.component, mapping), Number.isNaN(alarmBy) ? 0 : alarmBy)
  const mapped = movedOverrides(retyped ? overrides : later, mapping, step.current.override, {
    due: line,
    ...(start ? { start: start.line } : {}),
  })
  const changes = {
    DUE: line,
    DURATION: null,
    ...(start ? { DTSTART: start.line } : {}),
    RRULE: `${lineHead(rruleLine)}:${newRule}`,
  }
  if (retyped && collides(masterBase, remaining(overrides, mapped))) {
    return refusedAs('form', title, last)
  }
  if (!opensAt({ cal, changes, master, masterBase, overrides: mapped, p }, toWall)) {
    return refusedAs(notOpenReason(overrides, occurrenceKey(toWall, newAnchor, timeZone), rule), title, last)
  }
  const form = formOf(anchor, newAnchor)
  return {
    ...(absoluteAlerts(master.component).length > 0 ? { alertsMoved: true as const } : {}),
    changes,
    ...(kept.endMoved ? { endMoved: kept.endMoved } : {}),
    ...(form ? { form } : {}),
    master: masterBase,
    overrides: mapped,
    ...(written.vtimezone ? { vtimezone: written.vtimezone } : {}),
  }
}

const dueEdit = (cal: StoredCalendar, master: Stored, all: Stored[], p: UpdateParams, due: TodoDue | null): DueEdit => {
  if (due === null) {
    return removedDue(master, all, p)
  }
  return master.todo.recurrence === undefined ? oneOffDue(master, p, due) : followingDue(cal, master, all, p, due)
}

// The calendar with the VTIMEZONE for a TZID, unless it has one already.
const withTimeZone = (cal: StoredCalendar, block: string | undefined): StoredCalendar => {
  if (!block) {
    return cal
  }
  const tzid = TZID_RE.exec(block)?.[1]?.trim()
  const has = cal.components.some(
    (c) => c.name === 'VTIMEZONE' && lineValue(propertyLine(c, 'TZID') ?? '').trim() === tzid
  )
  if (has) {
    return cal
  }
  const [zone] = parseCalendar(`BEGIN:VCALENDAR${CRLF}${block}${CRLF}END:VCALENDAR${CRLF}`).components
  return zone ? { ...cal, components: [zone, ...cal.components] } : cal
}

// Title, notes and priority as property lines; null removes one.
const textChanges = (c: TaskChanges): Record<string, string | null> => ({
  ...(c.title === undefined ? {} : { SUMMARY: `SUMMARY:${escapeText(c.title)}` }),
  ...(c.notes === undefined ? {} : { DESCRIPTION: c.notes ? `DESCRIPTION:${escapeText(c.notes)}` : null }),
  ...(c.priority === undefined ? {} : { PRIORITY: c.priority ? `PRIORITY:${c.priority}` : null }),
})

// The text changes an override takes: the properties it carries itself.
const overrideChanges = (c: Component, text: Record<string, string | null>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(text).filter(([name]) => hasProperty(c, name)))

// `this`: the open occurrence split off as a task of its own, with the call's
// changes, and the series moved on to its next occurrence.
const planSplit = (cal: StoredCalendar, master: Stored, all: Stored[], p: UpdateParams): UpdatePlan => {
  const step = openStepOf(master, all, p)
  if (!('anchor' in step)) {
    return { outcome: step }
  }
  if (!step.following) {
    return { outcome: { kind: 'repeating-due', reason: 'last', title: master.todo.title } }
  }
  const source = all.find((s) => s.todo === step.current.override) ?? master
  const { now, timeZone } = p
  const id = `${master.todo.uid}#${step.current.date}`
  const { occurrences: _, ...changes } = p.changes
  const copy = planUpdate({
    changes,
    ical: occurrenceCopy(cal, master, source, step, now, 'open', timeZone),
    now,
    timeZone,
    uid: id,
  })
  if (copy.outcome.kind !== 'changed') {
    return copy
  }
  const series = movedOn({ cal, master, now, source, step, timeZone })
  return {
    ...(copy.update ? { create: copy.update } : {}),
    outcome: { ...copy.outcome, split: { id, ...(series.next ? { next: series.next } : {}) } },
    update: series.update,
  }
}

// The wall clock (the anchor's) of the occurrence with key `key`.
const wallOfKey = (key: number, anchor: TaskTime): number => {
  if (anchor.tzid && isValidTimeZone(anchor.tzid)) {
    return wallMs(toWallClockIso(new Date(key), anchor.tzid).slice(0, 19))
  }
  return key
}

// Whether the open occurrence is the series' last: no later open one in the
// rule (skipped and ticked-off ones are over), and no added date (RDATE)
// after it.
const isLast = (master: Stored, step: OpenStep, timeZone: string): boolean => {
  if (step.following) {
    return false
  }
  const currentKey = occurrenceKey(step.current.wall, step.anchor, timeZone)
  return listValues(master.component, 'RDATE').every(
    (l) =>
      !PERIOD_RE.test(l.head) &&
      l.values.every((raw) => {
        const iso = isoOf(raw)
        return iso !== undefined && excludedKey(iso, step.anchor, timeZone) <= currentKey
      })
  )
}

// The master's own lines the one-off keeps (occurrenceTask leaves them out):
// the open occurrence's override wins for its progress.
const KEPT = ['UID', 'CREATED', 'SEQUENCE', 'DTSTAMP', 'LAST-MODIFIED']
const PROGRESS = ['STATUS', 'PERCENT-COMPLETE']

// The series' last occurrence moved: the task becomes a one-off at that
// occurrence (its override's changes in, the series' rule and dates out), the
// call's changes applied to it as to any one-off, and each occurrence an
// override ticked off a completed record of its own (complete_tasks' form and
// id), so it stays ticked off. Other overrides, of occurrences passed or
// cancelled, go with the series.
const planLast = (cal: StoredCalendar, master: Stored, all: Stored[], step: OpenStep, p: UpdateParams): UpdatePlan => {
  const { now, timeZone } = p
  const source = all.find((s) => s.todo === step.current.override) ?? master
  const { dates, task } = occurrenceTask(master, source, step, 'open', timeZone)
  const line = (name: string, from: Stored[]): string | null =>
    from.map((s) => propertyLine(s.component, name)).find((l) => l !== undefined) ?? null
  const kept = Object.fromEntries([
    ...KEPT.map((name) => [name, line(name, [master])]),
    ...PROGRESS.map((name) => [name, line(name, [source, master])]),
  ])
  const oneOff = withProperties(task, { ...dates, ...kept })
  const others = cal.components.filter((c) => c.name !== 'VTODO')
  const ical = serializeCalendar({ ...cal, components: [...others, oneOff] })
  const { occurrences: _, ...changes } = p.changes
  const plan = planUpdate({ changes, ical, now, timeZone, uid: p.uid })
  if (plan.outcome.kind !== 'changed') {
    return plan
  }
  const records = all
    .filter((o) => o !== master && isDone(o.todo))
    .map((o) => {
      const key = Date.parse(o.todo.recurrenceId ?? '')
      const date = occurrenceDate(key, step.anchor)
      const at = { ...step, current: { date, override: o.todo, wall: wallOfKey(key, step.anchor) } }
      return { ical: occurrenceCopy(cal, master, o, at, now, 'done', timeZone), id: `${master.todo.uid}#${date}` }
    })
  return {
    ...plan,
    outcome: { ...plan.outcome, oneOff: true },
    ...(records.length > 0 ? { records } : {}),
  }
}

// Why a change to a repeating task is refused before anything is planned.
const repeatingGate = (changes: TaskChanges): RepeatingReason | undefined => {
  if (changes.due === undefined) {
    return changes.occurrences === undefined ? undefined : 'no-due'
  }
  if (changes.due === null) {
    return 'remove'
  }
  return changes.occurrences === undefined ? 'which' : undefined
}

// An override with the call's changes, null when the move drops it, or
// undefined when it keeps as it was.
const changedOverride = (
  o: Stored,
  due: DueChange,
  text: Record<string, string | null>,
  opts: { dropsAlarms: boolean; now: Date }
): Component | null | undefined => {
  const moved = due.overrides?.get(o.component)
  if (moved === null) {
    return null
  }
  const base = moved ?? o.component
  const own = overrideChanges(base, text)
  const dropsAlarms = opts.dropsAlarms && base.entries.some(isAlarm)
  if (Object.keys(own).length === 0 && !dropsAlarms && !moved) {
    return
  }
  const changed = stamped(base, opts.now, own)
  return dropsAlarms ? withAlarm(changed, null) : changed
}

// A repeating task's plan when it is refused or split; undefined to go on.
const repeatingPlan = (cal: StoredCalendar, master: Stored, all: Stored[], p: UpdateParams): UpdatePlan | undefined => {
  if (master.todo.recurrence === undefined) {
    return
  }
  const reason = repeatingGate(p.changes)
  if (p.changes.due && (reason === undefined || reason === 'which')) {
    // The series' last occurrence moves whatever `occurrences` says.
    const step = openStepOf(master, all, p)
    if ('anchor' in step && isLast(master, step, p.timeZone)) {
      return planLast(cal, master, all, step, p)
    }
  }
  if (reason) {
    return { outcome: { kind: 'repeating-due', reason, title: master.todo.title } }
  }
  return p.changes.due !== undefined && p.changes.occurrences === 'this' ? planSplit(cal, master, all, p) : undefined
}

export const planUpdate = (p: UpdateParams): UpdatePlan => {
  const cal = parseCalendar(p.ical)
  const all = storedTodos(cal, p.uid)
  const master = all.find((s) => s.todo.recurrenceId === undefined)
  if (!master) {
    return { outcome: { kind: 'not-found' } }
  }
  const oldTitle = master.todo.title
  if (all.some((s) => isAssigned(s.component))) {
    return { outcome: { kind: 'assigned', title: oldTitle } }
  }
  const { changes, now } = p
  const repeating = repeatingPlan(cal, master, all, p)
  if (repeating) {
    return repeating
  }
  const title = changes.title ?? oldTitle
  let due: DueChange = { changes: {} }
  if (changes.due !== undefined) {
    const edit = dueEdit(cal, master, all, p, changes.due)
    if ('refused' in edit) {
      return { outcome: edit.refused }
    }
    due = edit
  }
  const text = textChanges(changes)
  const alarm = changes.alertAt === undefined ? undefined : changes.alertAt && alarmLines(title, changes.alertAt)

  let masterOut = stamped(due.master ?? master.component, now, { ...text, ...due.changes })
  if (alarm !== undefined) {
    masterOut = withAlarm(masterOut, alarm)
  }
  let out = replacedCalendar(cal, master.component, masterOut)
  for (const o of all.filter((s) => s !== master)) {
    const changed = changedOverride(o, due, text, { dropsAlarms: alarm !== undefined, now })
    if (changed !== undefined) {
      out = replacedCalendar(out, o.component, changed)
    }
  }
  out = withTimeZone(out, due.vtimezone)
  return {
    outcome: {
      alerts: absoluteAlerts(masterOut),
      kind: 'changed',
      title,
      ...(due.alertsMoved && alarm === undefined ? { alertsMoved: true as const } : {}),
      ...(due.endMoved ? { endMoved: due.endMoved } : {}),
      ...(due.form ? { form: due.form } : {}),
    },
    update: serializeCalendar(out),
  }
}
