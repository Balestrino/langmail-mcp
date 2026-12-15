// The entries list_tasks shows. A stored task object holds one VTODO, or for a
// repeating task a master VTODO (DTSTART, DUE, RRULE, EXDATE) plus one override
// per occurrence a task app changed or ticked off (RFC 5545 §3.8.4.4). This
// module turns those into what the user asks about: each task once, a repeating
// one at its next open occurrence, with the moment it falls due.
//
// Times are handled on the wall clock the values are written in, and turned into
// instants only to compare them with now and with a window. A due *date* falls
// due at the end of that day in the account's time zone; a floating date-time
// (no zone) is read in the account's zone too.
//
// Pure in/out over parsed VTODOs, like agenda.ts.

import { type ParsedTodo, parseWallClockInZone } from '../ical/index.ts'
import { splitUtcUntil } from './recurrence.ts'
import { seriesRule } from './rule-occurs.ts'
import { isValidTimeZone, toWallClockIso } from './timezone.ts'
import { messageIdOfUrl } from './vtodo.ts'

const DAY_MS = 86_400_000

// How many occurrences of a repeating task are walked looking for the next open
// one. Past this the task is shown as stored, with a note.
const MAX_WALKED = 1000

// A date-time value as written: a date, wall clock in a zone, UTC, or floating.
export interface TaskTime {
  allDay?: true
  // IANA zone of a wall-clock value; absent for UTC (`…Z`), floating and dates.
  tzid?: string
  value: string
}

export interface TaskEntry {
  // When it was ticked off, as an ISO instant: COMPLETED, or when the task was
  // last written when the app stored no COMPLETED. Completed entries only.
  completedAt?: string
  completedMs?: number
  // When the task was first written (CREATED), as stored.
  created?: string
  description?: string
  due?: TaskTime
  // The moment the task falls due, epoch ms. Absent for an undated task.
  dueMs?: number
  // The JMAP id of the email the task was made from, when create_task made it.
  emailId?: string
  // What list_tasks prints as `id:` and the write tools take: the UID, and for
  // an occurrence of a repeating task the UID plus the occurrence's date.
  id: string
  // The Message-ID (no angle brackets) of the email the task was made from,
  // from its `message:` URL (create_task's, or Apple Mail's).
  messageId?: string
  priority?: number
  // The series' RRULE, on every entry of a repeating task.
  recurrence?: string
  title: string
  // A repeating task whose next open occurrence could not be worked out (its
  // rule or zone could not be read, or more than MAX_WALKED occurrences were
  // ticked off). Shown as stored.
  unexpanded?: true
}

export type TaskStatus = 'open' | 'completed'

export const isDone = (todo: ParsedTodo): boolean =>
  todo.status === 'COMPLETED' || todo.completed !== undefined || (todo.percentComplete ?? 0) >= 100
const isCancelled = (todo: ParsedTodo): boolean => todo.status === 'CANCELLED'

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/u

// A wall-clock value read as if it were UTC, in epoch ms: the space occurrences
// are expanded and shifted in. NaN when it is not a date or date-time.
export const wallMs = (value: string): number => {
  if (DATE_ONLY_RE.test(value)) {
    return Date.parse(`${value}T00:00:00Z`)
  }
  return Date.parse(value.endsWith('Z') ? value : `${value}Z`)
}

export const wallValue = (ms: number, like: TaskTime): string => {
  const iso = new Date(ms).toISOString()
  if (like.allDay) {
    return iso.slice(0, 10)
  }
  return like.value.endsWith('Z') ? `${iso.slice(0, 19)}Z` : iso.slice(0, 19)
}

// The instant a value names. A date names its midnight in `timeZone`; `endOfDay`
// moves that to the next midnight, when a due date falls due.
export const instantOf = (time: TaskTime, timeZone: string, endOfDay = false): number => {
  try {
    if (time.allDay) {
      const day = endOfDay ? new Date(Date.parse(`${time.value}T00:00:00Z`) + DAY_MS) : new Date(`${time.value}Z`)
      return parseWallClockInZone(`${day.toISOString().slice(0, 10)}T00:00:00`, timeZone).getTime()
    }
    if (time.value.endsWith('Z')) {
      return Date.parse(time.value)
    }
    const zone = time.tzid && isValidTimeZone(time.tzid) ? time.tzid : timeZone
    return parseWallClockInZone(time.value, zone).getTime()
  } catch {
    return Number.NaN
  }
}

