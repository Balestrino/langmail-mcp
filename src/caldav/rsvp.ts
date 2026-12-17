// Pure iCalendar mutation for RSVP: set the authenticated user's own
// ATTENDEE PARTSTAT on a stored invitation, leaving every other byte untouched
// so the PUT back to CalDAV is a minimal diff that Stalwart's scheduler reads
// as a REPLY (RFC 6638), never as a change to the event.
//
// This is the meat behind respond_to_event. A stored invitation is one
// calendar object holding the series' master VEVENT and any per-occurrence
// overrides (RFC 5545 §3.8.4.4), so both answers here work per VEVENT:
// setSeriesPartstat answers the whole invitation, answerOccurrence one
// occurrence of a series. Keeping them pure (string in, string out) makes the
// edge cases (line folding, case-insensitive matching, insert-vs-replace,
// building an override) unit-testable without a live server.

import { ianaTimeZone, type ParsedEvent, parseEvents, parseWallClockInZone } from '../ical/index.ts'
import { toIcalUtc } from './recurrence.ts'
import { dateOnlyToInstant, instantToDateOnly, toWallClockIso } from './timezone.ts'

export type Partstat = 'ACCEPTED' | 'DECLINED' | 'TENTATIVE'

export type SetPartstatResult = { ok: true; ical: string } | { ok: false; reason: 'not-an-attendee' }

// Splits on a line break (CRLF, bare CR, or LF) while capturing the break,
// so we can rejoin every unedited line byte-for-byte.
const NL_SPLIT_RE = /(\r\n|\r|\n)/u
// RFC 5545 §3.1: a folded continuation line begins with a single space/tab.
const CONT_RE = /^[ \t]/u
const MAILTO_RE = /^mailto:/iu
// A PARTSTAT parameter on a content line's parameter list. The value runs to
// the next `;` (further param) or `:` (start of the property value).
const PARTSTAT_PARAM_RE = /;PARTSTAT=([^;:]*)/iu
const BEGIN_RE = /^BEGIN:/iu
const END_RE = /^END:/iu
const BEGIN_VEVENT_RE = /^BEGIN:VEVENT\s*$/iu
const TZID_PARAM_RE = /;TZID=/iu
const TZID_VALUE_RE = /;TZID=([^;:]+)/iu
const QUOTES_RE = /^"|"$/gu
const VALUE_DATE_PARAM_RE = /;VALUE=DATE(?:;|$)/iu
const ICAL_SEPARATORS_RE = /[-:]/gu
// The properties of a master that define its set of occurrences or its own
// slot: an override names one instance, so it carries none of the first and
// its own DTSTART / DTEND.
const SERIES_ONLY = new Set(['DTEND', 'DTSTART', 'EXDATE', 'EXRULE', 'RDATE', 'RRULE'])

// One physical line plus the exact line break that followed it (empty for the
// final line). Preserving the break verbatim keeps non-edited lines unchanged.
interface PhysicalLine {
  sep: string
  text: string
}

const toPhysicalLines = (ical: string): PhysicalLine[] => {
  // split() with a capturing group yields [text, sep, text, sep, ..., text].
  const tokens = ical.split(NL_SPLIT_RE)
  const lines: PhysicalLine[] = []
  for (let i = 0; i < tokens.length; i += 2) {
    lines.push({ sep: tokens[i + 1] ?? '', text: tokens[i] ?? '' })
  }
  return lines
}

// Inclusive index range of the physical lines making up one logical (unfolded)
// content line: a starter line plus any folded continuations.
interface LogicalLine {
  end: number
  start: number
}

const groupLogicalLines = (lines: PhysicalLine[]): LogicalLine[] => {
  const groups: LogicalLine[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const last = groups.at(-1)
    if (last && CONT_RE.test(lines[i]?.text ?? '')) {
      last.end = i
    } else {
      groups.push({ end: i, start: i })
    }
  }
  return groups
}

// Reconstructs the logical line, dropping the single leading whitespace each
// continuation contributed (the inverse of RFC 5545 folding).
const unfold = (lines: PhysicalLine[], group: LogicalLine): string => {
  let s = lines[group.start]?.text ?? ''
  for (let i = group.start + 1; i <= group.end; i += 1) {
    s += (lines[i]?.text ?? '').slice(1)
  }
  return s
}

// The property name of a logical line, uppercased: it ends at the first `;`
// (params) or `:` (value).
const NAME_END_RE = /[;:]/u
const propertyName = (logical: string): string => (logical.split(NAME_END_RE)[0] ?? '').trim().toUpperCase()

