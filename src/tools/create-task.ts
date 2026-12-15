// create_task tool — adds a task (a VTODO) to one of the user's task lists, the
// ones list_tasks reads, so it shows up in their task app. A task made from an
// email links back to it: the server reads the message itself and writes its
// `message:` URL, its JMAP id and a line naming it in the notes
// (caldav/vtodo.ts), so the agent cannot invent the link.
//
// A task is neither a calendar event (create_calendar_event) nor the to-do
// flag on mail (mark_emails); the descriptions keep the three apart.
//
// Logic sits behind a `Deps` interface so it unit-tests without live Stalwart;
// `makeLiveDeps` wires tsdav and JMAP in.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type CalDavConfig,
  fetchTaskLists,
  holdsEvents,
  type PutEventParams,
  pickDefaultCalendar,
  putEvent,
} from '../caldav/client.ts'
import {
  dateTimeWithOptionalOffsetSchema,
  isDateOnly,
  resolveInputDateTime,
  toWallClockIso,
  UTC_TIME_ZONE,
} from '../caldav/timezone.ts'
import { type CalendarSummary } from '../caldav/types.ts'
import { buildTodo, type TodoDue } from '../caldav/vtodo.ts'
import { bearerAuthorization, type EmailSourceRecord, emailSource, type JmapLive } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { calendarLabel, resolveTaskList } from './calendar-lookup.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const PRIORITY = { high: 1, low: 9, medium: 5 } as const

export const createTaskInput = z.object({
  due: z
    .union([z.iso.date(), dateTimeWithOptionalOffsetSchema], {
      error:
        'Expected a date (2026-12-11) for a task due that day, or a date-time with seconds (2026-12-11T17:00:00, ' +
        'optionally with Z or an offset like +01:00).',
    })
    .optional()
    .describe(
      'When the task is due: a date (2026-12-11) for a day, or a date-time (2026-12-11T09:00:00) for a time, ' +
        'read in the user’s time zone unless it carries an offset. Omit for a task with no due date.'
    ),
  fromEmail: z
    .string()
    .min(1)
    .optional()
    .describe(
      'The message id of the email the task is about, as search_emails or get_thread prints it. The task then ' +
        'links back to that email, and list_tasks shows its id.'
    ),
  list: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'The task list to add it to, by its name (any case, e.g. "Shopping") or the URL a list_tasks or ' +
        'create_task error printed for it. Omit for the default task list. A list is never created.'
    ),
  notes: z.string().max(5000).optional().describe('Notes shown with the task.'),
  priority: z.enum(['high', 'medium', 'low']).optional().describe('The task’s priority; omit for none.'),
  remindAt: dateTimeWithOptionalOffsetSchema
    .optional()
    .describe(
      'When the task app should alert the user, as a date-time (2026-12-11T09:00:00) read in the user’s time ' +
        'zone unless it carries an offset: "remind me at 9 on Friday". Omit for no alert.'
    ),
  title: z.string().trim().min(1).max(200).describe('What to do, e.g. "Pay the invoice" or "Oat milk".'),
})

export type CreateTaskArgs = z.infer<typeof createTaskInput>

export interface CreateTaskDeps {
  // The email a task is made from, or null when there is none with that id.
  emailSource: (token: string, id: string) => Promise<EmailSourceRecord | null>
  listTaskLists: (token: string) => Promise<CalendarSummary[]>
  putTask: (params: PutEventParams) => Promise<void>
  // The account's preferred zone, or null when none is set (then UTC).
  resolveTimeZone: AccountTimeZoneResolver
}

export interface CreateTaskContext {
  args: CreateTaskArgs
  // Injectable for tests; the registration passes the wall clock.
  now?: Date
  token: string
}

const NOTHING = 'Nothing was created.'

// The list a task goes on when the caller names none: the only task-only list
// when there is exactly one (a task app's own list, where an Apple Reminders
// user with one list expects it), else the default calendar when it holds
// tasks, else the first task list.
export const defaultTaskList = (lists: CalendarSummary[]): CalendarSummary | undefined => {
  const taskOnly = lists.filter((l) => !holdsEvents(l))
  if (taskOnly.length === 1) {
    return taskOnly[0]
  }
  const defaultUrl = pickDefaultCalendar(lists.filter(holdsEvents))
  return lists.find((l) => l.url === defaultUrl) ?? lists[0]
}

const senderOf = (email: EmailSourceRecord): string => {
  const [from] = email.from ?? []
  if (!from) {
    return 'unknown sender'
  }
  return from.name ? `${from.name} <${from.email}>` : from.email
}

// The line a task made from an email carries in its notes, readable in any app.
const sourceLine = (email: EmailSourceRecord, timeZone: string): string => {
  const received = email.receivedAt ? ` (${toWallClockIso(new Date(email.receivedAt), timeZone).slice(0, 10)})` : ''
  return `From ${senderOf(email)}: ${email.subject || '(no subject)'}${received}`
}

const formatWall = (at: Date, timeZone: string): string => `${toWallClockIso(at, timeZone)} (${timeZone})`

type ListChoice = { list: CalendarSummary; ok: true } | { error: ToolResult; ok: false }

