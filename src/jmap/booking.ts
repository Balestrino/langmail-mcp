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

// Stalwart's question kinds: shortText, longText, singleChoice,
// multipleChoice, dropdown, checkbox (one yes/no box), number, date, phone,
// email, url, address.
export interface BookingQuestion {
  // Stable: a booking's answers name the question by it.
  key: string
  kind: string
  label: string
  // The choices of singleChoice, multipleChoice and dropdown.
  options: string[]
  // The question as Stalwart has it, so a write keeps the fields the tools
  // do not take (placeholder, help, hostsOnly).
  raw: Record<string, unknown>
  required: boolean
}

export type BookingLocationKind =
  | 'InPerson'
  | 'AttendeeAddress'
  | 'PhoneHostCalls'
  | 'PhoneBookerCalls'
  | 'Video'
  | 'Custom'

export type BookingConference =
  | { kind: 'default' }
  | { kind: 'provider'; providerId: string }
  | { kind: 'link'; url: string }

export interface BookingLocation {
  key: string
  kind: BookingLocationKind
  label: string | null
  // The location as Stalwart has it, so a write keeps the fields the tools
  // do not take (showBeforeBooking).
  raw: Record<string, unknown>
  // InPerson's address, AttendeeAddress's area, PhoneBookerCalls' number,
  // Custom's text.
  value: string | null
  // Video's meeting: the account's default provider, a named one, or a
  // fixed link.
  video: BookingConference | null
}

// A video provider the account may use for a Video location.
export interface VideoProviderRecord {
  description: string
  enabled: boolean
  id: string
  // Jitsi, Galene, Zoom, BigBlueButton, OpenVidu, MiroTalk, UrlTemplate.
  type: string
}

