// Booking pages and bookings for the booking tools' unit tests.

import {
  type BookingPageCreate,
  type BookingPageRecord,
  type BookingPagesCreate,
  type BookingPagesUpdate,
  type BookingPageUpdate,
  type BookingProfileRecord,
  type BookingRecord,
  type BookingScheduleChange,
  type BookingSetError,
  type BookingSetOutcome,
  type BookingSetResult,
  type BookingSlotsQuery,
  type BookingStatusChange,
  type BookingsFilter,
  type BookingUpdate,
  type BookingUpdateOutcome,
  JmapError,
  type VideoProviderRecord,
} from '../jmap/index.ts'
import { type BookingDeps } from './booking-common.ts'

export const page = (over: Partial<BookingPageRecord> = {}): BookingPageRecord => ({
  audience: 'anyone',
  bookAheadMs: 5_184_000_000,
  bufferAfterMs: null,
  bufferBeforeMs: null,
  description: null,
  durations: [1_800_000, 3_600_000],
  enabled: true,
  id: 'p1',
  maxPerDay: null,
  maxPerMonth: null,
  maxPerWeek: null,
  name: 'Intro call',
  noticeMs: 14_400_000,
  privateLinks: [],
  locations: [],
  questions: [{ key: 'topic', kind: 'shortText', label: 'What is it about?', options: [], raw: {}, required: false }],
  requireApproval: false,
  schedule: null,
  slug: 'intro-call',
  url: 'https://mail.example.com/book/example.com/alex/intro-call',
  visibility: 'listed',
  ...over,
})

export const booking = (over: Partial<BookingRecord> = {}): BookingRecord => ({
  answers: [],
  bookerEmail: 'ben@example.org',
  bookerName: 'Ben Example',
  end: '2026-06-16T09:30:00Z',
  eventUid: 'stalwart-booking-1@example.com',
  guests: [],
  id: 'b1',
  note: null,
  pageId: 'p1',
  start: '2026-06-16T09:00:00Z',
  status: 'confirmed',
  ...over,
})

export const profile = (over: Partial<BookingProfileRecord> = {}): BookingProfileRecord => ({
  defaultSchedule: null,
  enabled: true,
  schedules: [],
  ...over,
})

// The page a create makes, as the writers read it back.
const createdRecord = (create: BookingPageCreate, id: string, paused: boolean): BookingPageRecord =>
  page({
    audience: create.audience,
    bookAheadMs: create.settings.bookAheadMs ?? 5_184_000_000,
    bufferAfterMs: create.settings.bufferAfterMs ?? null,
    bufferBeforeMs: create.settings.bufferBeforeMs ?? null,
    description: create.description ?? null,
    durations: create.durationsMs ?? [1_800_000],
    enabled: !paused,
    id,
    maxPerDay: create.settings.maxPerDay ?? null,
    maxPerMonth: create.settings.maxPerMonth ?? null,
    maxPerWeek: create.settings.maxPerWeek ?? null,
    name: create.name,
    noticeMs: create.settings.noticeMs === undefined ? 14_400_000 : create.settings.noticeMs,
    locations: create.locations ?? [],
    questions: create.questions ?? [],
    requireApproval: create.requireApproval ?? false,
    schedule: create.schedule ?? null,
    slug: create.slug,
    url: `https://mail.example.com/book/example.com/alex/${create.slug}`,
    visibility: create.visibility ?? 'listed',
  })

