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
//     occurrences before, UNTIL stays, later overrides and skipped dates move
//     to the same place in the new series, and fixed-time alarms move with it.
//     Added dates (RDATE) stay.
// - An alert replaces every alarm of the task with one at a fixed time, the
//   form create_task writes, and overrides lose theirs; "none" removes them all.
//
// Pure in/out, like task-completion.ts; the tool reads and writes
// (tools/update-task.ts).

import { type ParsedTodo } from '../ical/index.ts'
import { foldLine } from './ical.ts'
import { splitUtcUntil } from './recurrence.ts'
import { seriesRule } from './rule-occurs.ts'
import { rewriteRule } from './rule-rewrite.ts'
import {
  ABSOLUTE_TRIGGER_RE,
  COUNT_RE,
  ICAL_UTC_RE,
  icalValue,
  isAssigned,
  lowerCount,
  movedOn,
  occurrenceCopy,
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
  // `this` on the series' last occurrence.
  | 'last'
  // `this-and-following`: the rule cannot be moved faithfully.
  | 'rule'
  // `this-and-following`: the new date is after the series' end.
  | 'until'
  // `this-and-following`: the new date is on or before an occurrence ticked off.
  | 'before-done'
  // `this-and-following`: a date for a timed series or the other way round,
  // where the end or changed or skipped occurrences would need it too.
  | 'form'

export type UpdateOutcome =
  | { kind: 'not-found' }
  | { kind: 'assigned'; title: string }
  // `last`: the open occurrence is the series' last.
  | { kind: 'repeating-due'; last?: true; reason: RepeatingReason; title: string }
  // The id names another occurrence than the open one, `next`.
  | { kind: 'not-open'; next: string; title: string }
  // Removing the due date would leave an alarm set relative to it.
  | { kind: 'relative-alarm'; title: string }
  // `alerts`: the fixed-time alerts the task has afterwards; `alertsMoved`
  // when they moved with a series. `split`: the open occurrence became a task
  // of its own with id `id`, and the series goes on at `next`.
  | {
      alerts: Date[]
      alertsMoved?: true
      kind: 'changed'
      split?: { id: string; next?: { due?: string; id: string } }
      title: string
    }

export interface UpdatePlan {
  // A new object for the task list: the occurrence `this` split off.
  create?: string
  outcome: UpdateOutcome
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

// `last`: the open occurrence is the series' last, so `this` is no way out.
const refusedAs = (reason: RepeatingReason, title: string, last = false): { refused: UpdateOutcome } => ({
  refused: { kind: 'repeating-due', reason, title, ...(last ? { last: true as const } : {}) },
})

const hasDates = (master: Stored): boolean =>
  hasProperty(master.component, 'EXDATE') || hasProperty(master.component, 'RDATE')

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
  timeZone: string
}

const instantBy = (m: Mapping, from: number, to: number): number => {
  const by =
    instantOf({ ...m.anchor, value: wallValue(to, m.anchor) }, m.timeZone) -
    instantOf({ ...m.anchor, value: wallValue(from, m.anchor) }, m.timeZone)
  return Number.isNaN(by) ? 0 : by
}

// The EXDATE entries with their values from the open occurrence on moved to
// their place in the moved series; one past its end goes.
const mappedExdates = (c: Component, m: Mapping): Component => ({
  ...c,
  entries: c.entries.flatMap((e) => {
    if (e.key !== 'EXDATE') {
      return [e]
    }
    const line = e.lines.map((l, i) => (i === 0 ? l : l.slice(1))).join('')
    const values = lineValue(line)
      .split(',')
      .flatMap((raw) => {
        const iso = isoOf(raw)
        const at = iso === undefined ? undefined : m.place(excludedKey(iso, m.anchor, m.timeZone))
        if (at === 'gone') {
          return []
        }
        return [at ? valueAt(raw, at.to, m.anchor, m.timeZone) : raw]
      })
    return values.length > 0
      ? [{ key: e.key, lines: foldLine(`${lineHead(line)}:${values.join(',')}`).split(CRLF) }]
      : []
  }),
})

// An override from the open occurrence on, moved to its place in the moved
// series: its RECURRENCE-ID, and its own start and due by as much. null when
// the moved series ends before it, so it goes.
const mappedOverride = (o: Stored, m: Mapping): Component | null | undefined => {
  const at = m.place(Date.parse(o.todo.recurrenceId ?? ''))
  if (at === 'gone') {
    return null
  }
  if (!at) {
    return
  }
  const wallBy = at.to - at.from
  const by = instantBy(m, at.from, at.to)
  let c = withLine(
    o.component,
    'RECURRENCE-ID',
    (l) => `${lineHead(l)}:${valueAt(lineValue(l), at.to, m.anchor, m.timeZone)}`
  )
  for (const name of ['DTSTART', 'DUE'] as const) {
    c = withLine(c, name, (l) => `${lineHead(l)}:${shiftedValue(lineValue(l), wallBy, by)}`)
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

// Each occurrence from the open one on, by its key, at its place in the new
// series: the nth of the old rule becomes the nth of the new one.
const mappingFor = (step: OpenStep, rules: { from: string; to: string }, toWall: number, timeZone: string): Mapping => {
  const { anchor } = step
  const currentKey = occurrenceKey(step.current.wall, anchor, timeZone)
  const oldWalls = ruleWalls(rules.from, step.anchorWall, step.current.wall)
  // ruleWalls leaves a UTC UNTIL to the caller, as the walk in tasks.ts does.
  const until = splitUtcUntil(rules.to).until?.getTime() ?? Number.POSITIVE_INFINITY
  const newWalls = ruleWalls(rules.to, toWall, toWall).filter((w) => occurrenceKey(w, anchor, timeZone) <= until)
  return {
    anchor,
    place: (key) => {
      const i = oldWalls.findIndex((w) => occurrenceKey(w, anchor, timeZone) === key)
      const from = oldWalls[i]
      if (key < currentKey || from === undefined) {
        return
      }
      const to = newWalls[i]
      return to === undefined ? 'gone' : { from, to }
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
  // Every RECURRENCE-ID, EXDATE, RDATE and UNTIL has the value type of the series' start.
  const typed = UNTIL_RE.test(rule) || overrides.length > 0 || hasDates(master)
  if (!sameForm(oldAnchor, newAnchor) && typed) {
    return refusedAs('form', title, last)
  }
  const toWall = wallMs(newAnchor.value)
  const rewritten = rewriteRule(rule, step.current.wall, toWall)
  if ('refused' in rewritten) {
    return refusedAs('rule', title, last)
  }
  const before = COUNT_RE.test(rule) ? ruleWalls(rule, step.anchorWall, step.anchorWall, step.current.wall).length : 0
  const newRule = before > 0 ? lowerCount(rewritten.rule, before) : rewritten.rule
  const mapping = mappingFor(step, { from: rule, to: newRule }, toWall, timeZone)
  // Fixed-time alarms move by as much as the occurrence, each anchor read in its own zone.
  // The master's alarms belong to its own start, which can be before the open occurrence.
  const alarmBy =
    instantOf(newAnchor, timeZone) - instantOf({ ...anchor, value: wallValue(step.anchorWall, anchor) }, timeZone)
  const masterBase = shiftedAlarms(mappedExdates(master.component, mapping), Number.isNaN(alarmBy) ? 0 : alarmBy)
  const mapped = movedOverrides(later, mapping, step.current.override, {
    due: line,
    ...(start ? { start: start.line } : {}),
  })
  const changes = {
    DUE: line,
    DURATION: null,
    ...(start ? { DTSTART: start.line } : {}),
    RRULE: `${lineHead(rruleLine)}:${newRule}`,
  }
  if (!opensAt({ cal, changes, master, masterBase, overrides: mapped, p }, toWall)) {
    return refusedAs(notOpenReason(overrides, occurrenceKey(toWall, newAnchor, timeZone), rule), title, last)
  }
  return {
    ...(absoluteAlerts(master.component).length > 0 ? { alertsMoved: true as const } : {}),
    changes,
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
    },
    update: serializeCalendar(out),
  }
}
