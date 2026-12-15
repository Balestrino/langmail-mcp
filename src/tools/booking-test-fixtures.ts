// Booking pages and bookings for the booking tools' unit tests.

import {
  type BookingPageCreate,
  type BookingPageRecord,
  type BookingPagesCreate,
  type BookingProfileRecord,
  type BookingRecord,
  type BookingSetError,
  type BookingSetOutcome,
  type BookingSetResult,
  type BookingStatusChange,
  type BookingsFilter,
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
  questions: [{ key: 'topic', label: 'What is it about?' }],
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
    noticeMs: create.settings.noticeMs ?? 14_400_000,
    questions: [],
    requireApproval: create.requireApproval ?? false,
    schedule: create.schedule ?? null,
    slug: create.slug,
    url: `https://mail.example.com/book/example.com/alex/${create.slug}`,
    visibility: create.visibility ?? 'listed',
  })

// What the writers sent, for the tests to check.
export interface BookingWrites {
  created: BookingPagesCreate[]
  destroyed: string[][]
  enabled: number
}

export interface FakeBookingOptions {
  calls?: BookingsFilter[]
  // Stalwart makes the pages paused, as it may for a page it will not publish.
  createdPaused?: boolean
  // Stalwart's answer per page key; left out, the page is created.
  createOutcome?: (key: string) => BookingSetOutcome | undefined
  destroyOutcome?: (id: string) => BookingSetOutcome | undefined
  enableFails?: boolean
  profile?: BookingProfileRecord
  profileError?: BookingSetError
  timeZone?: string | null
  writes?: BookingWrites
}

export const emptyWrites = (): BookingWrites => ({ created: [], destroyed: [], enabled: 0 })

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
    for (const [key, create] of request.pages) {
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
  timeZone: () => Promise.resolve(timeZone),
})
