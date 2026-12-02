---
type: upstream
title: Cuba falls back in November 2026, though tzdata 2026f keeps it on -04 until 2027-11-07
description: The library writes America/Havana's yearly rule only, so on 2026-11-01 to 2027-03-13 other clients would show events in Cuba an hour late; we end the yearly rules before the gap and start them again after it.
status: filed
observed: 3.0.0
owner: dominik
tags: [timezones-ical-library, calendar, timezone]
---

# Cuba's winter 2026/27 is written as standard time

## Observe

`tzlib_get_ical_block('America/Havana')` in 3.0.0, which ships tzdata 2026f,
has one `STANDARD` observance (`BYMONTH=11;BYDAY=1SU`, -04 to -05) and one
`DAYLIGHT` observance (`BYMONTH=3;BYDAY=2SU`), each repeating from 1970.
tzdata 2026f ends Cuba's November fall back in 2025 and restarts it in 2027
(`Rule Cuba 2012 2025 … Nov`, `Rule Cuba 2027 max … Nov`), and skips the
March 2027 onset (`Rule Cuba 2028 max … Mar`). Cuba stays on -04 from
2026-03-08 to 2027-11-07.

## Why it matters

A client that reads only the event's VTIMEZONE shows an event in Cuba on
2026-11-01 to 2027-03-13 an hour late. The alias `Cuba` gets the same block.

## Workaround

`vtimezoneComponent` in `src/caldav/ical.ts` adds `UNTIL` to both yearly
rules (the 2025 fall back, the 2026 onset) and appends a `STANDARD`
observance from 2027-11-07 and a `DAYLIGHT` observance from 2028-03-12.

## Upstream

Reported as https://github.com/add2cal/timezones-ical-library/issues/104, with the corrected block.

## Drop workaround when

A release writes the gap. The test `upstream: timezones-ical-library still has
Cuba fall back in November 2026` in `src/caldav/ical.test.ts` turns red then.
