import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

import { type Ticket, type TicketStore } from '../attachments/tickets.ts'
import { type EmailRecord, type MailboxRecord } from '../jmap/types.ts'

interface Access {
  account?: string
  backend?: string
  folder?: string
  folderId?: string
  messages: { id: string; folderIds: string[]; folders: string[] }[]
}

interface AuditEvent extends Access {
  blockedTool?: string
  clientHint: string
  clientId?: string
  durationMs: number
  httpStatus: number
  ip?: string
  issuedByClient?: string
  issuedByRequest?: string
  operation: string
  outcome: 'success' | 'denied' | 'error'
  requestId: string
  timestamp: string
}

export interface AuditOptions {
  trustCloudflare?: boolean
  write: (event: AuditEvent) => void
}

const current = new AsyncLocalStorage<AuditEvent>()

export const auditDirectory = (directory: string): AuditOptions['write'] => {
  const file = (date: string) => join(directory, `${date.slice(0, 10)}.jsonl`)
  appendFileSync(file(new Date().toISOString()), '', { mode: 0o600 })
  return (event) => {
    appendFileSync(file(event.timestamp), `${JSON.stringify({ ...event, messageCount: event.messages.length })}\n`, {
      mode: 0o600,
    })
  }
}

export const auditMessages = (records: EmailRecord[], mailboxes: MailboxRecord[] = []) => {
  const event = current.getStore()
  if (!event) {
    return
  }
  const names = new Map(mailboxes.map((box) => [box.id, box.name]))
  for (const record of records) {
    const folderIds = Object.keys(record.mailboxIds ?? {}).filter((id) => record.mailboxIds?.[id])
    event.messages.push({ id: record.id, folderIds, folders: folderIds.flatMap((id) => names.get(id) ?? []) })
  }
}

export const auditFolder = (folder: string, folderId: string) => {
  const event = current.getStore()
  if (event) {
    event.folder = folder
    event.folderId = folderId
  }
}

export const auditClient = (id: string) => {
  const event = current.getStore()
  if (event) {
    event.clientId = id
  }
}

export const auditOperation = (
  operation: string,
  account?: { address: string; backend: string },
  blockedTool?: string
) => {
  const event = current.getStore()
  if (event) {
    event.operation = operation
    event.blockedTool = blockedTool
    if (account) {
      event.account = account.address
      event.backend = account.backend
    }
  }
}

// Keep the link to the issuing request only as long as the ticket lives.
// The access log never receives a token, credential, filename or URL.
export const auditedTickets = (store: TicketStore): TicketStore => {
  const issued = new WeakMap<Ticket, Access & { issuedByRequest: string; issuedByClient?: string }>()
  return {
    mint(input) {
      const token = store.mint(input)
      const event = current.getStore()
      if (event && !('fileUrl' in input)) {
        const ticket = store.lookup(token)
        if (ticket) {
          const { account, backend, messages, requestId } = event
          issued.set(ticket, { account, backend, messages, issuedByClient: event.clientId, issuedByRequest: requestId })
        }
      }
      return token
    },
    lookup(token) {
      const ticket = store.lookup(token)
      const event = current.getStore()
      if (ticket && event) {
        Object.assign(event, issued.get(ticket))
        event.operation = 'inlineImage' in ticket && ticket.inlineImage ? 'inline_image_request' : 'download_request'
      }
      return ticket
    },
  }
}

const clientHint = (req: Request): string => {
  const agent = req.headers.get('user-agent')?.toLowerCase() ?? ''
  return (
    ['claude', 'anthropic', 'codex', 'openai', 'langmail-readonly-multi-account-check'].find((name) =>
      agent.includes(name)
    ) ?? 'unknown'
  )
}

const outcome = async (res: Response, event: AuditEvent): Promise<AuditEvent['outcome']> => {
  if (res.status === 401 || res.status === 403 || event.operation === 'blocked_tool') {
    return 'denied'
  }
  if (!res.ok) {
    return 'error'
  }
  if (res.headers.get('content-type')?.includes('application/json') && !event.issuedByRequest) {
    const envelope = (await res.clone().json()) as { error?: unknown; result?: { isError?: boolean } }
    if (envelope.error || envelope.result?.isError) {
      return 'error'
    }
  }
  return 'success'
}

export const withAudit =
  (route: (req: Request) => Promise<Response>, options: AuditOptions) =>
  async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname
    if (path === '/healthz') {
      return route(req)
    }
    const start = performance.now()
    const ip = options.trustCloudflare && req.headers.get('cf-connecting-ip')
    const event: AuditEvent = {
      timestamp: new Date().toISOString(),
      requestId: randomUUID(),
      clientHint: clientHint(req),
      ...(ip && isIP(ip) ? { ip } : {}),
      operation: path === '/mcp' ? 'mcp' : 'unknown_route',
      messages: [],
      outcome: 'error',
      httpStatus: 500,
      durationMs: 0,
    }
    let response: Response
    try {
      response = await current.run(event, route, req)
      event.httpStatus = response.status
      event.outcome = await outcome(response, event)
    } catch {
      response = new Response('internal error\n', { status: 500 })
      event.httpStatus = 500
    }
    event.durationMs = Math.round(performance.now() - start)
    try {
      options.write(event)
    } catch {
      console.error('Cannot write mail audit event. Refusing request.')
      await response.body?.cancel().catch(() => undefined)
      return new Response('audit unavailable\n', { status: 503 })
    }
    return response
  }