const timeOf = (value: string | undefined, allDay?: true, tzid?: string): TaskTime | undefined =>
  value ? { value, ...(allDay ? { allDay } : {}), ...(tzid ? { tzid } : {}) } : undefined

export const dueOf = (todo: ParsedTodo): TaskTime | undefined => timeOf(todo.due, todo.dueAllDay, todo.dueTzid)
export const startOf = (todo: ParsedTodo): TaskTime | undefined => timeOf(todo.start, todo.startAllDay, todo.startTzid)

const fallsDue = (due: TaskTime | undefined, timeZone: string): number | undefined => {
  if (!due) {
    return
  }
  const ms = instantOf(due, timeZone, true)
  return Number.isNaN(ms) ? undefined : ms
}

// Title, notes, priority and the email link come from the override when it
// has them, else from the master: an override only has to carry what changed.
const merged = (
  master: ParsedTodo,
  override?: ParsedTodo
): Pick<TaskEntry, 'created' | 'description' | 'emailId' | 'messageId' | 'priority' | 'title'> => {
  const description = override?.description ?? master.description
  const priority = override?.priority ?? master.priority
  const url = override?.url ?? master.url
  const messageId = url ? messageIdOfUrl(url) : undefined
  const emailId = override?.emailId ?? master.emailId
  return {
    title: override?.title || master.title,
    ...(master.created ? { created: master.created } : {}),
    ...(description ? { description } : {}),
    ...(emailId ? { emailId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(priority ? { priority } : {}),
  }
}

const completedEntry = (todo: ParsedTodo, id: string, master: ParsedTodo = todo): TaskEntry => {
  const stamp = todo.completed ?? todo.lastModified
  const completedMs = stamp ? Date.parse(stamp.endsWith('Z') || stamp.length === 10 ? stamp : `${stamp}Z`) : Number.NaN
  const due = dueOf(todo)
  return {
    id,
    ...merged(master, todo === master ? undefined : todo),
    ...(due ? { due } : {}),
    ...(Number.isNaN(completedMs) ? {} : { completedAt: new Date(completedMs).toISOString(), completedMs }),
    ...(master.recurrence ? { recurrence: master.recurrence } : {}),
  }
}

const openEntry = (todo: ParsedTodo, timeZone: string): TaskEntry => {
  const due = dueOf(todo)
  const dueMs = fallsDue(due, timeZone)
  return {
    id: todo.uid,
    ...merged(todo),
    ...(due ? { due } : {}),
    ...(dueMs === undefined ? {} : { dueMs }),
  }
}

// The key an occurrence is matched on: its original start as an instant, or for
// a date series its date's UTC midnight — the form parseTodos gives a
// RECURRENCE-ID and a DATE EXDATE.
// A floating series is matched on its wall clock read as UTC, as the parser
// reads its RECURRENCE-ID.
const isFloating = (time: TaskTime): boolean => !(time.allDay || time.tzid || time.value.endsWith('Z'))
export const occurrenceKey = (wall: number, anchor: TaskTime, timeZone: string): number =>
  anchor.allDay || isFloating(anchor) ? wall : instantOf({ ...anchor, value: wallValue(wall, anchor) }, timeZone)

export const excludedKey = (value: string, anchor: TaskTime, timeZone: string): number => {
  if (anchor.allDay) {
    return Date.parse(value.slice(0, 10))
  }
  if (value.endsWith('Z') || isFloating(anchor)) {
    return wallMs(value)
  }
  return instantOf({ value, ...(anchor.tzid ? { tzid: anchor.tzid } : {}) }, timeZone)
}

// The date an occurrence is addressed by: its original start's date in the
// series' own zone.
export const occurrenceDate = (key: number, anchor: TaskTime): string => {
  if (anchor.tzid && isValidTimeZone(anchor.tzid)) {
    return toWallClockIso(new Date(key), anchor.tzid).slice(0, 10)
  }
  return new Date(key).toISOString().slice(0, 10)
}

const toIcalWall = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/gu, '')

interface WalkParams {
  // Key of the latest occurrence ticked off or cancelled; the walk starts after it.
  after: number
  anchor: TaskTime
  anchorWall: number
  isOpen: (key: number) => boolean
  rrule: string
  timeZone: string
}

interface Walk {
  found?: { key: number; wall: number }
  walked: number
}

// The far end of a walk: rrule's own limit.
const WALK_END = new Date(Date.UTC(9999, 11, 31))

// Walks a series' occurrences after `after` to the first open one. It starts
// two days before `after` on the wall clock (more than any zone offset), so a
// long series ticked off for years is not walked from its first occurrence;
// the key check drops the few before `after`. An all-day series' UTC UNTIL is
// read as the date it is in the account's zone, the day a producer east of
// UTC meant by it.
const walkToOpen = (p: WalkParams): Walk => {
  const { rule, until } = splitUtcUntil(p.rrule)
  const untilKey = until && (p.anchor.allDay ? wallMs(toWallClockIso(until, p.timeZone).slice(0, 10)) : until.getTime())
  const series = seriesRule(`DTSTART:${toIcalWall(p.anchorWall)}\nRRULE:${rule}`)
  const from = Number.isFinite(p.after)
    ? new Date(Math.max(p.anchorWall, p.after - 2 * DAY_MS))
    : new Date(p.anchorWall)
  let found: Walk['found']
  let walked = 0
  series.between(from, WALK_END, true, (date) => {
    const wall = date.getTime()
    const key = occurrenceKey(wall, p.anchor, p.timeZone)
    if (untilKey !== undefined && key > untilKey) {
      return false
    }
    if (key <= p.after) {
      return true
    }
    walked += 1
    if (walked > MAX_WALKED) {
      return false
    }
    if (p.isOpen(key)) {
      found = { key, wall }
      return false
    }
    return true
  })
  return { walked, ...(found ? { found } : {}) }
}

interface SeriesWalk {
  anchor: TaskTime
  anchorWall: number
  byKey: Map<number, ParsedTodo>
  params: WalkParams
}

// What walking a repeating task needs, or undefined when its rule, start or
// zone cannot be read. The walk starts after the latest occurrence ticked off
// or cancelled, and skips excluded ones and ones an override ticks off.
const seriesWalk = (master: ParsedTodo, overrides: ParsedTodo[], timeZone: string): SeriesWalk | undefined => {
  const anchor = startOf(master) ?? dueOf(master)
  const rrule = master.recurrence
  if (!(anchor && rrule)) {
    return
  }
  const anchorWall = wallMs(anchor.value)
  if (Number.isNaN(anchorWall) || (anchor.tzid && !isValidTimeZone(anchor.tzid))) {
    return
  }
  const byKey = new Map(overrides.map((o) => [Date.parse(o.recurrenceId ?? ''), o]))
  const closed = overrides.filter((o) => isDone(o) || isCancelled(o)).map((o) => Date.parse(o.recurrenceId ?? ''))
  const excluded = new Set((master.excludedDates ?? []).map((v) => excludedKey(v, anchor, timeZone)))
  const isOpen = (key: number): boolean => {
    const override = byKey.get(key)
    return !(excluded.has(key) || (override && (isDone(override) || isCancelled(override))))
  }
  const after = closed.length > 0 ? Math.max(...closed) : Number.NEGATIVE_INFINITY
  return { anchor, anchorWall, byKey, params: { after, anchor, anchorWall, isOpen, rrule, timeZone } }
}

// Where a repeating task stands, for complete_tasks: its next open occurrence
// (the one list_tasks shows), the open one after it, and how many occurrences
// the rule makes before that one, which a COUNT loses when the series moves
// there. `unreadable` when its rule, start or zone cannot be read; `closed`
// when nothing is open.
export type SeriesStep = { kind: 'closed' } | { kind: 'unreadable' } | OpenStep

export interface OpenStep {
  anchor: TaskTime
  anchorWall: number
  current: { date: string; override?: ParsedTodo; wall: number }
  following?: { passed: number; wall: number }
  kind: 'open'
}

export const seriesStep = (master: ParsedTodo, overrides: ParsedTodo[], timeZone: string): SeriesStep => {
  if (isDone(master) || isCancelled(master)) {
    return { kind: 'closed' }
  }
  const walk = seriesWalk(master, overrides, timeZone)
  if (!walk) {
    return { kind: 'unreadable' }
  }
  const { anchor, anchorWall, byKey, params } = walk
  try {
    const { found, walked } = walkToOpen(params)
    if (!found) {
      return { kind: walked > MAX_WALKED ? 'unreadable' : 'closed' }
    }
    const override = byKey.get(found.key)
    const current = { date: occurrenceDate(found.key, anchor), wall: found.wall, ...(override ? { override } : {}) }
    const nextWalk = walkToOpen({ ...params, after: found.key })
    const next = nextWalk.found
    if (!next && nextWalk.walked > MAX_WALKED) {
      return { kind: 'unreadable' }
    }
    if (!next) {
      return { anchor, anchorWall, current, kind: 'open' }
    }
    const { rule } = splitUtcUntil(params.rrule)
    const series = seriesRule(`DTSTART:${toIcalWall(anchorWall)}\nRRULE:${rule}`)
    let passed = 0
    series.between(new Date(anchorWall), new Date(next.wall), true, (date) => {
      if (date.getTime() >= next.wall) {
        return false
      }
      passed += 1
      return true
    })
    return { anchor, anchorWall, current, following: { passed, wall: next.wall }, kind: 'open' }
  } catch {
    return { kind: 'unreadable' }
  }
}

// The next open occurrence of a repeating task: the first one after the latest
// occurrence ticked off or cancelled, skipping excluded ones and ones an
// override ticks off. A task app that ticks a repeating task off by moving its
// dates forward (one VTODO, no overrides) has its next open occurrence first.
const nextOpenOccurrence = (master: ParsedTodo, overrides: ParsedTodo[], timeZone: string): TaskEntry | undefined => {
  const due = dueOf(master)
  const rrule = master.recurrence
  const stored = (): TaskEntry => ({ ...openEntry(master, timeZone), recurrence: rrule ?? '', unexpanded: true })
  const series = seriesWalk(master, overrides, timeZone)
  if (!(series && rrule)) {
    return stored()
  }
  const { anchor, anchorWall, byKey } = series
  let walk: Walk
  try {
    walk = walkToOpen(series.params)
  } catch {
    return stored()
  }
  const { found, walked } = walk
  if (!found) {
    // Every occurrence is ticked off, excluded or past UNTIL: nothing is open.
    // A walk cut off at MAX_WALKED is not known to be over, so it is listed.
    return walked > MAX_WALKED ? stored() : undefined
  }
  const override = byKey.get(found.key)
  const id = `${master.uid}#${occurrenceDate(found.key, anchor)}`
  const occurrenceDue =
    (override && dueOf(override)) ??
    (due ? { ...due, value: wallValue(found.wall + (wallMs(due.value) - anchorWall), due) } : undefined)
  const dueMs = fallsDue(occurrenceDue, timeZone)
  return {
    id,
    ...merged(master, override),
    recurrence: rrule,
    ...(occurrenceDue ? { due: occurrenceDue } : {}),
    ...(dueMs === undefined ? {} : { dueMs }),
  }
}

// The completed entries of one task: the task itself once ticked off, and each
// occurrence of a repeating task an override ticks off.
const completedEntries = (master: ParsedTodo, overrides: ParsedTodo[]): TaskEntry[] => {
  const entries = isDone(master) ? [completedEntry(master, master.uid)] : []
  if (!master.recurrence) {
    return entries
  }
  const anchor = startOf(master) ?? dueOf(master)
  for (const o of overrides.filter(isDone)) {
    const key = Date.parse(o.recurrenceId ?? '')
    const date = anchor ? occurrenceDate(key, anchor) : new Date(key).toISOString().slice(0, 10)
    entries.push(completedEntry(o, `${master.uid}#${date}`, master))
  }
  return entries
}

// The open entry of one task, if it has one: a ticked-off or cancelled task has
// none, a repeating one is at its next open occurrence.
const openEntryOf = (master: ParsedTodo, overrides: ParsedTodo[], timeZone: string): TaskEntry | undefined => {
  if (isDone(master) || isCancelled(master)) {
    return
  }
  return master.recurrence ? nextOpenOccurrence(master, overrides, timeZone) : openEntry(master, timeZone)
}

// One stored task object → the entries it lists for `status`. Components are
// grouped by UID: an object holds one task and the overrides of its occurrences.
export const taskEntries = (todos: ParsedTodo[], status: TaskStatus, timeZone: string): TaskEntry[] => {
  const byUid = new Map<string, ParsedTodo[]>()
  for (const todo of todos) {
    byUid.set(todo.uid, [...(byUid.get(todo.uid) ?? []), todo])
  }
  return [...byUid.values()].flatMap((components) => {
    const master = components.find((c) => c.recurrenceId === undefined)
    if (!master) {
      return []
    }
    const overrides = components.filter((c) => c.recurrenceId !== undefined)
    if (status === 'completed') {
      return completedEntries(master, overrides)
    }
    const entry = openEntryOf(master, overrides, timeZone)
    return entry ? [entry] : []
  })
}
