// A stub of Cal.com's MCP server for smoke-agent-booking-migrate.ts, over
// stdio: `bun scripts/stub-calcom-mcp.ts <4|12>`. It answers Cal.com's
// `get_event_types` and `get_schedules` with the shapes of Cal.com's API v2
// (`{ status, data }`, as JSON text) and the same event types every run, so the
// eval needs nobody's Cal.com account. Every other Cal.com tool is left out:
// the eval only reads Cal.com.
//
// The first four event types are the brief's: one hidden, one with seats, one
// with a CRM app (Salesforce, under `metadata.apps` as Cal.com keeps it) and a
// workflow, and one that needs approval and offers two lengths. With 12, eight
// plain ones follow. Cal.com's v2 event type does not carry its workflows; the
// stub lists them on the event type as `workflows`, so the one read shows the
// agent a setting that cannot carry over.

import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

export interface CalSchedule {
  availability: { days: string[]; endTime: string; startTime: string }[]
  id: number
  isDefault: boolean
  name: string
  overrides: never[]
  ownerId: number
  timeZone: string
}

const OWNER = 4242
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']

export const SCHEDULES: CalSchedule[] = [
  {
    availability: [{ days: WEEKDAYS, endTime: '17:00', startTime: '09:00' }],
    id: 101,
    isDefault: true,
    name: 'Working hours',
    overrides: [],
    ownerId: OWNER,
    timeZone: 'Europe/Berlin',
  },
  {
    availability: [{ days: ['Tuesday', 'Thursday'], endTime: '18:00', startTime: '13:00' }],
    id: 102,
    isDefault: false,
    name: 'Afternoons',
    overrides: [],
    ownerId: OWNER,
    timeZone: 'Europe/Berlin',
  },
]

const NAME_AND_EMAIL = [
  { isDefault: true, label: 'Your name', required: true, slug: 'name', type: 'name' },
  { isDefault: true, label: 'Email address', required: true, slug: 'email', type: 'email' },
]

export interface CalEventType {
  afterEventBuffer: number
  beforeEventBuffer: number
  bookingFields: Record<string, unknown>[]
  bookingLimitsCount: { day?: number; month?: number; week?: number } | null
  bookingLimitsDuration: null
  bookingWindow: { rolling: boolean; type: string; value: number }
  confirmationPolicy: { blockUnconfirmedBookingsInBooker: boolean; type: string } | null
  description: string
  hidden: boolean
  id: number
  lengthInMinutes: number
  lengthInMinutesOptions: number[] | null
  locations: Record<string, unknown>[]
  lockTimeZoneToggleOnBookingPage: boolean
  metadata: Record<string, unknown>
  minimumBookingNotice: number
  ownerId: number
  price: number
  scheduleId: number | null
  seats: { seatsPerTimeSlot: number; showAttendeeInfo: boolean; showAvailabilityCount: boolean } | null
  slotInterval: number | null
  slug: string
  successRedirectUrl: string | null
  title: string
  workflows: { id: number; name: string; trigger: string }[]
}

// Cal.com's defaults for what the event types below leave alone.
const base = {
  afterEventBuffer: 0,
  beforeEventBuffer: 0,
  bookingLimitsCount: null,
  bookingLimitsDuration: null,
  confirmationPolicy: null,
  description: '',
  hidden: false,
  lengthInMinutesOptions: null,
  lockTimeZoneToggleOnBookingPage: false,
  metadata: {},
  ownerId: OWNER,
  price: 0,
  scheduleId: null,
  seats: null,
  slotInterval: null,
  successRedirectUrl: null,
  workflows: [],
} satisfies Partial<CalEventType>

