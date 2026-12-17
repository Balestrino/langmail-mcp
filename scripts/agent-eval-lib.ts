// Shared plumbing for the agent-trajectory evals (smoke-agent-*.ts): JMAP
// test ingress (blob upload + Email/import + cleanup) and `claude -p`
// trajectory capture. The evals assert on the OBSERVED TOOL-USE TRAJECTORY
// rather than on the model's self-reported answer — an agent could search
// four times and report once, which is exactly the behaviour these evals
// exist to catch.
//
// Requires:
//   - `claude` CLI on PATH
//   - MCP_ACCESS_TOKEN, STALWART_PUBLIC_URL
//     (from langmail/platform, for the hosted server: deployed,
//      source <(./infra/scripts/obtain-mcp-tokens.sh); local dev account,
//      services/auth `bun run dev:eval-token`)
//   - AGENT_EVAL_MCP_URL to drive a local MCP server (e.g.
//     http://127.0.0.1:8090/mcp); unset, the agent uses the `langmail` server
//     in the `.mcp.json` of the directory it runs in. See docs/evals.md.
//
// Against the self-hosted server (src/self-hosted.ts), no Langmail account
// takes part: set AGENT_EVAL_STALWART_USERNAME and
// AGENT_EVAL_STALWART_PASSWORD (the same account the server signs in with),
// AGENT_EVAL_MCP_TOKEN (its MCP_AUTH_TOKEN), STALWART_PUBLIC_URL and
// AGENT_EVAL_MCP_URL, and leave MCP_ACCESS_TOKEN unset.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const JMAP_USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']

export const DAY_MS = 86_400_000

export const log = (msg: string) => process.stdout.write(`▶ ${msg}\n`)

// A failed expectation, distinguished from a crash so the handler can print it
// as a clean `✗ message` rather than a stack.
class EvalFailure extends Error {}

// Throws rather than exiting: these evals seed real messages into a real
// mailbox, and they are non-deterministic by nature, so a failing run is the
// expected case. `process.exit` here would skip main's `finally` and leave the
// fixtures behind, so every later run would start dirty.
export const fail = (msg: string): never => {
  throw new EvalFailure(msg)
}

const requireEnv = (name: string): string => {
  const v = process.env[name]
  if (!v) {
    process.stderr.write(`✗ missing required env var ${name}\n`)
    process.exit(2)
  }
  return v
}

const TRAILING_SLASHES_RE = /\/+$/u

// Read on first use, before anything is seeded, so an eval without its env
// dies first, and an eval that seeds nothing (smoke-agent-unconfigured) needs
// none of it.
let stalwartUrl: string | undefined
const stalwart = (): string => {
  stalwartUrl ??= requireEnv('STALWART_PUBLIC_URL').replace(TRAILING_SLASHES_RE, '')
  return stalwartUrl
}

// The fixtures are seeded with the same account the agent reads. Hosted, that
// is the Langmail OAuth token for both Stalwart and the MCP server;
// self-hosted, an app password for Stalwart and the operator's bearer for the
// MCP server.
const selfHostedUser = process.env.AGENT_EVAL_STALWART_USERNAME
const credentials = (): { mcp: string; stalwart: string } => {
  if (selfHostedUser) {
    const password = requireEnv('AGENT_EVAL_STALWART_PASSWORD')
    return {
      mcp: `Bearer ${requireEnv('AGENT_EVAL_MCP_TOKEN')}`,
      stalwart: `Basic ${Buffer.from(`${selfHostedUser}:${password}`, 'utf8').toString('base64')}`,
    }
  }
  const token = requireEnv('MCP_ACCESS_TOKEN')
  return { mcp: `Bearer ${token}`, stalwart: `Bearer ${token}` }
}
let authCache: { mcp: string; stalwart: string } | undefined
const auth = (): { mcp: string; stalwart: string } => {
  authCache ??= credentials()
  return authCache
}

// CalDAV access as the same account, for evals that seed calendar objects:
// the config sends the eval's own Stalwart credential, so pass `token: ''`.
export const calDav = {
  cfg: {
    authHeaders: () => ({ authorization: auth().stalwart }),
    get serverUrl(): string {
      return stalwart()
    },
  },
  token: '',
}

