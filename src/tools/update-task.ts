// update_task tool — changes one of the user's tasks (a VTODO) by the id
// list_tasks prints: its title, due date, notes, priority or alert, and moves
// it to another task list. What is written is caldav/task-update.ts: only the
// properties the call names change. A move is a WebDAV MOVE (caldav/client.ts
// moveEvent), so the stored task goes over byte for byte.
//
// A repeating task's due date moves only with `occurrences`, except on its
// last occurrence, where the task becomes a one-off. `this` writes the
// occurrence split off as a new object (in `list` when the call names one, so
// the series stays where it is) before the series moves on, and deletes it
// again when the server refuses the series, so a failure never loses the
// occurrence. The one-off writes the records of occurrences ticked off the
// same way, before the task.
//
// A task is not a calendar event (update_calendar_event); the descriptions
// point at each other.
//
// Logic sits behind a `Deps` interface so it unit-tests without live Stalwart;
// `makeLiveDeps` wires tsdav in.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type CalDavConfig,
  CalDavError,
  type DeleteEventParams,
  deleteEvent,
  type FetchTasksParams,
  fetchTaskLists,
  fetchTasks,
  type MoveEventOutcome,
  type MoveEventParams,
  moveEvent,
  type PutEventParams,
  putEvent,
  type UpdateEventParams,
  updateEvent,
  withTrailingSlash,
} from '../caldav/client.ts'
import { type RuleRefusal } from '../caldav/rule-rewrite.ts'
import { planUpdate, type TaskChanges, type UpdateOutcome, type UpdatePlan } from '../caldav/task-update.ts'
import { taskEntries } from '../caldav/tasks.ts'
import {
  dateTimeWithOptionalOffsetSchema,
  isDateOnly,
  resolveInputDateTime,
  toWallClockIso,
  UTC_TIME_ZONE,
} from '../caldav/timezone.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { type TodoDue } from '../caldav/vtodo.ts'
import { parseTodos } from '../ical/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { calendarLabel, resolveTaskList } from './calendar-lookup.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'
import { type Located, loadTaskIndex, resolveTaskId, type Target, type TaskIndex } from './task-lookup.ts'

const NONE = 'none'
const PRIORITY = { high: 1, low: 9, medium: 5 } as const
const NOTHING = 'Nothing was changed.'

export const updateTaskInput = z.object({
  due: z
    .union([z.literal(NONE), z.iso.date(), dateTimeWithOptionalOffsetSchema], {
      error:
        'Expected "none", a date (2026-12-14) for a task due that day, or a date-time with seconds ' +
        '(2026-12-14T17:00:00, optionally with Z or an offset like +01:00).',
    })
    .optional()
    .describe(
      'The new due date: a date (2026-12-14) for a day, or a date-time with seconds (2026-12-14T09:00:00) for a time, ' +
        'read in the user’s time zone unless it carries an offset. "none" removes the due date. Omit to keep it.'
    ),
  id: z
    .string()
    .trim()
    .min(1)
    .describe(
      'The task’s id, as list_tasks prints it. For an open repeating task (an id ending in #<date>) a change ' +
        'of title, notes, priority, alert or list applies to the whole series, and a due date needs occurrences, ' +
        'except on its last occurrence; a completed occurrence’s id changes only that record.'
    ),
  list: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Move the task to this task list, by its name (any case, e.g. "Work") or the URL an error printed for it. ' +
        'A list is never created.'
    ),
  notes: z
    .string()
    .max(5000)
    .optional()
    .describe('The new notes, replacing the old ones; "" clears them. Omit to keep them.'),
  occurrences: z
    .enum(['this', 'this-and-following'])
    .optional()
    .describe(
      'Required to change the due date of a repeating task: "this" moves only its open occurrence, which ' +
        'becomes a task of its own, and the series goes on as before; "this-and-following" moves it and every ' +
        'later one, so "every Thursday" becomes "every Monday". Every other change in a "this" call applies to ' +
        'that occurrence only. If the user did not say which, leave it out: the series’ last occurrence then ' +
        'moves and the task stops repeating, and any other is left as it was, with a result that says to ask ' +
        'the user.'
    ),
  priority: z
    .enum(['high', 'medium', 'low', NONE])
    .optional()
    .describe('The new priority; "none" removes it. Omit to keep it.'),
  remindAt: z
    .union([z.literal(NONE), dateTimeWithOptionalOffsetSchema], {
      error: 'Expected "none" or a date-time with seconds (2026-12-14T09:00:00, optionally with Z or an offset).',
    })
    .optional()
    .describe(
      'When the task app should alert the user, as a date-time with seconds (2026-12-14T09:00:00) read in the ' +
        'user’s time zone unless it carries ' +
        'an offset. It replaces the task’s alerts; "none" removes them. Omit to keep them.'
    ),
  title: z.string().trim().min(1).max(200).optional().describe('The new title. Omit to keep it.'),
})