export interface BookingPageRecord {
  audience: string
  // How far ahead a booker may book, in milliseconds.
  bookAheadMs: number | null
  bufferAfterMs: number | null
  bufferBeforeMs: number | null
  description: string | null
  // Meeting lengths in milliseconds, in the page's order.
  durations: number[]
  // false: the public page answers "not available", the page is paused.
  enabled: boolean
  id: string
  locations: BookingLocation[]
  maxPerDay: number | null
  maxPerMonth: number | null
  maxPerWeek: number | null
  name: string
  // The least notice a booking needs, in milliseconds.
  noticeMs: number | null
  privateLinks: BookingPrivateLink[]
  questions: BookingQuestion[]
  requireApproval: boolean
  // The name of the profile's schedule the page takes its hours from; null:
  // the profile's default schedule.
  schedule: string | null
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
const num = (raw: unknown): number | null => (typeof raw === 'number' ? raw : null)

interface RawPage {
  audience?: unknown
  availability?: {
    bufferAfter?: unknown
    bufferBefore?: unknown
    horizon?: unknown
    maxPerDay?: unknown
    maxPerMonth?: unknown
    maxPerWeek?: unknown
    minimumNotice?: unknown
    schedule?: unknown
  }
  confirmation?: { requireApproval?: unknown }
  description?: unknown
  durations?: unknown
  enable?: unknown
  form?: { questions?: unknown }
  id: string
  locations?: unknown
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

const LOCATION_KINDS = new Set<string>([
  'InPerson',
  'AttendeeAddress',
  'PhoneHostCalls',
  'PhoneBookerCalls',
  'Video',
  'Custom',
])

// Where each kind keeps its one free-text field.
const LOCATION_VALUE_FIELD: Partial<Record<BookingLocationKind, string>> = {
  AttendeeAddress: 'area',
  Custom: 'text',
  InPerson: 'address',
  PhoneBookerCalls: 'phone',
}

const toConference = (raw: unknown): BookingConference => {
  const c = (raw ?? {}) as { '@type'?: unknown; providerId?: unknown; url?: unknown }
  if (c['@type'] === 'Provider' && typeof c.providerId === 'string') {
    return { kind: 'provider', providerId: c.providerId }
  }
  if (c['@type'] === 'Link' && typeof c.url === 'string') {
    return { kind: 'link', url: c.url }
  }
  return { kind: 'default' }
}

const toLocation = (raw: Record<string, unknown>): BookingLocation[] => {
  const kind = raw['@type']
  if (typeof kind !== 'string' || !LOCATION_KINDS.has(kind) || typeof raw.key !== 'string') {
    return []
  }
  const field = LOCATION_VALUE_FIELD[kind as BookingLocationKind]
  return [
    {
      key: raw.key,
      kind: kind as BookingLocationKind,
      label: str(raw.label),
      raw,
      value: field ? str(raw[field]) : null,
      video: kind === 'Video' ? toConference(raw.conference) : null,
    },
  ]
}

const toQuestion = (raw: Record<string, unknown>): BookingQuestion[] =>
  typeof raw.key === 'string'
    ? [
        {
          key: raw.key,
          kind: str(raw.kind) ?? 'shortText',
          label: str(raw.label) ?? raw.key,
          options: Object.entries((raw.options as Record<string, unknown> | null) ?? {})
            .filter(([, on]) => on === true)
            .map(([option]) => option),
          raw,
          required: raw.required === true,
        },
      ]
    : []

const toPage = (raw: RawPage): BookingPageRecord => ({
  audience: str(raw.audience) ?? 'anyone',
  bookAheadMs: num(raw.availability?.horizon),
  bufferAfterMs: num(raw.availability?.bufferAfter),
  bufferBeforeMs: num(raw.availability?.bufferBefore),
  description: str(raw.description),
  durations: mapValues<{ length?: unknown }>(raw.durations)
    .map((d) => d.length)
    .filter((length): length is number => typeof length === 'number'),
  enabled: raw.enable !== false,
  id: raw.id,
  locations: mapValues<Record<string, unknown>>(raw.locations).flatMap(toLocation),
  maxPerDay: num(raw.availability?.maxPerDay),
  maxPerMonth: num(raw.availability?.maxPerMonth),
  maxPerWeek: num(raw.availability?.maxPerWeek),
  name: str(raw.name) ?? '',
  noticeMs: num(raw.availability?.minimumNotice),
  privateLinks: mapValues<RawPrivateLink>(raw.privateLinks).map((link) => ({
    expiresAt: str(link.expiresAt),
    maxUses: typeof link.maxUses === 'number' ? link.maxUses : null,
    recipientEmail: str(link.recipientEmail),
    recipientName: str(link.recipientName),
    url: str(link.url),
    uses: typeof link.uses === 'number' ? link.uses : 0,
  })),
  questions: mapValues<Record<string, unknown>>(raw.form?.questions).flatMap(toQuestion),
  requireApproval: raw.confirmation?.requireApproval === true,
  schedule: str(raw.availability?.schedule),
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
  'availability',
  'confirmation',
  'description',
  'durations',
  'enable',
  'form',
  'id',
  'locations',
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

export const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
export type Weekday = (typeof WEEKDAYS)[number]

// One weekly window: these days, from `start` to `end` ("09:00", "17:00").
export interface WeeklyHours {
  days: Weekday[]
  end: string
  start: string
}

// A named schedule on the booking profile: the hours a page offers.
export interface BookingSchedule {
  name: string
  // null: the server's zone for the account.
  timeZone: string | null
  weeklyHours: WeeklyHours[]
}

export interface BookingProfileRecord {
  defaultSchedule: string | null
  // false: every page's link answers "not available".
  enabled: boolean
  schedules: BookingSchedule[]
}

interface RawProfile {
  defaultSchedule?: unknown
  enable?: unknown
  schedules?: unknown
}

const toWeeklyHours = (raw: { days?: unknown; end?: unknown; start?: unknown }): WeeklyHours => ({
  days: WEEKDAYS.filter((day) => (raw.days as Record<string, unknown> | undefined)?.[day] === true),
  end: str(raw.end) ?? '',
  start: str(raw.start) ?? '',
})

const toProfile = (raw: RawProfile | undefined): BookingProfileRecord => ({
  defaultSchedule: str(raw?.defaultSchedule),
  enabled: raw?.enable !== false,
  schedules: Object.entries(
    (raw?.schedules as Record<string, { timeZone?: unknown; weeklyHours?: unknown }>) ?? {}
  ).map(([name, schedule]) => ({
    name,
    timeZone: str(schedule.timeZone),
    weeklyHours: mapValues<{ days?: unknown; end?: unknown; start?: unknown }>(schedule.weeklyHours).map(toWeeklyHours),
  })),
})

// The profile is a singleton; Stalwart makes it on first read.
const PROFILE_ID = 'singleton'

export const bookingProfileGet = async ({ authorization, session }: BookingCall): Promise<BookingProfileRecord> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [
        [
          'x:BookingProfile/get',
          { accountId: accountId(session), ids: [PROFILE_ID], properties: ['defaultSchedule', 'enable', 'schedules'] },
          '0',
        ],
      ],
      using: USING,
    }
  )
  return toProfile(methodResponse<{ list?: RawProfile[] }>(resp, 'x:BookingProfile/get', '0').list?.[0])
}

export interface BookingPageCreate {
  audience: 'anyone' | 'signedIn' | 'organization'
  description?: string
  // Each left out takes Stalwart's default.
  durationsMs?: number[]
  // Each replaces the page's whole list.
  locations?: BookingLocation[]
  name: string
  questions?: BookingQuestion[]
  requireApproval?: boolean
  // A schedule name on the profile, or one this call adds; left out, the
  // profile's default.
  schedule?: string
  // null: none (Stalwart refuses a zero duration).
  settings: {
    bookAheadMs?: number
    bufferAfterMs?: number | null
    bufferBeforeMs?: number | null
    maxPerDay?: number
    maxPerMonth?: number
    maxPerWeek?: number
    noticeMs?: number | null
  }
  slug: string
  visibility?: 'listed' | 'unlisted'
}

export interface BookingPagesCreate {
  // Keyed by a caller's own key, returned in the outcome.
  pages: Map<string, BookingPageCreate>
  // Added to the profile; never replaces one there.
  schedules: BookingSchedule[]
}

export interface BookingSetError {
  description: string | null
  // The page that holds a slug already taken.
  existingId: string | null
  properties: string[]
  type: string
}

export type BookingSetOutcome = { id: string; ok: true } | { error: BookingSetError; ok: false }

export interface BookingPagesCreateResult {
  pages: Map<string, BookingSetOutcome>
  // Why Stalwart refused the profile change, when it did.
  profileError: BookingSetError | null
}

const toSetError = (raw: unknown): BookingSetError => {
  const e = (raw ?? {}) as { description?: unknown; objectId?: { id?: unknown }; properties?: unknown; type?: unknown }
  return {
    description: str(e.description),
    existingId: str(e.objectId?.id),
    properties: Array.isArray(e.properties) ? e.properties.filter((p): p is string => typeof p === 'string') : [],
    type: str(e.type) ?? 'unknown',
  }
}

const indexed = <T>(items: T[]): Record<string, T> => Object.fromEntries(items.map((item, i) => [String(i), item]))

const rawSchedule = (schedule: BookingSchedule): Record<string, unknown> => ({
  timeZone: schedule.timeZone,
  weeklyHours: indexed(
    schedule.weeklyHours.map((w) => ({
      days: Object.fromEntries(w.days.map((day) => [day, true])),
      end: w.end,
      start: w.start,
    }))
  ),
})

// RFC 6901: a schedule name is one path segment.
const pointerSegment = (name: string): string => name.replaceAll('~', '~0').replaceAll('/', '~1')

const rawConference = (conference: BookingConference): Record<string, unknown> => {
  if (conference.kind === 'provider') {
    return { '@type': 'Provider', providerId: conference.providerId }
  }
  if (conference.kind === 'link') {
    return { '@type': 'Link', url: conference.url }
  }
  return { '@type': 'Default' }
}

const rawLocation = (location: BookingLocation): Record<string, unknown> => {
  const field = LOCATION_VALUE_FIELD[location.kind]
  return {
    ...location.raw,
    '@type': location.kind,
    key: location.key,
    label: location.label,
    ...(field ? { [field]: location.value } : {}),
    ...(location.video ? { conference: rawConference(location.video) } : {}),
  }
}

const rawQuestion = (question: BookingQuestion): Record<string, unknown> => ({
  ...question.raw,
  key: question.key,
  kind: question.kind,
  label: question.label,
  options: Object.fromEntries(question.options.map((option) => [option, true])),
  required: question.required,
})

const rawLocations = (locations: BookingLocation[] | undefined) =>
  locations ? indexed(locations.map(rawLocation)) : undefined

const rawQuestions = (questions: BookingQuestion[] | undefined) =>
  questions ? indexed(questions.map(rawQuestion)) : undefined

const rawPageCreate = (page: BookingPageCreate): Record<string, unknown> => {
  const availability: Record<string, unknown> = {}
  const s = page.settings
  const set = (key: string, value: unknown) => {
    if (value !== undefined) {
      availability[key] = value
    }
  }
  set('schedule', page.schedule)
  set('bufferBefore', s.bufferBeforeMs)
  set('bufferAfter', s.bufferAfterMs)
  set('minimumNotice', s.noticeMs)
  set('horizon', s.bookAheadMs)
  set('maxPerDay', s.maxPerDay)
  set('maxPerWeek', s.maxPerWeek)
  set('maxPerMonth', s.maxPerMonth)
  return {
    audience: page.audience,
    enable: true,
    name: page.name,
    slug: page.slug,
    ...(page.description === undefined ? {} : { description: page.description }),
    ...(page.durationsMs ? { durations: indexed(page.durationsMs.map((length) => ({ length }))) } : {}),
    ...(page.requireApproval === undefined ? {} : { confirmation: { requireApproval: page.requireApproval } }),
    ...(page.visibility ? { visibility: page.visibility } : {}),
    ...(page.locations ? { locations: rawLocations(page.locations) } : {}),
    ...(page.questions ? { form: { questions: rawQuestions(page.questions) } } : {}),
    ...(Object.keys(availability).length > 0 ? { availability } : {}),
  }
}

// Adds these schedules to the profile in one request; the others stay as
// they are. Returns why Stalwart refused, or null.
const bookingSchedulesAdd = async (
  { authorization, session }: BookingCall,
  schedules: BookingSchedule[]
): Promise<BookingSetError | null> => {
  if (schedules.length === 0) {
    return null
  }
  const patch = Object.fromEntries(
    schedules.map((schedule) => [`schedules/${pointerSegment(schedule.name)}`, rawSchedule(schedule)])
  )
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [['x:BookingProfile/set', { accountId: accountId(session), update: { [PROFILE_ID]: patch } }, '0']],
      using: USING,
    }
  )
  try {
    const refused = methodResponse<{ notUpdated?: Record<string, unknown> }>(resp, 'x:BookingProfile/set', '0')
      .notUpdated?.[PROFILE_ID]
    return refused ? toSetError(refused) : null
  } catch (error) {
    if (!(error instanceof JmapError)) {
      throw error
    }
    return { description: error.message, existingId: null, properties: [], type: error.errorType ?? 'unknown' }
  }
}