const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+\.langmail\.test)$/u
const isLocal = (url: string): boolean => {
  try {
    return LOCAL_HOST_RE.test(new URL(url).hostname)
  } catch {
    return false
  }
}

// A local MCP must come with a local Stalwart: a stale deployed
// STALWART_PUBLIC_URL would seed and delete fixtures in a real mailbox while
// the agent talks to the local server. Checked here, before anything is seeded.
const evalMcpUrl = process.env.AGENT_EVAL_MCP_URL
if (selfHostedUser && !evalMcpUrl) {
  process.stderr.write(
    '✗ AGENT_EVAL_STALWART_USERNAME needs AGENT_EVAL_MCP_URL: the deployed server is not self-hosted\n'
  )
  process.exit(2)
}
if (evalMcpUrl && !(isLocal(evalMcpUrl) && isLocal(stalwart()))) {
  process.stderr.write(
    '✗ with AGENT_EVAL_MCP_URL set, it and STALWART_PUBLIC_URL must be loopback or *.langmail.test ' +
      `(got ${evalMcpUrl}, ${stalwart()})\n`
  )
  process.exit(2)
}

// One tool call on the local MCP server the agent will use, as the same
// account, for an eval whose setup must go through the server itself (state
// the server keeps in its own process, such as an idempotencyKey). Returns the
// result text.
export const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
  if (!evalMcpUrl) {
    throw new Error(`${name}: callTool needs AGENT_EVAL_MCP_URL`)
  }
  const client = new Client({ name: 'agent-eval-setup', version: '0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(evalMcpUrl), {
      requestInit: { headers: { Authorization: auth().mcp } },
    })
  )
  try {
    const result = await client.callTool({ arguments: args, name })
    const text = (result.content as { text?: string; type: string }[]).map((block) => block.text ?? '').join('\n')
    if (result.isError) {
      throw new Error(`${name} failed: ${text}`)
    }
    return text
  } finally {
    await client.close()
  }
}

// --- JMAP plumbing (test ingress: blob upload + Email/import) ---------------

export interface Session {
  accountId: string
  apiUrl: string
  downloadUrl: string
  uploadUrl: string
  // The authenticated principal (RFC 8620 §2). The fixtures are addressed to
  // it, so the seeded mail names the mailbox it actually lands in rather than
  // a guess at who is running the eval.
  username: string
}

// A JMAP response envelope, left deliberately loose: the evals poke at a
// handful of unrelated method results, so each call site narrows the payload
// it asked for rather than modelling every method's shape here.
export interface JmapResponse {
  methodResponses?: [string, Record<string, unknown>, string][]
}