export type UpdateTaskArgs = z.infer<typeof updateTaskInput>

export interface UpdateTaskDeps {
  // Creates a new object in a list (the occurrence `this` splits off); returns its URL.
  createTask: (params: PutEventParams) => Promise<string>
  // Deletes an object (that new one, when the series could not be written).
  deleteTask: (params: DeleteEventParams) => Promise<void>
  fetchTasks: (params: FetchTasksParams) => Promise<CalendarObject[]>
  listTaskLists: (token: string) => Promise<CalendarSummary[]>
  moveTask: (params: MoveEventParams) => Promise<MoveEventOutcome>
  // The account's preferred zone, or null when none is set (then UTC).
  resolveTimeZone: AccountTimeZoneResolver
  // Rewrites a stored object under its ETag.
  updateTask: (params: UpdateEventParams) => Promise<void>
}

export interface UpdateTaskContext {
  args: UpdateTaskArgs
  // Injectable for tests; the registration passes the wall clock.
  now?: Date
  token: string
}

const FIELDS = ['title', 'due', 'notes', 'priority', 'remindAt', 'list'] as const

// Whether the call changes the task itself, not only its list.
const changesFields = (args: UpdateTaskArgs): boolean => FIELDS.some((f) => f !== 'list' && args[f] !== undefined)

const formatWall = (at: Date, timeZone: string): string => `${toWallClockIso(at, timeZone)} (${timeZone})`

const changesOf = (args: UpdateTaskArgs, timeZone: string): TaskChanges => {
  const due = (value: string): TodoDue =>
    isDateOnly(value) ? { date: value } : { at: resolveInputDateTime(value, timeZone, false), timeZone }
  return {
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.occurrences === undefined ? {} : { occurrences: args.occurrences }),
    ...(args.notes === undefined ? {} : { notes: args.notes }),
    ...(args.priority === undefined ? {} : { priority: args.priority === NONE ? null : PRIORITY[args.priority] }),
    ...(args.due === undefined ? {} : { due: args.due === NONE ? null : due(args.due) }),
    ...(args.remindAt === undefined
      ? {}
      : { alertAt: args.remindAt === NONE ? null : resolveInputDateTime(args.remindAt, timeZone, false) }),
  }
}

const named = (id: string, title?: string): string => (title ? `${id} "${title}"` : id)

const refusal = (id: string, outcome: Exclude<UpdateOutcome, { kind: 'changed' }>): string => {
  switch (outcome.kind) {
    case 'not-found':
      return `No task with id ${id}. ${NOTHING} Use list_tasks to find the task’s id.`
    case 'assigned':
      return (
        `The task ${named(id, outcome.title)} is assigned (it has an organizer or attendees), and changing it ` +
        `could send mail. ${NOTHING} The user can change it in their task app.`
      )
    case 'relative-alarm':
      return (
        `The task ${named(id, outcome.title)} has an alert set relative to its due date, which would be left ` +
        `with nothing to go by. ${NOTHING} Pass remindAt too: a time for the alert, or "none".`
      )
    case 'not-open':
      return (
        `The id ${id} names an occurrence of the repeating task "${outcome.title}" that is not its open one. ` +
        `${NOTHING} Pass the open occurrence’s id, ${outcome.next}.`
      )
    default:
      return repeatingRefusal(id, outcome)
  }
}

