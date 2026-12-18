import { expect, test } from 'bun:test'

import { startFakeStalwart } from '../test-support/fake-stalwart.ts'
import { createGateway } from './gateway.ts'

test('multi-account gateway routes reads to the selected backend and refuses writes', async () => {
  const native = await startFakeStalwart({ username: 'alice', password: 'alice-app' })
  const legacy = await startFakeStalwart({ username: 'bob', password: 'bob-app' })
  try {
    const events: { operation: string; outcome: string; account?: string }[] = []
    const gateway = createGateway(
      {
        accounts: [
          { address: 'alice@example.com', username: 'alice', password: 'alice-app', backend: 'native' },
          { address: 'bob@example.com', username: 'bob', password: 'bob-app', backend: 'legacy' },
        ],
        authToken: 'test-token',
        backends: { native: native.url, legacy: legacy.url },
        publicUrl: 'https://mcp.example.com',
      },
      { write: (event) => events.push(event) }
    )
    const request = (method: string, params: Record<string, unknown> = {}, token = 'test-token') =>
      gateway(
        new Request('https://mcp.example.com/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      )
    expect((await request('tools/list', {}, 'incorrect')).status).toBe(401)
    const listed = (await (await request('tools/list')).json()) as { result: { tools: { name: string }[] } }
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      'download_attachment',
      'download_email',
      'get_draft',
      'get_email',
      'get_thread',
      'list_accounts',
      'list_drafts',
      'preview_email',
      'search_emails',
    ])
    const call = async (name: string, args: Record<string, unknown>) =>
      (
        (await (await request('tools/call', { name, arguments: args })).json()) as {
          result: { content: { text: string }[]; isError?: boolean }
        }
      ).result
    expect((await call('list_accounts', {})).content[0]?.text).toContain('bob@example.com')
    expect((await call('search_emails', {})).isError).toBe(true)
    expect((await call('mark_emails', { account: 'alice@example.com' })).isError).toBe(true)
    expect(native.jmapCalls).toHaveLength(0)
    expect(legacy.jmapCalls).toHaveLength(0)
    expect((await call('search_emails', { account: 'bob@example.com', todo: true })).isError).not.toBe(true)
    expect(native.jmapCalls).toHaveLength(0)
    expect(legacy.jmapCalls.some((jmapCall) => jmapCall.name === 'Email/query')).toBe(true)
    expect((await call('search_emails', { account: 'alice@example.com', todo: true })).isError).not.toBe(true)
    expect(native.jmapCalls.some((jmapCall) => jmapCall.name === 'Email/query')).toBe(true)
    expect(events[0]).toMatchObject({ httpStatus: 401, outcome: 'denied' })
    expect(events[3]).toMatchObject({ operation: 'search_emails', outcome: 'error' })
    expect(events[4]).toMatchObject({
      operation: 'blocked_tool',
      blockedTool: 'mark_emails',
      account: 'alice@example.com',
      outcome: 'denied',
    })
    expect(events[5]).toMatchObject({ account: 'bob@example.com', outcome: 'success' })
    expect(events[6]).toMatchObject({ account: 'alice@example.com', outcome: 'success' })
    expect(JSON.stringify(events)).not.toContain('test-token')
  } finally {
    await Promise.all([native.stop(), legacy.stop()])
  }
})