// True when `logical` is the ATTENDEE line for `email`, matching the `mailto:`
// scheme and the address case-insensitively (RFC 5545 calendar-user-addresses
// are case-insensitive; clients vary on casing).
const isAttendeeFor = (logical: string, email: string): boolean => {
  // First-colon split to separate NAME+params from the value. A param value
  // quoting a literal ':' (e.g. CN="Org:Unit") would misplace this boundary
  // and the line would silently miss — the same happy-path caveat ical-parse.ts
  // documents.
  const colon = logical.indexOf(':')
  if (colon === -1 || propertyName(logical) !== 'ATTENDEE') {
    return false
  }
  const value = logical.slice(colon + 1).trim()
  if (!MAILTO_RE.test(value)) {
    return false
  }
  return value.replace(MAILTO_RE, '').toLowerCase() === email.toLowerCase()
}

// The PARTSTAT on an ATTENDEE line, uppercased; NEEDS-ACTION when the line
// carries none (the RFC 5545 §3.2.12 default).
const partstatOf = (logical: string): string =>
  (PARTSTAT_PARAM_RE.exec(logical.slice(0, logical.indexOf(':')))?.[1] ?? 'NEEDS-ACTION').toUpperCase()

// Replaces an existing PARTSTAT param on the matched line, or inserts one at
// the end of the parameter list when absent. The property value (`:mailto:…`)
// is preserved exactly; only the parameter section changes.
const withPartstat = (logical: string, partstat: Partstat): string => {
  const colon = logical.indexOf(':')
  const head = logical.slice(0, colon)
  const value = logical.slice(colon)
  if (PARTSTAT_PARAM_RE.test(head)) {
    return head.replace(PARTSTAT_PARAM_RE, `;PARTSTAT=${partstat}`) + value
  }
  return `${head};PARTSTAT=${partstat}${value}`
}

// One top-level VEVENT of the object: its logical lines, BEGIN/END inclusive,
// with the depth of each (1 for the VEVENT's own properties, 2+ inside a
// VALARM), and the event as the parser reads it.
interface VeventBlock {
  event: ParsedEvent | undefined
  lines: { depth: number; group: LogicalLine; logical: string }[]
}

interface SplitObject {
  blocks: VeventBlock[]
  lines: PhysicalLine[]
}

const splitObject = (ical: string): SplitObject => {
  const lines = toPhysicalLines(ical)
  const blocks: VeventBlock[] = []
  let current: VeventBlock | null = null
  let depth = 0
  for (const group of groupLogicalLines(lines)) {
    const logical = unfold(lines, group)
    if (!current) {
      if (BEGIN_VEVENT_RE.test(logical)) {
        current = { event: undefined, lines: [{ depth: 0, group, logical }] }
        depth = 1
      }
      continue
    }
    // A sub-component's BEGIN and END sit at its own depth (2 for a VALARM);
    // the VEVENT's own properties, and its END, at 1.
    if (BEGIN_RE.test(logical)) {
      depth += 1
      current.lines.push({ depth, group, logical })
    } else {
      current.lines.push({ depth, group, logical })
      depth -= END_RE.test(logical) ? 1 : 0
    }
    if (depth === 0) {
      const text = current.lines.map((l) => l.logical).join('\r\n')
      current.event = parseEvents(`BEGIN:VCALENDAR\r\n${text}\r\nEND:VCALENDAR\r\n`)[0]
      blocks.push(current)
      current = null
    }
  }
  return { blocks, lines }
}

// The user's own ATTENDEE line of a VEVENT: one of the VEVENT's properties,
// never an EMAIL VALARM's recipient, which is an ATTENDEE too.
const ownAttendee = (block: VeventBlock, email: string): VeventBlock['lines'][number] | undefined =>
  block.lines.find((l) => l.depth === 1 && isAttendeeFor(l.logical, email))

// Re-emits the object with each edited logical line in place of its physical
// lines, and `inserted` lines after the physical line `insertAfter`. Edited
// lines are emitted unfolded: both Radicale and Stalwart accept over-length
// lines and there is no fold helper on the write path. Every other byte is
// kept.
const rewrite = (
  split: SplitObject,
  edits: Map<number, string>,
  insert?: { after: number; lines: string[] }
): string => {
  const { lines } = split
  const groups = new Map(split.blocks.flatMap((b) => b.lines.map((l) => [l.group.start, l.group] as const)))
  const sep = lines.find((l) => l.sep !== '')?.sep ?? '\r\n'
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const edited = edits.get(i)
    const group = groups.get(i)
    if (edited !== undefined && group) {
      out.push(edited, lines[group.end]?.sep ?? '')
      i = group.end
    } else {
      out.push(lines[i]?.text ?? '', lines[i]?.sep ?? '')
    }
    if (insert && i === insert.after) {
      // The line closing the last VEVENT always has a break after it, since
      // END:VCALENDAR follows.
      for (const line of insert.lines) {
        out.push(line, sep)
      }
    }
  }
  return out.join('')
}

const isOverride = (block: VeventBlock): boolean => block.event?.recurrenceId !== undefined

