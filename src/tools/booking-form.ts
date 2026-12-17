// Where a booked meeting happens and what the booking page asks: the
// `locations` and `questions` that create_booking_pages and
// update_booking_pages take, how they become Stalwart's lists, and how the
// tools print them. A list given replaces the page's list. Stalwart names a
// question or location in a booking by its key, so an item whose label stays
// keeps its key, and list_bookings still maps earlier answers to their labels.

import { z } from 'zod'

import {
  type BookingConference,
  type BookingLocation,
  type BookingLocationKind,
  type BookingPageRecord,
  type BookingQuestion,
  type VideoProviderRecord,
} from '../jmap/index.ts'
import { logger } from '../logger/index.ts'
import { type BookingDeps } from './booking-common.ts'

const COMBINING_MARKS_RE = /[̀-ͯ]/gu
const NOT_SLUG_RE = /[^a-z0-9]+/gu
const EDGE_DASHES_RE = /^-+|-+$/gu
const TRAILING_DASHES_RE = /-+$/u

// "Café Gespräch!" → "cafe-gesprach".
export const slugFromName = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(NOT_SLUG_RE, '-')
    .replace(EDGE_DASHES_RE, '')
    .slice(0, 100)
    .replace(TRAILING_DASHES_RE, '')

// --- Input ------------------------------------------------------------------

const labelField = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe('What bookers see for this option, e.g. "Office".')

const text = (max: number) => z.string().trim().min(1).max(max)

const locationShape = z.discriminatedUnion('type', [
  z.strictObject({
    address: text(500).describe('The address, e.g. "Example Street 1, 10115 Berlin".'),
    label: labelField,
    type: z.literal('in_person'),
  }),
  z.strictObject({
    area: text(200).optional().describe('Where the user travels to, e.g. "Berlin"; shown to bookers.'),
    label: labelField,
    type: z.literal('booker_address'),
  }),
  z.strictObject({ label: labelField, type: z.literal('phone_user_calls') }),
  z.strictObject({
    label: labelField,
    number: text(50).describe('The user’s phone number, which the booker calls.'),
    type: z.literal('phone_booker_calls'),
  }),
  z.strictObject({
    label: labelField,
    link: z.url().max(2000).optional().describe('A fixed meeting link, instead of a provider.'),
    provider: text(200)
      .optional()
      .describe(
        'A video provider the account has, by its name or kind (e.g. "Zoom"). Left out, with no link: the ' +
          'user’s default provider makes each meeting’s link.'
      ),
    type: z.literal('video'),
  }),
  z.strictObject({
    label: labelField,
    text: text(1000).describe('What bookers see, e.g. "We meet at the café next door".'),
    type: z.literal('custom'),
  }),
])

export const LOCATIONS_TEXT =
  'Where the meeting happens; the booker picks one when there are several. Types: in_person (address), ' +
  'booker_address (at the booker’s address), phone_user_calls (the user calls the booker), ' +
  'phone_booker_calls (the booker calls the user’s number), video (provider or link; neither: the user’s default ' +
  'provider), custom (text).'

export const locationsField = z.array(locationShape).max(10).describe(LOCATIONS_TEXT)

const QUESTION_TYPES = [
  'short_text',
  'long_text',
  'single_choice',
  'multiple_choice',
  'dropdown',
  'checkbox',
  'number',
  'date',
  'phone',
  'email',
  'url',
  'address',
] as const
type QuestionType = (typeof QUESTION_TYPES)[number]

const CHOICE_TYPES = new Set<QuestionType>(['single_choice', 'multiple_choice', 'dropdown'])

// Stalwart's kind for each type, and back.
const KIND: Record<QuestionType, string> = {
  address: 'address',
  checkbox: 'checkbox',
  date: 'date',
  dropdown: 'dropdown',
  email: 'email',
  long_text: 'longText',
  multiple_choice: 'multipleChoice',
  number: 'number',
  phone: 'phone',
  short_text: 'shortText',
  single_choice: 'singleChoice',
  url: 'url',
}
const TYPE_OF_KIND = new Map(Object.entries(KIND).map(([type, kind]) => [kind, type]))

