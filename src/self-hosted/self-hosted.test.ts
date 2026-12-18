// The self-hosted server end to end, started the way the entrypoint starts it
// with only the Stalwart settings (plus the bearer for http), against a fake
// Stalwart on loopback. Every outbound request the process makes is recorded,
// to show it talks to STALWART_URL and nothing else: no Better Auth, no Auth
// service, no langmail.me.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, afterEach, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { allows, TOOL_ACCESS, type ToolName } from '../access/levels.ts'
import { logger } from '../logger/index.ts'
import { buildInstructions } from '../mcp/instructions.ts'
import {
  FAKE_TASK_TITLE,
  type FakeStalwart,
  fakeSessionBody,
  startFakeStalwart,
  startJsonServer,
} from '../test-support/fake-stalwart.ts'
import { startSelfHosted } from './main.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts), since the langmail-mcp package runs under both.

const USERNAME = 'alice'
const PASSWORD = 'app pass:word'
const BASIC = `Basic ${btoa(`${USERNAME}:${PASSWORD}`)}`
const MCP_TOKEN = 'operator-secret'
const TYPE_FILTER_WORDING_RE = /classif|email type|by type|keywords/iu
const COLLECTED_BOOK_WORDING_RE = /mail headers|collected/iu
const LANGMAIL_RE = /langmail/iu
const NO_UPLOAD_RE = /Nothing was uploaded: this server makes no links/u

let stalwart: FakeStalwart
let stalwartUrl: string

// --- outbound recording ----------------------------------------------------

const SELF_HOSTED_INSTRUCTIONS = buildInstructions({
  booking: false,
  domains: false,
  level: 'everything',
  mode: 'self-hosted',
  sharing: false,
})

const originalFetch = globalThis.fetch
const outbound: string[] = []

before(async () => {
  stalwart = await startFakeStalwart({ password: PASSWORD, username: USERNAME })
  stalwartUrl = stalwart.url
  // The process's own requests go through this; the test talks to the MCP
  // server with originalFetch, so only the server's traffic is recorded.
  globalThis.fetch = Object.assign(
    (input: Request | string | URL, init?: RequestInit) => {
      outbound.push(input instanceof Request ? input.url : String(input))
      return originalFetch(input, init)
    },
    { preconnect: originalFetch.preconnect }
  )
})

after(async () => {
  globalThis.fetch = originalFetch
  await stalwart.stop()
})

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop()
  }
})

const env = (extra: Record<string, string> = {}) => ({
  STALWART_PASSWORD: PASSWORD,
  STALWART_URL: stalwartUrl,
  STALWART_USERNAME: USERNAME,
  ...extra,
})

const startHttp = async (argv: string[] = []) => {
  const result = await startSelfHosted({
    argv: ['--transport', 'http', '--port', '0', ...argv],
    env: env({ MCP_AUTH_TOKEN: MCP_TOKEN }),
  })
  if (!result.ok) {
    throw new Error(result.message)
  }
  stops.push(result.started.stop)
  const { listenUrl } = result.started
  if (!listenUrl) {
    throw new Error('no listener')
  }
  return { ...result.started, listenUrl }
}

const rpc = async (url: string, method: string, params: Record<string, unknown>) => {
  const res = await originalFetch(`${url}/mcp`, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${MCP_TOKEN}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  })
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '))
  if (!data) {
    throw new Error(`No JSON-RPC response to ${method} (HTTP ${res.status})`)
  }
  return (JSON.parse(data.slice('data: '.length)) as { result: Record<string, unknown> }).result
}

interface ListedTool {
  description: string
  inputSchema: { properties: Record<string, { description?: string }> }
  name: string
}