const IN_APP = 'The user can change the series in their task app.'

// What is left when every later occurrence cannot move: only this one, if the
// user agrees, unless it is the last in the series' rule.
const otherwise = (outcome: Extract<UpdateOutcome, { kind: 'repeating-due' }>): string =>
  outcome.last
    ? `It is the series’ last occurrence, so moving only it is not possible either. ${IN_APP}`
    : `Moving only this occurrence (occurrences: "this") still works: ask the user whether they want that. ${IN_APP}`

const DAY_NAMES: Record<string, string> = {
  FR: 'Friday',
  MO: 'Monday',
  SA: 'Saturday',
  SU: 'Sunday',
  TH: 'Thursday',
  TU: 'Tuesday',
  WE: 'Wednesday',
}

const listed = (items: string[]): string =>
  items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '')

// Why the rule cannot be moved, in words: what it counts that the new date
// has no counterpart for.
const ruleReason = (rule: RuleRefusal | undefined): string => {
  if (!rule || 'kind' in rule) {
    if (rule?.kind === 'week-start') {
      const days = listed(rule.days.map((d) => DAY_NAMES[d] ?? d))
      return (
        `it repeats every ${rule.interval} weeks on several days, and moving it there would carry ${days} into ` +
        'another week, which changes the gaps between the days'
      )
    }
    return 'its repeat rule cannot be rewritten for that date'
  }
  switch (rule.part) {
    case 'BYSETPOS':
      return (
        'its repeat rule picks occurrences by their position among several days (such as "the last workday of ' +
        'the month"), which has no single meaning on another date'
      )
    case 'BYYEARDAY':
      return 'its repeat rule counts days of the year, which has no single meaning on another date'
    default:
      return 'its repeat rule counts week numbers of the year, which has no single meaning on another date'
  }
}

const repeatingRefusal = (id: string, outcome: Extract<UpdateOutcome, { kind: 'repeating-due' }>): string => {
  const task = `the repeating task ${named(id, outcome.title)}`
  switch (outcome.reason) {
    case 'which':
      return (
        `The task ${named(id, outcome.title)} repeats: pass occurrences: "this" to move only this occurrence, or ` +
        `"this-and-following" to move it and every later one; if the user did not say which, ask them. ${NOTHING}`
      )
    case 'no-due':
      return (
        `occurrences only says which occurrences a new due date moves; pass due with it. ${NOTHING} A title, ` +
        `notes, priority, alert or list change applies to the whole series of ${task}.`
      )
    case 'remove':
      return `The due date of ${task} cannot be removed: a repeating task needs a date to repeat from. ${NOTHING}`
    case 'unreadable':
      return (
        `The due date of ${task} cannot be changed here: its repeat rule could not be read, or it has no open ` +
        `occurrence. ${NOTHING} ${IN_APP}`
      )
    case 'last':
      return (
        `This is the last occurrence in the repeat rule of ${task}; only added dates follow it, so moving it ` +
        `alone would leave no rule to repeat by: occurrences: "this-and-following" moves it. ${NOTHING}`
      )
    case 'rule':
      return `The series of ${task} cannot be moved to that date: ${ruleReason(outcome.rule)}. ${NOTHING} ${otherwise(outcome)}`
    case 'until':
      return (
        `The series of ${task} cannot be moved to that date within its end date: the moved series would not ` +
        `have its next occurrence there. ${NOTHING} ${otherwise(outcome)}`
      )
    case 'before-done':
      return `The new date is on or before an occurrence of ${task} that is ticked off already. ${NOTHING} ${otherwise(outcome)}`
    default:
      return (
        `${task[0]?.toUpperCase()}${task.slice(1)} cannot move from a date to a time or back, or off a time with ` +
        'no time zone: it repeats more often than daily or at set times of day, an added occurrence is a period, ' +
        `or two of its changed, skipped or added occurrences would fall on one date. ${NOTHING} Pass due in the ` +
        `form the task has (a date, or a date-time). ${otherwise(outcome)}`
      )
  }
}