// The list the task goes on: the one named, or the default task list.
const chooseList = (lists: CalendarSummary[], ref: string | undefined): ListChoice => {
  if (ref !== undefined) {
    const resolved = resolveTaskList(lists, ref, NOTHING)
    return resolved.ok ? { list: resolved.calendar, ok: true } : resolved
  }
  const list = defaultTaskList(lists)
  return list
    ? { list, ok: true }
    : { error: errorResult(`This account has no task lists, so the task has nowhere to go. ${NOTHING}`), ok: false }
}

const dueOf = (due: string | undefined, timeZone: string): TodoDue | undefined => {
  if (due === undefined) {
    return
  }
  return isDateOnly(due) ? { date: due } : { at: resolveInputDateTime(due, timeZone, false), timeZone }
}

interface Created {
  alertAt?: Date
  due?: TodoDue
  email: EmailSourceRecord | null
  list: CalendarSummary
  uid: string
}

const resultText = (args: CreateTaskArgs, created: Created, timeZone: string, now: Date): string => {
  const { alertAt, due, email, list, uid } = created
  const lines = [`Task "${args.title}" added to the list ${calendarLabel(list)}.`]
  if (due) {
    lines.push(`due: ${'date' in due ? due.date : formatWall(due.at, timeZone)}`)
  }
  if (alertAt) {
    const past = alertAt.getTime() <= now.getTime() ? ' — already passed, so it will not alert' : ''
    lines.push(`alert: ${formatWall(alertAt, timeZone)}${past}`)
  }
  if (args.priority) {
    lines.push(`priority: ${args.priority}`)
  }
  if (email) {
    lines.push(`email: ${email.id}`)
  }
  lines.push(`id: ${uid}`)
  return lines.join('\n')
}

export const createTask = async (deps: CreateTaskDeps, ctx: CreateTaskContext): Promise<ToolResult> => {
  const { args, token } = ctx
  const [lists, zone] = await Promise.all([deps.listTaskLists(token), deps.resolveTimeZone(token)])
  const timeZone = zone ?? UTC_TIME_ZONE

  const choice = chooseList(lists, args.list)
  if (!choice.ok) {
    return choice.error
  }
  const email = args.fromEmail === undefined ? null : await deps.emailSource(token, args.fromEmail)
  if (args.fromEmail !== undefined && !email) {
    return errorResult(
      `No message with id ${args.fromEmail}. ${NOTHING} Use search_emails or get_thread to find the message id.`
    )
  }

  const due = dueOf(args.due, timeZone)
  const alertAt = args.remindAt === undefined ? undefined : resolveInputDateTime(args.remindAt, timeZone, false)
  const notes = [args.notes, email ? sourceLine(email, timeZone) : undefined].filter(Boolean).join('\n\n')
  const messageId = email?.messageId?.[0]
  const uid = crypto.randomUUID()
  const ical = buildTodo({
    title: args.title,
    uid,
    ...(alertAt ? { alertAt } : {}),
    ...(due ? { due } : {}),
    ...(notes ? { description: notes } : {}),
    ...(email ? { email: { id: email.id, ...(messageId ? { messageId } : {}) } } : {}),
    ...(args.priority ? { priority: PRIORITY[args.priority] } : {}),
  })
  await deps.putTask({ calendarUrl: choice.list.url, ical, token })
  const created: Created = {
    email,
    list: choice.list,
    uid,
    ...(alertAt ? { alertAt } : {}),
    ...(due ? { due } : {}),
  }
  return textResult(resultText(args, created, timeZone, ctx.now ?? new Date()))
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (
  cfg: CalDavConfig,
  resolveTimeZone: AccountTimeZoneResolver,
  live: JmapLive
): CreateTaskDeps => ({
  emailSource: async (token, id) => {
    const authorization = bearerAuthorization(token)
    return emailSource({
      accountId: await live.resolveAccountId(authorization),
      apiUrl: (await live.getSession(authorization)).apiUrl,
      authorization,
      id,
    })
  },
  listTaskLists: (token) => fetchTaskLists(cfg, token),
  putTask: async (params) => {
    await putEvent(cfg, params)
  },
  resolveTimeZone,
})

// --- MCP registration ----------------------------------------------------

export const registerCreateTask = (
  server: McpServer,
  deps: CreateTaskDeps,
  // Bearer threaded per request — see mcp/handler.ts.
  getToken: () => string
): void => {
  server.registerTool(
    'create_task',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Add a task to the user’s task lists, the ones their task or reminders app shows (Apple Reminders, ' +
        'Tasks.org, Thunderbird and other CalDAV task apps). Use it for something the user has to do: "remind ' +
        'me to pay this invoice by Friday", "add oat milk to my shopping list". Pass due for when it is due, ' +
        'remindAt for when their task app should alert them, and fromEmail when the task is about an email, so ' +
        'the task links back to it. It goes on the list named by list, or on the default task list; the result ' +
        'names the list and the task’s id, and list_tasks shows it. Something to attend at a time, such as an ' +
        'appointment, is a calendar event (create_calendar_event); flagging mail as a to-do is mark_emails, ' +
        'which creates no task. Nobody is notified.',
      inputSchema: createTaskInput,
      title: 'Create task',
    },
    (args) => createTask(deps, { args: createTaskInput.parse(args), token: getToken() })
  )
}
