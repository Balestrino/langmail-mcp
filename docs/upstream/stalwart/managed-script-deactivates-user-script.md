---
type: upstream
title: A vacation reply, WebUI mail rule or blocked sender deactivates the user's own active Sieve script
description: Since 1.2, saving a vacation reply, a Stalwart mail rule or a blocked or safe sender activates Stalwart's read-only `managed` script in place of any active script that does not include it, so `langmail-rules` stops running without an error; our generated script includes `managed` to keep both.
status: filed
observed: 1.2.2
owner: dominik
tags: [stalwart, sieve, mail-rules, vacation]
---

# A vacation reply, WebUI mail rule or blocked sender deactivates the user's own active Sieve script

## Observe

On the dev Stalwart (`stalwartlabs/stalwart:v1.2.2`), on an account whose
only script was an active `langmail-rules`, one `VacationResponse/set` left
two scripts: `managed` (JMAP id `a`, Sieve document 0) active and
`langmail-rules` inactive. A mail delivered afterwards was not touched by the
MCP rules. `x:MailRule/set` and `x:BlockedSender/set` do the same, since all
three save `managed`.

The reverse holds too: creating `langmail-rules` with
`onSuccessActivateScript` on an account with a vacation reply deactivates
`managed`, and `VacationResponse/get` then reports `isEnabled: false`.

Source at `v1.2.2` (byte-identical at `v1.2.4` and `v1.3.0`), `crates/email/src/sieve/rules/managed.rs`:
`managed_script_activity` classifies the active script as `Active` (it is
document 0), `IncludedBy` (it contains `include :personal "managed"`,
whatever other flags the include carries) or `Inactive`, and
`managed_script_save` turns `Inactive` into `Activation::Activate` whenever
the managed script runs anything. A script at document 0 that is not
`managed` is copied to `managed-recovered-<timestamp>` and overwritten.

Upstream's documentation (User scripts, Vacation responses) describes this and
recommends `include "managed";` in the user's script.

## Why it matters

A user who turns on a vacation reply, adds a rule in the Stalwart WebUI or
blocks a sender silently loses every MCP mail rule, and `list_mail_rules`
still lists them, so nothing tells them. A user who creates an MCP rule while
away silently loses the vacation reply.

## Workaround

`generateSieveScript` in `src/rules/rule.ts` (`MANAGED_INCLUDE`) starts
`langmail-rules` with `include :personal :optional "managed";`, so Stalwart
counts it as including `managed` and leaves it active, and the vacation reply,
WebUI rules and blocked senders run from inside it. `:optional` because an
account that never saved any of them has no `managed` script, and a failed
include stops the whole script: without it, no rule acted on a delivered mail
in that case. `src/rules/mail-rules-managed-stalwart.test.ts` covers the three writes
after the first rule, a vacation reply before it, and the account without
`managed`.

Stalwart's rules run first, so a blocked sender or a Stalwart rule that stops
processing ends the run before any MCP rule.

Accounts whose `langmail-rules` predates the include are rewritten once by
`infra/scripts/move-langmail-rules.sh` in langmail/platform.

## Upstream

Filed by other users as <https://support.stalw.art/t/1420> ("Vacation
Response should not prevent SIEVE scripts from executing"), a feature request
for an option to keep the user's scripts running. Upstream treats the current
behavior as designed and documents the include.

## Drop workaround when

A Stalwart release runs the user's active script alongside `managed` without
an include, or stops activating `managed` over a script that does not include
it. `mail-rules-managed-stalwart.test.ts` would still pass then; the check is
the release notes and `managed_script_save`. Keeping the include after that
does no harm.