describe('self-hosted over http', () => {
  test('serves the mailbox with only the Stalwart settings, and requests nothing but STALWART_URL', async () => {
    outbound.length = 0
    stalwart.jmapCalls.length = 0
    const { listenUrl } = await startHttp()

    const init = await rpc(listenUrl, 'initialize', {
      capabilities: {},
      clientInfo: { name: 'self-hosted-test', version: '0' },
      protocolVersion: '2025-06-18',
    })
    assert.equal(init.instructions, SELF_HOSTED_INSTRUCTIONS)

    const { tools } = (await rpc(listenUrl, 'tools/list', {})) as { tools: ListedTool[] }
    const names = new Set(tools.map((tool) => tool.name))
    assert.ok(names.has('search_emails'))
    assert.ok(names.has('list_calendars'))
    assert.ok(names.has('search_contacts'))
    assert.ok(!names.has('share_calendar'))
    assert.ok(!names.has('stop_sharing_calendar'))

    const search = tools.find((tool) => tool.name === 'search_emails')
    assert.notEqual(search?.inputSchema.properties.todo, undefined)
    assert.equal(search?.inputSchema.properties.keywords, undefined)
    const searchText = JSON.stringify(search)
    assert.doesNotMatch(searchText, TYPE_FILTER_WORDING_RE)

    const contactsText = JSON.stringify(tools.filter((tool) => tool.name.includes('contact')))
    assert.doesNotMatch(contactsText, COLLECTED_BOOK_WORDING_RE)
    // Self-hosted merge_contacts keeps no interaction history, so delete_contact
    // must not promise it.
    const deleteContact = tools.find((tool) => tool.name === 'delete_contact')
    assert.ok(
      deleteContact?.description.includes(
        'merge_contacts, which keeps its email addresses, phone numbers, postal addresses and notes.'
      )
    )
    assert.ok(!deleteContact?.description.includes('history'))

    const result = (await rpc(listenUrl, 'tools/call', { arguments: { todo: true }, name: 'search_emails' })) as {
      content: { text: string }[]
      isError?: boolean
    }
    assert.ok(!result.isError)
    const query = stalwart.jmapCalls.find((call) => call.name === 'Email/query')
    assert.ok(JSON.stringify(query?.args.filter).includes('$label:todo'))

    // A contacts tool too, over the JMAP contacts account.
    const contacts = (await rpc(listenUrl, 'tools/call', {
      arguments: { query: 'robin' },
      name: 'search_contacts',
    })) as {
      isError?: boolean
    }
    assert.ok(!contacts.isError)
    assert.ok(stalwart.jmapCalls.some((call) => call.name.startsWith('ContactCard/')))

    // Tasks over CalDAV: the task-only list is read, and the calendar side
    // leaves it out.
    const tasks = (await rpc(listenUrl, 'tools/call', { arguments: {}, name: 'list_tasks' })) as {
      content: { text: string }[]
      isError?: boolean
    }
    const tasksText = tasks.content[0]?.text ?? ''
    assert.ok(!tasks.isError, tasksText)
    assert.ok(tasksText.includes(`1. ${FAKE_TASK_TITLE}\n   due: 2026-12-10`), tasksText)
    assert.ok(tasksText.includes('list: Errands'), tasksText)
    // Adding one: the only task-only list is the default, and the task is PUT there.
    const created = (await rpc(listenUrl, 'tools/call', {
      arguments: { due: '2026-12-11', title: 'Oat milk' },
      name: 'create_task',
    })) as { content: { text: string }[]; isError?: boolean }
    const createdText = created.content[0]?.text ?? ''
    assert.ok(!created.isError, createdText)
    assert.ok(createdText.startsWith('Task "Oat milk" added to the list Errands.'), createdText)
    const put = stalwart.calDavPuts.at(-1)
    assert.ok(put?.path.startsWith('/dav/cal/alice/errands/'), put?.path)
    assert.ok(put?.body.includes('DUE;VALUE=DATE:20261211'), put?.body)
    // Ticking the stored one off rewrites its object in place, its other lines kept.
    const completed = (await rpc(listenUrl, 'tools/call', {
      arguments: { ids: ['parcel@example.com'] },
      name: 'complete_tasks',
    })) as { content: { text: string }[]; isError?: boolean }
    const completedText = completed.content[0]?.text ?? ''
    assert.ok(!completed.isError, completedText)
    assert.ok(completedText.startsWith('Ticked off 1 of 1 task(s).'), completedText)
    const rewrite = stalwart.calDavPuts.at(-1)
    assert.equal(rewrite?.path, '/dav/cal/alice/errands/parcel.ics')
    assert.ok(rewrite?.body.includes('STATUS:COMPLETED'), rewrite?.body)
    assert.ok(rewrite?.body.includes('PRIORITY:1'), rewrite?.body)
    // Changing it patches the same object: the new due date in, the status kept.
    const updated = (await rpc(listenUrl, 'tools/call', {
      arguments: { due: '2026-12-14', id: 'parcel@example.com', priority: 'low' },
      name: 'update_task',
    })) as { content: { text: string }[]; isError?: boolean }
    const updatedText = updated.content[0]?.text ?? ''
    assert.ok(!updated.isError, updatedText)
    assert.ok(updatedText.startsWith(`Task "${FAKE_TASK_TITLE}" updated in the list Errands.`), updatedText)
    const patched = stalwart.calDavPuts.at(-1)
    assert.equal(patched?.path, '/dav/cal/alice/errands/parcel.ics')
    assert.ok(patched?.body.includes('DUE;VALUE=DATE:20261214'), patched?.body)
    assert.ok(patched?.body.includes('PRIORITY:9'), patched?.body)
    const calendars = (await rpc(listenUrl, 'tools/call', { arguments: {}, name: 'list_calendars' })) as {
      content: { text: string }[]
    }
    const calendarsText = calendars.content[0]?.text ?? ''
    assert.ok(calendarsText.includes('Personal'), calendarsText)
    assert.ok(!calendarsText.includes('Errands'), calendarsText)

    assert.ok(outbound.length > 0)
    assert.deepEqual(
      outbound.filter((url) => new URL(url).origin !== stalwartUrl),
      []
    )
  })

  test("--access offers only that level's tools, and a call outside it says how the level was set", async () => {
    const { listenUrl } = await startHttp(['--access', 'read-only'])

    const { tools } = (await rpc(listenUrl, 'tools/list', {})) as { tools: ListedTool[] }
    // check_domain is read-only but hosted only: it needs Langmail's Auth
    // service. The booking tools need a Stalwart with booking pages, which the
    // fake is not (booking-gate.test.ts offers them).
    const absent = new Set<ToolName>(['check_domain', 'find_booking_times', 'list_booking_pages', 'list_bookings'])
    const expected = (Object.keys(TOOL_ACCESS) as ToolName[])
      .filter((tool) => allows('read-only', tool) && !absent.has(tool))
      .sort()
    assert.deepEqual(tools.map((tool) => tool.name).sort(), expected)

    // A client that cached the tool list at a higher level may still call it.
    const refused = (await rpc(listenUrl, 'tools/call', {
      arguments: { emailId: 'e1' },
      name: 'send_draft',
    })) as { content: { text: string }[]; isError?: boolean }
    assert.equal(refused.isError, true)
    const text = refused.content[0]?.text ?? ''
    assert.ok(text.includes('Read only access'), text)
    assert.ok(text.includes('Nothing was changed or sent'), text)
    assert.ok(text.includes('--access'), text)
    assert.ok(!text.includes('Langmail'), text)
  })

  test('/mcp needs the operator bearer, and there is no OAuth discovery or feed route', async () => {
    const { listenUrl } = await startHttp()
    const post = (authorization?: string) =>
      originalFetch(`${listenUrl}/mcp`, {
        body: '{}',
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        method: 'POST',
      })

    const none = await post()
    assert.equal(none.status, 401)
    assert.equal(none.headers.get('www-authenticate'), 'Bearer realm="mcp"')
    assert.equal((await post('Bearer wrong')).status, 401)
    assert.equal((await post(BASIC)).status, 401)

    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-authorization-server',
      '/calendar-feeds/abc.ics',
    ]) {
      assert.equal((await originalFetch(`${listenUrl}${path}`)).status, 404)
    }
    assert.equal((await originalFetch(`${listenUrl}/healthz`)).status, 200)
  })
})