// The id of a repeating task's open occurrence after its due date moved: the
// date in it moved too, and complete_tasks takes only the open occurrence's id.
const idAfter = (ical: string, uid: string, id: string, timeZone: string): string =>
  taskEntries(parseTodos(ical), 'open', timeZone).find((e) => e.id.startsWith(`${uid}#`))?.id ?? id

// The last path segment, verbatim, as move_calendar_events keeps it.
const resourceName = (url: string): string => url.slice(url.lastIndexOf('/') + 1)

const moveRefusal = (outcome: Exclude<MoveEventOutcome, { kind: 'moved' }>, dest: CalendarSummary): string => {
  switch (outcome.kind) {
    case 'uidConflict':
      return `the list ${calendarLabel(dest)} already holds a task with this id`
    case 'nameConflict':
      return `the list ${calendarLabel(dest)} already has a task stored under the same name`
    case 'forbidden':
      return `this account may not move tasks to the list ${calendarLabel(dest)}`
    default:
      return outcome.status === 0 ? 'the server gave no answer' : `the server answered HTTP ${outcome.status}`
  }
}

type Moved = { kind: 'moved' } | { kind: 'same' } | { kind: 'refused'; reason: string } | { kind: 'unknown' }

const move = async (deps: UpdateTaskDeps, token: string, located: Located, dest: CalendarSummary): Promise<Moved> => {
  if (withTrailingSlash(located.list.url) === withTrailingSlash(dest.url)) {
    return { kind: 'same' }
  }
  try {
    const outcome = await deps.moveTask({
      destination: `${withTrailingSlash(dest.url)}${resourceName(located.object.url)}`,
      token,
      url: located.object.url,
    })
    return outcome.kind === 'moved' ? outcome : { kind: 'refused', reason: moveRefusal(outcome, dest) }
  } catch {
    // The exchange broke off, possibly after the server moved it.
    return { kind: 'unknown' }
  }
}

interface Written {
  alerts: Date[]
  alertsMoved?: true
  endMoved?: string
  form?: 'dates' | 'timed'
  // The id list_tasks prints for the task afterwards.
  id: string
  located: Located
  moved?: Moved
  // The series' last occurrence became a one-off task.
  oneOff?: true
  // The open occurrence split off (`occurrences: "this"`), in the list `list`.
  split?: { id: string; list: CalendarSummary; next?: { due?: string; id: string } }
  title: string
}

// The result's first line: what happened to the task, and where it is.
const headLine = (w: Written, dest: CalendarSummary | undefined, fieldsChanged: boolean): string => {
  const moved = w.moved
  const where = calendarLabel(w.located.list)
  if (w.split) {
    const next = w.split.next
    const goesOn = next ? `; the series goes on with ${next.id}${next.due ? `, due ${next.due}` : ''}` : ''
    return (
      `Task "${w.title}": this occurrence is now a task of its own in the list ${calendarLabel(w.split.list)}` +
      `${goesOn}.`
    )
  }
  const ended = w.oneOff ? ' It was the series’ last occurrence, so the task no longer repeats.' : ''
  if (!(moved && dest)) {
    return `Task "${w.title}" updated in the list ${where}.${ended}`
  }
  const verb = fieldsChanged ? 'updated' : 'left as it was'
  switch (moved.kind) {
    case 'moved':
      return `Task "${w.title}" ${fieldsChanged ? 'updated and ' : ''}moved from ${where} to the list ${calendarLabel(dest)}.${ended}`
    case 'same':
      return `Task "${w.title}" ${verb}; it is in the list ${where} already.${ended}`
    case 'refused':
      return `Task "${w.title}" ${verb}, but not moved to ${calendarLabel(dest)}: ${moved.reason}. It is still in the list ${where}.${ended}`
    default:
      return (
        `Task "${w.title}" ${verb}, but the move to ${calendarLabel(dest)} broke off and may or may not have ` +
        `happened; check with list_tasks before trying again.${ended}`
      )
  }
}