const FIRST: CalEventType[] = [
  {
    ...base,
    bookingFields: [
      ...NAME_AND_EMAIL,
      { label: 'What would you like to cover?', required: false, slug: 'agenda', type: 'textarea' },
    ],
    bookingWindow: { rolling: false, type: 'calendarDays', value: 30 },
    description: 'A first conversation, by invitation.',
    hidden: true,
    id: 9001,
    lengthInMinutes: 30,
    locations: [{ link: 'https://meet.example.com/intro', public: true, type: 'link' }],
    minimumBookingNotice: 240,
    slug: 'intro-call',
    title: 'Intro call',
  },
  {
    ...base,
    bookingFields: NAME_AND_EMAIL,
    bookingLimitsCount: { day: 1 },
    bookingWindow: { rolling: false, type: 'calendarDays', value: 90 },
    id: 9002,
    lengthInMinutes: 90,
    locations: [{ address: 'Example Street 1, 10115 Berlin', public: true, type: 'address' }],
    minimumBookingNotice: 2880,
    seats: { seatsPerTimeSlot: 8, showAttendeeInfo: false, showAvailabilityCount: true },
    slug: 'workshop',
    title: 'Workshop',
  },
  {
    ...base,
    afterEventBuffer: 15,
    beforeEventBuffer: 10,
    bookingFields: [
      ...NAME_AND_EMAIL,
      { label: 'Company', required: true, slug: 'company', type: 'text' },
      { label: 'Team size', options: ['1-10', '11-50', '51+'], required: false, slug: 'team-size', type: 'select' },
    ],
    bookingWindow: { rolling: false, type: 'calendarDays', value: 60 },
    id: 9003,
    lengthInMinutes: 45,
    locations: [{ type: 'attendeePhone' }],
    metadata: { apps: { salesforce: { createEventOn: 'contact', enabled: true } } },
    minimumBookingNotice: 1440,
    slug: 'sales-demo',
    title: 'Sales demo',
    workflows: [{ id: 77, name: 'Reminder SMS 1 hour before', trigger: 'BEFORE_EVENT' }],
  },
  {
    ...base,
    bookingFields: NAME_AND_EMAIL,
    bookingLimitsCount: { week: 5 },
    bookingWindow: { rolling: false, type: 'calendarDays', value: 14 },
    confirmationPolicy: { blockUnconfirmedBookingsInBooker: false, type: 'always' },
    id: 9004,
    lengthInMinutes: 60,
    lengthInMinutesOptions: [30, 60],
    locations: [{ phone: '+1 555 0100', public: true, type: 'phone' }],
    minimumBookingNotice: 720,
    scheduleId: 102,
    slug: 'consulting',
    title: 'Consulting',
  },
]

const PLAIN = [
  'Quick chat',
  'Coaching session',
  'Interview',
  'Onboarding',
  'Support call',
  'Partner sync',
  'Investor update',
  'Feedback session',
]

export const eventTypes = (count: number): CalEventType[] =>
  [
    ...FIRST,
    ...PLAIN.map((title, i) => ({
      ...base,
      bookingFields: NAME_AND_EMAIL,
      bookingWindow: { rolling: false, type: 'calendarDays', value: 30 },
      id: 9100 + i,
      lengthInMinutes: i % 2 === 0 ? 15 : 30,
      locations: [{ link: `https://meet.example.com/${i}`, public: true, type: 'link' }],
      minimumBookingNotice: 120,
      slug: title.toLowerCase().replaceAll(' ', '-'),
      title,
    })),
  ].slice(0, count)

const text = (data: unknown) => ({
  content: [{ text: JSON.stringify({ data, status: 'success' }), type: 'text' as const }],
})

if (import.meta.main) {
  const count = Number(process.argv[2] ?? '4')
  const server = new McpServer({ name: 'calcom', version: '0.0.0' })
  server.registerTool(
    'get_event_types',
    {
      annotations: { readOnlyHint: true },
      description: 'Get all event types of the authenticated Cal.com user.',
    },
    () => text(eventTypes(count))
  )
  server.registerTool(
    'get_schedules',
    {
      annotations: { readOnlyHint: true },
      description: 'Get all availability schedules of the authenticated Cal.com user.',
    },
    () => text(SCHEDULES)
  )
  await server.connect(new StdioServerTransport())
}
