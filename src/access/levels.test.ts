import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { createMcpServerFactory } from '../mcp/handler.ts'
import {
  ACCOUNT_DESTRUCTIVE,
  ACCOUNT_WRITE,
  OUTWARD_DESTRUCTIVE,
  OUTWARD_WRITE,
  READ_ONLY,
  type ToolRiskAnnotations,
} from '../tools/annotations.ts'
import { fakeShareStore } from '../tools/calendar-share-test-fixtures.ts'
import { fakeDomainStore } from '../tools/custom-domain-test-fixtures.ts'
import {
  ACCESS_LEVEL_NAMES,
  ACCESS_LEVELS,
  type AccessLevel,
  allows,
  reachesOthers,
  TOOL_ACCESS,
  type ToolName,
} from './levels.ts'
import { restrictToAccess } from './restrict.ts'

const build = createMcpServerFactory({
  calendarShares: fakeShareStore(),
  customDomains: fakeDomainStore(),
  imageTokens: createImageProxyStore(),
  live: makeJmapLive('https://mail.example.com'),
  publicUrl: 'https://mcp.example.com',
  recordAgentActivity: async () => undefined,
  stalwartUrl: 'https://mail.example.com',
  tickets: createTicketStore(),
  uploadTickets: createUploadTicketStore(),
})

// The tools a server built for `access` registered, for an account with
// booking pages, with their annotations,
// read off the McpServer without a transport.
const registeredTools = (access: AccessLevel): Record<string, { annotations?: ToolRiskAnnotations }> => {
  const server = build({ access, booking: true, principal: 'user@example.com', token: 'token', userId: 'user_123' })
  return (server as unknown as { _registeredTools: Record<string, { annotations?: ToolRiskAnnotations }> })
    ._registeredTools
}

const registered = (access: AccessLevel): string[] => Object.keys(registeredTools(access)).sort()

const toolNames = Object.keys(TOOL_ACCESS) as ToolName[]

describe('access levels', () => {
  test('every tool the hosted server offers has a level, and every level names a tool it offers', () => {
    expect(registered('everything')).toEqual([...toolNames].sort())
  })

  test('each level offers exactly its tools', () => {
    for (const access of ACCESS_LEVELS) {
      expect(registered(access)).toEqual(toolNames.filter((tool) => allows(access, tool)).sort())
    }
  })

  test('each level offers everything the level below it offers', () => {
    for (const tool of toolNames) {
      const offered = ACCESS_LEVELS.map((access) => allows(access, tool))
      expect(offered.indexOf(true)).toBe(ACCESS_LEVELS.indexOf(TOOL_ACCESS[tool]))
      expect(offered.slice(offered.indexOf(true)).every(Boolean)).toBe(true)
    }
  })

  test('nothing that sends mail or reaches another person is offered below Everything', () => {
    for (const tool of [
      'send_draft',
      'reply_to_message',
      'forward_message',
      'unsubscribe_from_list',
      'share_calendar',
      'respond_to_event',
    ] as const) {
      expect(TOOL_ACCESS[tool]).toBe('everything')
    }
  })

  test('the event and rule writers come down to Change, never send, in a narrowed form', () => {
    for (const tool of [
      'create_calendar_event',
      'update_calendar_event',
      'delete_calendar_event',
      'create_mail_rule',
      'update_mail_rule',
    ] as const) {
      expect(TOOL_ACCESS[tool]).toBe('no-send')
    }
    expect(reachesOthers('everything')).toBe(true)
    expect(reachesOthers('no-send')).toBe(false)
    expect(reachesOthers('read-only')).toBe(false)
  })

  test('registering a tool with no level fails', () => {
    const server = new McpServer({ name: 'test', version: '0' })
    restrictToAccess(server, 'everything', 'hosted')

    expect(() =>
      server.registerTool('frobnicate_emails', { inputSchema: z.object({}) }, () => ({ content: [] }))
    ).toThrow('has no access level')
  })
})

// The one documented table of what each level allows: Access levels in the
// tool reference, which docs/self-hosted.md and Langmail's docs link to.
const OVERVIEW = new URL('../../docs/reference/mcp/overview.mdx', import.meta.url)
const TOOL_CODE_RE = /`([a-z_]+)`/gu

describe('the documented access levels', () => {
  const section = readFileSync(OVERVIEW, 'utf8').split('## Access levels')[1]?.split('\n## ')[0] ?? ''
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Level'))
    .map((line) => line.split('|').map((cell) => cell.trim()))

  test('the table has one row per level, in order, with its --access value', () => {
    expect(rows.map((cells) => cells[1])).toEqual(ACCESS_LEVELS.map((level) => ACCESS_LEVEL_NAMES[level]))
    expect(rows.map((cells) => cells[2])).toEqual(ACCESS_LEVELS.map((level) => `\`${level}\``))
  })

  test('each row lists exactly the tools its level adds', () => {
    for (const [index, level] of ACCESS_LEVELS.entries()) {
      const listed = [...(rows[index]?.[4] ?? '').matchAll(TOOL_CODE_RE)].map((match) => match[1]).sort()
      expect(listed).toEqual(toolNames.filter((tool) => TOOL_ACCESS[tool] === level).sort())
    }
  })
})

// The risk annotations table on the same page, which client authors read to
// decide which tools need a confirmation step. It describes the tools at
// Everything, so each row is checked against the annotations they carry there.
describe('the documented risk annotations', () => {
  const page = readFileSync(OVERVIEW, 'utf8')
  const section = page.split('## Risk annotations')[1]?.split('\n## ')[0] ?? ''
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Class'))
    .map((line) => line.split('|').map((cell) => cell.trim()))
  const CLASSES: [string, ToolRiskAnnotations][] = [
    ['Read-only', READ_ONLY],
    ['Account write', ACCOUNT_WRITE],
    ['Account destructive', ACCOUNT_DESTRUCTIVE],
    ['Outward write', OUTWARD_WRITE],
    ['Outward destructive', OUTWARD_DESTRUCTIVE],
  ]
  const tools = registeredTools('everything')

  test('the table has one row per class, in order', () => {
    expect(rows.map((cells) => cells[1])).toEqual(CLASSES.map(([name]) => name))
  })

  test('each row lists exactly the tools whose annotations are its class', () => {
    for (const [index, [, annotations]] of CLASSES.entries()) {
      const listed = [...(rows[index]?.[3] ?? '').matchAll(TOOL_CODE_RE)].map((match) => match[1])
      expect(listed.toSorted()).toEqual(
        Object.keys(tools)
          .filter((tool) => isDeepStrictEqual(tools[tool]?.annotations, annotations))
          .sort()
      )
    }
  })

  test('every registered tool is in one class', () => {
    const listed = rows.flatMap((cells) => [...(cells[3] ?? '').matchAll(TOOL_CODE_RE)].map((match) => match[1]))
    expect(listed.toSorted()).toEqual(Object.keys(tools).sort())
  })

  test('the page gives the number of tools the server registers', () => {
    const count = Object.keys(tools).length
    expect([...page.matchAll(/(\d+) tools/gu)].map((match) => Number(match[1]))).toEqual([count, count])
  })
})