export const jmapCall = async (session: Session, methodCalls: unknown[]): Promise<JmapResponse> => {
  const res = await fetch(session.apiUrl, {
    body: JSON.stringify({ methodCalls, using: JMAP_USING }),
    headers: { authorization: auth().stalwart, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (!res.ok) {
    throw new Error(`JMAP call failed: HTTP ${res.status} ${await res.text()}`)
  }
  return (await res.json()) as JmapResponse
}

export const openSession = async (): Promise<Session> => {
  const res = await fetch(`${stalwart()}/.well-known/jmap`, { headers: { authorization: auth().stalwart } })
  if (!res.ok) {
    throw new Error(`jmap session discovery failed: HTTP ${res.status}`)
  }
  const body = (await res.json()) as {
    apiUrl?: string
    downloadUrl?: string
    primaryAccounts?: Record<string, string>
    uploadUrl?: string
    username?: string
  }
  const accountId = body.primaryAccounts?.['urn:ietf:params:jmap:mail']
  if (!(body.apiUrl && body.downloadUrl && body.uploadUrl && body.username && accountId)) {
    throw new Error('jmap session missing apiUrl / downloadUrl / uploadUrl / username / mail account')
  }
  return {
    accountId,
    apiUrl: body.apiUrl,
    downloadUrl: body.downloadUrl,
    username: body.username,
    uploadUrl: body.uploadUrl,
  }
}

// A blob's bytes, such as a draft's attachment.
export const blobBytes = async (session: Session, blobId: string): Promise<Uint8Array> => {
  const url = session.downloadUrl
    .replace('{accountId}', encodeURIComponent(session.accountId))
    .replace('{blobId}', encodeURIComponent(blobId))
    .replace('{name}', 'file')
    .replace('{type}', encodeURIComponent('application/octet-stream'))
  const res = await fetch(url, { headers: { authorization: auth().stalwart } })
  if (!res.ok) {
    throw new Error(`blob download failed: HTTP ${res.status}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

export const inboxId = (session: Session): Promise<string> => mailboxIdByRole(session, 'inbox')

export const mailboxIdByRole = async (session: Session, role: string): Promise<string> => {
  const json = await jmapCall(session, [
    ['Mailbox/query', { accountId: session.accountId }, '0'],
    [
      'Mailbox/get',
      {
        '#ids': { name: 'Mailbox/query', path: '/ids', resultOf: '0' },
        accountId: session.accountId,
        properties: ['id', 'role'],
      },
      '1',
    ],
  ])
  const list = json.methodResponses?.[1]?.[1]?.list as { id: string; role?: string }[] | undefined
  const mailbox = list?.find((m) => m.role?.toLowerCase() === role)
  if (!mailbox) {
    throw new Error(`account has no ${role} mailbox`)
  }
  return mailbox.id
}

// A file the fixture carries, as a multipart/mixed part.
export interface FixtureAttachment {
  base64: string
  name: string
  type: string
}

export interface Fixture {
  attachments?: FixtureAttachment[]
  body: string
  // A Cc header, e.g. `Sam <sam@example.org>`.
  cc?: string
  // Defaults to text/plain; the preview eval seeds text/html bodies.
  contentType?: string
  // Seeds a staged draft (`$draft`) instead of received mail.
  draft?: boolean
  from: string
  // Extra header lines, such as `List-Unsubscribe: <https://…>`.
  headers?: string[]
  // Makes the message multipart/alternative: `body` is the text/plain part and
  // this the text/html part, the way Apple Mail stages a draft.
  htmlAlternative?: string
  // Inline parts the body references as `cid:<cid>`: the message becomes
  // multipart/related. Not combined with `attachments` or `htmlAlternative`.
  inline?: (FixtureAttachment & { cid: string })[]
  receivedAt: Date
  subject: string
  typeKeyword?: string
  // Seeds the message unread; fixtures are read unless they say so.
  unread?: boolean
}

const BASE64_LINE_RE = /.{1,76}/gu

const rfc822 = (f: Fixture, to: string): string => {
  const headers = [
    `From: ${f.from}`,
    `To: ${to}`,
    ...(f.cc ? [`Cc: ${f.cc}`] : []),
    `Subject: ${f.subject}`,
    `Message-ID: <${crypto.randomUUID()}@langmail-eval.example>`,
    `Date: ${f.receivedAt.toUTCString()}`,
    ...(f.headers ?? []),
  ]
  const bodyType = `${f.contentType ?? 'text/plain'}; charset=utf-8`
  if (f.inline?.length && (f.attachments?.length || f.htmlAlternative !== undefined)) {
    throw new Error('a fixture with inline parts takes no attachments or htmlAlternative')
  }
  if (f.htmlAlternative !== undefined) {
    const boundary = `alt-${crypto.randomUUID()}`
    return [
      ...headers,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      `Content-Type: ${bodyType}`,
      '',
      f.body,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      f.htmlAlternative,
      `--${boundary}--`,
      '',
    ].join('\r\n')
  }
  if (f.inline?.length) {
    const boundary = `related-${crypto.randomUUID()}`
    return [
      ...headers,
      'MIME-Version: 1.0',
      `Content-Type: multipart/related; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      `Content-Type: ${bodyType}`,
      '',
      f.body,
      ...f.inline.flatMap((file) => [
        `--${boundary}`,
        `Content-Type: ${file.type}; name="${file.name}"`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${file.cid}>`,
        `Content-Disposition: inline; filename="${file.name}"`,
        '',
        file.base64.match(BASE64_LINE_RE)?.join('\r\n') ?? '',
      ]),
      `--${boundary}--`,
      '',
    ].join('\r\n')
  }
  if (!f.attachments?.length) {
    return [...headers, `Content-Type: ${bodyType}`, '', f.body].join('\r\n')
  }
  const boundary = `mixed-${crypto.randomUUID()}`
  return [
    ...headers,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    `Content-Type: ${bodyType}`,
    '',
    f.body,
    ...f.attachments.flatMap((file) => [
      `--${boundary}`,
      `Content-Type: ${file.type}; name="${file.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${file.name}"`,
      '',
      file.base64.match(BASE64_LINE_RE)?.join('\r\n') ?? '',
    ]),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}

export const seed = async (session: Session, mailboxId: string, to: string, f: Fixture): Promise<string> => {
  const uploadRes = await fetch(
    session.uploadUrl.replace('{accountId}', session.accountId).replace('{type}', 'message/rfc822'),
    {
      body: rfc822(f, to),
      headers: { authorization: auth().stalwart, 'content-type': 'message/rfc822' },
      method: 'POST',
    }
  )
  if (!uploadRes.ok) {
    throw new Error(`blob upload failed: HTTP ${uploadRes.status}`)
  }
  const { blobId } = (await uploadRes.json()) as { blobId: string }

  const imported = await jmapCall(session, [
    [
      'Email/import',
      {
        accountId: session.accountId,
        emails: {
          i0: {
            blobId,
            keywords: {
              ...(f.unread ? {} : { $seen: true }),
              ...(f.draft ? { $draft: true } : {}),
              ...(f.typeKeyword ? { [f.typeKeyword]: true } : {}),
            },
            mailboxIds: { [mailboxId]: true },
            receivedAt: f.receivedAt.toISOString(),
          },
        },
      },
      '0',
    ],
  ])
  const created = imported.methodResponses?.[0]?.[1]?.created as Record<string, { id?: string }> | undefined
  const id = created?.i0?.id
  if (!id) {
    throw new Error(`Email/import failed: ${JSON.stringify(imported.methodResponses?.[0])}`)
  }
  return id
}

export const destroy = async (session: Session, ids: string[]): Promise<void> => {
  if (ids.length === 0) {
    return
  }
  await jmapCall(session, [['Email/set', { accountId: session.accountId, destroy: ids }, '0']])
}

// --- contacts (JMAP for Contacts, RFC 9610) ---------------------------------

const CONTACTS_USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts']

export interface Contacts {
  accountId: string
  apiUrl: string
  bookId: string
}

const contactsCall = async (c: Pick<Contacts, 'apiUrl'>, methodCalls: unknown[]): Promise<JmapResponse> => {
  const res = await fetch(c.apiUrl, {
    body: JSON.stringify({ methodCalls, using: CONTACTS_USING }),
    headers: { authorization: auth().stalwart, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (!res.ok) {
    throw new Error(`JMAP contacts call failed: HTTP ${res.status} ${await res.text()}`)
  }
  return (await res.json()) as JmapResponse
}

// The account's default address book, where the user's own contacts live.
export const openContacts = async (session: Session): Promise<Contacts> => {
  const res = await fetch(`${stalwart()}/.well-known/jmap`, { headers: { authorization: auth().stalwart } })
  const body = (await res.json()) as { primaryAccounts?: Record<string, string> }
  const accountId = body.primaryAccounts?.['urn:ietf:params:jmap:contacts']
  if (!accountId) {
    throw new Error('jmap session has no contacts account')
  }
  const books = await contactsCall(session, [['AddressBook/get', { accountId }, '0']])
  const list = books.methodResponses?.[0]?.[1]?.list as { id: string; isDefault?: boolean }[] | undefined
  const book = list?.find((b) => b.isDefault) ?? list?.[0]
  if (!book) {
    throw new Error('account has no address book')
  }
  return { accountId, apiUrl: session.apiUrl, bookId: book.id }
}

// Creates JSContact cards in the default book; returns their ids.
export const createCards = async (c: Contacts, cards: Record<string, unknown>[]): Promise<string[]> => {
  const create = Object.fromEntries(
    cards.map((card, i) => [`c${i}`, { addressBookIds: { [c.bookId]: true }, ...card }])
  )
  const json = await contactsCall(c, [['ContactCard/set', { accountId: c.accountId, create }, '0']])
  const created = json.methodResponses?.[0]?.[1]?.created as Record<string, { id: string }> | undefined
  if (!created || Object.keys(created).length !== cards.length) {
    throw new Error(`ContactCard/set failed: ${JSON.stringify(json.methodResponses?.[0])}`)
  }
  return cards.map((_, i) => created[`c${i}`]?.id ?? '')
}

export interface CardRecord {
  emails?: Record<string, { address: string }>
  id: string
  name?: { full?: string }
  notes?: Record<string, { note?: string }>
  titles?: Record<string, { kind?: string; name: string }>
}

// Every card in the account, 500 at a time (Stalwart's `maxObjectsInGet`).
export const allCards = async (c: Contacts): Promise<CardRecord[]> => {
  const cards: CardRecord[] = []
  for (let position = 0; ; ) {
    const json = await contactsCall(c, [
      ['ContactCard/query', { accountId: c.accountId, limit: 500, position }, '0'],
      [
        'ContactCard/get',
        { '#ids': { name: 'ContactCard/query', path: '/ids', resultOf: '0' }, accountId: c.accountId },
        '1',
      ],
    ])
    const ids = (json.methodResponses?.[0]?.[1]?.ids as string[] | undefined) ?? []
    if (ids.length === 0) {
      return cards
    }
    cards.push(...((json.methodResponses?.[1]?.[1]?.list as CardRecord[] | undefined) ?? []))
    position += ids.length
  }
}

export const destroyCards = async (c: Contacts, ids: string[]): Promise<void> => {
  if (ids.length > 0) {
    await contactsCall(c, [['ContactCard/set', { accountId: c.accountId, destroy: ids }, '0']])
  }
}

// Drafts the agent staged, found by recipient, so a run leaves none behind.
export const draftsTo = async (session: Session, address: string): Promise<string[]> => {
  const json = await jmapCall(session, [
    ['Email/query', { accountId: session.accountId, filter: { hasKeyword: '$draft', to: address } }, '0'],
  ])
  return (json.methodResponses?.[0]?.[1]?.ids as string[] | undefined) ?? []
}

// --- trajectory capture -----------------------------------------------------

const LANGMAIL_TOOL = 'mcp__langmail__'
const LOCAL_SERVER = 'langmail-eval'
const LOCAL_TOOL = `mcp__${LOCAL_SERVER}__`

// The account's file storage over WebDAV, as the same account, for evals that
// seed files. `root` is the file root's URL, ending in a slash.
export interface Files {
  authorization: string
  root: string
}

const PRINCIPAL_HREF_RE = /<D:href>\/dav\/pal\/([^/<]+)\/?<\/D:href>/iu

export const openFiles = async (): Promise<Files> => {
  const authorization = auth().stalwart
  const res = await fetch(`${stalwart()}/dav/file/`, {
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>',
    headers: { authorization, depth: '0' },
    method: 'PROPFIND',
  })
  const principal = PRINCIPAL_HREF_RE.exec(await res.text())?.[1]
  if (!(res.ok && principal)) {
    throw new Error(`file storage discovery failed: HTTP ${res.status}`)
  }
  return { authorization, root: `${stalwart()}/dav/file/${principal}/` }
}

/** Sends `method` to `path` (encoded segments, under the root); throws on a non-2xx. */
export const filesRequest = async (
  f: Files,
  method: string,
  path: string,
  body?: Uint8Array | string,
  ok: (status: number) => boolean = (status) => status < 300
): Promise<Response> => {
  const res = await fetch(`${f.root}${path}`, {
    body: body ?? null,
    headers: { authorization: f.authorization, ...(method === 'PROPFIND' && { depth: '1' }) },
    method,
  })
  if (!ok(res.status)) {
    throw new Error(`${method} ${path} returned HTTP ${res.status}`)
  }
  return res
}

export interface ToolUse {
  input: Record<string, unknown>
  name: string
}

export interface Trajectory {
  // The agent's final answer alone, for evals that judge what the user reads.
  finalText: string
  resultText: string
  // The `claude -p` session, for a follow-up request with `runAgent`'s `resume`.
  sessionId?: string
  toolUses: ToolUse[]
}

// One line of `--output-format stream-json`, narrowed to the two things the
// evals read: the content blocks of a message, and the final result string.
interface StreamBlock {
  content?: unknown
  input?: Record<string, unknown>
  name?: string
  type?: string
}

interface StreamEvent {
  message?: { content?: StreamBlock[] }
  result?: string
  session_id?: string
}

const parseEvent = (line: string): StreamEvent | null => {
  try {
    return JSON.parse(line) as StreamEvent
  } catch {
    return null
  }
}

// `claude -p --output-format stream-json` emits one JSON object per line:
// assistant messages carry `tool_use` content blocks, user messages carry the
// matching `tool_result`. Both are needed — the calls prove the strategy, the
// results prove it actually retrieved the target.
const collectBlock = (block: StreamBlock, into: Trajectory): void => {
  if (block.type === 'tool_use') {
    into.toolUses.push({ input: block.input ?? {}, name: block.name ?? '' })
  }
  if (block.type === 'tool_result') {
    const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
    into.resultText += `${text}\n`
  }
}

const parseTrajectory = (stdout: string): Trajectory => {
  const trajectory: Trajectory = { finalText: '', resultText: '', toolUses: [] }
  for (const line of stdout.split('\n')) {
    const event = line.trim() ? parseEvent(line) : null
    if (!event) {
      continue
    }
    for (const block of event.message?.content ?? []) {
      collectBlock(block, trajectory)
    }
    if (typeof event.session_id === 'string') {
      trajectory.sessionId = event.session_id
    }
    if (typeof event.result === 'string') {
      trajectory.finalText = event.result
      trajectory.resultText += `${event.result}\n`
    }
  }
  return trajectory
}

// Langmail tool calls of the last runAgent, for runEval's verdict line: two
// runs (main vs a branch) compare on right-or-wrong AND on how many calls it
// took. Harness calls such as ToolSearch are not counted.
let lastToolCalls: number | null = null

// The MCP config for `claude -p`. With AGENT_EVAL_MCP_URL a temporary config
// names that server `langmail-eval` and sends the eval's own bearer; otherwise
// the `langmail` server in the `.mcp.json` of the directory the eval runs
// from (langmail/platform#1379: its root no longer has one). The local
// server is not named `langmail`: Claude Code caches a server that answered
// 401 as needs-auth by name, so an unauthorized deployed `langmail` in the
// operator's session would make it skip the local one (if the eval sees no tools after an expired token, clear
// `~/.claude/mcp-needs-auth-cache.json`). runAgent maps the tools back to
// `mcp__langmail__*`.
// `stdio`: a server the agent starts itself over stdio, named the same way,
// in place of either.
// `others`: more stdio servers beside it, by name, such as a stub of another
// product's MCP server; they need AGENT_EVAL_MCP_URL or `stdio`.
const mcpConfig = (
  stdio?: StdioServer,
  others: Record<string, StdioServer> = {}
): { cleanup: () => void; path: string; toolPrefix: string } => {
  const url = evalMcpUrl
  if (!(url || stdio)) {
    if (Object.keys(others).length > 0) {
      throw new Error('other MCP servers need AGENT_EVAL_MCP_URL or a stdio server')
    }
    // Absolute, so it holds for an agent started in another directory (`cwd`).
    return { cleanup: () => undefined, path: resolve('.mcp.json'), toolPrefix: LANGMAIL_TOOL }
  }
  const dir = mkdtempSync(join(tmpdir(), 'agent-eval-mcp-'))
  const path = join(dir, 'mcp.json')
  const server = stdio
    ? { args: stdio.args, command: stdio.command, type: 'stdio' }
    : { headers: { Authorization: auth().mcp }, type: 'http', url }
  const servers = {
    ...Object.fromEntries(
      Object.entries(others).map(([name, o]) => [name, { args: o.args, command: o.command, type: 'stdio' }])
    ),
    [LOCAL_SERVER]: server,
  }
  writeFileSync(path, JSON.stringify({ mcpServers: servers }), { mode: 0o600 })
  return { cleanup: () => rmSync(dir, { force: true, recursive: true }), path, toolPrefix: LOCAL_TOOL }
}

export interface StdioServer {
  args: string[]
  command: string
}

// `resume`: the sessionId of an earlier run, to send `prompt` as the next
// message of that conversation. `stdio`: see mcpConfig. `allowedTools`: tools
// the agent may use besides the server's, such as `Bash(curl:*)` for an eval
// that uploads a local file; leave out for an agent that only has the server.
// `servers`: stdio servers the agent gets beside the eval's (see mcpConfig);
// their tools keep their `mcp__<name>__` names and are allowed.
// `cwd`: the directory the agent starts in, such as an empty one for a request
// this repository's own AGENTS.md would otherwise answer ("what waits for my
// approval?").
export const runAgent = (
  prompt: string,
  opts: {
    allowedTools?: string[]
    cwd?: string
    resume?: string
    servers?: Record<string, StdioServer>
    stdio?: StdioServer
  } = {}
): Trajectory => {
  const config = mcpConfig(opts.stdio, opts.servers)
  const otherPrefixes = Object.keys(opts.servers ?? {}).map((name) => `mcp__${name}__`)
  try {
    const proc = Bun.spawnSync(
      [
        'claude',
        '-p',
        prompt,
        // Sonnet, not the operator's default model (docs/evals.md).
        '--model',
        'sonnet',
        '--mcp-config',
        config.path,
        // Only the servers in that config: a claude.ai Langmail connector in
        // the operator's session would otherwise reach their real mailbox.
        '--strict-mcp-config',
        '--allowedTools',
        [`${config.toolPrefix}*`, ...otherPrefixes.map((p) => `${p}*`), ...(opts.allowedTools ?? [])].join(','),
        '--output-format',
        'stream-json',
        '--verbose',
        ...(opts.resume ? ['--resume', opts.resume] : []),
      ],
      {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        // Belt and braces with --strict-mcp-config: no claude.ai connectors.
        env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
        stderr: 'inherit',
      }
    )
    if (proc.exitCode !== 0) {
      throw new Error(`claude exited ${proc.exitCode}`)
    }
    const trajectory = parseTrajectory(proc.stdout.toString())
    const foreign = trajectory.toolUses.filter(
      (t) =>
        t.name.startsWith('mcp__') &&
        !t.name.startsWith(config.toolPrefix) &&
        !otherPrefixes.some((p) => t.name.startsWith(p))
    )
    if (foreign.length > 0) {
      throw new Error(`the agent reached an MCP server other than the eval's: ${foreign.map((t) => t.name).join(', ')}`)
    }
    for (const toolUse of trajectory.toolUses) {
      toolUse.name = toolUse.name.replace(config.toolPrefix, LANGMAIL_TOOL)
    }
    lastToolCalls = trajectory.toolUses.filter((t) => t.name.startsWith(LANGMAIL_TOOL)).length
    totalToolCalls += lastToolCalls
    return trajectory
  } finally {
    config.cleanup()
  }
}

// An eval of several requests in a row counts every run's calls, not the last one's.
let totalToolCalls = 0
let countAllRuns = false

const verdictSuffix = (): string => {
  const calls = countAllRuns ? totalToolCalls : lastToolCalls
  return calls === null ? '' : ` · tool calls: ${calls}`
}

// Uniform exit handling: a failed expectation is the eval's own verdict and
// reads better as one line; anything else is a genuine crash and keeps its
// stack. Either way the exit happens here, after main's `finally` has removed
// the fixtures.
// `countAllRuns`: the verdict line counts the calls of every runAgent, for an
// eval whose requests each answer a different part of the brief.
export const runEval = async (main: () => Promise<void>, opts: { countAllRuns?: boolean } = {}): Promise<void> => {
  countAllRuns = opts.countAllRuns ?? false
  try {
    await main()
    process.stdout.write(`result: pass${verdictSuffix()}\n`)
  } catch (error) {
    if (error instanceof EvalFailure) {
      process.stderr.write(`✗ ${error.message}\n`)
      process.stdout.write(`result: fail${verdictSuffix()}\n`)
    } else {
      process.stderr.write(`✗ ${error instanceof Error ? error.stack : String(error)}\n`)
      process.stdout.write(`result: error${verdictSuffix()}\n`)
    }
    process.exit(1)
  }
}
