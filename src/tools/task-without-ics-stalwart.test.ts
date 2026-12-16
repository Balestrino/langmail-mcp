// Live-Stalwart e2e for a task Stalwart names itself. A task made over JMAP
// (or in Stalwart's web interface) is stored at an href without `.ics`, which
// tsdav's default filter drops: this proves list_tasks lists such a task, and
// update_task and complete_tasks change it.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test task-without-ics-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type CalDavConfig, discoverAccount, fetchTasks } from '../caldav/client.ts'
import { parseTodos } from '../ical/index.ts'
import { completeTasks, completeTasksInput, makeLiveDeps as makeCompleteDeps } from './complete-tasks.ts'
import { listTasks, listTasksInput, makeLiveDeps as makeListDeps } from './list-tasks.ts'
import { makeLiveDeps as makeUpdateDeps, updateTask, updateTaskInput } from './update-task.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — the deps pin Basic auth
const ZONE = 'Europe/Berlin'

const live = ADMIN_URL ? describe : describe.skip

type MethodResponse = [string, Record<string, unknown>, string]

const jmap = async (
  authorization: string,
  using: string[],
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const res = await fetch(`${ADMIN_URL}/jmap/`, {
    body: JSON.stringify({ methodCalls: [[method, args, '0']], using }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (res.status !== 200) {
    throw new Error(`${method} returned HTTP ${res.status}`)
  }
  const body = (await res.json()) as { methodResponses?: MethodResponse[] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

const adminCall = (method: string, args: Record<string, unknown>) =>
  jmap(ADMIN_AUTH, ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'], method, args)

live('a task Stalwart stores without .ics, against live Stalwart', () => {
  const run = Date.now()
  const localPart = `mcp-e2e-task-no-ics-${run}`
  let accountId = ''
  let cfg: CalDavConfig
  let calendarUrl = ''
  const uid = `jmap-task-${run}`

  const noJmap = {
    getSession: () => Promise.reject(new Error('unused')),
    resolveAccountId: () => Promise.reject(new Error('unused')),
  }
  const zone = () => Promise.resolve(ZONE)
  const list = async (status: 'open' | 'completed'): Promise<string> => {
    const result = await listTasks(makeListDeps(cfg, zone, noJmap), {
      args: listTasksInput.parse({ status }),
      token: TOKEN,
    })
    return result.content[0]?.text ?? ''
  }
  const stored = async () =>
    (await fetchTasks(cfg, { calendarUrl, token: TOKEN })).find((o) => parseTodos(o.data).some((t) => t.uid === uid))

  beforeAll(async () => {
    const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domainQuery.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
    }
    const created = await adminCall('x:Account/set', {
      create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
    })
    accountId = (created.created as { a1?: { id?: string } } | undefined)?.a1?.id ?? ''
    const minted = await adminCall('x:AppPassword/set', {
      accountId,
      create: { ap1: { allowedIps: {}, description: 'mcp e2e', permissions: { '@type': 'Inherit' } } },
    })
    const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
    const basic = `Basic ${Buffer.from(`${localPart}@${DOMAIN}:${secret}`).toString('base64')}`
    cfg = { authHeaders: () => ({ authorization: basic }), serverUrl: ADMIN_URL as string }
    calendarUrl = (await discoverAccount(cfg, TOKEN)).defaultCalendarUrl as string

    // The task is made over JMAP, so Stalwart picks its resource name.
    const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
    const session = (await (
      await fetch(`${ADMIN_URL}/jmap/session`, { headers: { authorization: basic } })
    ).json()) as {
      primaryAccounts: Record<string, string>
    }
    const jmapAccount = session.primaryAccounts['urn:ietf:params:jmap:calendars'] as string
    const calendars = await jmap(basic, using, 'Calendar/get', { accountId: jmapAccount })
    const defaultCalendar = (calendars.list as { id: string; isDefault?: boolean }[]).find((c) => c.isDefault)
    const set = await jmap(basic, using, 'CalendarEvent/set', {
      accountId: jmapAccount,
      create: {
        t1: {
          '@type': 'Task',
          calendarIds: { [defaultCalendar?.id as string]: true },
          due: '2026-12-20T10:00:00',
          timeZone: ZONE,
          title: 'Renew the parking permit',
          uid,
        },
      },
    })
    if (!(set.created as Record<string, unknown> | undefined)?.t1) {
      throw new Error(`CalendarEvent/set did not create the task: ${JSON.stringify(set)}`)
    }
  })

  afterAll(async () => {
    if (accountId) {
      await adminCall('x:Account/set', { destroy: [accountId] })
    }
  })

  test('Stalwart names the task without .ics, and list_tasks lists it', async () => {
    const object = await stored()
    expect(object?.url).toBeDefined()
    expect(object?.url).not.toContain('.ics')
    const open = await list('open')
    expect(open).toContain(`id: ${uid}`)
    expect(open).toContain('Renew the parking permit')
  })

  test('update_task changes it and complete_tasks ticks it off', async () => {
    const updated = await updateTask(makeUpdateDeps(cfg, zone), {
      args: updateTaskInput.parse({ id: uid, priority: 'high' }),
      token: TOKEN,
    })
    expect(updated.content[0]?.text).toStartWith('Task "Renew the parking permit" updated')
    expect(parseTodos((await stored())?.data ?? '')[0]?.priority).toBe(1)

    const completed = await completeTasks(makeCompleteDeps(cfg, zone), {
      args: completeTasksInput.parse({ ids: [uid] }),
      token: TOKEN,
    })
    expect(completed.content[0]?.text).toStartWith('Ticked off 1 of 1 task(s).')
    expect(parseTodos((await stored())?.data ?? '')[0]?.status).toBe('COMPLETED')
    expect(await list('completed')).toContain(`id: ${uid}`)
  })
})
