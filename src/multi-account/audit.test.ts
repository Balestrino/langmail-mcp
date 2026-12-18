import { expect, test } from 'bun:test'

import { createTicketStore } from '../attachments/tickets.ts'
import {
  type AuditOptions,
  auditClient,
  auditedTickets,
  auditFolder,
  auditMessages,
  auditOperation,
  withAudit,
} from './audit.ts'

type Event = Parameters<AuditOptions['write']>[0]
test('keeps concurrent mailbox reads isolated and records only selected metadata', async () => {
  const events: Event[] = []
  const route = withAudit(
    async (req) => {
      const id = await req.text()
      auditOperation('search_emails', { address: `${id}@example.com`, backend: 'work' })
      await Promise.resolve()
      auditFolder('Inbox', 'inbox')
      auditMessages([{ id, subject: 'private subject', mailboxIds: { inbox: true } }], [{ id: 'inbox', name: 'Inbox' }])
      return Response.json({ result: { content: 'private text' } })
    },
    { write: (event) => events.push(event) }
  )
  await Promise.all(
    ['one', 'two'].map((id) =>
      route(
        new Request('https://mcp.example.com/mcp', {
          method: 'POST',
          body: id,
          headers: { 'cf-connecting-ip': '192.0.2.1', authorization: 'Bearer private', 'user-agent': 'Codex private' },
        })
      )
    )
  )
  expect(events).toHaveLength(2)
  expect(new Set(events.map((event) => event.requestId)).size).toBe(2)
  for (const event of events) {
    expect(event.account).toBe(`${event.messages[0]?.id}@example.com`)
    expect(event.messages[0]?.folders).toEqual(['Inbox'])
    expect(event.ip).toBeUndefined()
    expect(event.clientHint).toBe('codex')
    expect(JSON.stringify(event)).not.toContain('private')
  }
})

test('links a redeemed ticket to its issuer without persisting the ticket or parsing a JSON attachment', async () => {
  const events: Event[] = []
  const tickets = auditedTickets(createTicketStore())
  let token = ''
  const route = withAudit(
    (req) => {
      if (req.method === 'POST') {
        auditClient('one')
        auditOperation('download_attachment', { address: 'one@example.com', backend: 'work' })
        auditMessages([{ id: 'msg1' }])
        token = tickets.mint({
          accountId: 'one',
          authorization: 'private',
          blobId: 'blob1',
          name: 'private.json',
          type: 'application/json',
        })
        return Promise.resolve(Response.json({ result: { url: token } }))
      }
      expect(tickets.lookup(token)).toBeTruthy()
      return Promise.resolve(Response.json({ error: 'private' }))
    },
    { trustCloudflare: true, write: (event) => events.push(event) }
  )
  await route(new Request('https://mcp.example.com/mcp', { method: 'POST' }))
  await route(
    new Request(`https://mcp.example.com/work/attachments/${token}`, { headers: { 'cf-connecting-ip': '192.0.2.1' } })
  )
  expect(events[1]).toMatchObject({
    issuedByClient: 'one',
    issuedByRequest: events[0]?.requestId,
    account: 'one@example.com',
    outcome: 'success',
    ip: '192.0.2.1',
  })
  expect(JSON.stringify(events)).not.toContain(token)
  expect(JSON.stringify(events)).not.toContain('private')
})

test('withholds the response when the audit sink fails', async () => {
  const route = withAudit(() => Promise.resolve(Response.json({ result: 'private' })), {
    write: () => {
      throw new Error('disk full')
    },
  })
  const response = await route(new Request('https://mcp.example.com/mcp'))
  expect(response.status).toBe(503)
  expect(await response.text()).not.toContain('private')
})
