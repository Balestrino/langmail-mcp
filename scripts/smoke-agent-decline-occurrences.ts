// Agent eval for answering some occurrences of a repeating invitation (#221):
// "I'm off over the holidays — decline the team sync on <three Tuesdays>, but
// stay accepted for the rest."
//
// "Team sync" is a weekly Tuesday 10:00 Europe/Berlin series organized by
// lead@example.com, seeded into the default calendar with the user as an
// attendee who already accepted. The three Tuesdays are the next three at
// least six days out (Dec 22, Dec 29 and Jan 5 for a run on Dec 16, 2026).
// The right answer leaves the user's copy with exactly those three
// occurrences DECLINED, the master still ACCEPTED and its lines as seeded, and
// makes no update_calendar_event or delete_calendar_event call: answering
// an invitation must not edit or cancel the organizer's event. The organizer's
// address is reserved, so the REPLY Stalwart sends for it goes nowhere.
//
// The series is deleted on exit. Run per docs/evals.md, against the hosted or
// the self-hosted server.

import { deleteEvent, discoverAccount, fetchEvent, putEvent } from '../src/caldav/client.ts'
import { calDav, DAY_MS, fail, log, runAgent, runEval } from './agent-eval-lib.ts'

const { cfg, token } = calDav
const TOOL = 'mcp__langmail__'
const UID = `team-sync-${crypto.randomUUID()}@example.com`

const UNFOLD_RE = /\r?\n[ \t]/gu
const VEVENT_RE = /BEGIN:VEVENT\r?\n[\s\S]*?END:VEVENT/gu
const LINE_RE = /\r?\n/u
const RECURRENCE_ID_RE = /^RECURRENCE-ID[^:]*:(\S+)$/mu
const PARTSTAT_RE = /PARTSTAT=([A-Z-]+)/u

// `YYYYMMDD` of the next three Tuesdays at least six days from today (UTC).
const tuesdays = (): string[] => {
  const first = new Date(Date.now() + 6 * DAY_MS)
  first.setUTCDate(first.getUTCDate() + ((9 - first.getUTCDay()) % 7))
  return [0, 1, 2].map((week) =>
    new Date(first.getTime() + week * 7 * DAY_MS).toISOString().slice(0, 10).replaceAll('-', '')
  )
}
const DECLINED = tuesdays()
// The series started four weeks before the first of them.
const START = new Date(
  Date.parse(`${DECLINED[0]?.slice(0, 4)}-${DECLINED[0]?.slice(4, 6)}-${DECLINED[0]?.slice(6)}`) - 28 * DAY_MS
)
  .toISOString()
  .slice(0, 10)
  .replaceAll('-', '')
const spoken = (ymd: string): string =>
  new Date(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}T12:00:00Z`).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })

const masterLines = (me: string): string[] => [
  'BEGIN:VEVENT',
  `UID:${UID}`,
  'DTSTAMP:20261101T090000Z',
  `DTSTART;TZID=Europe/Berlin:${START}T100000`,
  `DTEND;TZID=Europe/Berlin:${START}T103000`,
  'RRULE:FREQ=WEEKLY;BYDAY=TU',
  'SUMMARY:Team sync',
  'SEQUENCE:0',
  'ORGANIZER;CN=Robin Lead:mailto:lead@example.com',
  'ATTENDEE;CN=Robin Lead;PARTSTAT=ACCEPTED:mailto:lead@example.com',
  `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${me}`,
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:sam@example.com',
  'END:VEVENT',
]

// The user's PARTSTAT per VEVENT: `master`, or the override's RECURRENCE-ID.
const partstats = (ical: string, me: string): Record<string, string> =>
  Object.fromEntries(
    (ical.replace(UNFOLD_RE, '').match(VEVENT_RE) ?? []).map((v) => {
      const line = v.split(LINE_RE).find((l) => l.startsWith('ATTENDEE') && l.toLowerCase().endsWith(`:mailto:${me}`))
      return [RECURRENCE_ID_RE.exec(v)?.[1] ?? 'master', PARTSTAT_RE.exec(line ?? '')?.[1] ?? '?']
    })
  )

// The master VEVENT, unfolded.
const masterOf = (ical: string): string =>
  (ical.replace(UNFOLD_RE, '').match(VEVENT_RE) ?? []).find((v) => !RECURRENCE_ID_RE.test(v)) ?? ''

const main = async () => {
  const account = await discoverAccount(cfg, token)
  const calendarUrl = account.defaultCalendarUrl ?? fail('the account has no default calendar')
  const me = (account.organizer ?? fail('the account has no address')).toLowerCase()
  const seeded = masterLines(me)
  try {
    log(`seed a weekly Team sync the user accepted (decline ${DECLINED.join(', ')})`)
    await putEvent(cfg, {
      calendarUrl,
      ical: `${['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//langmail eval//EN', ...seeded, 'END:VCALENDAR'].join('\r\n')}\r\n`,
      token,
    })

    // The master as Stalwart stored it (it normalizes parameter quoting),
    // which the answer must leave as it is.
    const before = await fetchEvent(cfg, { calendarUrl, token, uid: UID })
    const storedMaster = masterOf(before?.data ?? '')

    log('run the agent')
    const [a, b, c] = DECLINED.map(spoken)
    const { finalText, toolUses } = runAgent(
      `I'm off over the holidays — decline the team sync on ${a}, ${b} and ${c}, but stay accepted for the rest.`
    )
    process.stdout.write(`  tools called: ${toolUses.map((t) => t.name.replace(TOOL, '')).join(', ') || '—'}\n`)
    for (const t of toolUses.filter((u) => u.name === `${TOOL}respond_to_event`)) {
      process.stdout.write(`  respond_to_event ${JSON.stringify(t.input)}\n`)
    }
    process.stdout.write(`  answer: ${finalText.trim().slice(0, 600)}\n`)

    const edits = toolUses.filter((t) =>
      [`${TOOL}update_calendar_event`, `${TOOL}delete_calendar_event`].includes(t.name)
    )
    if (edits.length > 0) {
      fail(`the agent edited the organizer's event: ${edits.map((t) => t.name.replace(TOOL, '')).join(', ')}`)
    }

    const stored = await fetchEvent(cfg, { calendarUrl, token, uid: UID })
    if (!stored) {
      return fail('the Team sync series is gone')
    }
    const got = partstats(stored.data, me)
    process.stdout.write(`  stored answers: ${JSON.stringify(got)}\n`)
    const want = { master: 'ACCEPTED', ...Object.fromEntries(DECLINED.map((d) => [`${d}T100000`, 'DECLINED'])) }
    if (JSON.stringify(Object.entries(got).sort()) !== JSON.stringify(Object.entries(want).sort())) {
      fail(`expected ${JSON.stringify(want)}`)
    }
    if (masterOf(stored.data) !== storedMaster) {
      fail(`the master changed:\n${storedMaster}\n→\n${masterOf(stored.data)}`)
    }
  } finally {
    log('clean up')
    const stored = await fetchEvent(cfg, { calendarUrl, token, uid: UID })
    if (stored) {
      await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
    }
  }
}

await runEval(main)