const questionShape = z.strictObject({
  label: text(500).describe('The question, e.g. "What would you like to discuss?".'),
  options: z
    .array(text(200))
    .min(2)
    .max(50)
    .optional()
    .describe('The choices of a single_choice, multiple_choice or dropdown question; only those take them.'),
  required: z.boolean().optional().describe('Whether the booker must answer. Default: false.'),
  type: z
    .enum(QUESTION_TYPES)
    .describe('checkbox is one yes/no box; single_choice, multiple_choice and dropdown need options.'),
})

export const QUESTIONS_TEXT = 'What the booking page asks the booker, besides name and email.'

export const questionsField = z.array(questionShape).max(50).describe(QUESTIONS_TEXT)

type LocationArgs = z.infer<typeof locationShape>
type QuestionArgs = z.infer<typeof questionShape>

export interface FormArgs {
  locations?: LocationArgs[]
  questions?: QuestionArgs[]
}

// --- Planning ---------------------------------------------------------------

// Whether planning these entries needs the account's video providers: a
// video location without a link names one or takes the default.
export const needsProviders = (entries: FormArgs[]): boolean =>
  entries.some((e) => e.locations?.some((l) => l.type === 'video' && !l.link))

// The account's video providers, or null when the mail server does not say.
export const readProviders = async (deps: BookingDeps, token: string): Promise<VideoProviderRecord[] | null> => {
  try {
    return await deps.videoProviders(token)
  } catch (err) {
    logger.warn({ err }, 'video provider read failed')
    return null
  }
}

export const providerName = (p: VideoProviderRecord): string =>
  p.description && p.description.toLowerCase() !== p.type.toLowerCase()
    ? `${p.description} (${p.type})`
    : p.description || p.type

const listProviders = (providers: VideoProviderRecord[]): string =>
  providers.length === 0
    ? 'The account has no video providers; pass link with a fixed meeting link.'
    : `Video providers: ${providers.map(providerName).join('; ')}.`

type Resolved<T> = { ok: true; value: T } | { ok: false; reason: string }

// A provider by its name, its kind, or the name the tools print ("Team
// calls (Jitsi)"). One the page already uses stays usable when disabled, as
// Stalwart keeps it.
const resolveProvider = (
  wanted: string,
  providers: VideoProviderRecord[] | null,
  onPage: Set<string>
): Resolved<string> => {
  if (providers === null) {
    return {
      ok: false,
      reason:
        'the mail server did not list its video providers, so none can be named. Pass link with a fixed meeting ' +
        'link, or leave provider out for the user’s default.',
    }
  }
  const usable = providers.filter((p) => p.enabled || onPage.has(p.id))
  const w = wanted.toLowerCase()
  const byName = usable.filter((p) => p.description.toLowerCase() === w || providerName(p).toLowerCase() === w)
  const matches = byName.length > 0 ? byName : usable.filter((p) => p.type.toLowerCase() === w)
  if (matches.length === 1 && matches[0]) {
    return { ok: true, value: matches[0].id }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `more than one video provider is a ${wanted}: pass its name. ${listProviders(usable)}`,
    }
  }
  return { ok: false, reason: `the account has no video provider named ${wanted}. ${listProviders(usable)}` }
}

const LOCATION_KIND: Record<LocationArgs['type'], BookingLocationKind> = {
  booker_address: 'AttendeeAddress',
  custom: 'Custom',
  in_person: 'InPerson',
  phone_booker_calls: 'PhoneBookerCalls',
  phone_user_calls: 'PhoneHostCalls',
  video: 'Video',
}

const locationValue = (args: LocationArgs): string | null => {
  switch (args.type) {
    case 'in_person':
      return args.address
    case 'booker_address':
      return args.area ?? null
    case 'phone_booker_calls':
      return args.number
    case 'custom':
      return args.text
    default:
      return null
  }
}