describe('self-hosted startup checks', () => {
  test('warns through the logger about a runtime without ML-KEM and an allowed cleartext URL, and writes nothing to stdout', async () => {
    const warnings: string[] = []
    const warn = logger.warn
    logger.warn = ((_fields: unknown, message: string) => {
      warnings.push(message)
    }) as typeof logger.warn
    const stdout = new PassThrough()
    let written = ''
    stdout.on('data', (chunk: Buffer) => {
      written += chunk.toString('utf8')
    })
    try {
      // 0.0.0.0 is not loopback, and port 1 refuses at once: the warnings
      // come before the credential check, which then stops the start.
      const result = await startSelfHosted({
        argv: ['--allow-insecure-http'],
        env: env({ STALWART_URL: 'http://0.0.0.0:1' }),
        stdin: new PassThrough(),
        stdout,
        versions: { openssl: '3.0.16' },
      })
      assert.equal(result.ok, false)
    } finally {
      logger.warn = warn
    }
    assert.equal(warnings.length, 2, warnings.join('\n'))
    assert.ok(warnings[0]?.includes('OpenSSL 3.0.16'), warnings[0])
    assert.ok(warnings[1]?.includes('in cleartext'), warnings[1])
    assert.equal(written, '')
  })

  test('a runtime with ML-KEM and an https or loopback URL start without a warning', async () => {
    const warnings: string[] = []
    const warn = logger.warn
    logger.warn = ((_fields: unknown, message: string) => {
      warnings.push(message)
    }) as typeof logger.warn
    try {
      const result = await startSelfHosted({
        argv: [],
        env: env({ STALWART_PASSWORD: 'wrong' }),
        versions: { openssl: '3.5.0' },
      })
      assert.equal(result.ok, false)
    } finally {
      logger.warn = warn
    }
    assert.deepEqual(warnings, [])
  })

  test('wrong credentials stop the start, naming the URL and username Stalwart rejected', async () => {
    const result = await startSelfHosted({ argv: [], env: env({ STALWART_PASSWORD: 'wrong' }) })
    assert.equal(result.ok, false)
    const message = result.ok ? '' : result.message
    assert.ok(message.includes(stalwartUrl), message)
    assert.ok(message.includes('"alice"'), message)
  })

  test('a server that advertises its API on another host stops the start', async () => {
    const elsewhere = await startJsonServer(fakeSessionBody('https://mail.example.com'))
    try {
      const result = await startSelfHosted({
        argv: [],
        env: env({ STALWART_URL: `http://127.0.0.1:${elsewhere.port}` }),
      })
      assert.equal(result.ok, false)
      assert.ok((result.ok ? '' : result.message).includes('JMAP apiUrl must be an absolute URL'))
    } finally {
      await elsewhere.stop()
    }
  })
})