export interface BookingScheduleChange {
  name: string
  // Left out: the schedule keeps its zone.
  timeZone?: string
  weeklyHours: WeeklyHours[]
}

// Replaces one schedule's weekly hours, and its zone when given, by their
// own paths, so its date overrides and time off stay. Returns why Stalwart
// refused, or null.
export const bookingScheduleUpdate = async (
  { authorization, session }: BookingCall,
  change: BookingScheduleChange
): Promise<BookingSetError | null> => {
  const raw = rawSchedule({ name: change.name, timeZone: change.timeZone ?? null, weeklyHours: change.weeklyHours })
  const path = `schedules/${pointerSegment(change.name)}`
  const patch: Record<string, unknown> = { [`${path}/weeklyHours`]: raw.weeklyHours }
  if (change.timeZone !== undefined) {
    patch[`${path}/timeZone`] = change.timeZone
  }
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [['x:BookingProfile/set', { accountId: accountId(session), update: { [PROFILE_ID]: patch } }, '0']],
      using: USING,
    }
  )
  const refused = methodResponse<{ notUpdated?: Record<string, unknown> }>(resp, 'x:BookingProfile/set', '0')
    .notUpdated?.[PROFILE_ID]
  return refused ? toSetError(refused) : null
}

// The new schedules first, in a request of their own; then the pages. A page
// that names a schedule the first request did not add is not sent, so no page
// is made with hours the user did not ask for.
export const bookingPagesCreate = async (
  call: BookingCall,
  { pages, schedules }: BookingPagesCreate
): Promise<BookingPagesCreateResult> => {
  const { authorization, session } = call
  const account = accountId(session)
  const profileError = await bookingSchedulesAdd(call, schedules)
  const missing = new Set(profileError ? schedules.map((s) => s.name) : [])
  const outcomes = new Map<string, BookingSetOutcome>()
  const send = [...pages].filter(([key, page]) => {
    if (page.schedule !== undefined && missing.has(page.schedule) && profileError) {
      outcomes.set(key, { error: profileError, ok: false })
      return false
    }
    return true
  })
  if (send.length > 0) {
    const create = Object.fromEntries(send.map(([key, page]) => [key, rawPageCreate(page)]))
    const resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      { methodCalls: [['x:BookingPage/set', { accountId: account, create }, '0']], using: USING }
    )
    const result = methodResponse<{ created?: Record<string, { id?: unknown }>; notCreated?: Record<string, unknown> }>(
      resp,
      'x:BookingPage/set',
      '0'
    )
    for (const [key] of send) {
      const id = str(result.created?.[key]?.id)
      outcomes.set(key, id ? { id, ok: true } : { error: toSetError(result.notCreated?.[key]), ok: false })
    }
  }
  return {
    pages: new Map(
      [...pages.keys()].flatMap((key) => (outcomes.get(key) ? [[key, outcomes.get(key) as BookingSetOutcome]] : []))
    ),
    profileError,
  }
}

