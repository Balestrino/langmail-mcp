// complete_tasks tool — ticks off one or several of the user's tasks (VTODOs),
// or reopens them, by the ids list_tasks prints. An id is found across every
// task list. What is written is caldav/task-completion.ts: only the status of
// the task changes, and an occurrence of a repeating task is completed in a
// copy while the series moves on to its next occurrence.
//
// A task is not the to-do flag on mail: mark_emails clears that. The
// descriptions keep the two apart.
//
// Logic sits behind a `Deps` interface so it unit-tests without live Stalwart;
// `makeLiveDeps` wires tsdav in.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type CalDavConfig,
  type FetchTasksParams,
  fetchTaskLists,
  fetchTasks,
  type PutEventParams,
  putEvent,
  type UpdateEventParams,
  updateEvent,
} from '../caldav/client.ts'
import { type CompletionOutcome, planCompletion, type TaskState } from '../caldav/task-completion.ts'
import { UTC_TIME_ZONE } from '../caldav/timezone.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { calendarLabel } from './calendar-lookup.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'
import { loadTaskIndex, resolveTaskId, type TaskIndex } from './task-lookup.ts'

const MAX_IDS = 50

export const completeTasksInput = z.object({
  ids: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(MAX_IDS)
    .transform((ids) => [...new Set(ids)])
    .describe(
      `The ids of the tasks (1–${MAX_IDS}), as list_tasks prints them. A repeating task's id names one ` +
        'occurrence (<id>#2026-12-10); completing it completes that occurrence only.'
    ),
  state: z
    .enum(['done', 'open'])
    .default('done')
    .describe('done (the default) ticks the tasks off; open reopens tasks ticked off by mistake.'),
})

export type CompleteTasksArgs = z.infer<typeof completeTasksInput>

export interface CompleteTasksDeps {
  fetchTasks: (params: FetchTasksParams) => Promise<CalendarObject[]>
  listTaskLists: (token: string) => Promise<CalendarSummary[]>
  // Creates a new object in a list (the completed copy of an occurrence).
  putTask: (params: PutEventParams) => Promise<void>
  // The account's preferred zone, or null when none is set (then UTC).
  resolveTimeZone: AccountTimeZoneResolver
  // Rewrites a stored object under its ETag.
  updateTask: (params: UpdateEventParams) => Promise<void>
}

export interface CompleteTasksContext {
  args: CompleteTasksArgs
  // Injectable for tests; the registration passes the wall clock.
  now?: Date
  token: string
}

type Outcome =
  | CompletionOutcome
  | { kind: 'two-lists'; lists: CalendarSummary[] }
  | { kind: 'failed'; title: string }
  // The series moved on, but the completed copy of the occurrence could not be written.
  | { kind: 'copy-failed'; next?: { due?: string; id: string }; title: string }

interface Reported {
  id: string
  outcome: Outcome
}

const apply = async (
  deps: CompleteTasksDeps,
  index: TaskIndex,
  id: string,
  ctx: { now: Date; state: TaskState; timeZone: string; token: string }
): Promise<Outcome> => {
  const target = await resolveTaskId(index, id)
  const [located, ...more] = target.located
  if (!located) {
    return { kind: 'not-found' }
  }
  if (more.length > 0) {
    return { kind: 'two-lists', lists: target.located.map((l) => l.list) }
  }
  const plan = planCompletion({
    ical: located.object.data,
    now: ctx.now,
    state: ctx.state,
    timeZone: ctx.timeZone,
    uid: target.uid,
    ...(target.date ? { date: target.date } : {}),
  })
  if (!plan.update) {
    return plan.outcome
  }
  const title = 'title' in plan.outcome ? plan.outcome.title : ''
  try {
    // The series moves on first: should the copy then fail, the task is
    // still right in the task app, and a re-run reports it done.
    await deps.updateTask({
      ical: plan.update,
      token: ctx.token,
      url: located.object.url,
      ...(located.object.etag ? { etag: located.object.etag } : {}),
    })
    index.markStale(located.list)
  } catch {
    return { kind: 'failed', title }
  }
  if (plan.create) {
    try {
      await deps.putTask({ calendarUrl: located.list.url, ical: plan.create, token: ctx.token })
    } catch {
      const next = plan.outcome.kind === 'changed' ? plan.outcome.next : undefined
      return { kind: 'copy-failed', title, ...(next ? { next } : {}) }
    }
  }
  return plan.outcome
}

const named = (id: string, title?: string): string => (title ? `${id} "${title}"` : id)

const nextWords = (next: { due?: string; id: string } | undefined): string =>
  next ? ` The next occurrence is open: ${next.id}${next.due ? `, due ${next.due}` : ''}.` : ''

