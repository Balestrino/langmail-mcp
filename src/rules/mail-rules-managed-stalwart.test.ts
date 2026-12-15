// E2E against a REAL Stalwart (1.2 or later): MCP mail rules keep running next to
// Stalwart's own read-only `managed` Sieve script, which holds the user's
// vacation reply, WebUI mail rules and blocked senders. Stalwart allows one
// active script and activates `managed` over any active script that does not
// include it (docs/upstream/stalwart/managed-script-deactivates-user-script.md),
// so each case checks three things: `langmail-rules` is still the active
// script, list_mail_rules still returns the rule, and the rule still acts on
// a mail delivered to the account.
//
// Delivery is real: the account sends a message to itself with
// EmailSubmission/set, so Stalwart runs the active Sieve script on it.
//
// Skips unless STALWART_ADMIN_URL is set. Run locally against the shared dev
// compose (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test mail-rules-managed-stalwart

import { afterAll, describe, expect, test } from 'bun:test'

import { makeJmapLive, sieveScriptList } from '../jmap/index.ts'
import { createMailRule, createMailRuleInput } from '../tools/create-mail-rule.ts'
import { listMailRules } from '../tools/list-mail-rules.ts'
import { type MailRuleToolDeps } from '../tools/mail-rule-common.ts'
import { makeLiveApplyIo, makeMailRulesApplier } from './apply.ts'
import { RULES_SCRIPT_NAME } from './rule.ts'
import { makeLiveSieveIo, makeMailRulesStore } from './store.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — the authorize seam pins Basic auth
const MANAGED_SCRIPT_NAME = 'managed'
// The JMAP id of Sieve document 0, which Stalwart keeps for `managed`.
const DOCUMENT_0_ID = 'a'
const TAG_KEYWORD = '$label:managed-e2e'

const CORE = 'urn:ietf:params:jmap:core'
const MAIL = 'urn:ietf:params:jmap:mail'
const STALWART = 'urn:stalwart:jmap'

type MethodResponse = [string, Record<string, unknown>, string]

const live = ADMIN_URL ? describe : describe.skip