// The fields to change on one page; each left out stays as it is. null
// removes a setting.
export interface BookingPageUpdate {
  audience?: 'anyone' | 'signedIn' | 'organization'
  description?: string | null
  durationsMs?: number[]
  enabled?: boolean
  // Each replaces the page's whole list.
  locations?: BookingLocation[]
  name?: string
  questions?: BookingQuestion[]
  requireApproval?: boolean
  // A schedule name on the profile, or one this call adds.
  schedule?: string
  settings?: {
    bookAheadMs?: number | null
    bufferAfterMs?: number | null
    bufferBeforeMs?: number | null
    maxPerDay?: number | null
    maxPerMonth?: number | null
    maxPerWeek?: number | null
    noticeMs?: number | null
  }
  slug?: string
  visibility?: 'listed' | 'unlisted'
}

export interface BookingPagesUpdate {
  // Keyed by page id.
  pages: Map<string, BookingPageUpdate>
  // Added to the profile first; never one already there.
  schedules: BookingSchedule[]
}

// A JMAP patch that sets only the fields given, each by its own path, so the
// availability settings the tools do not read (slot interval, start and end
// dates) stay as they are.
const rawPageUpdate = (page: BookingPageUpdate): Record<string, unknown> => {
  const patch: Record<string, unknown> = {}
  const set = (path: string, value: unknown) => {
    if (value !== undefined) {
      patch[path] = value
    }
  }
  const s = page.settings ?? {}
  set('name', page.name)
  set('slug', page.slug)
  set('description', page.description)
  set('audience', page.audience)
  set('visibility', page.visibility)
  set('enable', page.enabled)
  set('confirmation/requireApproval', page.requireApproval)
  set('durations', page.durationsMs ? indexed(page.durationsMs.map((length) => ({ length }))) : undefined)
  set('locations', rawLocations(page.locations))
  // Only the questions: the form's other settings (guests, note, terms) stay.
  set('form/questions', rawQuestions(page.questions))
  set('availability/schedule', page.schedule)
  set('availability/minimumNotice', s.noticeMs)
  set('availability/bufferBefore', s.bufferBeforeMs)
  set('availability/bufferAfter', s.bufferAfterMs)
  set('availability/horizon', s.bookAheadMs)
  set('availability/maxPerDay', s.maxPerDay)
  set('availability/maxPerWeek', s.maxPerWeek)
  set('availability/maxPerMonth', s.maxPerMonth)
  return patch
}

