import { describe, expect, test } from 'bun:test'

import { type BookingQuestion, type VideoProviderRecord } from '../jmap/index.ts'
import { needsProviders, planForm } from './booking-form.ts'
import { page } from './booking-test-fixtures.ts'

const zoom: VideoProviderRecord = { description: 'Company Zoom', enabled: true, id: 'v1', type: 'Zoom' }
const jitsi: VideoProviderRecord = { description: 'Team calls', enabled: true, id: 'v2', type: 'Jitsi' }
const off: VideoProviderRecord = { description: 'Old Jitsi', enabled: false, id: 'v3', type: 'Jitsi' }

const question = (over: Partial<BookingQuestion>): BookingQuestion => ({
  key: 'topic',
  kind: 'shortText',
  label: 'Topic',
  options: [],
  raw: {},
  required: false,
  ...over,
})

describe('planForm questions', () => {
  test('a question whose label stays keeps its key and the fields the tools do not set', () => {
    const old = page({
      questions: [
        question({
          key: 'q-topic',
          label: 'Topic',
          raw: { help: 'One line', key: 'q-topic', placeholder: 'e.g. pricing' },
        }),
        question({ key: 'company', label: 'Company' }),
      ],
    })
    const plan = planForm(
      {
        questions: [
          { label: 'What would you like to discuss?', required: true, type: 'long_text' },
          { label: 'topic', type: 'short_text' },
        ],
      },
      old,
      null
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) {
      return
    }
    expect(plan.value.questions).toEqual([
      {
        key: 'what-would-you-like-to-discuss',
        kind: 'longText',
        label: 'What would you like to discuss?',
        options: [],
        raw: {},
        required: true,
      },
      {
        key: 'q-topic',
        kind: 'shortText',
        label: 'topic',
        options: [],
        raw: { help: 'One line', key: 'q-topic', placeholder: 'e.g. pricing' },
        required: false,
      },
    ])
  })

  test('a new key never takes one the page has, also one of a question being removed', () => {
    const old = page({ questions: [question({ key: 'topic', label: 'Subject' })] })
    const plan = planForm({ questions: [{ label: 'Topic', type: 'short_text' }] }, old, null)
    expect(plan.ok && plan.value.questions?.[0]?.key).toBe('topic-2')
  })

  test('choice questions need options, others refuse them, and labels are unique', () => {
    expect(planForm({ questions: [{ label: 'Size', type: 'dropdown' }] }, null, null)).toEqual({
      ok: false,
      reason: 'the dropdown question Size needs options.',
    })
    const withOptions = planForm({ questions: [{ label: 'Age', options: ['a', 'b'], type: 'number' }] }, null, null)
    expect(withOptions.ok).toBe(false)
    const twice = planForm(
      {
        questions: [
          { label: 'Topic', type: 'short_text' },
          { label: 'topic', type: 'long_text' },
        ],
      },
      null,
      null
    )
    expect(twice).toEqual({ ok: false, reason: 'two questions are labelled topic; give each its own label.' })
    const choice = planForm(
      { questions: [{ label: 'Size', options: ['1-10', '11-50', '1-10'], type: 'single_choice' }] },
      null,
      null
    )
    expect(choice.ok && choice.value.questions?.[0]).toMatchObject({ kind: 'singleChoice', options: ['1-10', '11-50'] })
    expect(planForm({ questions: [{ label: 'Pick', options: ['A', 'A'], type: 'dropdown' }] }, null, null)).toEqual({
      ok: false,
      reason: 'the question Pick needs at least two different options.',
    })
  })

  test('an empty list removes every question; no list leaves them', () => {
    const plan = planForm({ questions: [] }, page(), null)
    expect(plan.ok && plan.value.questions).toEqual([])
    const none = planForm({}, page(), null)
    expect(none.ok && none.value.questions).toBeUndefined()
  })
})