// A page with an update applied, as Stalwart applies the patch.
const updatedRecord = (record: BookingPageRecord, update: BookingPageUpdate): BookingPageRecord => {
  const s = update.settings ?? {}
  const pick = <T>(value: T | undefined, old: T): T => (value === undefined ? old : value)
  return {
    ...record,
    audience: pick(update.audience, record.audience),
    bookAheadMs: pick(s.bookAheadMs, record.bookAheadMs),
    bufferAfterMs: pick(s.bufferAfterMs, record.bufferAfterMs),
    bufferBeforeMs: pick(s.bufferBeforeMs, record.bufferBeforeMs),
    description: pick(update.description, record.description),
    durations: pick(update.durationsMs, record.durations),
    enabled: pick(update.enabled, record.enabled),
    locations: pick(update.locations, record.locations),
    maxPerDay: pick(s.maxPerDay, record.maxPerDay),
    maxPerMonth: pick(s.maxPerMonth, record.maxPerMonth),
    maxPerWeek: pick(s.maxPerWeek, record.maxPerWeek),
    name: pick(update.name, record.name),
    noticeMs: pick(s.noticeMs, record.noticeMs),
    questions: pick(update.questions, record.questions),
    requireApproval: pick(update.requireApproval, record.requireApproval),
    schedule: pick(update.schedule, record.schedule),
    slug: pick(update.slug, record.slug),
    url: update.slug ? `https://mail.example.com/book/example.com/alex/${update.slug}` : record.url,
    visibility: pick(update.visibility, record.visibility),
  }
}

// As bookingPagesUpdate: a page whose new schedule was refused is not sent.
const updateOutcome = (
  options: FakeBookingOptions,
  refused: Set<string>,
  id: string,
  update: BookingPageUpdate
): BookingSetOutcome => {
  if (options.profileError && update.schedule && refused.has(update.schedule)) {
    return { error: options.profileError, ok: false }
  }
  return options.updateOutcome?.(id) ?? { id, ok: true }
}

// What the writers sent, for the tests to check.
export interface BookingWrites {
  created: BookingPagesCreate[]
  destroyed: string[][]
  enabled: number
  scheduleChanges: BookingScheduleChange[]
  updated: BookingPagesUpdate[]
}

export interface FakeBookingOptions {
  // Stalwart's answer to moving a booking or asking its booker for another
  // time; left out, the update goes through.
  bookingUpdateOutcome?: (id: string, update: BookingUpdate) => BookingUpdateOutcome | undefined
  calls?: BookingsFilter[]
  // Stalwart makes the pages paused, as it may for a page it will not publish.
  createdPaused?: boolean
  // Stalwart's answer per page key; left out, the page is created.
  createOutcome?: (key: string) => BookingSetOutcome | undefined
  destroyOutcome?: (id: string) => BookingSetOutcome | undefined
  enableFails?: boolean
  // Stalwart keeps a page paused when it is opened, as it may for a page it
  // will not publish.
  keptPaused?: boolean
  profile?: BookingProfileRecord
  profileError?: BookingSetError
  // Each slot query the tools made.
  slotQueries?: BookingSlotsQuery[]
  // The free starts per page, as Stalwart would offer them for any length the
  // page has, the excluded booking already counted free; a length the page
  // does not offer is refused as Stalwart refuses it.
  slots?: string[]
  timeZone?: string | null
  // Stalwart's answer per page id; left out, the page is updated.
  updateOutcome?: (id: string) => BookingSetOutcome | undefined
  // Each update the writers sent.
  updates?: { id: string; update: BookingUpdate }[]
  // The account's video providers; left out, none.
  videoProviders?: VideoProviderRecord[]
  writes?: BookingWrites
}

export const emptyWrites = (): BookingWrites => ({
  created: [],
  destroyed: [],
  enabled: 0,
  scheduleChanges: [],
  updated: [],
})

