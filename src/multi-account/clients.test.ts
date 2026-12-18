import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import { clientAuthenticator } from './clients.ts'
import { createGateway } from './gateway.ts'

const key = (id: string) => ({ id, sha256: createHash('sha256').update(`test-${id}`).digest('hex') })
const config = {
  accounts: [{ address: 'alice@example.com', username: 'alice', password: 'app', backend: 'native' as const }],
  backends: { native: 'https://mail.example.com', legacy: 'https://proxy.example.com' },
  publicUrl: 'https://mcp.example.com',
  clients: [key('one'), key('two'), { ...key('old'), expiresAt: '2000-01-01T00:00:00Z' }],
}

test('rejects invalid, ambiguous and duplicate client configuration', () => {
  expect(() => createGateway({ ...config, authToken: 'fallback' })).toThrow('either')
  expect(() => clientAuthenticator([])).toThrow()
  expect(() => clientAuthenticator([{ id: 'one', sha256: 'invalid' }])).toThrow()
  expect(() => clientAuthenticator([key('one'), { ...key('one'), id: 'two' }])).toThrow()
  expect(() => clientAuthenticator([key('one'), { ...key('two'), id: 'one' }])).toThrow()
})

test('attributes concurrent calls by token and rejects expired or invalid credentials', async () => {
  const events: { clientId?: string; operation: string; httpStatus: number }[] = []
  const gateway = createGateway(config, { write: (event) => events.push(event) })
  const request = (id: string, method: string) =>
    gateway(
      new Request('https://mcp.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer test-${id}`,
          'user-agent': 'Claude',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method,
          params: method === 'tools/call' ? { name: 'list_accounts', arguments: {} } : {},
        }),
      })
    )
  const responses = await Promise.all([
    request('one', 'tools/list'),
    request('two', 'tools/call'),
    request('old', 'tools/call'),
    request('wrong', 'tools/call'),
  ])
  expect(responses.map((r) => r.status)).toEqual([200, 200, 401, 401])
  expect(events.find((e) => e.operation === 'tools/list')?.clientId).toBe('one')
  expect(events.find((e) => e.operation === 'list_accounts')?.clientId).toBe('two')
  expect(events.filter((e) => e.httpStatus === 401).every((e) => e.clientId === undefined)).toBe(true)
  expect(JSON.stringify(events)).not.toContain('test-one')
  expect(JSON.stringify(events)).not.toContain(key('one').sha256)
})
