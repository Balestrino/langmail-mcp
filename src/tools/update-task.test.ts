import { describe, expect, test } from 'bun:test'

import { CalDavError, type MoveEventOutcome } from '../caldav/client.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { parseTodos } from '../ical/index.ts'
import { type UpdateTaskDeps, updateTask, updateTaskInput } from './update-task.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const LISTS: CalendarSummary[] = [
  { components: ['VTODO'], displayName: 'Reminders', url: 'https://dav.example.com/cal/me/reminders/' },
  { components: ['VTODO'], displayName: 'Work', url: 'https://dav.example.com/cal/me/work/' },
]
const [REMINDERS, WORK] = LISTS as [CalendarSummary, CalendarSummary]

const todo = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', ...lines, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n')

// What the fake server fails: `update` refuses the series, `updateBreaks`
// breaks off after storing it.
interface Fail {
  create?: boolean
  createBreaks?: boolean
  delete?: boolean
  update?: boolean
  updateBreaks?: boolean
}

const store = (
  initial: Record<string, Record<string, string>>,
  moveOutcome?: MoveEventOutcome | Error,
  fail: Fail = {}
) => {
  const objects = new Map<string, CalendarObject[]>()
  for (const [list, byName] of Object.entries(initial)) {
    objects.set(
      list,
      Object.entries(byName).map(([name, data]) => ({ data, etag: '"1"', url: `${list}${name}` }))
    )
  }
  const writes: string[] = []
  let version = 1
  let created = 0
  const deps: UpdateTaskDeps = {
    createTask: ({ calendarUrl, ical }) => {
      writes.push(`create ${calendarUrl}`)
      if (fail.create) {
        return Promise.reject(new CalDavError(500, 'refused'))
      }
      if (fail.createBreaks) {
        return Promise.reject(new Error('timed out'))
      }
      created += 1
      const url = `${calendarUrl}new-${created}.ics`
      objects.set(calendarUrl, [...(objects.get(calendarUrl) ?? []), { data: ical, etag: '"1"', url }])
      return Promise.resolve(url)
    },
    deleteTask: ({ url }) => {
      writes.push(`delete ${url}`)
      if (fail.delete) {
        return Promise.reject(new Error('500'))
      }
      for (const [list, held] of objects) {
        objects.set(
          list,
          held.filter((o) => o.url !== url)
        )
      }
      return Promise.resolve()
    },
    fetchTasks: ({ calendarUrl }) => Promise.resolve(structuredClone(objects.get(calendarUrl) ?? [])),
    listTaskLists: () => Promise.resolve(LISTS),
    moveTask: ({ destination, url }) => {
      writes.push(`move ${url} -> ${destination}`)
      if (moveOutcome instanceof Error) {
        return Promise.reject(moveOutcome)
      }
      if (moveOutcome) {
        return Promise.resolve(moveOutcome)
      }
      for (const [list, held] of objects) {
        const found = held.find((o) => o.url === url)
        if (found) {
          objects.set(
            list,
            held.filter((o) => o !== found)
          )
          const to = destination.slice(0, destination.lastIndexOf('/') + 1)
          objects.set(to, [...(objects.get(to) ?? []), { ...found, url: destination }])
        }
      }
      return Promise.resolve({ kind: 'moved' })
    },
    resolveTimeZone: () => Promise.resolve('Europe/Berlin'),
    updateTask: ({ etag, ical, url }) => {
      writes.push(`update ${url}`)
      if (fail.update) {
        return Promise.reject(new CalDavError(500, 'refused'))
      }
      for (const list of objects.values()) {
        const found = list.find((o) => o.url === url)
        if (found) {
          if (found.etag !== etag) {
            return Promise.reject(new CalDavError(412, 'precondition failed'))
          }
          version += 1
          found.data = ical
          found.etag = `"${version}"`
        }
      }
      return fail.updateBreaks ? Promise.reject(new Error('timed out')) : Promise.resolve()
    },
  }
  const stored = (uid: string) =>
    [...objects.entries()].flatMap(([list, held]) =>
      held.filter((o) => parseTodos(o.data).some((t) => t.uid === uid)).map((o) => ({ list, object: o }))
    )
  return { deps, objects, stored, writes }
}