describe('self-hosted over stdio', () => {
  test('answers initialize and tools/list on the given streams', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let closed = false
    const result = await startSelfHosted({
      argv: [],
      env: env(),
      onStdioClosed: () => {
        closed = true
      },
      stdin,
      stdout,
    })
    if (!result.ok) {
      throw new Error(result.message)
    }
    stops.push(result.started.stop)
    assert.equal(result.started.transport, 'stdio')

    const lines: Record<string, unknown>[] = []
    stdout.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const send = (message: Record<string, unknown>) => stdin.write(`${JSON.stringify(message)}\n`)
    const answer = async (id: number) => {
      for (let i = 0; i < 100; i++) {
        const found = lines.find((line) => line.id === id)
        if (found) {
          return found as { result: Record<string, unknown> }
        }
        await sleep(10)
      }
      throw new Error(`no answer to ${id}`)
    }

    send({
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: { capabilities: {}, clientInfo: { name: 't', version: '0' }, protocolVersion: '2025-06-18' },
    })
    assert.equal((await answer(1)).result.instructions, SELF_HOSTED_INSTRUCTIONS)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ id: 2, jsonrpc: '2.0', method: 'tools/list', params: {} })
    const { tools } = (await answer(2)).result as { tools: { name: string }[] }
    assert.ok(tools.some((tool) => tool.name === 'get_email'))
    assert.ok(!tools.some((tool) => tool.name === 'share_calendar'))

    // The ticket routes still listen, for the links download_attachment mints.
    assert.equal((await originalFetch(`${result.started.listenUrl}/healthz`)).status, 200)

    // The client closing stdin stops the listener, so the process can exit.
    stdin.end()
    for (let i = 0; i < 100 && !closed; i++) {
      await sleep(10)
    }
    assert.ok(closed)
    await assert.rejects(originalFetch(`${result.started.listenUrl}/healthz`))
  })
})