// Answers the whole invitation: the user's PARTSTAT on the master, and on
// every override that carries the series' answer (NEEDS-ACTION, no PARTSTAT,
// or the master's answer, which Stalwart copies into an override the
// organizer edits). An override the user answered differently on its own
// keeps that answer, so accepting a series after declining a few occurrences
// leaves those declined, and one the organizer cancelled gets no reply. An
// object without a master (an invitation to single occurrences only) is
// answered on every VEVENT that names the user.
export const setSeriesPartstat = (ical: string, attendeeEmail: string, partstat: Partstat): SetPartstatResult => {
  const split = splitObject(ical)
  const masterBlock = split.blocks.find((b) => !isOverride(b))
  const masterLine = masterBlock ? ownAttendee(masterBlock, attendeeEmail) : undefined
  const seriesAnswer = new Set(['NEEDS-ACTION', ...(masterLine ? [partstatOf(masterLine.logical)] : [])])
  const edits = new Map<number, string>()
  let named = false
  for (const block of split.blocks) {
    const line = ownAttendee(block, attendeeEmail)
    if (!line) {
      continue
    }
    named = true
    if (block.event?.status === 'CANCELLED') {
      continue
    }
    if (masterBlock && isOverride(block) && !seriesAnswer.has(partstatOf(line.logical))) {
      continue
    }
    edits.set(line.group.start, withPartstat(line.logical, partstat))
  }
  if (!named) {
    return { ok: false, reason: 'not-an-attendee' }
  }
  return { ical: rewrite(split, edits), ok: true }
}

// The outcome of answering one occurrence. `answered` carries the object to
// PUT; `unchanged` means the user already gave that answer for it.
export type OccurrenceAnswer =
  | { ical: string; outcome: 'answered' }
  | { outcome: 'cancelled' | 'not-invited' | 'no-series' | 'unchanged' }

// A date-time in the master DTSTART's own form (RFC 5545 §3.3.5): a DATE for
// an all-day series, wall clock in the series' zone for a TZID start, UTC for
// a `…Z` start, else floating (read as UTC, like the agenda reads it).
const formatLike = (dtstart: string, master: ParsedEvent, at: Date): string => {
  const params = dtstart.slice(0, dtstart.indexOf(':'))
  if (master.allDay || VALUE_DATE_PARAM_RE.test(params)) {
    return instantToDateOnly(at).replaceAll('-', '')
  }
  if (TZID_PARAM_RE.test(params) && master.startTzid) {
    return toWallClockIso(at, master.startTzid).replace(ICAL_SEPARATORS_RE, '')
  }
  const utc = toIcalUtc(at.toISOString())
  return dtstart.trimEnd().endsWith('Z') ? utc : utc.slice(0, -1)
}

// The master's length, from its DTSTART and DTEND as the parser read them:
// whole days for an all-day series, else the wall-clock difference when both
// are in the same form (so DST does not stretch an occurrence), else the
// elapsed time between the two instants, each read in its own zone.
const masterLengthMs = (master: ParsedEvent, sameForm: boolean, dtend: string): number => {
  if (master.allDay) {
    return dateOnlyToInstant(master.end).getTime() - dateOnlyToInstant(master.start).getTime()
  }
  const asUtc = (value: string): number => Date.parse(value.endsWith('Z') ? value : `${value}Z`)
  if (sameForm) {
    return asUtc(master.end) - asUtc(master.start)
  }
  const instant = (value: string, line: string | undefined): number => {
    const zone = TZID_VALUE_RE.exec(line?.slice(0, line.indexOf(':')) ?? '')?.[1]?.replace(QUOTES_RE, '')
    const iana = zone ? ianaTimeZone(zone) : undefined
    return iana && !value.endsWith('Z') ? parseWallClockInZone(value, iana).getTime() : asUtc(value)
  }
  const start =
    master.startTzid && !master.start.endsWith('Z')
      ? parseWallClockInZone(master.start, master.startTzid).getTime()
      : asUtc(master.start)
  return instant(master.end, dtend) - start
}

// `20261222T100000` (or with a trailing Z) → `2026-12-22T10:00:00`.
const formatAsIso = (value: string): string =>
  `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}`