const run = (deps: UpdateTaskDeps, args: Record<string, unknown>) =>
  updateTask(deps, { args: updateTaskInput.parse(args), now: NOW, token: 't' })

const textOf = (result: { content: { text: string }[] }): string => result.content[0]?.text ?? ''

const fixture = (moveOutcome?: MoveEventOutcome | Error, fail?: Fail) =>
  store(
    {
      [REMINDERS.url]: {
        'dentist.ics': todo(
          'UID:dentist',
          'SUMMARY:Call the dentist',
          'DUE;VALUE=DATE:20261210',
          'X-APPLE-SORT-ORDER:1',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
          'END:VALARM'
        ),
        'rent.ics': todo(
          'UID:rent',
          'SUMMARY:Pay rent',
          'DTSTART;VALUE=DATE:20261201',
          'DUE;VALUE=DATE:20261201',
          'RRULE:FREQ=MONTHLY'
        ),
        'sync.ics': todo(
          'UID:sync',
          'SUMMARY:Team-sync prep',
          'DTSTART;VALUE=DATE:20261210',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;BYDAY=TH'
        ),
        'shared.ics': todo('UID:shared', 'SUMMARY:Review the budget', 'ORGANIZER:mailto:lead@example.com'),
        'twin.ics': todo('UID:twin', 'SUMMARY:Twin'),
      },
      [WORK.url]: {
        'twin.ics': todo('UID:twin', 'SUMMARY:Twin'),
      },
    },
    moveOutcome,
    fail
  )