describe('self-hosted with links off or a shared folder', () => {
  test('over http with links off it serves only /mcp and /healthz', async () => {
    const { listenUrl } = await startHttp(['--links', 'off'])
    assert.equal((await originalFetch(`${listenUrl}/healthz`)).status, 200)
    // The tools reach the setting through the handler: an upload mints nothing.
    const called = (await rpc(listenUrl, 'tools/call', {
      arguments: { files: [{ filename: 'scan.pdf' }] },
      name: 'upload_attachments',
    })) as { content: { text: string }[]; isError?: boolean }
    assert.equal(called.isError, true)
    assert.match(called.content[0]?.text ?? '', NO_UPLOAD_RE)
  })

  test('over stdio with links off nothing listens, and closing stdin still ends the server', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let closed = false
    const result = await startSelfHosted({
      argv: ['--links', 'off'],
      env: env(),
      onStdioClosed: () => {
        closed = true
      },
      stdin,
      stdout,
    })
    if (!result.ok) {
      throw new Error(result.message)
    }
    stops.push(result.started.stop)
    assert.equal(result.started.listenUrl, undefined)
    const client = stdioClient(stdin, stdout)
    await client.initialize()
    const { tools } = (await client.request('tools/list', {})) as { tools: ListedTool[] }
    assert.ok(tools.some((tool) => tool.name === 'download_attachment'))
    stdin.end()
    for (let i = 0; i < 100 && !closed; i++) {
      await sleep(10)
    }
    assert.ok(closed)
  })

  test('with a shared folder the download tools describe saving there, and no tool text names Langmail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'self-hosted-shared-'))
    try {
      const { listenUrl } = await startHttp(['--shared-dir', dir, '--client-shared-dir', '/Users/ada/Mail'])
      const { tools } = (await rpc(listenUrl, 'tools/list', {})) as {
        tools: (ListedTool & { annotations?: { readOnlyHint?: boolean } })[]
      }
      for (const name of ['download_attachment', 'download_email', 'download_files']) {
        const tool = tools.find((t) => t.name === name)
        assert.ok(tool?.description.includes('folder the user shares with this server'), name)
        assert.equal(tool?.annotations?.readOnlyHint, false, name)
        assert.doesNotMatch(tool?.description ?? '', LANGMAIL_RE)
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  test('a shared folder that does not exist stops the start, naming the setting', async () => {
    const result = await startSelfHosted({ argv: ['--shared-dir', '/no/such/folder'], env: env() })
    assert.equal(result.ok, false)
    assert.ok((result.ok ? '' : result.message).includes('MCP_SHARED_DIR (--shared-dir)'))
  })
})

// A JSON-RPC client over the given stdio streams. Every stdout line must be
// JSON-RPC: a stray log line fails the parse.
const stdioClient = (stdin: PassThrough, stdout: PassThrough) => {
  const lines: Record<string, unknown>[] = []
  stdout.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      const message = JSON.parse(line) as Record<string, unknown>
      assert.equal(message.jsonrpc, '2.0')
      lines.push(message)
    }
  })
  let id = 0
  const request = async (method: string, params: Record<string, unknown>) => {
    id += 1
    const sent = id
    stdin.write(`${JSON.stringify({ id: sent, jsonrpc: '2.0', method, params })}\n`)
    for (let i = 0; i < 200; i++) {
      const found = lines.find((line) => line.id === sent)
      if (found) {
        return (found as { result: Record<string, unknown> }).result
      }
      await sleep(10)
    }
    throw new Error(`no answer to ${method}`)
  }
  const initialize = async () => {
    const init = await request('initialize', {
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
      protocolVersion: '2025-06-18',
    })
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    return init
  }
  return { initialize, request }
}

