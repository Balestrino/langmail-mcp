// list_booking_pages tool — the user's booking pages (Stalwart's scheduling
// links): each with its public link and how it is set up, so "what's my
// booking link?" is one call. Offered only when the server has booking
// (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type BookingPageRecord, type BookingProfileRecord } from '../jmap/index.ts'
import { READ_ONLY } from './annotations.ts'
import { type BookingDeps, formatSchedule, MAX_SCHEDULES, pageSettingsLines } from './booking-common.ts'
import { providerNames } from './booking-form.ts'
import { type ToolResult, textResult } from './result.ts'

const formatPrivateLink = (link: BookingPageRecord['privateLinks'][number]): string => {
  const parts: string[] = []
  const recipient = [link.recipientName, link.recipientEmail ? `<${link.recipientEmail}>` : null]
    .filter(Boolean)
    .join(' ')
  if (recipient) {
    parts.push(`for ${recipient}`)
  }
  parts.push(link.maxUses === null ? `used ${link.uses} time(s)` : `used ${link.uses} of ${link.maxUses}`)
  if (link.expiresAt) {
    parts.push(`expires ${link.expiresAt}`)
  }
  return `${link.url ?? '(no link)'} (${parts.join(', ')})`
}

// The page's name, slug, link and every setting the writers take, indented
// under `head`; `providers` names the video providers its locations use.
export const formatPage = (
  head: string,
  page: BookingPageRecord,
  profile: BookingProfileRecord,
  providers: Map<string, string> = new Map()
): string => {
  const lines = [
    head,
    `   slug: ${page.slug}`,
    `   link: ${page.url ?? '(none)'}`,
    ...pageSettingsLines(page, profile, providers).map((line) => `   ${line}`),
  ]
  if (page.privateLinks.length > 0) {
    lines.push('   private links:', ...page.privateLinks.map((link) => `   - ${formatPrivateLink(link)}`))
  }
  return lines.join('\n')
}

// Each schedule with its hours and the pages that take their hours from it.
export const formatSchedules = (pages: BookingPageRecord[], profile: BookingProfileRecord): string => {
  if (profile.schedules.length === 0) {
    return 'Schedules: none. A page without a schedule is bookable at any time of day, every day.'
  }
  const lines = profile.schedules.map((schedule) => {
    const isDefault = schedule.name === profile.defaultSchedule
    const users = pages.filter((p) => (p.schedule ?? profile.defaultSchedule) === schedule.name).map((p) => p.name)
    return `- ${schedule.name}${isDefault ? ' (default)' : ''}: ${formatSchedule(schedule)}; ${
      users.length > 0 ? `used by ${users.join(', ')}` : 'used by no page'
    }`
  })
  return `Schedules (${profile.schedules.length} of ${MAX_SCHEDULES}):\n${lines.join('\n')}`
}

export const listBookingPages = async (deps: BookingDeps, token: string): Promise<ToolResult> => {
  const [pages, profile] = await Promise.all([deps.pages(token), deps.profile(token)])
  const schedules = formatSchedules(pages, profile)
  const off = profile.enabled
    ? ''
    : '\n\nThe user’s booking profile is off: every page’s link answers "not available" until it is turned on.'
  if (pages.length === 0) {
    return textResult(`The user has no booking pages.\n\n${schedules}${off}`)
  }
  const providers = await providerNames(deps, token, pages)
  const lines = pages.map((page, i) => formatPage(`${i + 1}. ${page.name || '(no name)'}`, page, profile, providers))
  return textResult(`${pages.length} booking page(s):\n\n${lines.join('\n\n')}\n\n${schedules}${off}`)
}

// --- MCP registration ----------------------------------------------------

export const registerListBookingPages = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'list_booking_pages',
    {
      annotations: READ_ONLY,
      description:
        'List the user’s booking pages: the scheduling links other people use to book time with them ' +
        '("what’s my booking link?", "send Anna my intro link"). Each page has its name, slug, public link, ' +
        'and every setting create_booking_pages takes: meeting lengths, hours (the schedule it uses), notice, ' +
        'buffers, how far ahead people can book, limits per day, week and month, where the meeting happens ' +
        '(locations), the questions the booker answers, approval, audience, ' +
        'visibility, and whether it is active or paused; plus its private links (single-use or personal ' +
        'links) with whom each is for and how often it was used. A Schedules section lists each schedule’s ' +
        'weekly hours, time zone and the pages that use it. To send a link, put it into create_draft. For the ' +
        'bookings people made through these pages, use list_bookings; for the meetings on the calendar, ' +
        'list_calendar_events.',
      inputSchema: z.object({}),
      title: 'List booking pages',
    },
    () => listBookingPages(deps, getToken())
  )
}