// The new schedules first, then the pages, as bookingPagesCreate does: a
// page whose new schedule was refused is not sent.
export const bookingPagesUpdate = async (
  call: BookingCall,
  { pages, schedules }: BookingPagesUpdate
): Promise<BookingPagesCreateResult> => {
  const { authorization, session } = call
  const profileError = await bookingSchedulesAdd(call, schedules)
  const missing = new Set(profileError ? schedules.map((s) => s.name) : [])
  const outcomes = new Map<string, BookingSetOutcome>()
  const send = [...pages].filter(([id, page]) => {
    if (page.schedule !== undefined && missing.has(page.schedule) && profileError) {
      outcomes.set(id, { error: profileError, ok: false })
      return false
    }
    return true
  })
  if (send.length > 0) {
    const update = Object.fromEntries(send.map(([id, page]) => [id, rawPageUpdate(page)]))
    const resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      { methodCalls: [['x:BookingPage/set', { accountId: accountId(session), update }, '0']], using: USING }
    )
    const result = methodResponse<{ notUpdated?: Record<string, unknown>; updated?: Record<string, unknown> }>(
      resp,
      'x:BookingPage/set',
      '0'
    )
    for (const [id] of send) {
      outcomes.set(
        id,
        result.updated && id in result.updated
          ? { id, ok: true }
          : { error: toSetError(result.notUpdated?.[id]), ok: false }
      )
    }
  }
  return { pages: outcomes, profileError }
}