const jmap = async (
  url: string,
  authorization: string,
  using: string[],
  methodCalls: unknown[]
): Promise<MethodResponse[]> => {
  const res = await fetch(url, {
    body: JSON.stringify({ methodCalls, using: [CORE, ...using] }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (res.status !== 200) {
    throw new Error(`JMAP returned HTTP ${res.status}`)
  }
  const body = (await res.json()) as { methodResponses: MethodResponse[] }
  for (const [name, payload] of body.methodResponses) {
    if (name === 'error' || payload.notCreated || payload.notUpdated) {
      throw new Error(`JMAP call failed: ${JSON.stringify(body.methodResponses)}`)
    }
  }
  return body.methodResponses
}

const adminCall = async (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const [first] = await jmap(`${ADMIN_URL}/jmap/`, ADMIN_AUTH, [STALWART], [[method, args, '0']])
  return first?.[1] ?? {}
}

interface Account {
  accountId: string
  address: string
  apiUrl: string
  authorization: string
  deps: MailRuleToolDeps
}

live('mail rules next to Stalwart’s managed script', () => {
  const run = Date.now()
  const localParts: string[] = []

  const newAccount = async (tag: string): Promise<Account> => {
    const localPart = `mcp-managed-e2e-${tag}-${run}`
    localParts.push(localPart)
    const domains = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domains.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
    }
    const created = await adminCall('x:Account/set', {
      create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
    })
    const id = (created.created as { a1?: { id?: string } } | undefined)?.a1?.id as string
    const minted = await adminCall('x:AppPassword/set', {
      accountId: id,
      create: { ap1: { allowedIps: {}, description: 'mcp managed e2e', permissions: { '@type': 'Inherit' } } },
    })
    const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret as string
    const address = `${localPart}@${DOMAIN}`
    const authorization = `Basic ${Buffer.from(`${address}:${secret}`).toString('base64')}`
    const session = (await (await fetch(`${ADMIN_URL}/.well-known/jmap`, { headers: { authorization } })).json()) as {
      apiUrl: string
    }
    const jmapLive = makeJmapLive(ADMIN_URL as string)
    const authorize = (): string => authorization
    return {
      accountId: await jmapLive.resolveAccountId(authorization),
      address,
      apiUrl: session.apiUrl,
      authorization,
      deps: {
        applier: makeMailRulesApplier(makeLiveApplyIo(jmapLive, authorize)),
        store: makeMailRulesStore(makeLiveSieveIo(jmapLive, authorize)),
      },
    }
  }

  const call = (a: Account, using: string[], methodCalls: unknown[]): Promise<MethodResponse[]> =>
    jmap(a.apiUrl, a.authorization, using, methodCalls)

  const createRule = async (a: Account): Promise<void> => {
    const result = await createMailRule(a.deps, {
      args: createMailRuleInput.parse({
        actions: [{ tag: 'managed-e2e', type: 'addTag' }],
        conditions: { subject: 'managed-e2e' },
        name: 'Tag managed-e2e mail',
      }),
      token: TOKEN,
    })
    expect(result.isError).toBeUndefined()
  }

  // The three writes that save Stalwart's `managed` script.
  const setVacation = (a: Account): Promise<MethodResponse[]> =>
    call(
      a,
      ['urn:ietf:params:jmap:vacationresponse'],
      [
        [
          'VacationResponse/set',
          {
            accountId: a.accountId,
            update: { singleton: { isEnabled: true, subject: 'Away', textBody: 'Back on Monday.' } },
          },
          '0',
        ],
      ]
    )
  const addStalwartRule = (a: Account): Promise<MethodResponse[]> =>
    call(
      a,
      [STALWART],
      [
        [
          'x:MailRule/set',
          {
            accountId: a.accountId,
            create: {
              r: {
                actions: { addKeywords: { 'stalwart-rule': true } },
                conditions: { matchAll: { 0: { '@type': 'Subject', operator: 'contains', values: { news: true } } } },
                isEnabled: true,
                name: 'News',
                position: 0,
              },
            },
          },
          '0',
        ],
      ]
    )
  const blockSender = (a: Account): Promise<MethodResponse[]> =>
    call(
      a,
      [STALWART],
      [['x:BlockedSender/set', { accountId: a.accountId, create: { b: { address: 'spam@example.com' } } }, '0']]
    )

  const scripts = async (a: Account) => await sieveScriptList(a)

  const vacationEnabled = async (a: Account): Promise<boolean> => {
    const [res] = await call(
      a,
      ['urn:ietf:params:jmap:vacationresponse'],
      [['VacationResponse/get', { accountId: a.accountId, ids: ['singleton'] }, '0']]
    )
    return ((res?.[1].list as { isEnabled?: boolean }[] | undefined)?.[0]?.isEnabled ?? false) === true
  }

  // Sends a matching mail to the account itself and returns the delivered
  // copy's keywords once it is in the Inbox.
  const deliverMatching = async (a: Account): Promise<Record<string, boolean>> => {
    const [mailboxes, identities] = await call(
      a,
      [MAIL, 'urn:ietf:params:jmap:submission'],
      [
        ['Mailbox/get', { accountId: a.accountId }, 'm'],
        ['Identity/get', { accountId: a.accountId }, 'i'],
      ]
    )
    const list = mailboxes?.[1].list as { id: string; role: string | null }[]
    const draftsId = list.find((m) => m.role === 'drafts')?.id as string
    const inboxId = list.find((m) => m.role === 'inbox')?.id as string
    const identityId = (identities?.[1].list as { id: string }[] | undefined)?.[0]?.id as string
    // Matches the MCP rule (`managed-e2e`) and the Stalwart rule (`news`).
    const subject = `managed-e2e news ${crypto.randomUUID()}`
    await call(
      a,
      [MAIL, 'urn:ietf:params:jmap:submission'],
      [
        [
          'Email/set',
          {
            accountId: a.accountId,
            create: {
              e: {
                bodyValues: { b: { value: 'Delivered through the active Sieve script.' } },
                from: [{ email: a.address }],
                keywords: { $draft: true },
                mailboxIds: { [draftsId]: true },
                subject,
                textBody: [{ partId: 'b', type: 'text/plain' }],
                to: [{ email: a.address }],
              },
            },
          },
          '0',
        ],
        ['EmailSubmission/set', { accountId: a.accountId, create: { s: { emailId: '#e', identityId } } }, '1'],
      ]
    )
    // Local delivery is asynchronous: poll the Inbox for the delivered copy.
    for (let attempt = 0; attempt < 100; attempt++) {
      const [, got] = await call(
        a,
        [MAIL],
        [
          ['Email/query', { accountId: a.accountId, filter: { inMailbox: inboxId } }, 'q'],
          [
            'Email/get',
            {
              '#ids': { name: 'Email/query', path: '/ids', resultOf: 'q' },
              accountId: a.accountId,
              properties: ['subject', 'keywords'],
            },
            'g',
          ],
        ]
      )
      const delivered = (got?.[1].list as { keywords: Record<string, boolean>; subject: string }[] | undefined)?.find(
        (m) => m.subject === subject
      )
      if (delivered) {
        return delivered.keywords
      }
      await Bun.sleep(100)
    }
    throw new Error(`no delivered copy of "${subject}" in the Inbox`)
  }

  // Returns the delivered mail's keywords.
  const expectRulesRunning = async (a: Account): Promise<Record<string, boolean>> => {
    const ours = (await scripts(a)).find((s) => s.name === RULES_SCRIPT_NAME)
    expect(ours?.isActive).toBe(true)
    expect(ours?.id).not.toBe(DOCUMENT_0_ID)
    expect((await listMailRules(a.deps, TOKEN)).content[0]?.text).toContain('Tag managed-e2e mail')
    const keywords = await deliverMatching(a)
    expect(keywords[TAG_KEYWORD]).toBe(true)
    return keywords
  }

  afterAll(async () => {
    for (const name of localParts) {
      const query = await adminCall('x:Account/query', { filter: { name } })
      const ids = (query.ids as string[] | undefined) ?? []
      if (ids.length > 0) {
        await adminCall('x:Account/set', { destroy: ids })
      }
    }
  })

  test('a vacation reply, a Stalwart mail rule and a blocked sender saved after the MCP rules leave both running', async () => {
    const a = await newAccount('after')
    await createRule(a)
    await setVacation(a)
    await addStalwartRule(a)
    await blockSender(a)
    expect((await scripts(a)).find((s) => s.name === MANAGED_SCRIPT_NAME)?.isActive).toBe(false)
    expect(await vacationEnabled(a)).toBe(true)
    const keywords = await expectRulesRunning(a)
    // The Stalwart rule runs too, from inside langmail-rules.
    expect(keywords['stalwart-rule']).toBe(true)
  })

  test('the first MCP rule after a vacation reply keeps both running', async () => {
    const a = await newAccount('before')
    await setVacation(a)
    expect((await scripts(a)).find((s) => s.name === MANAGED_SCRIPT_NAME)?.isActive).toBe(true)
    await createRule(a)
    expect(await vacationEnabled(a)).toBe(true)
    await expectRulesRunning(a)
  })

  test('rules run on an account that has no managed script', async () => {
    const a = await newAccount('none')
    await createRule(a)
    expect((await scripts(a)).map((s) => s.name)).toEqual([RULES_SCRIPT_NAME])
    await expectRulesRunning(a)
  })
})
