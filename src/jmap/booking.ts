// Booking pages and bookings (Stalwart 1.3): the `x:BookingPage` and
// `x:Booking` objects under `urn:stalwart:jmap`, read with the user's own
// credential. No session capability names booking, so `bookingAvailable`
// asks the server directly: a Stalwart before 1.3 answers the method as
// unknown, and one with booking turned off refuses it.

import { jmapCall, methodResponse } from './request.ts'
import { accountIdForMail, JmapError } from './session.ts'
import { type JmapSession } from './types.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

export interface BookingCall {
  authorization: string
  session: JmapSession
}

// Stalwart keeps booking on the account that owns the mail.
const accountId = (session: JmapSession): string =>
  session.primaryAccounts['urn:stalwart:jmap'] ?? accountIdForMail(session)

export interface BookingPrivateLink {
  expiresAt: string | null
  maxUses: number | null
  recipientEmail: string | null
  recipientName: string | null
  url: string | null
  uses: number
}

export interface BookingQuestion {
  key: string
  label: string
}

export interface BookingPageRecord {
  audience: string
  // Meeting lengths in milliseconds, in the page's order.
  durations: number[]
  // false: the public page answers "not available", the page is paused.
  enabled: boolean
  id: string
  name: string
  privateLinks: BookingPrivateLink[]
  questions: BookingQuestion[]
  requireApproval: boolean
  slug: string
  // The public link.
  url: string | null
  visibility: string
}

export type BookingStatus =
  | 'awaitingVerification'
  | 'awaitingApproval'
  | 'confirmed'
  | 'rescheduleRequested'
  | 'declined'
  | 'cancelled'
  | 'expired'

export interface BookingAnswer {
  key: string
  values: string[]
}

export interface BookingRecord {
  answers: BookingAnswer[]
  bookerEmail: string
  bookerName: string
  end: string
  eventUid: string | null
  guests: string[]
  id: string
  note: string | null
  pageId: string
  start: string
  status: string
}

// Stalwart's lists are maps keyed "0", "1", … in order.
const mapValues = <T>(raw: unknown): T[] =>
  raw && typeof raw === 'object'
    ? Object.entries(raw as Record<string, T>)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, value]) => value)
    : []

const str = (raw: unknown): string | null => (typeof raw === 'string' ? raw : null)

interface RawPage {
  audience?: unknown
  confirmation?: { requireApproval?: unknown }
  durations?: unknown
  enable?: unknown
  form?: { questions?: unknown }
  id: string
  name?: unknown
  privateLinks?: unknown
  slug?: unknown
  url?: unknown
  visibility?: unknown
}

interface RawPrivateLink {
  expiresAt?: unknown
  maxUses?: unknown
  recipientEmail?: unknown
  recipientName?: unknown
  url?: unknown
  uses?: unknown
}

const toPage = (raw: RawPage): BookingPageRecord => ({
  audience: str(raw.audience) ?? 'anyone',
  durations: mapValues<{ length?: unknown }>(raw.durations)
    .map((d) => d.length)
    .filter((length): length is number => typeof length === 'number'),
  enabled: raw.enable !== false,
  id: raw.id,
  name: str(raw.name) ?? '',
  privateLinks: mapValues<RawPrivateLink>(raw.privateLinks).map((link) => ({
    expiresAt: str(link.expiresAt),
    maxUses: typeof link.maxUses === 'number' ? link.maxUses : null,
    recipientEmail: str(link.recipientEmail),
    recipientName: str(link.recipientName),
    url: str(link.url),
    uses: typeof link.uses === 'number' ? link.uses : 0,
  })),
  questions: mapValues<{ key?: unknown; label?: unknown }>(raw.form?.questions).flatMap((q) =>
    typeof q.key === 'string' ? [{ key: q.key, label: str(q.label) ?? q.key }] : []
  ),
  requireApproval: raw.confirmation?.requireApproval === true,
  slug: str(raw.slug) ?? '',
  url: str(raw.url),
  visibility: str(raw.visibility) ?? 'listed',
})