// The video providers the account may see; a Video location can name an
// enabled one. Stalwart shows a user only id, type, description and enable.
export const videoProvidersGet = async ({ authorization, session }: BookingCall): Promise<VideoProviderRecord[]> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    { methodCalls: [['x:VideoProvider/get', { accountId: accountId(session), ids: null }, '0']], using: USING }
  )
  const list = methodResponse<{ list?: Record<string, unknown>[] }>(resp, 'x:VideoProvider/get', '0').list ?? []
  return list.flatMap((raw) =>
    typeof raw.id === 'string'
      ? [
          {
            description: str(raw.description) ?? '',
            enabled: raw.enable !== false,
            id: raw.id,
            type: str(raw['@type']) ?? '',
          },
        ]
      : []
  )
}

// Turns the booking profile on: while it is off, every page's link answers
// "not available".
export const bookingProfileEnable = async ({ authorization, session }: BookingCall): Promise<void> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [
        ['x:BookingProfile/set', { accountId: accountId(session), update: { [PROFILE_ID]: { enable: true } } }, '0'],
      ],
      using: USING,
    }
  )
  const refused = methodResponse<{ notUpdated?: Record<string, unknown> }>(resp, 'x:BookingProfile/set', '0')
    .notUpdated?.[PROFILE_ID]
  if (refused) {
    throw new JmapError(200, `booking profile not turned on: ${JSON.stringify(refused)}`, toSetError(refused).type)
  }
}

export const bookingPagesDestroy = async (
  { authorization, session }: BookingCall,
  ids: string[]
): Promise<Map<string, BookingSetOutcome>> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    { methodCalls: [['x:BookingPage/set', { accountId: accountId(session), destroy: ids }, '0']], using: USING }
  )
  const result = methodResponse<{ destroyed?: string[]; notDestroyed?: Record<string, unknown> }>(
    resp,
    'x:BookingPage/set',
    '0'
  )
  const destroyed = new Set(result.destroyed ?? [])
  return new Map(
    ids.map((id): [string, BookingSetOutcome] => [
      id,
      destroyed.has(id) ? { id, ok: true } : { error: toSetError(result.notDestroyed?.[id]), ok: false },
    ])
  )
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

