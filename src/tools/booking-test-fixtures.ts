// Booking pages and bookings for the booking tools' unit tests.

import {
  type BookingPageRecord,
  type BookingRecord,
  type BookingSetResult,
  type BookingStatusChange,
  type BookingsFilter,
} from '../jmap/index.ts'
import { type BookingDeps } from './booking-common.ts'

export const page = (over: Partial<BookingPageRecord> = {}): BookingPageRecord => ({
  audience: 'anyone',
  durations: [1_800_000, 3_600_000],
  enabled: true,
  id: 'p1',
  name: 'Intro call',
  privateLinks: [],
  questions: [{ key: 'topic', label: 'What is it about?' }],
  requireApproval: false,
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

// Applies the filter the way Stalwart does: text matches name or email.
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
  })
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