// The Docker MCP Catalog's example values (its server.yaml).
const CATALOG_EXAMPLE = {
  MCP_ACCESS: 'everything',
  STALWART_PASSWORD: '<STALWART_PASSWORD>',
  STALWART_URL: 'https://mail.example.com',
  STALWART_USERNAME: 'alice',
}

// Account credentials given beside an example URL: those set, those left unset.
const UNSET_CASES = [
  [{ STALWART_PASSWORD: 'app-pass' }, ['STALWART_USERNAME'], ['STALWART_PASSWORD']],
  [{ STALWART_USERNAME: 'alice' }, ['STALWART_PASSWORD'], ['STALWART_USERNAME']],
  [{}, ['STALWART_USERNAME', 'STALWART_PASSWORD'], []],
] as const

// The stderr notice for an example URL: it names each unset credential and,
// only when none is unset, promises that the URL alone starts the server.
const assertExampleUrlNotice = (notice: string, unset: readonly string[], set: readonly string[]) => {
  const lines = notice.trimEnd().split('\n')
  assert.ok(lines[0]?.includes('STALWART_URL names the reserved example domain mail.example.com'), notice)
  assert.ok(lines[0]?.includes("your Stalwart server's URL"), notice)
  if (unset.length === 0) {
    assert.equal(
      lines[0],
      "STALWART_URL names the reserved example domain mail.example.com, so no mail account is used and nothing is sent to it: every tool call fails until STALWART_URL is your Stalwart server's URL, which starts the server with that account (langmail-mcp --help)."
    )
  } else {
    assert.ok(!lines[0]?.includes('which starts the server'), notice)
  }
  assert.ok(!notice.includes('No mail account is configured'), notice)
  assert.equal(lines.length, 2 + unset.length, notice)
  for (const setting of unset) {
    assert.ok(
      lines.slice(1, -1).some((line) => line.startsWith(`  ${setting}`)),
      `${setting}: ${notice}`
    )
  }
  if (unset.includes('STALWART_USERNAME')) {
    assert.ok(notice.includes('STALWART_USERNAME (--username)'), notice)
  }
  for (const setting of set) {
    assert.ok(!notice.includes(setting), `${setting}: ${notice}`)
  }
  assert.ok(lines.at(-1)?.includes('https://langmail.me/?ref=langmail-mcp'), notice)
  // The hosted line is the only one naming the hosted service.
  assert.equal(notice.split('langmail.me').length, 2, notice)
}

const startUnconfiguredHttp = async (startEnv: Record<string, string>) => {
  const stderr = new PassThrough()
  let notice = ''
  stderr.on('data', (chunk: Buffer) => {
    notice += chunk.toString('utf8')
  })
  const result = await startSelfHosted({
    argv: ['--transport', 'http', '--port', '0'],
    env: { ...startEnv, MCP_AUTH_TOKEN: MCP_TOKEN },
    stderr,
  })
  if (!(result.ok && result.started.listenUrl)) {
    throw new Error(result.ok ? 'no listener' : result.message)
  }
  stops.push(result.started.stop)
  return { listenUrl: result.started.listenUrl, notice: () => notice }
}