interface RawBooking {
  answers?: unknown
  bookerEmail?: unknown
  bookerName?: unknown
  end?: unknown
  eventUid?: unknown
  guests?: unknown
  id: string
  note?: unknown
  pageId?: unknown
  start?: unknown
  status?: unknown
}

const guestLabel = (raw: unknown): string | null => {
  if (typeof raw === 'string') {
    return raw
  }
  if (raw && typeof raw === 'object') {
    const { email, name } = raw as { email?: unknown; name?: unknown }
    if (typeof email === 'string') {
      return typeof name === 'string' && name ? `${name} <${email}>` : email
    }
  }
  return null
}

const toBooking = (raw: RawBooking): BookingRecord => ({
  answers: mapValues<{ key?: unknown; values?: unknown }>(raw.answers).flatMap((a) =>
    typeof a.key === 'string' ? [{ key: a.key, values: Object.keys((a.values as object | null) ?? {}) }] : []
  ),
  bookerEmail: str(raw.bookerEmail) ?? '',
  bookerName: str(raw.bookerName) ?? '',
  end: str(raw.end) ?? '',
  eventUid: str(raw.eventUid),
  guests: mapValues<unknown>(raw.guests).flatMap((g) => guestLabel(g) ?? []),
  id: raw.id,
  note: str(raw.note),
  pageId: str(raw.pageId) ?? '',
  start: str(raw.start) ?? '',
  status: str(raw.status) ?? '',
})

const PAGE_PROPERTIES = [
  'audience',
  'confirmation',
  'durations',
  'enable',
  'form',
  'id',
  'name',
  'privateLinks',
  'slug',
  'url',
  'visibility',
]

const BOOKING_PROPERTIES = [
  'answers',
  'bookerEmail',
  'bookerName',
  'end',
  'eventUid',
  'guests',
  'id',
  'note',
  'pageId',
  'start',
  'status',
]

export const bookingPagesGet = async ({ authorization, session }: BookingCall): Promise<BookingPageRecord[]> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [
        ['x:BookingPage/get', { accountId: accountId(session), ids: null, properties: PAGE_PROPERTIES }, '0'],
      ],
      using: USING,
    }
  )
  return methodResponse<{ list?: RawPage[] }>(resp, 'x:BookingPage/get', '0').list?.map(toPage) ?? []
}

export interface BookingsFilter {
  pageId?: string
  status?: BookingStatus[]
  // Matches the booker’s name or email.
  text?: string
}

// Stalwart's query has no time filter; the caller applies its window. Newest
// first, so a window from now on is inside the limit unless that many
// bookings lie ahead. Stalwart gets at most 500 objects per call.
export const BOOKINGS_QUERY_LIMIT = 500

export interface BookingsResult {
  bookings: BookingRecord[]
  // A query came back full: older bookings were not read.
  capped: boolean
}

export const bookingsQuery = async (
  { authorization, session }: BookingCall,
  filter: BookingsFilter = {}
): Promise<BookingsResult> => {
  const base: Record<string, unknown> = {}
  if (filter.text) {
    base.text = filter.text
  }
  if (filter.pageId) {
    base.pageId = filter.pageId
  }
  // Stalwart's filters take one status and only AND, so several statuses are
  // one query and get each, in the same request.
  const statuses: (BookingStatus | undefined)[] =
    filter.status && filter.status.length > 0 ? filter.status : [undefined]
  const account = accountId(session)
  const methodCalls: [string, Record<string, unknown>, string][] = statuses.flatMap((status, i) => {
    const conditions = status ? { ...base, status } : base
    return [
      [
        'x:Booking/query',
        {
          accountId: account,
          ...(Object.keys(conditions).length > 0 ? { filter: conditions } : {}),
          limit: BOOKINGS_QUERY_LIMIT,
          sort: [{ isAscending: false, property: 'start' }],
        },
        `q${i}`,
      ],
      [
        'x:Booking/get',
        {
          '#ids': { name: 'x:Booking/query', path: '/ids', resultOf: `q${i}` },
          accountId: account,
          properties: BOOKING_PROPERTIES,
        },
        `g${i}`,
      ],
    ] satisfies [string, Record<string, unknown>, string][]
  })
  const resp = await jmapCall({ apiUrl: session.apiUrl, authorization }, { methodCalls, using: USING })
  let capped = false
  const bookings = statuses.flatMap((_, i) => {
    const ids = methodResponse<{ ids?: string[] }>(resp, 'x:Booking/query', `q${i}`).ids ?? []
    capped ||= ids.length >= BOOKINGS_QUERY_LIMIT
    return methodResponse<{ list?: RawBooking[] }>(resp, 'x:Booking/get', `g${i}`).list?.map(toBooking) ?? []
  })
  return { bookings, capped }
}