// Applies the filter the way Stalwart does: text matches name or email. A
// created page joins `pages`, so the writers' read-back finds it.
export const fakeBookingDeps = (
  pages: BookingPageRecord[],
  bookings: BookingRecord[],
  calls: BookingsFilter[] = [],
  timeZone: string | null = 'Europe/Berlin',
  // Each setStatus call's changes, and what the server answers to one.
  sets: BookingStatusChange[][] = [],
  setResult: (changes: BookingStatusChange[]) => BookingSetResult = (changes) => ({
    notUpdated: [],
    updated: changes.map((c) => c.id),
  }),
  options: FakeBookingOptions = {}
): BookingDeps => ({
  bookings: (_token, filter = {}) => {
    calls.push(filter)
    const text = filter.text?.toLowerCase()
    return Promise.resolve({
      bookings: bookings.filter(
        (b) =>
          (!filter.pageId || b.pageId === filter.pageId) &&
          (!filter.status?.length || (filter.status as string[]).includes(b.status)) &&
          (!text || b.bookerName.toLowerCase().includes(text) || b.bookerEmail.toLowerCase().includes(text))
      ),
      capped: false,
    })
  },
  createPages: (_token, request) => {
    options.writes?.created.push(request)
    const outcomes = new Map<string, BookingSetOutcome>()
    // As bookingPagesCreate: a page that needs a refused new schedule is not
    // sent.
    const refused = new Set(options.profileError ? request.schedules.map((sc) => sc.name) : [])
    for (const [key, create] of request.pages) {
      if (options.profileError && create.schedule !== undefined && refused.has(create.schedule)) {
        outcomes.set(key, { error: options.profileError, ok: false })
        continue
      }
      const outcome = options.createOutcome?.(key) ?? { id: `new-${key}`, ok: true }
      outcomes.set(key, outcome)
      if (outcome.ok) {
        pages.push(createdRecord(create, outcome.id, options.createdPaused === true))
      }
    }
    if (options.profile && !options.profileError) {
      options.profile.schedules.push(...request.schedules)
    }
    return Promise.resolve({ pages: outcomes, profileError: options.profileError ?? null })
  },
  destroyPages: (_token, ids) => {
    options.writes?.destroyed.push(ids)
    return Promise.resolve(new Map(ids.map((id) => [id, options.destroyOutcome?.(id) ?? { id, ok: true }])))
  },
  enableProfile: () => {
    if (options.enableFails) {
      return Promise.reject(new Error('refused'))
    }
    if (options.writes) {
      options.writes.enabled += 1
    }
    if (options.profile) {
      options.profile.enabled = true
    }
    return Promise.resolve()
  },
  profile: () => Promise.resolve(options.profile ?? profile()),
  get: (_token, ids) =>
    Promise.resolve({
      bookings: bookings.filter((b) => ids.includes(b.id)),
      notFound: ids.filter((id) => !bookings.some((b) => b.id === id)),
    }),
  pages: () => Promise.resolve(pages),
  setStatus: (_token, changes) => {
    sets.push(changes)
    return Promise.resolve(setResult(changes))
  },
  slots: (_token, query) => {
    options.slotQueries?.push(query)
    const owner = pages.find((p) => p.id === query.pageId)
    if (!owner) {
      return Promise.reject(new JmapError(200, 'page not found', 'notFound'))
    }
    if (!owner.durations.includes(query.durationMs)) {
      return Promise.reject(new JmapError(200, 'The page does not offer this duration', 'invalidArguments'))
    }
    const from = new Date(query.from).getTime()
    const to = new Date(query.to).getTime()
    return Promise.resolve(
      (options.slots ?? []).filter((start) => new Date(start).getTime() >= from && new Date(start).getTime() < to)
    )
  },
  timeZone: () => Promise.resolve(timeZone),
  update: (_token, id, update) => {
    options.updates?.push({ id, update })
    return Promise.resolve(options.bookingUpdateOutcome?.(id, update) ?? { ok: true })
  },
  updatePages: (_token, request) => {
    options.writes?.updated.push(request)
    if (options.profile && !options.profileError) {
      options.profile.schedules.push(...request.schedules)
    }
    const outcomes = new Map<string, BookingSetOutcome>()
    const refused = new Set(options.profileError ? request.schedules.map((sc) => sc.name) : [])
    for (const [id, update] of request.pages) {
      const outcome = updateOutcome(options, refused, id, update)
      outcomes.set(id, outcome)
      const i = pages.findIndex((p) => p.id === id)
      const record = pages[i]
      if (outcome.ok && record) {
        const next = updatedRecord(record, update)
        pages[i] = options.keptPaused ? { ...next, enabled: record.enabled } : next
      }
    }
    return Promise.resolve({ pages: outcomes, profileError: options.profileError ?? null })
  },
  updateSchedule: (_token, change) => {
    options.writes?.scheduleChanges.push(change)
    const schedule = options.profile?.schedules.find((s) => s.name === change.name)
    if (schedule) {
      schedule.weeklyHours = change.weeklyHours
      schedule.timeZone = change.timeZone ?? schedule.timeZone
    }
    return Promise.resolve(options.profileError ?? null)
  },
  videoProviders: () => Promise.resolve(options.videoProviders ?? []),
})
