// Seeds booking pages and bookings into a Stalwart 1.3 account, for the
// booking Stalwart test and the booking agent eval. A page is made with the
// owner's credential over JMAP; a booking goes through the public booking API
// the way a visitor's browser does (hold a slot, then book it), so Stalwart
// puts it on the calendar like a real one.

import { createHash } from 'node:crypto'

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

export interface BookingSeedAccount {
  accountId: string
  apiUrl: string
  // `Basic …` for the owner.
  authorization: string
  // Stalwart's base URL, where /api/booking/* answers.
  baseUrl: string
}

const jmap = async (
  account: BookingSeedAccount,
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const res = await fetch(account.apiUrl, {
    body: JSON.stringify({ methodCalls: [[method, { accountId: account.accountId, ...args }, '0']], using: USING }),
    headers: { authorization: account.authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses[0] ?? []
  if (name !== method || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

export interface SeedPage {
  durationsMinutes: number[]
  enabled?: boolean
  name: string
  privateLink?: boolean
  question?: { key: string; label: string }
  requireApproval?: boolean
  slug: string
  visibility?: 'listed' | 'unlisted'
}

const indexed = <T>(items: T[]): Record<string, T> => Object.fromEntries(items.map((item, i) => [String(i), item]))

// Creates the page and returns its id and public path (`/book/…`).
export const createBookingPage = async (
  account: BookingSeedAccount,
  page: SeedPage
): Promise<{ id: string; path: string }> => {
  const set = await jmap(account, 'x:BookingPage/set', {
    create: {
      p: {
        // Booked as open: the approval and pause flags are set after the bookings.
        confirmation: { requireApproval: page.requireApproval === true },
        durations: indexed(page.durationsMinutes.map((m) => ({ length: m * 60_000 }))),
        form: page.question ? { questions: indexed([page.question]) } : {},
        name: page.name,
        slug: page.slug,
        visibility: page.visibility ?? 'listed',
        ...(page.privateLink ? { privateLinks: indexed([{}]) } : {}),
      },
    },
  })
  const id = (set.created as Record<string, { id: string }> | undefined)?.p?.id
  if (!id) {
    throw new Error(`x:BookingPage/set did not create ${page.slug}: ${JSON.stringify(set)}`)
  }
  const got = await jmap(account, 'x:BookingPage/get', { ids: [id], properties: ['url'] })
  const url = (got.list as { url: string }[])[0]?.url ?? ''
  return { id, path: new URL(url).pathname }
}

export const updateBookingPage = (
  account: BookingSeedAccount,
  id: string,
  patch: Record<string, unknown>
): Promise<Record<string, unknown>> => jmap(account, 'x:BookingPage/set', { update: { [id]: patch } })

// Stalwart asks a visitor that books often for a proof of work: the nonce
// whose SHA-256 of `challenge:nonce` starts with `difficulty` zero bits.
const solvePow = (challenge: string, difficulty: number): number => {
  for (let nonce = 0; ; nonce += 1) {
    const digest = createHash('sha256').update(`${challenge}:${nonce}`).digest()
    if (digest.readUInt32BE(0) < 2 ** (32 - difficulty)) {
      return nonce
    }
  }
}

const bookingApi = async (
  account: BookingSeedAccount,
  call: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const post = async (payload: Record<string, unknown>) => {
    const res = await fetch(`${account.baseUrl}/api/booking/${call}`, {
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    return { answer: (await res.json()) as Record<string, unknown>, ok: res.ok }
  }
  // A visitor that books often is told to wait, or to solve a proof of work
  // first; the tests and the eval do either.
  let { answer, ok } = await post(body)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const challenge = answer.challenge as { challenge?: string; difficulty?: number } | undefined
    if (answer.error === 'captchaRequired' && challenge?.challenge) {
      const nonce = solvePow(challenge.challenge, Math.min(challenge.difficulty ?? 0, 32))
      ;({ answer, ok } = await post({ ...body, pow: { challenge: challenge.challenge, nonce } }))
    } else if (answer.error === 'rateLimited') {
      const seconds = Math.min(Number(answer.retryAfter ?? 30), 120)
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
      ;({ answer, ok } = await post(body))
    } else {
      break
    }
  }
  if (!ok || answer.error) {
    throw new Error(`booking ${call} failed: ${JSON.stringify(answer)}`)
  }
  return answer
}

export interface SeedBooking {
  answers?: Record<string, string>
  email: string
  minutes: number
  name: string
  note?: string
  start: Date
  // The booker's zone, which the booked meeting is stored in; Europe/Berlin
  // when left out.
  timeZone?: string
}

// Books a slot as a visitor; returns the status Stalwart gave it.
export const bookAsVisitor = async (
  account: BookingSeedAccount,
  path: string,
  booking: SeedBooking
): Promise<string> => {
  const startSec = Math.floor(booking.start.getTime() / 1000)
  const held = await bookingApi(account, 'hold', {
    duration: booking.minutes * 60,
    link: null,
    manage: null,
    path,
    previous: null,
    replaces: null,
    resource: null,
    start: startSec,
  })
  const booked = await bookingApi(account, 'book', {
    answers: Object.entries(booking.answers ?? {}).map(([key, value]) => ({ key, values: [value] })),
    consent: true,
    email: booking.email,
    emailReminders: false,
    guests: [],
    hold: held.hold,
    locale: 'en',
    location: null,
    name: booking.name,
    note: booking.note ?? null,
    replaces: null,
    timeZone: booking.timeZone ?? 'Europe/Berlin',
  })
  return String(booked.status)
}

// A slot start the page offers: `daysAhead` days from now at `hourUtc`:00 UTC.
export const slotAt = (daysAhead: number, hourUtc: number): Date => {
  const day = new Date()
  day.setUTCDate(day.getUTCDate() + daysAhead)
  day.setUTCHours(hourUtc, 0, 0, 0)
  return day
}