// What changed about a series' repeating: its type, its end.
const seriesLines = (w: Written): string[] => [
  ...(w.form ? [w.form === 'timed' ? 'repeats: now at a time of day' : 'repeats: now on whole days'] : []),
  ...(w.endMoved ? [`repeats until: ${w.endMoved} (moved, so as many occurrences are left as before)`] : []),
]

const idLine = (w: Written, args: UpdateTaskArgs): string => {
  if (w.split) {
    return `id: ${w.id} (the moved occurrence, a task of its own now)`
  }
  if (w.id === args.id) {
    return `id: ${w.id}`
  }
  return `id: ${w.id}${w.oneOff ? ' (a one-off task now)' : ' (its next occurrence moved, so this is its id now)'}`
}

const resultText = (
  args: UpdateTaskArgs,
  w: Written,
  dest: CalendarSummary | undefined,
  ctx: { now: Date; timeZone: string }
): string => {
  const { timeZone } = ctx
  const lines = [headLine(w, dest, changesFields(args))]
  if (args.title !== undefined) {
    lines.push(`title: ${args.title}`)
  }
  if (args.due !== undefined) {
    lines.push(
      `due: ${args.due === NONE || isDateOnly(args.due) ? args.due : formatWall(resolveInputDateTime(args.due, timeZone, false), timeZone)}`
    )
  }
  lines.push(...seriesLines(w))
  if (args.priority !== undefined) {
    lines.push(`priority: ${args.priority}`)
  }
  if (args.notes !== undefined) {
    lines.push(args.notes ? 'notes: replaced' : 'notes: cleared')
  }
  if (args.remindAt !== undefined || (args.due !== undefined && w.alerts.length > 0)) {
    const kept = (() => {
      if (args.remindAt !== undefined) {
        return ''
      }
      return w.alertsMoved ? ' (moved with the series)' : ' (unchanged; pass remindAt to move it)'
    })()
    const alerts = w.alerts.map((at) => {
      const past = at.getTime() <= ctx.now.getTime() ? ' — already passed, so it will not alert' : ''
      return `${formatWall(at, timeZone)}${past}${kept}`
    })
    lines.push(`alert: ${alerts.length > 0 ? alerts.join(', ') : 'none'}`)
  }
  lines.push(idLine(w, args))
  return lines.join('\n')
}

// The one stored task an id names, or the error to return.
const findTask = async (
  deps: UpdateTaskDeps,
  token: string,
  lists: CalendarSummary[],
  id: string
): Promise<{ error: ToolResult } | { index: TaskIndex; located: Located; target: Target }> => {
  const index = await loadTaskIndex(deps.fetchTasks, token, lists)
  if (index.failed.length === lists.length) {
    return { error: errorResult('None of the task lists could be read. Nothing was changed; try again.') }
  }
  const target = await resolveTaskId(index, id)
  const [located, ...more] = target.located
  if (!located) {
    const unread =
      index.failed.length > 0
        ? ` The task list(s) ${index.failed.map(calendarLabel).join(', ')} could not be read; it may be there.`
        : ''
    return { error: errorResult(`${refusal(id, { kind: 'not-found' })}${unread}`) }
  }
  if (more.length > 0) {
    return {
      error: errorResult(
        `A task with id ${id} is in more than one list (${target.located.map((l) => calendarLabel(l.list)).join(', ')}). ` +
          `${NOTHING} The user can change it in their task app.`
      ),
    }
  }
  return { index, located, target }
}

