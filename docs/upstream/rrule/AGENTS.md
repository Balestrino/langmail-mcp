---
type: reference
title: "rrule.js upstream issues"
description: Index of rrule.js defects we work around when expanding repeating events and tasks, and where to report them (GitHub issues on jkbrzt/rrule). Read this before bumping rrule or changing how a series is expanded.
owner: dominik
tags: [rrule, calendar, tasks, recurrence, upstream]
---

# rrule.js upstream issues

Format and lifecycle: [`docs/upstream/AGENTS.md`](../AGENTS.md).

`rrule` expands every repeat rule the server reads: the occurrences
`list_calendar_events` lists in a window (`seriesOccurrences` in
`src/caldav/recurrence.ts`), the check the event write tools make on a
`recurrenceId` (`isSeriesOccurrence`, same file), the calendar share feed
(`src/calendar-feeds/feed.ts`, through `src/caldav/agenda.ts`), and the next
open occurrence `list_tasks` shows (`walkToOpen` in `src/caldav/tasks.ts`). Every
one of them builds its rule through `seriesRule` in
`src/caldav/rule-occurs.ts`.

## Reporting

GitHub issues on <https://github.com/jkbrzt/rrule/issues>.

## Verification ledger

| Re-checked through | Date | Result |
|---|---|---|
| rrule 2.8.1 | 2026-12-08 | Added rule-that-never-occurs-walks-to-9999 |

Re-check on every bump and add a row; retire satisfied entries in the same
commit.

## Entries

| File | Status | Observed | Workaround |
|---|---|---|---|
| [rule-that-never-occurs-walks-to-9999](rule-that-never-occurs-walks-to-9999.md) | open | 2.8.1 | `ruleCanOccur` decides first; such a series is listed as stored |
