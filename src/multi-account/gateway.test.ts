import { expect, test } from 'bun:test'

import { fakeSessionBody, startFakeStalwart, startJsonServer } from '../test-support/fake-stalwart.ts'
import { createGateway } from './gateway.ts'

test('multi-account gateway routes reads to the selected backend and refuses writes', async () => {
  const work = await startFakeStalwart({ username: 'alice', password: 'alice-app' })
  const personal = await startFakeStalwart({ username: 'bob', password: 'bob-app' })
  try {
    const gateway = createGateway({
      accounts: [
        { address: 'alice@example.com', username: 'alice', password: 'alice-app', backend: 'work' },
        { address: 'bob@example.com', username: 'bob', password: 'bob-app', backend: 'personal' },
      ],
      authToken: 'test-token',
      backends: { work: work.url, personal: personal.url },
      publicUrl: 'https://mcp.example.com',
    })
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
    expect(work.jmapCalls).toHaveLength(0)
    expect(personal.jmapCalls).toHaveLength(0)
    expect((await call('search_emails', { account: 'bob@example.com', todo: true })).isError).not.toBe(true)
    expect(work.jmapCalls).toHaveLength(0)
    expect(personal.jmapCalls.some((jmapCall) => jmapCall.name === 'Email/query')).toBe(true)
    expect((await call('search_emails', { account: 'alice@example.com', todo: true })).isError).not.toBe(true)
    expect(work.jmapCalls.some((jmapCall) => jmapCall.name === 'Email/query')).toBe(true)
  } finally {
    await Promise.all([work.stop(), personal.stop()])
  }
})

test('validates configuration before any mail request', () => {
  const config = {
    accounts: [{ address: 'alice@example.com', username: 'alice', password: 'app', backend: 'west-2' }],
    authToken: 'test-token',
    backends: { 'west-2': 'http://mail.example.com' },
    publicUrl: 'https://mcp.example.com',
  }
  expect(() => createGateway(config)).toThrow('STALWART_ALLOW_INSECURE_HTTP')
  expect(() => createGateway(config, true)).not.toThrow()
  expect(() => createGateway({ ...config, backends: {} })).toThrow('Unknown mailbox backend')
  expect(() => createGateway({ ...config, accounts: [...config.accounts, ...config.accounts] }, true)).toThrow(
    'duplicate'
  )
  expect(() => createGateway({ ...config, publicUrl: 'http://mcp.example.com' }, true)).toThrow('Invalid')
  expect(() => createGateway({ ...config, backends: { 'west-2': 'file:///tmp' } })).toThrow('Invalid')
})

test('refuses a session pointing to a different mail server', async () => {
  const other = await startFakeStalwart({ username: 'alice', password: 'app' })
  const server = await startJsonServer(fakeSessionBody(other.url))
  try {
    const gateway = createGateway({
      accounts: [{ address: 'alice@example.com', username: 'alice', password: 'app', backend: 'west' }],
      authToken: 'test-token',
      backends: { west: `http://127.0.0.1:${server.port}` },
      publicUrl: 'https://mcp.example.com',
    })
    const response = await gateway(
      new Request('https://mcp.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'search_emails',
            arguments: { account: 'alice@example.com', todo: true },
          },
        }),
      })
    )
    expect(await response.json()).toMatchObject({ result: { isError: true } })
    expect(other.jmapCalls).toHaveLength(0)
  } finally {
    await Promise.all([other.stop(), server.stop()])
  }
})
