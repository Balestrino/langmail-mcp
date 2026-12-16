// Live-Stalwart e2e for update_task. The unit tests prove what it writes;
// this proves Stalwart takes the patched object under its ETag and moves it to
// another list, and hands it back the way list_tasks reads it: the new due
// date and priority, the due date and alert removed, the task in the list it
// was moved to, every line another app wrote kept, a whole-day series turned
// into one at a time of day, and a series' last occurrence turned into a
// one-off with its occurrence ticked off as a record of its own.
//
// The check that Apple Reminders and Tasks.org show this shape is this
// round-trip: no task app runs here.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test update-task-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type CalDavConfig, createCalendar, discoverAccount, fetchTasks, putEvent } from '../caldav/client.ts'
import { parseTodos } from '../ical/index.ts'
import { listTasks, listTasksInput, makeLiveDeps as makeListDeps } from './list-tasks.ts'
import { makeLiveDeps, updateTask, updateTaskInput } from './update-task.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — the deps pin Basic auth
const ZONE = 'Europe/Berlin'

const live = ADMIN_URL ? describe : describe.skip

const adminCall = async (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await fetch(`${ADMIN_URL}/jmap/`, {
    body: JSON.stringify({
      methodCalls: [[method, args, '0']],
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    }),
    headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (res.status !== 200) {
    throw new Error(`${method} returned HTTP ${res.status}`)
  }
  const body = (await res.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

const calendar = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//Reminders//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

live('update_task against live Stalwart', () => {
  const run = Date.now()
  const localPart = `mcp-e2e-update-task-${run}`
  let accountId = ''
  let cfg: CalDavConfig
  let calendarUrl = ''
  let workUrl = ''
  const dentist = `dentist-${run}`
  const plants = `plants-${run}`
  const sync = `sync-${run}`
  const review = `review-${run}`
  const herbs = `herbs-${run}`

  const noJmap = {
    getSession: () => Promise.reject(new Error('unused')),
    resolveAccountId: () => Promise.reject(new Error('unused')),
  }
  const update = async (args: Record<string, unknown>): Promise<string> => {
    const result = await updateTask(
      makeLiveDeps(cfg, () => Promise.resolve(ZONE)),
      {
        args: updateTaskInput.parse(args),
        token: TOKEN,
      }
    )
    return result.content[0]?.text ?? ''
  }
  const list = async (listName?: string): Promise<string> => {
    const result = await listTasks(
      makeListDeps(cfg, () => Promise.resolve(ZONE), noJmap),
      {
        args: listTasksInput.parse(listName ? { list: listName } : {}),
        token: TOKEN,
      }
    )
    return result.content[0]?.text ?? ''
  }
  const stored = async (url: string, uid: string): Promise<string> =>
    (await fetchTasks(cfg, { calendarUrl: url, token: TOKEN })).find((o) =>
      parseTodos(o.data).some((t) => t.uid === uid)
    )?.data ?? ''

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
    workUrl = await createCalendar(cfg, { name: 'Work', token: TOKEN })

    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${dentist}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Call the dentist',
        'DESCRIPTION:Ask about the cleaning',
        'CATEGORIES:health',
        'X-APPLE-SORT-ORDER:740000000',
        'DTSTART;VALUE=DATE:20261210',
        'DUE;VALUE=DATE:20261210',
        'STATUS:NEEDS-ACTION',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
        'END:VALARM',
        'END:VTODO'
      ),
      token: TOKEN,
    })
    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${plants}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Water the plants',
        'DTSTART;VALUE=DATE:20261210',
        'DUE;VALUE=DATE:20261210',
        'RRULE:FREQ=WEEKLY;COUNT=10',
        'X-OTHER-APP:kept',
        'END:VTODO'
      ),
      token: TOKEN,
    })
    // Every Thursday until the end of January, 7 January skipped, 14 January changed.
    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${sync}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Team-sync prep',
        'DTSTART;VALUE=DATE:20261217',
        'DUE;VALUE=DATE:20261217',
        'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270131',
        'EXDATE;VALUE=DATE:20270107',
        'END:VTODO',
        'BEGIN:VTODO',
        `UID:${sync}`,
        'DTSTAMP:20261201T080000Z',
        'RECURRENCE-ID;VALUE=DATE:20270114',
        'SUMMARY:Team-sync prep (budget)',
        'DTSTART;VALUE=DATE:20270114',
        'DUE;VALUE=DATE:20270114',
        'END:VTODO'
      ),
      token: TOKEN,
    })
    // Whole days on Thursdays to 4 March, New Year's Eve skipped.
    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${review}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Weekly review',
        'DTSTART;VALUE=DATE:20261217',
        'DUE;VALUE=DATE:20261217',
        'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270304',
        'EXDATE;VALUE=DATE:20261231',
        'END:VTODO'
      ),
      token: TOKEN,
    })
    // Saturdays to 19 December, the 12th ticked off: the 19th is the last.
    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${herbs}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Water the herbs',
        'DTSTART;VALUE=DATE:20261212',
        'DUE;VALUE=DATE:20261212',
        'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20261219',
        'END:VTODO',
        'BEGIN:VTODO',
        `UID:${herbs}`,
        'DTSTAMP:20261212T100000Z',
        'RECURRENCE-ID;VALUE=DATE:20261212',
        'STATUS:COMPLETED',
        'COMPLETED:20261212T100000Z',
        'END:VTODO'
      ),
      token: TOKEN,
    })
  })

  afterAll(async () => {
    if (accountId) {
      await adminCall('x:Account/set', { destroy: [accountId] })
    }
  })

  test('a new due time and priority read back, the rest kept', async () => {
    const text = await update({ due: '2026-12-14T15:00:00', id: dentist, priority: 'high' })
    expect(text).toStartWith('Task "Call the dentist" updated')
    const data = await stored(calendarUrl, dentist)
    expect(parseTodos(data)[0]).toMatchObject({ due: '2026-12-14T15:00:00', dueTzid: ZONE, priority: 1 })
    for (const kept of [
      'DESCRIPTION:Ask about the cleaning',
      'CATEGORIES:health',
      'X-APPLE-SORT-ORDER:740000000',
      'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
    ]) {
      expect(data).toContain(kept)
    }
    const open = await list()
    expect(open).toContain('due: 2026-12-14T15:00:00 (Europe/Berlin)')
    expect(open).toContain('priority: high')
  })

  test('the due date, alert and notes are removed, and the task moves to Work by name', async () => {
    const text = await update({ due: 'none', id: dentist, list: 'work', notes: '', remindAt: 'none' })
    expect(text).toStartWith('Task "Call the dentist" updated and moved from')
    expect(await stored(calendarUrl, dentist)).toBe('')
    const data = await stored(workUrl, dentist)
    const [task] = parseTodos(data)
    expect(task?.due).toBeUndefined()
    expect(task?.start).toBeUndefined()
    expect(task?.description).toBeUndefined()
    expect(data).not.toContain('VALARM')
    expect(data).toContain('X-APPLE-SORT-ORDER:740000000')
    expect(await list('Work')).toContain(`id: ${dentist}`)
  })

  test('a repeating task moves as a whole, its rule kept, and the new id is the one list_tasks shows', async () => {
    expect(await update({ due: '2026-12-12', id: `${plants}#2026-12-10` })).toContain('pass occurrences:')
    const text = await update({
      due: '2026-12-12',
      id: `${plants}#2026-12-10`,
      occurrences: 'this-and-following',
      title: 'Water the ferns',
    })
    expect(text).toContain(`id: ${plants}#2026-12-12`)
    const data = await stored(calendarUrl, plants)
    expect(data).toContain('RRULE:FREQ=WEEKLY;COUNT=10')
    expect(data).toContain('X-OTHER-APP:kept')
    expect(parseTodos(data)[0]).toMatchObject({ due: '2026-12-12', start: '2026-12-12', title: 'Water the ferns' })
    expect(await list()).toContain(`id: ${plants}#2026-12-12`)
  })

  test('this: the occurrence becomes a task of its own, and the series goes on with its next one', async () => {
    const text = await update({ due: '2026-12-21', id: `${sync}#2026-12-17`, occurrences: 'this' })
    expect(text).toContain(`the series goes on with ${sync}#2026-12-24`)
    expect(text).toContain(`id: ${sync}#2026-12-17 (the moved occurrence, a task of its own now)`)
    const [copy] = parseTodos(await stored(calendarUrl, `${sync}#2026-12-17`))
    expect(copy).toMatchObject({ due: '2026-12-21', status: 'NEEDS-ACTION' })
    const data = await stored(calendarUrl, sync)
    // Stalwart writes the rule's parts in its own order.
    expect(data).toContain('RRULE:FREQ=WEEKLY;UNTIL=20270131;BYDAY=TH')
    expect(data).toContain('EXDATE;VALUE=DATE:20270107')
    expect(data).toContain('RECURRENCE-ID;VALUE=DATE:20270114')
    const open = await list()
    expect(open).toContain(`id: ${sync}#2026-12-17`)
    expect(open).toContain(`id: ${sync}#2026-12-24`)
  })

  test('this-and-following: Thursdays become Mondays, the skipped and changed ones with them', async () => {
    const text = await update({ due: '2026-12-28', id: `${sync}#2026-12-24`, occurrences: 'this-and-following' })
    expect(text).toContain(`id: ${sync}#2026-12-28`)
    const data = await stored(calendarUrl, sync)
    // Five Mondays fit before the end, where six Thursdays were left: the end moves to the sixth.
    expect(text).toContain('repeats until: 2027-02-01')
    expect(data).toContain('RRULE:FREQ=WEEKLY;UNTIL=20270201;BYDAY=MO')
    expect(data).toContain('EXDATE;VALUE=DATE:20270111')
    expect(data).toContain('RECURRENCE-ID;VALUE=DATE:20270118')
    expect(parseTodos(data).find((t) => t.recurrenceId)?.due).toBe('2027-01-18')
    expect(await list()).toContain(`id: ${sync}#2026-12-28`)
  })

  test('whole days become Mondays at 9, the end and the skipped one in the new type', async () => {
    const text = await update({
      due: '2026-12-21T09:00:00',
      id: `${review}#2026-12-17`,
      occurrences: 'this-and-following',
    })
    expect(text).toContain('repeats: now at a time of day')
    const data = await stored(calendarUrl, review)
    expect(parseTodos(data)[0]).toMatchObject({ due: '2026-12-21T09:00:00', dueTzid: ZONE })
    expect(data).toContain('UNTIL=20270308T080000Z')
    expect(data).toContain('EXDATE;TZID=Europe/Berlin:20270104T090000')
    expect(await list()).toContain(`id: ${review}#2026-12-21`)
  })

  test('the last occurrence becomes a one-off without occurrences, the one ticked off a record', async () => {
    const text = await update({ due: '2026-12-21', id: `${herbs}#2026-12-19` })
    expect(text).toContain('so the task no longer repeats')
    const [task, ...rest] = parseTodos(await stored(calendarUrl, herbs))
    expect(rest).toEqual([])
    expect(task).toMatchObject({ due: '2026-12-21' })
    expect(task?.recurrence).toBeUndefined()
    expect(parseTodos(await stored(calendarUrl, `${herbs}#2026-12-12`))[0]).toMatchObject({ status: 'COMPLETED' })
    expect(await list()).toMatch(new RegExp(`id: ${herbs}$`, 'mu'))
  })

  test('a list that does not exist names the task lists', async () => {
    const text = await update({ id: dentist, list: 'Errands' })
    expect(text).toContain('No task list named "Errands". Nothing was changed.')
    expect(text).toContain('Work')
  })
})