describe('update_task', () => {
  test('changes the due date and priority, and names the alert the task keeps', async () => {
    const { deps, stored, writes } = fixture()
    const result = await run(deps, { due: '2026-12-14', id: 'dentist', priority: 'high' })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toBe(
      [
        'Task "Call the dentist" updated in the list Reminders.',
        'due: 2026-12-14',
        'priority: high',
        'alert: 2026-12-10T09:00:00 (Europe/Berlin) (unchanged; pass remindAt to move it)',
        'id: dentist',
      ].join('\n')
    )
    expect(writes).toEqual([`update ${REMINDERS.url}dentist.ics`])
    const data = stored('dentist')[0]?.object.data ?? ''
    expect(parseTodos(data)[0]).toMatchObject({ due: '2026-12-14', priority: 1 })
    expect(data).toContain('X-APPLE-SORT-ORDER:1')
  })

  test('removes the due date and the alert', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { due: 'none', id: 'dentist', remindAt: 'none' })
    expect(textOf(result)).toBe(
      ['Task "Call the dentist" updated in the list Reminders.', 'due: none', 'alert: none', 'id: dentist'].join('\n')
    )
    const data = stored('dentist')[0]?.object.data ?? ''
    expect(data).not.toContain('DUE')
    expect(data).not.toContain('VALARM')
  })

  test('an alert time is read in the user’s zone, and a past one is flagged', async () => {
    const { deps } = fixture()
    const result = await run(deps, { id: 'dentist', remindAt: '2026-12-01T09:00:00' })
    expect(textOf(result)).toContain(
      'alert: 2026-12-01T09:00:00 (Europe/Berlin) — already passed, so it will not alert'
    )
  })

  test('moves a task to another list by name, after the change', async () => {
    const { deps, stored, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'work', title: 'Call the clinic' })
    expect(textOf(result)).toStartWith('Task "Call the clinic" updated and moved from Reminders to the list Work.')
    expect(writes).toEqual([
      `update ${REMINDERS.url}dentist.ics`,
      `move ${REMINDERS.url}dentist.ics -> ${WORK.url}dentist.ics`,
    ])
    expect(stored('dentist')[0]?.list).toBe(WORK.url)
  })

  test('a move alone does not rewrite the task; by URL too', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: WORK.url })
    expect(textOf(result)).toBe('Task "Call the dentist" moved from Reminders to the list Work.\nid: dentist')
    expect(writes).toEqual([`move ${REMINDERS.url}dentist.ics -> ${WORK.url}dentist.ics`])
  })

  test('a move to the list it is in changes nothing', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'Reminders' })
    expect(textOf(result)).toStartWith('Task "Call the dentist" left as it was; it is in the list Reminders already.')
    expect(writes).toEqual([])
  })

  test('a list that does not exist names the task lists and changes nothing', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'Errands', title: 'x' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('No task list named "Errands". Nothing was changed.')
    expect(textOf(result)).toContain('1. Reminders')
    expect(textOf(result)).toContain('2. Work')
    expect(writes).toEqual([])
  })

  test('a refused move says so; the change stays', async () => {
    const { deps } = fixture({ kind: 'uidConflict' })
    const result = await run(deps, { id: 'dentist', list: 'Work', priority: 'low' })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toStartWith(
      'Task "Call the dentist" updated, but not moved to Work: the list Work already holds a task with this id. ' +
        'It is still in the list Reminders.'
    )
    const broke = await run(fixture(new Error('timeout')).deps, { id: 'dentist', list: 'Work' })
    expect(textOf(broke)).toContain('broke off and may or may not have happened')
  })

  test('an occurrence id changes the series', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { id: 'rent#2026-12-01', notes: 'Transfer by the 1st' })
    expect(textOf(result)).toStartWith('Task "Pay rent" updated')
    expect(parseTodos(stored('rent')[0]?.object.data ?? '')[0]?.description).toBe('Transfer by the 1st')
  })

  test('moving a repeating task’s due date prints its open occurrence’s new id, which complete_tasks takes', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { due: '2026-12-04', id: 'rent#2026-12-01', occurrences: 'this-and-following' })
    expect(textOf(result)).toContain('id: rent#2026-12-04 (its next occurrence moved, so this is its id now)')
    expect(stored('rent')[0]?.object.data).toContain('DTSTART;VALUE=DATE:20261204')
    expect(stored('rent')[0]?.object.data).toContain('RRULE:FREQ=MONTHLY')
  })

  test('a move alone is refused for an assigned task, and is an error when the server refuses it', async () => {
    const { deps, writes } = fixture()
    const assigned = await run(deps, { id: 'shared', list: 'Work' })
    expect(assigned.isError).toBe(true)
    expect(textOf(assigned)).toContain('is assigned')
    expect(writes).toEqual([])
    const refused = await run(fixture({ kind: 'forbidden' }).deps, { id: 'dentist', list: 'Work' })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('left as it was, but not moved to Work')
  })

  test('refusals change nothing', async () => {
    const { deps, writes } = fixture()
    const cases: [Record<string, unknown>, string][] = [
      [{ id: 'nope', title: 'x' }, 'No task with id nope.'],
      [{ id: 'shared', title: 'x' }, 'is assigned'],
      [{ id: 'twin', title: 'x' }, 'is in more than one list (Reminders, Work)'],
      [{ due: 'none', id: 'rent#2026-12-01' }, 'a repeating task needs a date to repeat from'],
      [{ due: '2026-12-04', id: 'rent#2026-12-01' }, 'repeats: pass occurrences: "this" to move only this occurrence'],
      [{ id: 'rent#2026-12-01', occurrences: 'this', title: 'x' }, 'pass due with it'],
      [
        { due: '2026-12-04', id: 'rent#2027-01-01', occurrences: 'this' },
        'Pass the open occurrence’s id, rent#2026-12-01',
      ],
      [{ id: 'dentist' }, 'Pass at least one of'],
    ]
    for (const [args, words] of cases) {
      const result = await run(deps, args)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(words)
    }
    expect(writes).toEqual([])
  })

  test('a task changed meanwhile is not overwritten', async () => {
    const { deps, objects } = fixture()
    const fetch = deps.fetchTasks
    deps.fetchTasks = async (p) => {
      const got = await fetch(p)
      for (const o of objects.get(p.calendarUrl) ?? []) {
        o.etag = '"changed"'
      }
      return got
    }
    const result = await run(deps, { id: 'dentist', title: 'x' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('changed meanwhile')
  })

  describe('a repeating task’s due date', () => {
    test('this: the occurrence becomes a task of its own, and the series goes on', async () => {
      const { deps, stored, writes } = fixture()
      const result = await run(deps, {
        due: '2026-12-14',
        id: 'sync#2026-12-10',
        occurrences: 'this',
        priority: 'high',
      })
      expect(textOf(result)).toBe(
        [
          'Task "Team-sync prep": this occurrence is now a task of its own in the list Reminders; the series goes on with sync#2026-12-17, due 2026-12-17.',
          'due: 2026-12-14',
          'priority: high',
          'id: sync#2026-12-10 (the moved occurrence, a task of its own now)',
        ].join('\n')
      )
      expect(writes).toEqual([`create ${REMINDERS.url}`, `update ${REMINDERS.url}sync.ics`])
      const [copy] = parseTodos(stored('sync#2026-12-10')[0]?.object.data ?? '')
      expect(copy).toMatchObject({ due: '2026-12-14', priority: 1, status: 'NEEDS-ACTION', uid: 'sync#2026-12-10' })
      expect(copy?.recurrence).toBeUndefined()
      const [series] = parseTodos(stored('sync')[0]?.object.data ?? '')
      expect(series).toMatchObject({ due: '2026-12-17', recurrence: 'FREQ=WEEKLY;BYDAY=TH' })
      // The series keeps its priority: the call's changes went to the occurrence.
      expect(series?.priority).toBeUndefined()
    })

    test('this with a list writes the occurrence there and leaves the series', async () => {
      const { deps, stored, writes } = fixture()
      await run(deps, { due: '2026-12-14', id: 'sync', list: 'Work', occurrences: 'this' })
      expect(writes).toEqual([`create ${WORK.url}`, `update ${REMINDERS.url}sync.ics`])
      expect(stored('sync#2026-12-10')[0]?.list).toBe(WORK.url)
      expect(stored('sync')[0]?.list).toBe(REMINDERS.url)
    })

    test('this: when the series cannot be written, the new task is deleted again', async () => {
      const { deps, stored, writes } = fixture(undefined, { update: true })
      const result = await run(deps, { due: '2026-12-14', id: 'sync', occurrences: 'this' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('Nothing was changed')
      expect(writes).toEqual([
        `create ${REMINDERS.url}`,
        `update ${REMINDERS.url}sync.ics`,
        `delete ${REMINDERS.url}new-1.ics`,
      ])
      expect(stored('sync#2026-12-10')).toEqual([])
      const twice = await run(fixture(undefined, { delete: true, update: true }).deps, {
        due: '2026-12-14',
        id: 'sync',
        occurrences: 'this',
      })
      expect(textOf(twice)).toContain('now shows twice')
    })

    test('this: when the series write breaks off, the new task is kept', async () => {
      const { deps, stored, writes } = fixture(undefined, { updateBreaks: true })
      const result = await run(deps, { due: '2026-12-14', id: 'sync', occurrences: 'this' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('may or may not have happened')
      expect(writes).toEqual([`create ${REMINDERS.url}`, `update ${REMINDERS.url}sync.ics`])
      expect(stored('sync#2026-12-10')).toHaveLength(1)
    })

    test('this: a refused write changes nothing; one that broke off says to check first', async () => {
      const refused = await run(fixture(undefined, { create: true }).deps, {
        due: '2026-12-14',
        id: 'sync',
        occurrences: 'this',
      })
      expect(textOf(refused)).toContain('Nothing was changed')
      const broke = fixture(undefined, { createBreaks: true })
      const result = await run(broke.deps, { due: '2026-12-14', id: 'sync', occurrences: 'this' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('may or may not have happened')
      expect(broke.writes).toEqual([`create ${REMINDERS.url}`])
    })

    test('this-and-following moves the series to the new day', async () => {
      const { deps, stored } = fixture()
      const result = await run(deps, { due: '2026-12-14', id: 'sync#2026-12-10', occurrences: 'this-and-following' })
      expect(textOf(result)).toContain('id: sync#2026-12-14 (its next occurrence moved, so this is its id now)')
      expect(parseTodos(stored('sync')[0]?.object.data ?? '')[0]).toMatchObject({
        due: '2026-12-14',
        recurrence: 'FREQ=WEEKLY;BYDAY=MO',
      })
    })

    test('a series that cannot move offers moving only this occurrence, if the user agrees', async () => {
      const { deps, objects, writes } = fixture()
      objects.get(REMINDERS.url)?.push({
        data: todo('UID:pos', 'SUMMARY:Review', 'DUE;VALUE=DATE:20261210', 'RRULE:FREQ=MONTHLY;BYDAY=TH;BYSETPOS=2'),
        etag: '"1"',
        url: `${REMINDERS.url}pos.ics`,
      })
      const result = await run(deps, { due: '2026-12-14', id: 'pos', occurrences: 'this-and-following' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('Moving only this occurrence (occurrences: "this") still works: ask the user')
      expect(writes).toEqual([])
    })

    test('a date that has a record of its own already is refused', async () => {
      const { deps, objects, writes } = fixture()
      objects.get(REMINDERS.url)?.push({
        data: todo('UID:sync#2026-12-14', 'SUMMARY:Team-sync prep', 'STATUS:COMPLETED'),
        etag: '"1"',
        url: `${REMINDERS.url}done.ics`,
      })
      const result = await run(deps, { due: '2026-12-14', id: 'sync', occurrences: 'this-and-following' })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('already has a record of its own')
      expect(writes).toEqual([])
    })

    test('each rule that cannot move says why in words', async () => {
      const { deps, objects } = fixture()
      const cases = [
        ['FREQ=MONTHLY;BYDAY=TH;BYSETPOS=2', 'by their position among several days'],
        ['FREQ=YEARLY;BYYEARDAY=344', 'counts days of the year'],
        ['FREQ=YEARLY;BYWEEKNO=50;BYDAY=TH', 'counts week numbers of the year'],
        [
          'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH',
          'repeats every 2 weeks on several days, and moving it there would carry Thursday into another week',
        ],
      ]
      for (const [i, [rule, why]] of cases.entries()) {
        objects.get(REMINDERS.url)?.push({
          data: todo(`UID:rule-${i}`, 'SUMMARY:Review', 'DUE;VALUE=DATE:20261210', `RRULE:${rule}`),
          etag: '"1"',
          url: `${REMINDERS.url}rule-${i}.ics`,
        })
        const result = await run(deps, { due: '2026-12-14', id: `rule-${i}`, occurrences: 'this-and-following' })
        expect(textOf(result)).toContain(why as string)
        expect(textOf(result)).toContain('occurrences: "this") still works')
      }
    })

    test('a move to whole days at a time, past the end, says so', async () => {
      const { deps, objects } = fixture()
      objects.get(REMINDERS.url)?.push({
        data: todo(
          'UID:review',
          'SUMMARY:Weekly review',
          'DTSTART;VALUE=DATE:20261210',
          'DUE;VALUE=DATE:20261210',
          'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270304'
        ),
        etag: '"1"',
        url: `${REMINDERS.url}review.ics`,
      })
      const result = await run(deps, { due: '2026-12-14T09:00:00', id: 'review', occurrences: 'this-and-following' })
      expect(textOf(result)).toBe(
        [
          'Task "Weekly review" updated in the list Reminders.',
          'due: 2026-12-14T09:00:00 (Europe/Berlin)',
          'repeats: now at a time of day',
          'repeats until: 2027-03-08 (moved, so as many occurrences are left as before)',
          'id: review#2026-12-14 (its next occurrence moved, so this is its id now)',
        ].join('\n')
      )
    })

    describe('on its last occurrence', () => {
      const plants = (deps: ReturnType<typeof fixture>) =>
        deps.objects.get(REMINDERS.url)?.push({
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VTODO',
            'UID:plants',
            'SUMMARY:Water the plants',
            'DTSTART;VALUE=DATE:20261212',
            'DUE;VALUE=DATE:20261212',
            'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20261219',
            'END:VTODO',
            'BEGIN:VTODO',
            'UID:plants',
            'RECURRENCE-ID;VALUE=DATE:20261212',
            'STATUS:COMPLETED',
            'END:VTODO',
            'END:VCALENDAR',
            '',
          ].join('\r\n'),
          etag: '"1"',
          url: `${REMINDERS.url}plants.ics`,
        })

      test('moves without occurrences, and the task stops repeating', async () => {
        const f = fixture()
        plants(f)
        const result = await run(f.deps, { due: '2026-12-21', id: 'plants#2026-12-19' })
        expect(textOf(result)).toBe(
          [
            'Task "Water the plants" updated in the list Reminders. It was the series’ last occurrence, so the task no longer repeats.',
            'due: 2026-12-21',
            'id: plants (a one-off task now)',
          ].join('\n')
        )
        // The record of the occurrence ticked off first, then the task.
        expect(f.writes).toEqual([`create ${REMINDERS.url}`, `update ${REMINDERS.url}plants.ics`])
        expect(parseTodos(f.stored('plants#2026-12-12')[0]?.object.data ?? '')[0]).toMatchObject({
          status: 'COMPLETED',
        })
        const [task] = parseTodos(f.stored('plants')[0]?.object.data ?? '')
        expect(task).toMatchObject({ due: '2026-12-21' })
        expect(task?.recurrence).toBeUndefined()
      })

      test('with a list, the records go to the list the task moves to', async () => {
        const f = fixture()
        plants(f)
        await run(f.deps, { due: '2026-12-21', id: 'plants', list: 'Work' })
        expect(f.writes[0]).toBe(`create ${WORK.url}`)
        expect(f.stored('plants#2026-12-12')[0]?.list).toBe(WORK.url)
        expect(f.stored('plants')[0]?.list).toBe(WORK.url)
      })

      test('a record that is there already is left as it is', async () => {
        const f = fixture()
        plants(f)
        f.objects.get(REMINDERS.url)?.push({
          data: todo('UID:plants#2026-12-12', 'SUMMARY:Water the plants', 'STATUS:COMPLETED'),
          etag: '"1"',
          url: `${REMINDERS.url}done.ics`,
        })
        await run(f.deps, { due: '2026-12-21', id: 'plants', occurrences: 'this' })
        expect(f.writes).toEqual([`update ${REMINDERS.url}plants.ics`])
      })

      test('when the task cannot be written, the new records are deleted again', async () => {
        const f = fixture(undefined, { update: true })
        plants(f)
        const result = await run(f.deps, { due: '2026-12-21', id: 'plants' })
        expect(result.isError).toBe(true)
        expect(textOf(result)).toContain('Nothing was changed')
        expect(f.writes).toEqual([
          `create ${REMINDERS.url}`,
          `update ${REMINDERS.url}plants.ics`,
          `delete ${REMINDERS.url}new-1.ics`,
        ])
        expect(f.stored('plants#2026-12-12')).toEqual([])
      })
    })
  })
})