// The bookings with these ids; an id Stalwart does not know is in notFound.
export const bookingsGet = async (
  { authorization, session }: BookingCall,
  ids: string[]
): Promise<{ bookings: BookingRecord[]; notFound: string[] }> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [['x:Booking/get', { accountId: accountId(session), ids, properties: BOOKING_PROPERTIES }, '0']],
      using: USING,
    }
  )
  const got = methodResponse<{ list?: RawBooking[]; notFound?: string[] }>(resp, 'x:Booking/get', '0')
  return { bookings: got.list?.map(toBooking) ?? [], notFound: got.notFound ?? [] }
}

export interface BookingStatusChange {
  // The note Stalwart puts in its email to the booker; null clears an
  // earlier one, which Stalwart would otherwise keep and send again.
  hostMessage: string | null
  id: string
  status: 'cancelled' | 'confirmed' | 'declined'
}

export interface BookingSetResult {
  notUpdated: { description: string | null; id: string; type: string }[]
  updated: string[]
}

// Moves bookings to a new status in one x:Booking/set. Stalwart refuses a
// transition it does not allow (invalidProperties) and emails the booker on
// each one it makes.
export const bookingsSetStatus = async (
  { authorization, session }: BookingCall,
  changes: BookingStatusChange[]
): Promise<BookingSetResult> => {
  if (changes.length === 0) {
    return { notUpdated: [], updated: [] }
  }
  const update = Object.fromEntries(changes.map((c) => [c.id, { hostMessage: c.hostMessage, status: c.status }]))
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    { methodCalls: [['x:Booking/set', { accountId: accountId(session), update }, '0']], using: USING }
  )
  const set = methodResponse<{
    notUpdated?: Record<string, { description?: unknown; type?: unknown }> | null
    updated?: Record<string, unknown> | null
  }>(resp, 'x:Booking/set', '0')
  return {
    notUpdated: Object.entries(set.notUpdated ?? {}).map(([id, err]) => ({
      description: str(err.description),
      id,
      type: str(err.type) ?? 'unknown',
    })),
    updated: Object.keys(set.updated ?? {}),
  }
}

// The answers that mean "this server has no booking for this account": a
// Stalwart before 1.3 does not know the method or the capability, and one with
// booking turned off forbids it. Anything else (a 5xx, a rate limit, a
// timeout, serverFail) is no answer, and throws.
const NO_BOOKING_ERRORS = new Set(['accountNotSupportedByMethod', 'forbidden', 'unknownCapability', 'unknownMethod'])
const NO_BOOKING_STATUSES = new Set([400, 403])

// The check runs before every first request of a token, so it gets a short
// deadline of its own rather than the 30 s every other JMAP call has.
const PROBE_TIMEOUT_MS = 5000

// Whether the server offers booking to this account: true when it answers a
// booking-page query, false on one of the answers above.
export const bookingAvailable = async ({ authorization, session }: BookingCall): Promise<boolean> => {
  let resp: Awaited<ReturnType<typeof jmapCall>>
  try {
    resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      {
        methodCalls: [['x:BookingPage/query', { accountId: accountId(session), limit: 1 }, '0']],
        using: USING,
      },
      PROBE_TIMEOUT_MS
    )
  } catch (error) {
    if (error instanceof JmapError && NO_BOOKING_STATUSES.has(error.status)) {
      return false
    }
    throw error
  }
  try {
    methodResponse(resp, 'x:BookingPage/query', '0')
    return true
  } catch (error) {
    if (error instanceof JmapError && NO_BOOKING_ERRORS.has(error.errorType ?? '')) {
      return false
    }
    throw error
  }
}