describe('self-hosted without an account', () => {
  const startUnconfigured = async (argv: string[] = [], startEnv: Record<string, string> = {}) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let notice = ''
    stderr.on('data', (chunk: Buffer) => {
      notice += chunk.toString('utf8')
    })
    const result = await startSelfHosted({ argv, env: startEnv, stderr, stdin, stdout })
    if (!result.ok) {
      throw new Error(result.message)
    }
    stops.push(result.started.stop)
    assert.equal(result.started.listenUrl, undefined)
    return { client: stdioClient(stdin, stdout), notice: () => notice }
  }

  test('answers initialize and tools/list over stdio as a configured server at each level does', async () => {
    for (const level of ['everything', 'no-send', 'read-only']) {
      const configured = await startHttp(['--access', level])
      const configuredInit = await rpc(configured.listenUrl, 'initialize', {
        capabilities: {},
        clientInfo: { name: 't', version: '0' },
        protocolVersion: '2025-06-18',
      })
      const configuredTools = (await rpc(configured.listenUrl, 'tools/list', {})) as { tools: ListedTool[] }

      const { client } = await startUnconfigured(['--access', level])
      const init = await client.initialize()
      assert.equal(init.instructions, configuredInit.instructions, level)
      const { tools } = (await client.request('tools/list', {})) as { tools: ListedTool[] }
      assert.ok(tools.length > 0)
      assert.deepEqual(tools, configuredTools.tools, level)
    }
  })

  test('every tool call is an error naming the settings, and nothing leaves the process', async () => {
    outbound.length = 0
    const { client, notice } = await startUnconfigured()
    await client.initialize()
    const { tools } = (await client.request('tools/list', {})) as { tools: ListedTool[] }
    // A tool outside the level, as a client that cached a list may call, too.
    for (const name of [...tools.map((tool) => tool.name), 'share_calendar']) {
      const result = (await client.request('tools/call', { arguments: {}, name })) as {
        content: { text: string }[]
        isError?: boolean
      }
      assert.equal(result.isError, true, name)
      const text = result.content[0]?.text ?? ''
      for (const setting of ['STALWART_URL', 'STALWART_USERNAME', 'STALWART_PASSWORD']) {
        assert.ok(text.includes(setting), `${name}: ${text}`)
      }
      assert.equal(
        text,
        [
          `${name} did not run: this MCP server has no mail account configured, so nothing was read, changed or sent.`,
          'The user sets these where the MCP client starts the server (its environment or flags), then restarts it:',
          '  STALWART_URL (--stalwart-url): the base URL of your Stalwart server, e.g. https://mail.example.com',
          '  STALWART_USERNAME (--username): the account name you sign in to Stalwart with',
          '  STALWART_PASSWORD: an app password for that account (environment only, so it stays out of the process list)',
        ].join('\n')
      )
      assert.doesNotMatch(text, LANGMAIL_RE)
    }
    assert.deepEqual(outbound, [])

    const lines = notice().trimEnd().split('\n')
    assert.equal(lines.length, 2, notice())
    assert.ok(lines[0]?.includes('STALWART_URL, STALWART_USERNAME and STALWART_PASSWORD'), lines[0])
    assert.ok(lines[1]?.includes('https://langmail.me/?ref=langmail-mcp'), lines[1])
  })

  test('STALWART_URL on an example domain starts the same way, whatever the account settings, and sends nothing', async () => {
    for (const level of ['everything', 'read-only']) {
      const { client: bare } = await startUnconfigured(['--access', level])
      const bareInit = await bare.initialize()
      const bareTools = (await bare.request('tools/list', {})) as { tools: ListedTool[] }

      outbound.length = 0
      const { client, notice } = await startUnconfigured([], { ...CATALOG_EXAMPLE, MCP_ACCESS: level })
      const init = await client.initialize()
      assert.equal(init.instructions, bareInit.instructions, level)
      const { tools } = (await client.request('tools/list', {})) as { tools: ListedTool[] }
      assert.deepEqual(tools, bareTools.tools, level)
      const result = (await client.request('tools/call', { arguments: {}, name: 'search_emails' })) as {
        content: { text: string }[]
        isError?: boolean
      }
      assert.equal(result.isError, true)
      const text = result.content[0]?.text ?? ''
      assert.ok(text.includes('nothing was read, changed or sent'), text)
      assert.ok(text.includes('STALWART_URL names mail.example.com, a reserved example domain'), text)
      assert.ok(text.includes('replaces STALWART_URL'), text)
      assert.ok(text.includes('base URL of their own Stalwart server'), text)
      assert.ok(text.includes('restarts it'), text)
      assert.ok(!text.includes('no mail account configured'), text)
      // Both credentials are set: neither is asked for.
      assert.ok(!text.includes('STALWART_USERNAME'), text)
      assert.ok(!text.includes('STALWART_PASSWORD'), text)
      assert.ok(!text.includes('<STALWART_PASSWORD>'), text)
      assert.doesNotMatch(text, LANGMAIL_RE)
      assert.deepEqual(outbound, [])

      const lines = notice().trimEnd().split('\n')
      assert.equal(lines.length, 2, notice())
      assert.ok(lines[0]?.includes('STALWART_URL names the reserved example domain mail.example.com'), lines[0])
      assert.ok(lines[0]?.includes("your Stalwart server's URL"), lines[0])
      assert.ok(!lines[0]?.includes('No mail account is configured'), lines[0])
      assert.ok(!notice().includes('<STALWART_PASSWORD>'), notice())
    }
  })

  test('STALWART_URL on an example domain with a credential unset also names that one', async () => {
    for (const [credentials, unset, set] of UNSET_CASES) {
      const { client, notice } = await startUnconfigured([], {
        ...credentials,
        STALWART_URL: 'https://mail.example.com',
      })
      await client.initialize()
      const result = (await client.request('tools/call', { arguments: {}, name: 'search_emails' })) as {
        content: { text: string }[]
        isError?: boolean
      }
      const text = result.content[0]?.text ?? ''
      assert.equal(result.isError, true)
      assert.ok(text.includes('replaces STALWART_URL'), text)
      for (const setting of unset) {
        assert.ok(text.includes(`  ${setting}`), `${setting}: ${text}`)
      }
      for (const setting of set) {
        assert.ok(!text.includes(setting), `${setting}: ${text}`)
      }
      assert.ok(!text.includes('no mail account configured'), text)
      assert.doesNotMatch(text, LANGMAIL_RE)
      assertExampleUrlNotice(notice(), unset, set)
    }
  })

  test('STALWART_URL on an example domain over http serves /mcp behind MCP_AUTH_TOKEN and sends nothing', async () => {
    outbound.length = 0
    const { listenUrl, notice } = await startUnconfiguredHttp(CATALOG_EXAMPLE)
    assert.equal((await originalFetch(`${listenUrl}/mcp`, { body: '{}', method: 'POST' })).status, 401)
    const called = (await rpc(listenUrl, 'tools/call', { arguments: {}, name: 'search_emails' })) as {
      isError?: boolean
    }
    assert.equal(called.isError, true)
    assert.deepEqual(outbound, [])
    assertExampleUrlNotice(notice(), [], ['STALWART_USERNAME', 'STALWART_PASSWORD'])
  })

  test('STALWART_URL on an example domain over http with a credential unset names it on stderr', async () => {
    for (const [credentials, unset, set] of UNSET_CASES) {
      const { notice } = await startUnconfiguredHttp({ ...credentials, STALWART_URL: 'https://mail.example.com' })
      assertExampleUrlNotice(notice(), unset, set)
    }
  })

  test('over http it serves /mcp behind MCP_AUTH_TOKEN', async () => {
    const result = await startSelfHosted({
      argv: ['--transport', 'http', '--port', '0'],
      env: { MCP_AUTH_TOKEN: MCP_TOKEN },
      stderr: new PassThrough(),
    })
    if (!(result.ok && result.started.listenUrl)) {
      throw new Error(result.ok ? 'no listener' : result.message)
    }
    stops.push(result.started.stop)
    const { listenUrl } = result.started
    assert.equal((await originalFetch(`${listenUrl}/mcp`, { body: '{}', method: 'POST' })).status, 401)
    const { tools } = (await rpc(listenUrl, 'tools/list', {})) as { tools: ListedTool[] }
    assert.ok(tools.some((tool) => tool.name === 'search_emails'))
    const called = (await rpc(listenUrl, 'tools/call', { arguments: {}, name: 'search_emails' })) as {
      content: { text: string }[]
      isError?: boolean
    }
    assert.equal(called.isError, true)
    assert.ok(called.content[0]?.text.includes('STALWART_PASSWORD'))
  })
})