// RECURRENCE-ID, DTSTART and, where the master has one, DTEND of the
// occurrence at `at`, in the master DTSTART's form; null when the master's
// slot cannot be read.
const occurrenceSlot = (block: VeventBlock, master: ParsedEvent, at: Date): string[] | null => {
  const dtstart = block.lines.find((l) => l.depth === 1 && propertyName(l.logical) === 'DTSTART')?.logical
  if (!dtstart) {
    return null
  }
  const params = dtstart.slice('DTSTART'.length, dtstart.indexOf(':'))
  const start = formatLike(dtstart, master, at)
  const slot = [`RECURRENCE-ID${params}:${start}`, `DTSTART${params}:${start}`]
  const dtend = block.lines.find((l) => l.depth === 1 && propertyName(l.logical) === 'DTEND')?.logical
  if (!dtend) {
    return slot
  }
  // The end is the start shifted by the master's length, in the start's
  // form: wall-clock arithmetic for a zoned series, on the wall clock read
  // as UTC so no zone offset enters. A DTEND in another zone or form than
  // DTSTART is shifted by the elapsed time from the occurrence's instant.
  const sameForm =
    dtend.slice('DTEND'.length, dtend.indexOf(':')) === params && dtend.endsWith('Z') === dtstart.endsWith('Z')
  let length: number
  try {
    length = masterLengthMs(master, sameForm, dtend)
  } catch {
    return null
  }
  if (Number.isNaN(length)) {
    return null
  }
  if (!(sameForm || master.allDay)) {
    return [...slot, `DTEND${params}:${formatLike(dtstart, master, new Date(at.getTime() + length))}`]
  }
  const wallStart = master.allDay ? at : new Date(`${formatAsIso(start)}Z`)
  const end = new Date(wallStart.getTime() + length)
  const endValue = master.allDay
    ? instantToDateOnly(end).replaceAll('-', '')
    : toIcalUtc(end.toISOString()).slice(0, start.endsWith('Z') ? undefined : -1)
  return [...slot, `DTEND${params}:${endValue}`]
}

// The override VEVENT for the occurrence at `at`, built from the master's
// lines: every property and VALARM kept (SEQUENCE and DTSTAMP included, so
// Stalwart reads a reply, not a change), the rule and the master's own slot
// replaced by the occurrence's, and the user's PARTSTAT set.
const overrideFromMaster = (block: VeventBlock, master: ParsedEvent, at: Date, email: string, partstat: Partstat) => {
  const slot = occurrenceSlot(block, master, at)
  if (!slot) {
    return null
  }
  const out: string[] = []
  for (const line of block.lines) {
    if (line.depth === 1 && SERIES_ONLY.has(propertyName(line.logical))) {
      continue
    }
    if (line.depth === 1 && isAttendeeFor(line.logical, email)) {
      out.push(withPartstat(line.logical, partstat))
      continue
    }
    out.push(line.logical)
    if (line.depth === 0 && BEGIN_VEVENT_RE.test(line.logical)) {
      out.push(...slot)
    }
  }
  return out
}

// Answers one occurrence of a series, named by its original start as an ISO
// instant (`recurrenceId`, already checked to be an occurrence of the rule or
// of an existing override). An existing override for it, such as one the
// organizer moved, gets the user's PARTSTAT in place; otherwise a new override
// built from the master is added after the last VEVENT. The master and every
// other VEVENT stay byte for byte as they were, and no METHOD is added: this
// is the attendee's own copy, which Stalwart turns into a REPLY scoped to the
// instance (RFC 5546 §3.2.3).
export const answerOccurrence = (
  ical: string,
  attendeeEmail: string,
  partstat: Partstat,
  recurrenceId: string
): OccurrenceAnswer => {
  const split = splitObject(ical)
  const targetMs = Date.parse(recurrenceId)
  const override = split.blocks.find((b) => b.event?.recurrenceId && Date.parse(b.event.recurrenceId) === targetMs)
  if (override) {
    if (override.event?.status === 'CANCELLED') {
      return { outcome: 'cancelled' }
    }
    const line = ownAttendee(override, attendeeEmail)
    if (!line) {
      return { outcome: 'not-invited' }
    }
    if (partstatOf(line.logical) === partstat) {
      return { outcome: 'unchanged' }
    }
    return {
      ical: rewrite(split, new Map([[line.group.start, withPartstat(line.logical, partstat)]])),
      outcome: 'answered',
    }
  }

  const masterBlock = split.blocks.find((b) => !isOverride(b) && b.event?.recurrence !== undefined)
  const master = masterBlock?.event
  if (!(masterBlock && master)) {
    return { outcome: 'no-series' }
  }
  if ((master.excludedDates ?? []).some((excluded) => Date.parse(excluded) === targetMs)) {
    return { outcome: 'cancelled' }
  }
  const line = ownAttendee(masterBlock, attendeeEmail)
  if (!line) {
    return { outcome: 'not-invited' }
  }
  if (partstatOf(line.logical) === partstat) {
    return { outcome: 'unchanged' }
  }
  const built = overrideFromMaster(masterBlock, master, new Date(targetMs), attendeeEmail, partstat)
  if (!built) {
    return { outcome: 'no-series' }
  }
  const lastEnd = split.blocks.at(-1)?.lines.at(-1)?.group.end ?? split.lines.length - 1
  return { ical: rewrite(split, new Map(), { after: lastEnd, lines: built }), outcome: 'answered' }
}