// Writes the patched object back under its ETag; false when the server refused.
// `refused` when the server answered no; `unknown` when the exchange broke
// off, possibly after the server stored it.
const put = async (
  deps: UpdateTaskDeps,
  token: string,
  located: Located,
  ical: string
): Promise<'refused' | 'unknown' | 'written'> => {
  try {
    await deps.updateTask({
      ical,
      token,
      url: located.object.url,
      ...(located.object.etag ? { etag: located.object.etag } : {}),
    })
    return 'written'
  } catch (err) {
    return err instanceof CalDavError ? 'refused' : 'unknown'
  }
}

export const updateTask = async (deps: UpdateTaskDeps, ctx: UpdateTaskContext): Promise<ToolResult> => {
  const { args, token } = ctx
  if (!FIELDS.some((f) => args[f] !== undefined)) {
    return errorResult(`Pass at least one of ${FIELDS.join(', ')} to change. ${NOTHING}`)
  }
  const [lists, zone] = await Promise.all([deps.listTaskLists(token), deps.resolveTimeZone(token)])
  const timeZone = zone ?? UTC_TIME_ZONE
  if (lists.length === 0) {
    return errorResult(`This account has no task lists, so there is no task to change. ${NOTHING}`)
  }
  const destination = args.list === undefined ? undefined : resolveTaskList(lists, args.list, NOTHING)
  if (destination && !destination.ok) {
    return destination.error
  }
  const dest = destination?.calendar
  const found = await findTask(deps, token, lists, args.id)
  if ('error' in found) {
    return found.error
  }
  return applyChange(deps, { ...found, dest, now: ctx.now ?? new Date(), args, timeZone, token })
}

interface Apply {
  args: UpdateTaskArgs
  dest: CalendarSummary | undefined
  index: TaskIndex
  located: Located
  now: Date
  target: Target
  timeZone: string
  token: string
}

// The id list_tasks prints for the task afterwards.
const idOf = (outcome: Extract<UpdateOutcome, { kind: 'changed' }>, update: string, a: Apply): string => {
  if (outcome.oneOff) {
    return a.target.uid
  }
  if (outcome.split) {
    return outcome.split.id
  }
  return a.args.due === undefined ? a.args.id : idAfter(update, a.target.uid, a.args.id, a.timeZone)
}

// Plans the change to the task found and writes it.
const applyChange = async (deps: UpdateTaskDeps, a: Apply): Promise<ToolResult> => {
  const { args, dest, index, located, now, target, timeZone, token } = a
  const plan = planUpdate({
    changes: changesOf(args, timeZone),
    ...(target.date ? { date: target.date } : {}),
    ical: located.object.data,
    now,
    timeZone,
    uid: target.uid,
  })
  if (plan.outcome.kind !== 'changed') {
    return errorResult(refusal(args.id, plan.outcome))
  }
  const { oneOff, split } = plan.outcome
  const id = idOf(plan.outcome, plan.update ?? '', a)
  // A completed occurrence's record has the id of its date: the moved
  // occurrence must not take one that is in use.
  if (!oneOff && id !== args.id && (await index.find(id)).length > 0) {
    return errorResult(
      `The task "${plan.outcome.title}" already has a record of its own for the occurrence on that date (id ${id}). ` +
        `${NOTHING} Pick another date, or the user can change it in their task app.`
    )
  }
  const base = { alerts: plan.outcome.alerts, id, located, title: plan.outcome.title }
  // Where new objects go: the list the task ends up in.
  const list = dest ?? located.list
  if (split) {
    const failed = await writeSplit(deps, token, located, list, plan, id)
    if (failed) {
      return failed
    }
    return textResult(resultText(args, { ...base, split: { ...split, list } }, dest, { now, timeZone }))
  }
  const fieldsChanged = changesFields(args)
  const failed = fieldsChanged ? await writeChange(deps, { index, list, located, plan, token }) : undefined
  if (failed) {
    return failed
  }
  const moved = dest ? await move(deps, token, located, dest) : undefined
  const { alertsMoved, endMoved, form } = plan.outcome
  const written: Written = {
    ...base,
    ...(alertsMoved ? { alertsMoved } : {}),
    ...(endMoved ? { endMoved } : {}),
    ...(form ? { form } : {}),
    ...(oneOff ? { oneOff } : {}),
    ...(moved ? { moved } : {}),
  }
  const text = resultText(args, written, dest, { now, timeZone })
  // A call that only moved the task, and did not move it, changed nothing.
  const notMoved = moved?.kind === 'refused' || moved?.kind === 'unknown'
  return !fieldsChanged && notMoved ? errorResult(text) : textResult(text)
}

