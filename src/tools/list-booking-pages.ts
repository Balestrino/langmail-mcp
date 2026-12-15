// list_booking_pages tool — the user's booking pages (Stalwart's scheduling
// links): each with its public link and how it is set up, so "what's my
// booking link?" is one call. Offered only when the server has booking
// (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type BookingPageRecord } from '../jmap/index.ts'
import { READ_ONLY } from './annotations.ts'
import { type BookingDeps, minutes } from './booking-common.ts'
import { type ToolResult, textResult } from './result.ts'

const AUDIENCE_WORDS: Record<string, string> = {
  anyone: 'anyone with the link',
}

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

const formatPage = (idx: number, page: BookingPageRecord): string => {
  const lines = [
    `${idx}. ${page.name || '(no name)'}`,
    `   slug: ${page.slug}`,
    `   link: ${page.url ?? '(none)'}`,
    `   lengths: ${page.durations.length > 0 ? page.durations.map((d) => `${minutes(d)} min`).join(', ') : '(none)'}`,
    `   audience: ${AUDIENCE_WORDS[page.audience] ?? page.audience}`,
    `   ${page.visibility === 'unlisted' ? 'unlisted: only people given the link find it' : 'listed on the user’s booking profile'}`,
    `   ${page.enabled ? 'active: open for bookings' : 'paused: the link shows the page as not available'}`,
    `   approval: ${page.requireApproval ? 'each booking waits for the user’s approval' : 'bookings are confirmed at once'}`,
  ]
  if (page.privateLinks.length > 0) {
    lines.push('   private links:', ...page.privateLinks.map((link) => `   - ${formatPrivateLink(link)}`))
  }
  return lines.join('\n')
}

export const listBookingPages = async (deps: BookingDeps, token: string): Promise<ToolResult> => {
  const pages = await deps.pages(token)
  if (pages.length === 0) {
    return textResult('The user has no booking pages.')
  }
  const lines = pages.map((page, i) => formatPage(i + 1, page))
  return textResult(`${pages.length} booking page(s):\n\n${lines.join('\n\n')}`)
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
        'meeting lengths in minutes, audience, whether it is listed or unlisted, active or paused, whether ' +
        'bookings wait for the user’s approval, and its private links (single-use or personal links) with ' +
        'whom each is for and how often it was used. To send a link, put it into create_draft. For the ' +
        'bookings people made through these pages, use list_bookings; for the meetings on the calendar, ' +
        'list_calendar_events.',
      inputSchema: z.object({}),
      title: 'List booking pages',
    },
    () => listBookingPages(deps, getToken())
  )
}