describe('planForm locations', () => {
  test('each location type becomes Stalwart’s, and one of the same type and label keeps its key', () => {
    const old = page({
      locations: [
        {
          key: 'office',
          kind: 'InPerson',
          label: null,
          raw: { showBeforeBooking: false },
          value: 'Old St 1',
          video: null,
        },
        { key: 'call', kind: 'PhoneHostCalls', label: null, raw: {}, value: null, video: null },
      ],
    })
    const plan = planForm(
      {
        locations: [
          { address: 'New St 2', type: 'in_person' },
          { area: 'Berlin', type: 'booker_address' },
          { number: '+49 30 1234567', type: 'phone_booker_calls' },
          { label: 'Video', link: 'https://meet.example.com/alex', type: 'video' },
          { text: 'The café next door', type: 'custom' },
        ],
      },
      old,
      null
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) {
      return
    }
    expect(plan.value.locations).toEqual([
      {
        key: 'office',
        kind: 'InPerson',
        label: null,
        raw: { showBeforeBooking: false },
        value: 'New St 2',
        video: null,
      },
      { key: 'booker-address', kind: 'AttendeeAddress', label: null, raw: {}, value: 'Berlin', video: null },
      {
        key: 'phone-booker-calls',
        kind: 'PhoneBookerCalls',
        label: null,
        raw: {},
        value: '+49 30 1234567',
        video: null,
      },
      {
        key: 'video',
        kind: 'Video',
        label: 'Video',
        raw: {},
        value: null,
        video: { kind: 'link', url: 'https://meet.example.com/alex' },
      },
      { key: 'custom', kind: 'Custom', label: null, raw: {}, value: 'The café next door', video: null },
    ])
  })

  test('two unlabelled locations of one type keep their keys in order', () => {
    const old = page({
      locations: [
        { key: 'a', kind: 'InPerson', label: null, raw: {}, value: 'One', video: null },
        { key: 'b', kind: 'InPerson', label: null, raw: {}, value: 'Two', video: null },
      ],
    })
    const plan = planForm(
      {
        locations: [
          { address: 'One', type: 'in_person' },
          { address: 'Two', type: 'in_person' },
          { address: 'Three', type: 'in_person' },
        ],
      },
      old,
      null
    )
    expect(plan.ok && plan.value.locations?.map((l) => l.key)).toEqual(['a', 'b', 'in-person'])
  })

  test('a provider by name or kind; one the account does not have is refused, naming those it has', () => {
    const byName = planForm({ locations: [{ provider: 'team calls', type: 'video' }] }, null, [zoom, jitsi, off])
    expect(byName.ok && byName.value.locations?.[0]?.video).toEqual({ kind: 'provider', providerId: 'v2' })
    const byKind = planForm({ locations: [{ provider: 'zoom', type: 'video' }] }, null, [zoom, jitsi, off])
    expect(byKind.ok && byKind.value.locations?.[0]?.video).toEqual({ kind: 'provider', providerId: 'v1' })
    expect(planForm({ locations: [{ provider: 'Teams', type: 'video' }] }, null, [zoom, jitsi, off])).toEqual({
      ok: false,
      reason:
        'the account has no video provider named Teams. Video providers: Company Zoom (Zoom); Team calls (Jitsi).',
    })
    expect(planForm({ locations: [{ provider: 'Old Jitsi', type: 'video' }] }, null, [off])).toEqual({
      ok: false,
      reason:
        'the account has no video provider named Old Jitsi. The account has no video providers; pass link with a fixed meeting link.',
    })
    // The name the tools print resolves too.
    const printed = planForm({ locations: [{ provider: 'Team calls (Jitsi)', type: 'video' }] }, null, [jitsi])
    expect(printed.ok && printed.value.locations?.[0]?.video).toEqual({ kind: 'provider', providerId: 'v2' })
    // A disabled provider the page already uses stays, as Stalwart keeps it.
    const kept = planForm(
      { locations: [{ provider: 'Old Jitsi', type: 'video' }] },
      page({
        locations: [
          { key: 'v', kind: 'Video', label: null, raw: {}, value: null, video: { kind: 'provider', providerId: 'v3' } },
        ],
      }),
      [off]
    )
    expect(kept.ok && kept.value.locations?.[0]).toMatchObject({ key: 'v', video: { providerId: 'v3' } })
    const unread = planForm({ locations: [{ provider: 'Zoom', type: 'video' }] }, null, null)
    expect(unread.ok).toBe(false)
    const two = planForm({ locations: [{ provider: 'Jitsi', type: 'video' }] }, null, [
      jitsi,
      { ...jitsi, description: 'Other', id: 'v4' },
    ])
    expect(two.ok).toBe(false)
  })

  test('the default provider, with a note when the account has none', () => {
    const withOne = planForm({ locations: [{ type: 'video' }] }, null, [zoom])
    expect(withOne.ok && withOne.value.locations?.[0]?.video).toEqual({ kind: 'default' })
    // Stalwart takes only a provider set as default, which a user cannot read.
    expect(withOne.ok && withOne.value.notes).toEqual([
      'the video location uses the default provider, so bookers get a meeting link only if the user or the ' +
        'mail server set one as default; to be sure, name one with provider. Video providers: Company Zoom (Zoom).',
    ])
    const without = planForm({ locations: [{ type: 'video' }] }, null, [])
    expect(without.ok && without.value.notes[0]).toStartWith('the account has no video provider')
  })

  test('provider and link together are refused', () => {
    expect(
      planForm({ locations: [{ link: 'https://meet.example.com/x', provider: 'Zoom', type: 'video' }] }, null, [zoom])
    ).toEqual({ ok: false, reason: 'a video location takes provider or link, not both.' })
  })

  test('providers are read only for a video location without a link', () => {
    expect(needsProviders([{ locations: [{ link: 'https://meet.example.com/x', type: 'video' }] }])).toBe(false)
    expect(needsProviders([{ questions: [] }, { locations: [{ type: 'video' }] }])).toBe(true)
  })
})