const REFUSED = 'The server refused the change, or the task changed meanwhile. Nothing was changed; try again.'

interface RecordsWrite {
  index: TaskIndex
  list: CalendarSummary
  located: Located
  plan: UpdatePlan
  token: string
}

// The task written back, with the records its plan makes first, if any.
// Undefined when all were written.
const writeChange = async (deps: UpdateTaskDeps, w: RecordsWrite): Promise<ToolResult | undefined> => {
  if (w.plan.records) {
    return writeWithRecords(deps, w)
  }
  return (await put(deps, w.token, w.located, w.plan.update ?? '')) === 'written' ? undefined : errorResult(REFUSED)
}

// The series' last occurrence made a one-off: the records of the occurrences
// ticked off are written first (one already there, say from complete_tasks, is
// left as it is), in the list the task ends up in, then the task. Should the server refuse the task, the new
// records are deleted again, so they never show twice; should an exchange
// break off, what was written is kept. Undefined when all were written.
const writeWithRecords = async (deps: UpdateTaskDeps, w: RecordsWrite): Promise<ToolResult | undefined> => {
  const urls: string[] = []
  const undo = async (): Promise<boolean> => {
    const results = await Promise.allSettled(urls.map((url) => deps.deleteTask({ token: w.token, url })))
    return results.every((r) => r.status === 'fulfilled')
  }
  const leftBehind =
    'The server refused the change, but the records of the occurrences ticked off written before could not ' +
    'all be deleted again: they now show twice. The user can delete them in their task app.'
  const broke =
    'Writing the records of the occurrences ticked off broke off and may or may not have happened. Check with ' +
    'list_tasks (status: "completed") before trying again: a record listed twice can be deleted in the task app.'
  for (const record of w.plan.records ?? []) {
    if ((await w.index.find(record.id)).length > 0) {
      continue
    }
    try {
      urls.push(await deps.createTask({ calendarUrl: w.list.url, ical: record.ical, token: w.token }))
    } catch (err) {
      if (!(err instanceof CalDavError)) {
        return errorResult(broke)
      }
      return (await undo()) ? errorResult(REFUSED) : errorResult(leftBehind)
    }
  }
  const task = await put(deps, w.token, w.located, w.plan.update ?? '')
  if (task === 'written') {
    return
  }
  if (task === 'unknown') {
    return errorResult(
      'The records of the occurrences ticked off were written, but changing the task broke off and may or may ' +
        'not have happened. Check with list_tasks before trying again: a record listed twice can be deleted in ' +
        'the task app.'
    )
  }
  return (await undo()) ? errorResult(REFUSED) : errorResult(leftBehind)
}

