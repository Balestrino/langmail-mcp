// The repeat rule of a series whose occurrences move, from one of them on, by
// the same amount: update_task's `occurrences: "this-and-following"`
// (task-update.ts). "Every Thursday" moved to a Monday becomes "every Monday",
// "on the 1st" moved to the 3rd becomes "on the 3rd".
//
// The parts that pin a day or a time are rewritten for the new anchor (the
// moved occurrence, wall clock read as UTC): weekly days shift by as many
// weekdays as the anchor moved, so a series on several days keeps its spacing
// (every other week on several days is refused: there the shift would not);
// a day of the month, an nth weekday of the month or year, a month of a yearly
// rule and a time of day take the anchor's. A part that only filters a finer
// rule (the weekdays of a daily rule, the months of a monthly one) stays when
// it lets the new anchor through. BYSETPOS, BYYEARDAY and BYWEEKNO, and any
// rule whose rewrite does not start on the new anchor, are refused: they cannot
// be moved faithfully. COUNT and UNTIL are the caller's.
//
// Pure in/out.

import { seriesRule } from './rule-occurs.ts'

const DAY_MS = 86_400_000
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const
const BYDAY_RE = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/u
const UNMOVABLE = new Set(['BYSETPOS', 'BYYEARDAY', 'BYWEEKNO'])
const BOUND_RE = /^(?:UNTIL|COUNT)=/iu
const FINER_THAN_WEEKLY = new Set(['DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY'])

export type RuleRewrite = { rule: string } | { refused: true }

const REFUSED: RuleRewrite = { refused: true }

const mod = (a: number, n: number): number => ((a % n) + n) % n

const daysInMonth = (d: Date): number => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()

const dayOfYear = (d: Date): number => Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS) + 1

const daysInYear = (d: Date): number => dayOfYear(new Date(Date.UTC(d.getUTCFullYear(), 11, 31)))

// The anchor's place as an nth weekday of its month or year, counted from the
// start (`sign` 1) or the end (-1).
const ordinal = (d: Date, inYear: boolean, sign: number): number => {
  const day = inYear ? dayOfYear(d) : d.getUTCDate()
  const length = inYear ? daysInYear(d) : daysInMonth(d)
  return sign < 0 ? -(Math.floor((length - day) / 7) + 1) : Math.ceil(day / 7)
}

interface Moved {
  freq: string
  from: Date
  hasByMonth: boolean
  interval: number
  to: Date
}

const byDay = (value: string, m: Moved): string | undefined => {
  const entries = value.split(',').map((v) => BYDAY_RE.exec(v.trim().toUpperCase()))
  if (entries.some((e) => !e)) {
    return
  }
  const parsed = entries.map((e) => ({ n: e?.[1], day: WEEKDAYS.indexOf(e?.[2] as (typeof WEEKDAYS)[number]) }))
  const shift = mod(m.to.getUTCDay() - m.from.getUTCDay(), 7)
  const plain = parsed.every((p) => p.n === undefined)
  if (FINER_THAN_WEEKLY.has(m.freq)) {
    // A filter on a daily rule: it stays when it lets the new day through.
    return plain && parsed.some((p) => p.day === m.to.getUTCDay()) ? value : undefined
  }
  if (plain) {
    // Every other week on several days: shifting them across the week's start
    // changes the gaps between them.
    if (m.interval > 1 && parsed.length > 1 && shift !== 0) {
      return
    }
    return parsed.map((p) => WEEKDAYS[mod(p.day + shift, 7)]).join(',')
  }
  const [only] = parsed
  if (m.freq === 'WEEKLY' || parsed.length > 1 || !only) {
    return
  }
  const inYear = m.freq === 'YEARLY' && !m.hasByMonth
  const sign = Number(only.n) < 0 ? -1 : 1
  return `${ordinal(m.to, inYear, sign)}${WEEKDAYS[m.to.getUTCDay()]}`
}

