// update_booking_schedule tool — changes the weekly hours of one schedule the
// user names, and says which pages take their hours from it, since they all
// change with it. Its date overrides and time off stay. Changing one page's
// hours is update_booking_pages. Offered only when the server has booking
// (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { ACCOUNT_WRITE } from './annotations.ts'
import {
  type BookingDeps,
  canonicalZone,
  formatSchedule,
  listSchedules,
  timeZoneShape,
  toWeeklyHours,
  weeklyShape,
} from './booking-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const updateBookingScheduleShape = {
  schedule: z
    .string()
    .trim()
    .min(1)
    .describe('The schedule to change: its name (any case), as list_booking_pages prints it.'),
  timeZone: timeZoneShape
    .optional()
    .describe('IANA time zone the hours are in, e.g. "Europe/Berlin". Default: the schedule keeps its zone.'),
  weekly: weeklyShape.describe(
    'The schedule’s new weekly hours, replacing all of them, e.g. [{ days: ["monday", …, "friday"], from: ' +
      '"10:00", to: "18:00" }].'
  ),
}

const updateBookingScheduleInput = z.object(updateBookingScheduleShape)
type UpdateBookingScheduleArgs = z.infer<typeof updateBookingScheduleInput>

const NOTHING = 'Nothing was changed.'

export const updateBookingSchedule = async (
  deps: BookingDeps,
  ctx: { args: UpdateBookingScheduleArgs; token: string }
): Promise<ToolResult> => {
  const { args, token } = ctx
  const [pages, profile] = await Promise.all([deps.pages(token), deps.profile(token)])
  const wanted = args.schedule.toLowerCase()
  const schedule = profile.schedules.find((s) => s.name.toLowerCase() === wanted)
  if (!schedule) {
    return errorResult(`No schedule named ${args.schedule}. ${NOTHING} ${listSchedules(profile.schedules)}`)
  }
  const zone = args.timeZone === undefined ? undefined : canonicalZone(args.timeZone)
  if (zone === null) {
    return errorResult(`${args.timeZone} is not a time zone; pass an IANA name such as Europe/Berlin. ${NOTHING}`)
  }
  const weekly = toWeeklyHours(args.weekly)
  if (!weekly.ok) {
    return errorResult(`The ${weekly.reason} ${NOTHING}`)
  }
  const before = formatSchedule(schedule)
  const refused = await deps.updateSchedule(token, {
    name: schedule.name,
    weeklyHours: weekly.hours,
    ...(zone ? { timeZone: zone } : {}),
  })
  if (refused) {
    return errorResult(
      `The mail server refused to change the schedule ${schedule.name}: ${refused.description ?? refused.type}. ${NOTHING}`
    )
  }
  const after = formatSchedule({ ...schedule, timeZone: zone ?? schedule.timeZone, weeklyHours: weekly.hours })
  const isDefault = profile.defaultSchedule === schedule.name
  const users = pages.filter((p) => (p.schedule ?? profile.defaultSchedule) === schedule.name)
  const usedBy =
    users.length > 0
      ? `It is the hours of ${users.length} page(s), which all changed: ${users
          .map((p) => `${p.name} (slug: ${p.slug})`)
          .join(', ')}.`
      : 'No page uses it.'
  return textResult(
    [
      `Changed the schedule ${schedule.name}${isDefault ? ' (the default schedule)' : ''}: ${before} → ${after}.`,
      usedBy,
      'Its date overrides and time off are unchanged; the user changes them in the mail server’s web interface, Account › Scheduling.',
    ].join('\n\n')
  )
}

// --- MCP registration ----------------------------------------------------

export const registerUpdateBookingSchedule = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'update_booking_schedule',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Change the weekly hours of a booking schedule the user names ("change my Work hours to 10 to 6"). ' +
        'Use it only when the user names the schedule: every booking page that takes its hours from it ' +
        'changes too, and the result names those pages, so tell the user which. To change one page’s hours ' +
        '("make coffee chat 10 to 4"), use update_booking_pages, which leaves other pages alone. The new ' +
        'weekly hours replace the old ones; the zone stays unless given; date overrides and time off are ' +
        'kept. list_booking_pages lists the schedules and the pages on each.',
      inputSchema: z.object(updateBookingScheduleShape),
      title: 'Update booking schedule',
    },
    (args) => updateBookingSchedule(deps, { args: updateBookingScheduleInput.parse(args), token: getToken() })
  )
}