// `occurrences: "this"`: the occurrence written as a task of its own first,
// then the series moved on. Should the server refuse the series, the new task
// is deleted again, so the occurrence is never lost and, unless that delete
// fails too, never shown twice; should the exchange break off, it is kept.
// Undefined when both were written.
const writeSplit = async (
  deps: UpdateTaskDeps,
  token: string,
  located: Located,
  list: CalendarSummary,
  plan: UpdatePlan,
  id: string
): Promise<ToolResult | undefined> => {
  const refused = REFUSED
  let url: string
  try {
    url = await deps.createTask({ calendarUrl: list.url, ical: plan.create ?? '', token })
  } catch (err) {
    if (err instanceof CalDavError) {
      return errorResult(refused)
    }
    // It may be stored: a retry with the same id would then find it, not the series.
    return errorResult(
      'Writing the occurrence as a task of its own broke off and may or may not have happened. Check with ' +
        `list_tasks before trying again: if a task with id ${id} is listed, it is the moved occurrence, and the ` +
        'series still shows it too; the user can delete one in their task app.'
    )
  }
  const series = await put(deps, token, located, plan.update ?? '')
  if (series === 'written') {
    return
  }
  if (series === 'unknown') {
    // The series may have moved on: deleting the new task could lose the occurrence.
    return errorResult(
      `The occurrence was written as a task of its own (id ${id}), but moving the series on broke off and may ` +
        'or may not have happened. Check with list_tasks before trying again: if the series still shows this ' +
        'occurrence, it now shows twice, and the user can delete one in their task app.'
    )
  }
  try {
    await deps.deleteTask({ token, url })
    return errorResult(refused)
  } catch {
    return errorResult(
      `The occurrence was written as a task of its own (id ${id}), but the series could not move on, so the ` +
        'occurrence now shows twice: in the series and as that task. The user can delete one in their task app.'
    )
  }
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (cfg: CalDavConfig, resolveTimeZone: AccountTimeZoneResolver): UpdateTaskDeps => ({
  createTask: (params) => putEvent(cfg, params),
  deleteTask: (params) => deleteEvent(cfg, params),
  fetchTasks: (params) => fetchTasks(cfg, params),
  listTaskLists: (token) => fetchTaskLists(cfg, token),
  moveTask: (params) => moveEvent(cfg, params),
  resolveTimeZone,
  updateTask: (params) => updateEvent(cfg, params),
})

// --- MCP registration ----------------------------------------------------

export const registerUpdateTask = (
  server: McpServer,
  deps: UpdateTaskDeps,
  // Bearer threaded per request — see mcp/handler.ts.
  getToken: () => string
): void => {
  server.registerTool(
    'update_task',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Change one of the user’s tasks, the items in their task or reminders app (Apple Reminders, Tasks.org, ' +
        'Thunderbird and other CalDAV task apps): its title, due date, notes, priority or alert, or move it to ' +
        'another task list. Use it for "push the dentist call to next Monday", "make that high priority", ' +
        '"move it to my Work list", "drop the due date". Takes the id list_tasks prints, so call list_tasks ' +
        'first to find it. Pass only what changes: everything else on the task stays as it is. due, priority ' +
        'and remindAt take "none" to remove them, and notes: "" clears the notes. For a repeating task a ' +
        'change applies to the whole series, except a new due date, which needs occurrences: "this" for only the ' +
        'open occurrence ("push this week’s to Monday"), "this-and-following" for it and every later one ' +
        '("Mondays from now on"); if the user did not say which, leave occurrences out: the series’ last ' +
        'occurrence moves without it, and otherwise the result says to ask the user. The result names what ' +
        'changed and the list the task is in. To ' +
        'tick a task off, use complete_tasks. Something on the calendar, such as an appointment, is a calendar ' +
        'event: change it with update_calendar_event. Nobody is notified.',
      inputSchema: updateTaskInput,
      title: 'Update task',
    },
    (args) => updateTask(deps, { args: updateTaskInput.parse(args), token: getToken() })
  )
}