const outcomeLine = ({ id, outcome }: Reported, state: TaskState): string => {
  switch (outcome.kind) {
    case 'changed':
      return `- ${named(id, outcome.title)}: ${state === 'done' ? 'done' : 'reopened'}.${nextWords(outcome.next)}`
    case 'copy-failed':
      return (
        `- ${named(id, outcome.title)}: done.${nextWords(outcome.next)} Its completed record could not be ` +
        'written, so list_tasks will not show it among the completed tasks.'
      )
    case 'occurrence-needed':
      return (
        `- ${named(id, outcome.title)}: not changed, this task repeats: pass the id of its open occurrence, ` +
        `${outcome.next}, to tick that one off.`
      )
    case 'unchanged':
      return `- ${named(id, outcome.title)}: already ${state === 'done' ? 'done' : 'open'}, unchanged.`
    case 'not-found':
      return `- ${id}: not found. Use list_tasks to find the task's id (status: completed for tasks ticked off).`
    case 'assigned':
      return (
        `- ${named(id, outcome.title)}: refused, it is assigned (it has an organizer or attendees), and ` +
        'changing it could send mail. The user can tick it off in their task app.'
      )
    case 'not-next':
      return (
        `- ${named(id, outcome.title)}: not changed, an earlier occurrence is still open: ${outcome.next}. ` +
        'Only the open occurrence can be ticked off.'
      )
    case 'unreadable':
      return (
        `- ${named(id, outcome.title)}: not changed, its repeat rule could not be read, so its next occurrence ` +
        'is unknown. The user can tick it off in their task app.'
      )
    case 'two-lists':
      return (
        `- ${id}: not changed, a task with this id is in more than one list ` +
        `(${outcome.lists.map(calendarLabel).join(', ')}). The user can tick it off in their task app.`
      )
    case 'failed':
      return `- ${named(id, outcome.title)}: not changed, the server refused the write or it changed meanwhile; try again.`
    default:
      return `- ${id}: not changed.`
  }
}

const succeeded = (o: Outcome): boolean => o.kind === 'changed' || o.kind === 'unchanged' || o.kind === 'copy-failed'

export const completeTasks = async (deps: CompleteTasksDeps, ctx: CompleteTasksContext): Promise<ToolResult> => {
  const { args, token } = ctx
  const [lists, zone] = await Promise.all([deps.listTaskLists(token), deps.resolveTimeZone(token)])
  if (lists.length === 0) {
    return errorResult('This account has no task lists, so there are no tasks to change. Nothing was changed.')
  }
  const index = await loadTaskIndex(deps.fetchTasks, token, lists)
  if (index.failed.length === lists.length) {
    return errorResult('None of the task lists could be read. Nothing was changed; try again.')
  }
  const run = { now: ctx.now ?? new Date(), state: args.state, timeZone: zone ?? UTC_TIME_ZONE, token }
  const reported: Reported[] = []
  // One at a time: two ids can name occurrences of the same task.
  for (const id of args.ids) {
    reported.push({ id, outcome: await apply(deps, index, id, run) })
  }
  const ok = reported.filter((r) => succeeded(r.outcome)).length
  const changed = reported.filter((r) => r.outcome.kind === 'changed' || r.outcome.kind === 'copy-failed').length
  const verb = args.state === 'done' ? 'Ticked off' : 'Reopened'
  const summary = `${verb} ${changed} of ${reported.length} task(s).`
  const unread =
    index.failed.length > 0
      ? `\n\nThe task list(s) ${index.failed.map(calendarLabel).join(', ')} could not be read; a task there was not found.`
      : ''
  const text = `${summary}\n${reported.map((r) => outcomeLine(r, args.state)).join('\n')}${unread}`
  return ok === 0 ? errorResult(text) : textResult(text)
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (cfg: CalDavConfig, resolveTimeZone: AccountTimeZoneResolver): CompleteTasksDeps => ({
  fetchTasks: (params) => fetchTasks(cfg, params),
  listTaskLists: (token) => fetchTaskLists(cfg, token),
  putTask: async (params) => {
    await putEvent(cfg, params)
  },
  resolveTimeZone,
  updateTask: (params) => updateEvent(cfg, params),
})

// --- MCP registration ----------------------------------------------------

export const registerCompleteTasks = (
  server: McpServer,
  deps: CompleteTasksDeps,
  // Bearer threaded per request — see mcp/handler.ts.
  getToken: () => string
): void => {
  server.registerTool(
    'complete_tasks',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Tick off one or several of the user’s tasks, the items in their task or reminders app (Apple ' +
        'Reminders, Tasks.org, Thunderbird and other CalDAV task apps), or reopen them with state: open. Use it ' +
        'when the user has done a task: "I paid the electricity bill, tick it off", "mark these three as ' +
        'done". Takes the ids list_tasks prints, so call list_tasks first to find them. For a repeating task ' +
        'it completes that one occurrence, and the next one stays open with its due date. Only the task’s ' +
        'status changes (a repeating task’s dates and fixed-time alerts move on to the next occurrence); its ' +
        'notes and list stay as they are. The result reports each id: done, already done, not found, or not ' +
        'changed with the reason, such as an assigned or shared task, which is never changed; re-running it ' +
        'is harmless. Mail flagged as a to-do is not a task: to take a message off the to-do list, use ' +
        'mark_emails with todo: false. Nobody is notified.',
      inputSchema: completeTasksInput,
      title: 'Complete tasks',
    },
    (args) => completeTasks(deps, { args: completeTasksInput.parse(args), token: getToken() })
  )
}
