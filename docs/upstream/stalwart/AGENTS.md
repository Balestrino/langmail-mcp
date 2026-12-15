---
type: reference
title: Stalwart upstream issues
description: Index of the Stalwart defects and gaps this server carries workarounds for, and how to report one (support portal, not GitHub issues; security findings go privately to security@stalw.art or a private GitHub advisory).
owner: dominik
tags: [stalwart, upstream]
---

# Stalwart upstream issues

Format and lifecycle: [`docs/upstream/AGENTS.md`](../AGENTS.md). Before
reading Stalwart source, switch to the release the tests run against:
[Read the source of the release we run](../AGENTS.md#read-the-source-of-the-release-we-run).

## Reporting

`stalwartlabs/stalwart` auto-closes direct GitHub issue submissions and routes
triage through the support portal at <https://support.stalw.art> (sign in
with GitHub). A maintainer files the actual GitHub issue from there. An entry
may therefore link to a closed GitHub issue as the paper trail while the live
report sits in the portal until the maintainer reopens or re-creates it.

Search the portal for the symptom before investigating (see
[Check for a known defect first](../AGENTS.md#check-for-a-known-defect-first)).
It is a Discourse forum, and its JSON search works without signing in:
`curl -sG https://support.stalw.art/search.json --data-urlencode "q=<terms>"`
returns `topics[]` with `id` and `title`, and `https://support.stalw.art/t/<id>.json`
returns the thread, where `staff: true` marks maintainer posts. The endpoint
answers `429` after about five searches in quick succession, so pick the
phrasings carefully. Python's `urllib` gets `403`; use `curl`. Directly
submitted GitHub issues are auto-closed but stay searchable
(`gh search issues --repo stalwartlabs/stalwart`), so check both.

Security-relevant findings (access control, injection, disclosure) do **not**
go to the public portal. Upstream's `SECURITY.md` and
<https://stalw.art/.well-known/security.txt> route them to
`security@stalw.art` or a private GitHub security advisory. The same policy
says upstream ignores reports it judges LLM-generated: a security report must
come from a person who reproduced the finding on a running, supported release.
An unconfirmed source read stays in the entry, marked as such, until then.

### The portal's issue form

The portal asks for these fields, in this order. Free-text unless marked as a
dropdown. The form opens by telling you that "most reported issues turn out to
be configuration problems rather than actual bugs" and asking you to check the
docs, FAQ and existing topics first — which is what an entry in this folder is
for: it should already carry the reproduction and the source pointers that
show the behaviour is upstream's, not ours.

| Field | What it wants |
|---|---|
| **Issue Description** | The symptom, with relevant context — configuration, environment, recent changes that might have led to it. |
| **Expected Behavior** | How Stalwart should behave, with documentation links where they exist. |
| **Actual Behavior** | How it behaves instead. If the deviation is not obvious from the two side by side, name it explicitly. |
| **Reproduction Steps** | Numbered, step by step. |
| **Relevant Log Output** | Inside triple backticks. Set the logging level to `trace` if nothing useful appears at the default level. |
| **Stalwart Version** | dropdown |
| **Installation Method** | dropdown |
| **Database Backend** | dropdown — the data store |
| **Blob Storage** | dropdown |
| **Search Engine** | dropdown |
| **Directory Backend** | dropdown — where the user database lives |
| **Additional Context** | Client software and versions, proxy/reverse-proxy config, network setup (NAT, firewall). |

## Verification

Each entry's `observed` frontmatter is the version its finding was
established on. Until the move to this repository, the entries were
re-checked against every Stalwart release through 1.1.1 in
`langmail/platform`. Re-check them here on every bump of
`infra/dev/stalwart/version.json`, and add a row:

| Re-checked through | Date | Result |
|---|---|---|
| 1.2.2, from 1.1.1 | 2026-12-01 | **No entries retired**: no 1.2.0–1.2.2 release note satisfies a drop clause. Source read only, no live suite in the sandbox; CI's `test:stalwart` runs against 1.2.2. Byte-identical at `v1.1.1` and `v1.2.2`: `storage/dav/mod.rs`, `dav/src/common/uri.rs`, `metadata/build.rs` (mail-parser 1.0.1 → 1.0.3, `body_preview` unchanged), `cache/calcard.rs`, `groupware/src/lib.rs`, `jmap`'s `contact/mod.rs`. Differ, cited part holding: `dav/src/request.rs` (`canonical_dav_uri` call now :650), `groupware/src/cache/mod.rs` (`account_base_path` now 58-66), `scheduling/inbound.rs` (`SEQUENCE` guard now 196-207), `itip.rs` (first-UID-match lookup now 710-720), `dav/src/calendar/{mod,copy_move}.rs`, `structs_impl.rs` (`uploadTtl` still 1 h), `tasks/imip.rs`. `vcard3-email-pref-is-vcard4-syntax` still needs its live check (`calcard` moved to 1.2.2, not read) |
| 1.2.4, from 1.2.2 | 2026-12-08 | **No entries retired**: no 1.2.3 or 1.2.4 release note satisfies a drop clause. **Live**: no Docker daemon, so the 1.2.4 release binary ran natively over a store bootstrapped on 1.2.2; `test:stalwart` passed against it (127/127). `vcard3-email-pref-is-vcard4-syntax` was re-checked live: the upload half now holds (3.0 `TYPE=pref` reads back as JMAP `pref: 1`), the download half does not (`EMAIL;PREF=1` in a 3.0 card), so it stays open. `itip-invite-after-update-drops-override`'s live replay was not run. Byte-identical at `v1.2.2` and `v1.2.4`: `storage/dav/mod.rs`, `dav/src/common/uri.rs`, `dav/src/request.rs` (`canonical_dav_uri` still :650), `metadata/build.rs` (mail-parser 1.0.3 → 1.0.4, `src/view/message.rs` byte-identical), `cache/calcard.rs`, `scheduling/inbound.rs`, `sieve/rules/managed.rs`, `jmap`'s `contact/mod.rs`. Differ, cited part holding: `groupware/src/cache/mod.rs` (`account_base_path` still 58-66), `itip.rs` (an `RsvpToken::account_id` accessor only; first-UID-match lookup unchanged), `groupware/src/lib.rs` (`is_pchar`/`encode_path_segment` identical; deleted-item archiving added), `dav/src/calendar/mod.rs` (`assert_unique_uid` still checks the target calendar only), `copy_move.rs` (same-account MOVE still re-files without iTIP; an overwritten target is deleted in the same batch), `structs_impl.rs` (`uploadTtl` still 1 h), `tasks/imip.rs` (still one queued message per recipient; logo from the new branding) |
| 1.3.0, from 1.2.4 | 2026-12-15 | **No entries retired**: no 1.3.0 release note satisfies a drop clause; the RSVP organizer fix filters only the HTTP RSVP attendee copy, not `itip_ingest`'s first-UID-match lookup. **Live**: no Docker daemon, so the 1.3.0 release binary ran natively over a store bootstrapped on 1.2.4; `test:stalwart` passed 119, skipped 4, and its 3 failures were the sandbox's glibc 2.41 refusing the `langmail` npm binary, not Stalwart. `itip-invite-after-update-drops-override`'s live replay and `vcard3-email-pref-is-vcard4-syntax`'s live CardDAV check were not run. Byte-identical at `v1.2.4` and `v1.3.0`: `storage/dav/mod.rs`, `dav/src/common/uri.rs`, `dav/src/request.rs` (:650), `dav/src/calendar/mod.rs`, `metadata/build.rs` (mail-parser 1.0.4 → 1.0.5, `src/view/message.rs` byte-identical, `body_preview` still :635), `sieve/rules/managed.rs`, `cache/calcard.rs`, `groupware/src/cache/mod.rs` (58-66), `groupware/src/lib.rs`, `jmap`'s `contact/mod.rs`, `email/src/message/ingest.rs`, `jmap/src/submission/set.rs`. Differ, cited part holding: `copy_move.rs` (hidden-attendees view on whole-calendar COPY and cross-account MOVE; same-account MOVE still re-files without iTIP), `itip.rs` (first-UID-match lookup unchanged, 709-719), `scheduling/inbound.rs` (adds `cancelled_occurrence`; `SEQUENCE` guard still 196-207), `structs_impl.rs` (`uploadTtl` still 1 h), `tasks/imip.rs` (grouped by recipient locale, still one queued message per recipient). Nothing in `src/` uses `/calendar/rsvp`, `httpRsvpUrl` or `smtpReply`, which 1.3.0 changed |

## Entries

| File | Status | Observed | Workaround |
|---|---|---|---|
| [caldav-resource-name-encoding-asymmetric](caldav-resource-name-encoding-asymmetric.md) | open | 0.16.22 | `.ics` resources named as a bare UUID (`newEventResourceName`), so no name needs encoding; resolution half fixed in 1.0.0 |
| [contact-query-cannot-match-titles](contact-query-cannot-match-titles.md) | open | 1.1.0 | `search_contacts` pages the whole book and matches roles itself (`sweepBook`) |
| [email-query-cannot-match-message-id](email-query-cannot-match-message-id.md) | open | 1.2.2 | `list_tasks` reads the Message-IDs of the mail received before a task was made (`emailIdsByMessageId`); `create_task` and drafts store JMAP ids |
| [itip-ingest-picks-first-uid-match](itip-ingest-picks-first-uid-match.md) | open | 0.16.23 | None; a proposed `move_calendar_events` (draft) would refuse the duplicate and report it as `ambiguous` |
| [itip-invite-after-update-drops-override](itip-invite-after-update-drops-override.md) | filed | 1.0.0 | The mcp control test waits for the invite before the organizer moves an instance; production: none. Fixed in source at 1.0.2, live replay pending |
| [managed-script-deactivates-user-script](managed-script-deactivates-user-script.md) | filed | 1.2.2 | `langmail-rules` starts with `include :personal :optional "managed";` (`MANAGED_INCLUDE` in `src/rules/rule.ts`) |
| [preview-empty-when-text-part-blank](preview-empty-when-text-part-blank.md) | open | 1.1.1 | None; `list_drafts` and `get_draft` flatten the html part themselves, `search_emails` shows no snippet |
| [vcard3-email-pref-is-vcard4-syntax](vcard3-email-pref-is-vcard4-syntax.md) | open | 1.0.2 | None; Langmail reads the preferred address over JMAP, so only 3.0-only CardDAV clients miss it |
