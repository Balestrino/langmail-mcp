// respond_to_event answering two occurrences of a repeating invitation in one
// call, against a REAL Stalwart (#221).
//
// The attendee's tool call adds two override VEVENTs to their own copy in one
// PUT. Stalwart must turn that into REPLYs scoped to those two instances, so
// the organizer's copy shows DECLINED on exactly those occurrences and the
// attendee's earlier ACCEPTED on the master and everywhere else.
//
// It provisions an organizer and a LOCAL attendee on the dev Stalwart, the way
// stalwart-reply-unmodified-instance.test.ts does (see its header for why the
// REPLY goes through a local account). Skips unless STALWART_ADMIN_URL is set:
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test stalwart-respond-occurrences
//
// NB: live test files only run in CI when they are listed in the `test:stalwart`
// script in package.json — an unlisted file silently never runs.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { respondToEvent } from '../tools/respond-to-event.ts'
import { type CalDavConfig, discoverAccount, fetchEvent, putEvent, updateEvent } from './client.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — cfg.authHeaders carries Basic auth
const TZID = 'Europe/Berlin'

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

interface Principal {
  addr: string
  cfg: CalDavConfig
  defaultUrl: string
}

const provision = async (localPart: string, domainId: string, created: string[]): Promise<Principal> => {
  const made = await adminCall('x:Account/set', {
    create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
  })
  const id = (made.created as { a1?: { id?: string } } | undefined)?.a1?.id
  if (!id) {
    throw new Error(`account not created: ${JSON.stringify(made)}`)
  }
  created.push(id)
  const minted = await adminCall('x:AppPassword/set', {
    accountId: id,
    create: {
      ap1: { allowedIps: {}, description: 'mcp respond-occurrences e2e', permissions: { '@type': 'Inherit' } },
    },
  })
  const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
  if (!secret) {
    throw new Error(`app password not created: ${JSON.stringify(minted)}`)
  }
  const addr = `${localPart}@${DOMAIN}`
  const basic = `Basic ${Buffer.from(`${addr}:${secret}`).toString('base64')}`
  const cfg: CalDavConfig = { authHeaders: () => ({ authorization: basic }), serverUrl: ADMIN_URL as string }
  const discovery = await discoverAccount(cfg, TOKEN)
  if (!discovery.defaultCalendarUrl) {
    throw new Error(`no default calendar: ${JSON.stringify(discovery)}`)
  }
  return { addr, cfg, defaultUrl: discovery.defaultCalendarUrl }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const unfold = (ical: string): string => ical.replace(/\r?\n[ \t]/gu, '')
const VEVENT_RE = /BEGIN:VEVENT\r?\n[\s\S]*?END:VEVENT/gu
const NEWLINE_RE = /\r?\n/u
const PARTSTAT_RE = /PARTSTAT=([A-Z-]+)/u
const RECURRENCE_ID_RE = /^RECURRENCE-ID[^:]*:(\S+)$/mu

// YYYYMMDD of a Tuesday `weeksOut` weeks after a base Tuesday comfortably in
// the future, so Stalwart treats every instance as schedulable.
// Read once, so a run that crosses midnight names the same Tuesdays throughout.
const NOW = Date.now()
const tuesday = (weeksOut: number): string => {
  const d = new Date(NOW)
  d.setUTCDate(d.getUTCDate() + 28 + ((9 - d.getUTCDay()) % 7 || 7) + weeksOut * 7)
  return d.toISOString().slice(0, 10).replaceAll('-', '')
}

// The instant of Tuesday `weeksOut` at 10:00 Berlin, as list_calendar_events
// prints a recurrenceId. Berlin is UTC+1 or +2; read the offset off the date.
const occurrenceId = (weeksOut: number): string => {
  const day = tuesday(weeksOut)
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`
  const offset = new Intl.DateTimeFormat('en', { timeZone: TZID, timeZoneName: 'shortOffset' })
    .formatToParts(new Date(`${iso}T12:00:00Z`))
    .find((p) => p.type === 'timeZoneName')?.value
  const hours = offset === 'GMT+2' ? 2 : 1
  return new Date(Date.parse(`${iso}T10:00:00Z`) - hours * 3_600_000).toISOString().replace('.000Z', 'Z')
}

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZID}`,
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
]

const series = (uid: string, org: Principal, attendee: Principal): string =>
  `${[
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//langmail//respond-occurrences-e2e//EN',
    ...VTIMEZONE,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261201T090000Z',
    `DTSTART;TZID=${TZID}:${tuesday(0)}T100000`,
    `DTEND;TZID=${TZID}:${tuesday(0)}T110000`,
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'SUMMARY:Team sync',
    'SEQUENCE:0',
    `ORGANIZER:mailto:${org.addr}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendee.addr}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')}\r\n`