export interface BookingSlotsQuery {
  durationMs: number
  // Counted as free: the booking being moved keeps its own time open.
  excludeBookingId?: string
  // Slot starts from `from` (inclusive) to `to` (exclusive), ISO 8601 UTC.
  from: string
  pageId: string
  to: string
}

// Stalwart's maxObjectsInGet: a two-week window of a page open all day has
// more free starts than one x:BookingSlot/get takes.
const SLOTS_PER_GET = 500
// Gets per request, under Stalwart's maxCallsInRequest (16).
const GETS_PER_REQUEST = 8

// The free start times a page offers for a length, under all its rules
// (hours, notice, buffers, limits, other bookings), in order. The query
// answers every id at once; the slots are read in chunks the server takes. A
// length the page does not offer is a JmapError (invalidArguments).
export const bookingSlotsQuery = async (
  { authorization, session }: BookingCall,
  q: BookingSlotsQuery
): Promise<string[]> => {
  const account = accountId(session)
  const call = (methodCalls: [string, Record<string, unknown>, string][]) =>
    jmapCall({ apiUrl: session.apiUrl, authorization }, { methodCalls, using: USING })
  const queried = await call([
    [
      'x:BookingSlot/query',
      {
        accountId: account,
        filter: {
          duration: q.durationMs,
          pageId: q.pageId,
          startIsGreaterThanOrEqual: q.from,
          startIsLessThan: q.to,
          ...(q.excludeBookingId ? { excludeBookingId: q.excludeBookingId } : {}),
        },
      },
      '0',
    ],
  ])
  const ids = methodResponse<{ ids?: string[] }>(queried, 'x:BookingSlot/query', '0').ids ?? []
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += SLOTS_PER_GET) {
    chunks.push(ids.slice(i, i + SLOTS_PER_GET))
  }
  const starts: string[] = []
  for (let i = 0; i < chunks.length; i += GETS_PER_REQUEST) {
    const batch = chunks.slice(i, i + GETS_PER_REQUEST)
    const resp = await call(
      batch.map((chunk, j): [string, Record<string, unknown>, string] => [
        'x:BookingSlot/get',
        { accountId: account, ids: chunk },
        String(j),
      ])
    )
    for (const [j] of batch.entries()) {
      const list = methodResponse<{ list?: { start?: unknown }[] }>(resp, 'x:BookingSlot/get', String(j)).list ?? []
      starts.push(...list.flatMap((slot) => (typeof slot.start === 'string' ? [slot.start] : [])))
    }
  }
  return starts.sort((a, b) => new Date(a).getTime() - new Date(b).getTime())
}

// What move_booking and ask_booker_to_reschedule write. Stalwart takes a host's
// move without checking the page's rules, so the caller checks the time first
// (bookingSlotsQuery), and it emails the booker on either change.
export type BookingUpdate =
  | { end: string; hostMessage: string | null; start: string }
  | { hostMessage: string | null; status: 'rescheduleRequested'; suggestedTimes: string[] }

export type BookingUpdateOutcome = { ok: true } | { error: BookingSetError; ok: false }

export const bookingUpdate = async (
  { authorization, session }: BookingCall,
  id: string,
  update: BookingUpdate
): Promise<BookingUpdateOutcome> => {
  const patch =
    'status' in update
      ? {
          hostMessage: update.hostMessage,
          status: update.status,
          suggestedTimes: indexed(update.suggestedTimes.map((start) => ({ start }))),
        }
      : update
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [['x:Booking/set', { accountId: accountId(session), update: { [id]: patch } }, '0']],
      using: USING,
    }
  )
  const set = methodResponse<{ notUpdated?: Record<string, unknown> | null }>(resp, 'x:Booking/set', '0')
  const refused = set.notUpdated?.[id]
  return refused ? { error: toSetError(refused), ok: false } : { ok: true }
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