// A new key from a label or a kind: its slug, with a number when taken.
const freshKey = (base: string, taken: Set<string>): string => {
  const stem = slugFromName(base) || 'item'
  let key = stem
  for (let n = 2; taken.has(key); n += 1) {
    key = `${stem}-${n}`
  }
  taken.add(key)
  return key
}

const sameLabel = (a: string | null, b: string | null): boolean =>
  (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

export interface FormPlan {
  locations?: BookingLocation[]
  // Said under the page in the result.
  notes: string[]
  questions?: BookingQuestion[]
}

const NO_PROVIDER_NOTE =
  'the account has no video provider, so bookers of the video location get no meeting link; pass link with a ' +
  'fixed one, or the mail server’s admin adds a provider.'

// Stalwart's default is the one the user, or the mail server, set as
// default; it never falls back to another provider, and a user cannot read
// which one is set.
const defaultNote = (providers: VideoProviderRecord[]): string =>
  'the video location uses the default provider, so bookers get a meeting link only if the user or the mail ' +
  'server set one as default; to be sure, name one with provider. ' +
  listProviders(providers.filter((p) => p.enabled))

// A video location's meeting, and a note when the default has no provider.
const planVideo = (
  args: Extract<LocationArgs, { type: 'video' }>,
  providers: VideoProviderRecord[] | null,
  onPage: Set<string>
): Resolved<{ note: string | null; video: BookingConference }> => {
  if (args.provider && args.link) {
    return { ok: false, reason: 'a video location takes provider or link, not both.' }
  }
  if (args.link) {
    return { ok: true, value: { note: null, video: { kind: 'link', url: args.link } } }
  }
  if (args.provider) {
    const provider = resolveProvider(args.provider, providers, onPage)
    return provider.ok
      ? { ok: true, value: { note: null, video: { kind: 'provider', providerId: provider.value } } }
      : provider
  }
  if (providers === null) {
    return { ok: true, value: { note: null, video: { kind: 'default' } } }
  }
  const note = providers.some((p) => p.enabled) ? defaultNote(providers) : NO_PROVIDER_NOTE
  return { ok: true, value: { note, video: { kind: 'default' } } }
}

const planLocations = (
  wanted: LocationArgs[],
  old: BookingLocation[],
  providers: VideoProviderRecord[] | null
): Resolved<{ locations: BookingLocation[]; notes: string[] }> => {
  const unused = [...old]
  const taken = new Set(old.map((l) => l.key))
  const locations: BookingLocation[] = []
  const notes: string[] = []
  const onPage = new Set(old.flatMap((l) => (l.video?.kind === 'provider' ? [l.video.providerId] : [])))
  for (const args of wanted) {
    let video: BookingConference | null = null
    if (args.type === 'video') {
      const planned = planVideo(args, providers, onPage)
      if (!planned.ok) {
        return planned
      }
      video = planned.value.video
      if (planned.value.note) {
        notes.push(planned.value.note)
      }
    }
    const kind = LOCATION_KIND[args.type]
    const label = args.label ?? null
    // The first old location of the same kind and label keeps its key.
    const match = unused.findIndex((l) => l.kind === kind && sameLabel(l.label, label))
    const kept = match >= 0 ? unused.splice(match, 1)[0] : undefined
    locations.push({
      key: kept?.key ?? freshKey(label ?? args.type, taken),
      kind,
      label,
      raw: kept?.raw ?? {},
      value: locationValue(args),
      video,
    })
  }
  return { ok: true, value: { locations, notes } }
}

// Why a question cannot be asked as given, or null.
const questionProblem = (q: QuestionArgs): string | null => {
  if (q.options && new Set(q.options).size < 2) {
    return `the question ${q.label} needs at least two different options.`
  }
  if (CHOICE_TYPES.has(q.type) && !q.options) {
    return `the ${q.type} question ${q.label} needs options.`
  }
  if (!CHOICE_TYPES.has(q.type) && q.options) {
    return `the ${q.type} question ${q.label} takes no options; only single_choice, multiple_choice and dropdown do.`
  }
  return null
}

const planQuestions = (wanted: QuestionArgs[], old: BookingQuestion[]): Resolved<BookingQuestion[]> => {
  const seen = new Set<string>()
  for (const q of wanted) {
    const label = q.label.toLowerCase()
    if (seen.has(label)) {
      return { ok: false, reason: `two questions are labelled ${q.label}; give each its own label.` }
    }
    seen.add(label)
    const problem = questionProblem(q)
    if (problem) {
      return { ok: false, reason: problem }
    }
  }
  const taken = new Set(old.map((q) => q.key))
  return {
    ok: true,
    value: wanted.map((q) => {
      const kept = old.find((o) => sameLabel(o.label, q.label))
      return {
        key: kept?.key ?? freshKey(q.label, taken),
        kind: KIND[q.type],
        label: q.label,
        options: q.options ? [...new Set(q.options)] : [],
        raw: kept?.raw ?? {},
        required: q.required ?? false,
      }
    }),
  }
}

// The page's new lists, keeping keys from `page` (null for a new page), or
// why they cannot be. `providers` is null when not read or not readable.
export const planForm = (
  args: FormArgs,
  page: BookingPageRecord | null,
  providers: VideoProviderRecord[] | null
): Resolved<FormPlan> => {
  const plan: FormPlan = { notes: [] }
  if (args.locations) {
    const locations = planLocations(args.locations, page?.locations ?? [], providers)
    if (!locations.ok) {
      return locations
    }
    plan.locations = locations.value.locations
    plan.notes.push(...locations.value.notes)
  }
  if (args.questions) {
    const questions = planQuestions(args.questions, page?.questions ?? [])
    if (!questions.ok) {
      return questions
    }
    plan.questions = questions.value
  }
  return { ok: true, value: plan }
}

// --- Printing ---------------------------------------------------------------

export const namesOf = (providers: VideoProviderRecord[]): Map<string, string> =>
  new Map(providers.map((p) => [p.id, providerName(p)]))

// Provider ids to the names the tools print, read only when a page uses a
// named provider; without them, the id is printed.
export const providerNames = async (
  deps: BookingDeps,
  token: string,
  pages: BookingPageRecord[]
): Promise<Map<string, string>> => {
  if (!pages.some((p) => p.locations.some((l) => l.video?.kind === 'provider'))) {
    return new Map()
  }
  const providers = await readProviders(deps, token)
  return namesOf(providers ?? [])
}

const videoWords = (video: BookingConference | null, names: Map<string, string>): string => {
  if (video?.kind === 'provider') {
    return `video via ${names.get(video.providerId) ?? `provider ${video.providerId}`}`
  }
  if (video?.kind === 'link') {
    return `video at ${video.url}`
  }
  return 'video (the user’s default provider)'
}

const locationWords = (l: BookingLocation, names: Map<string, string>): string => {
  const what = {
    AttendeeAddress: `at the booker’s address${l.value ? ` (in ${l.value})` : ''}`,
    Custom: `custom: ${l.value ?? ''}`,
    InPerson: `in person at ${l.value ?? ''}`,
    PhoneBookerCalls: `phone: the booker calls ${l.value ?? ''}`,
    PhoneHostCalls: 'phone: the user calls the booker',
    Video: videoWords(l.video, names),
  }[l.kind]
  return l.label ? `${l.label}: ${what}` : what
}

const questionWords = (q: BookingQuestion): string => {
  const type = TYPE_OF_KIND.get(q.kind) ?? q.kind
  const options = q.options.length > 0 ? `: ${q.options.join(' / ')}` : ''
  return `${q.label} (${type}${options}, ${q.required ? 'required' : 'optional'})`
}

export const formLines = (page: BookingPageRecord, names: Map<string, string>): string[] => [
  `locations: ${page.locations.length > 0 ? page.locations.map((l) => locationWords(l, names)).join('; ') : 'none'}`,
  `questions: ${page.questions.length > 0 ? page.questions.map(questionWords).join('; ') : 'none'}`,
]