const load = async (p: Principal, uid: string): Promise<string> => {
  for (let i = 0; i < 20; i += 1) {
    const found = await fetchEvent(p.cfg, { calendarUrl: p.defaultUrl, token: TOKEN, uid })
    if (found) {
      return unfold(found.data)
    }
    await sleep(1000)
  }
  throw new Error(`${p.addr} never received ${uid}`)
}

// The attendee's PARTSTAT per VEVENT of the organizer's copy: `master` or the
// override's RECURRENCE-ID value.
const partstats = (ical: string, addr: string): Record<string, string> =>
  Object.fromEntries(
    (ical.match(VEVENT_RE) ?? []).map((v) => {
      const line = v.split(NEWLINE_RE).find((l) => l.startsWith('ATTENDEE') && l.toLowerCase().endsWith(addr))
      return [RECURRENCE_ID_RE.exec(v)?.[1] ?? 'master', PARTSTAT_RE.exec(line ?? '')?.[1] ?? '?']
    })
  )

const organizerUntil = async (org: Principal, uid: string, done: (ical: string) => boolean): Promise<string> => {
  let last = ''
  for (let i = 0; i < 20; i += 1) {
    last = await load(org, uid)
    if (done(last)) {
      return last
    }
    await sleep(1000)
  }
  return last
}

live('respond_to_event for two occurrences of a repeating invitation', () => {
  const run = Date.now()
  const ids: string[] = []
  let org: Principal
  let att: Principal

  beforeAll(async () => {
    const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domainQuery.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
    }
    org = await provision(`mcp-respond-org-${run}`, domainId, ids)
    att = await provision(`mcp-respond-att-${run}`, domainId, ids)
  }, 60_000)

  afterAll(async () => {
    if (ids.length) {
      await adminCall('x:Account/set', { destroy: ids })
    }
  })

  test('declining two occurrences in one call replies for exactly those two', async () => {
    const uid = `respond-occurrences-${run}@mcp-e2e`
    await putEvent(org.cfg, { calendarUrl: org.defaultUrl, ical: series(uid, org, att), token: TOKEN })
    await load(att, uid)

    const deps = {
      discover: (token: string) => discoverAccount(att.cfg, token),
      fetchEvent: (params: Parameters<typeof fetchEvent>[1]) => fetchEvent(att.cfg, params),
      updateEvent: (params: Parameters<typeof updateEvent>[1]) => updateEvent(att.cfg, params),
    }
    const addr = att.addr.toLowerCase()

    // The attendee accepts the series first: the answer every other
    // occurrence must keep.
    const accepted = await respondToEvent(deps, { args: { response: 'accept', uid }, token: TOKEN })
    expect(accepted.isError).toBeUndefined()
    const afterAccept = await organizerUntil(org, uid, (ical) => partstats(ical, addr).master === 'ACCEPTED')
    expect(partstats(afterAccept, addr)).toEqual({ master: 'ACCEPTED' })

    const declined = [occurrenceId(1), occurrenceId(3)]
    const result = await respondToEvent(deps, {
      args: { recurrenceIds: declined, response: 'decline', uid },
      token: TOKEN,
    })
    console.log(result.content[0]?.text)
    expect(result.isError).toBeUndefined()

    const expected = {
      [`${tuesday(1)}T100000`]: 'DECLINED',
      [`${tuesday(3)}T100000`]: 'DECLINED',
      master: 'ACCEPTED',
    }
    const after = await organizerUntil(
      org,
      uid,
      (ical) => JSON.stringify(partstats(ical, addr)) === JSON.stringify(expected)
    )
    console.log(JSON.stringify(partstats(after, addr)))
    expect(partstats(after, addr)).toEqual(expected)
  }, 120_000)
})