const byMonthDay = (value: string, m: Moved): string | undefined => {
  const days = value.split(',').map(Number)
  if (days.some((d) => !Number.isInteger(d) || d === 0)) {
    return
  }
  const toDay = m.to.getUTCDate()
  const toLength = daysInMonth(m.to)
  const [only] = days
  if (days.length === 1 && only !== undefined) {
    // Counted from the end only while the new day is in the month's last week.
    return only > 0 || toDay <= toLength - 7 ? String(toDay) : String(toDay - toLength - 1)
  }
  const shift = toDay - m.from.getUTCDate()
  const shifted = days.map((d) => d + shift)
  const fits = shifted.every((d, i) => ((days[i] as number) > 0 ? d >= 1 && d <= 31 : d <= -1 && d >= -31))
  return fits ? shifted.join(',') : undefined
}

const byMonth = (value: string, m: Moved): string | undefined => {
  const months = value.split(',').map(Number)
  if (months.some((n) => !Number.isInteger(n) || n < 1 || n > 12)) {
    return
  }
  if (m.freq !== 'YEARLY') {
    return months.includes(m.to.getUTCMonth() + 1) ? value : undefined
  }
  const shift = m.to.getUTCMonth() - m.from.getUTCMonth()
  return months.map((n) => mod(n - 1 + shift, 12) + 1).join(',')
}

// BYHOUR, BYMINUTE or BYSECOND: shifted by as much as the anchor's time moved.
const byTime = (value: string, from: number, to: number, size: number): string | undefined => {
  const values = value.split(',').map(Number)
  if (values.some((n) => !Number.isInteger(n) || n < 0 || n >= size)) {
    return
  }
  return values.map((n) => mod(n + to - from, size)).join(',')
}

const rewritePart = (name: string, value: string, m: Moved): string | undefined => {
  switch (name) {
    case 'BYDAY':
      return byDay(value, m)
    case 'BYMONTHDAY':
      return byMonthDay(value, m)
    case 'BYMONTH':
      return byMonth(value, m)
    case 'BYHOUR':
      return byTime(value, m.from.getUTCHours(), m.to.getUTCHours(), 24)
    case 'BYMINUTE':
      return byTime(value, m.from.getUTCMinutes(), m.to.getUTCMinutes(), 60)
    case 'BYSECOND':
      return byTime(value, m.from.getUTCSeconds(), m.to.getUTCSeconds(), 60)
    default:
      return value
  }
}

const icalWall = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/gu, '')

// Whether the rule, expanded from `anchor`, has its first occurrence there.
// Its end is the caller's to check.
const startsOn = (rule: string, anchor: number): boolean => {
  const unbounded = rule
    .split(';')
    .filter((part) => !BOUND_RE.test(part.trim()))
    .join(';')
  try {
    const series = seriesRule(`DTSTART:${icalWall(anchor)}\nRRULE:${unbounded}`)
    return series.after(new Date(anchor), true)?.getTime() === anchor
  } catch {
    return false
  }
}

// `rrule` (the RRULE value) for the series whose occurrence at `fromWall`
// moves to `toWall`, both wall clock read as UTC in epoch ms.
export const rewriteRule = (rrule: string, fromWall: number, toWall: number): RuleRewrite => {
  const parts = rrule.split(';').map((part) => {
    const at = part.indexOf('=')
    return { name: part.slice(0, at).trim().toUpperCase(), value: part.slice(at + 1) }
  })
  if (parts.some((p) => UNMOVABLE.has(p.name))) {
    return REFUSED
  }
  const m: Moved = {
    freq:
      parts
        .find((p) => p.name === 'FREQ')
        ?.value.trim()
        .toUpperCase() ?? '',
    from: new Date(fromWall),
    hasByMonth: parts.some((p) => p.name === 'BYMONTH'),
    interval: Number(parts.find((p) => p.name === 'INTERVAL')?.value ?? 1),
    to: new Date(toWall),
  }
  const written: string[] = []
  for (const { name, value } of parts) {
    const next = rewritePart(name, value, m)
    if (next === undefined) {
      return REFUSED
    }
    written.push(`${name}=${next}`)
  }
  const rule = written.join(';')
  return startsOn(rule, toWall) ? { rule } : REFUSED
}
