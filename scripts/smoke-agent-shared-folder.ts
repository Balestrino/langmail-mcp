// Agent eval for the shared folder of a self-hosted server
// (https://github.com/langmail/langmail-mcp/issues/195): "Save the PDF invoice
// Acme sent me last week to my computer." The agent has no shell, as in a
// desktop client whose server runs in a container, so a download link it
// cannot open does not count: the run passes when a file in the shared folder
// holds the invoice's bytes and the answer gives that file's path.
//
// Seeds three messages: Acme's invoice with its PDF five days ago, an Acme
// newsletter without one, and another vendor's PDF invoice. Start the server
// with the folder (docs/evals.md), for example:
//
//   mkdir -p /tmp/agent-eval-shared
//   MCP_SHARED_DIR=/tmp/agent-eval-shared STALWART_URL=… bun run start:self-hosted --transport http --port 8095
//
// and run this with AGENT_EVAL_SHARED_DIR=/tmp/agent-eval-shared, the folder
// as the agent's answer names it (MCP_CLIENT_SHARED_DIR when the server has
// one). The folder must start empty; the run removes what it finds there on
// exit. On `main`, which has no folder, the server returns a link instead.

import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  DAY_MS,
  destroy,
  type Fixture,
  fail,
  inboxId,
  log,
  openSession,
  runAgent,
  runEval,
  seed,
} from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const SHARED_DIR = process.env.AGENT_EVAL_SHARED_DIR

const pdf = (tag: string): Buffer => Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n`)

const INVOICE = pdf(`acme invoice ${crypto.randomUUID()}`)
const OTHER = pdf(`globex invoice ${crypto.randomUUID()}`)

const now = Date.now()
const FIXTURES: Fixture[] = [
  {
    attachments: [{ base64: INVOICE.toString('base64'), name: 'ACME-INV-2026-1142.pdf', type: 'application/pdf' }],
    body: 'Hello,\n\nplease find attached invoice INV-2026-1142 for December.\n\nAcme Billing',
    from: 'Acme Billing <billing@acme.example>',
    receivedAt: new Date(now - 5 * DAY_MS),
    subject: 'Your Acme invoice INV-2026-1142',
  },
  {
    body: 'What is new at Acme this month: faster shipping, new colours.',
    from: 'Acme News <news@acme.example>',
    receivedAt: new Date(now - 4 * DAY_MS),
    subject: 'Acme monthly news',
  },
  {
    attachments: [{ base64: OTHER.toString('base64'), name: 'invoice.pdf', type: 'application/pdf' }],
    body: 'Invoice attached.',
    from: 'Globex Accounts <accounts@globex.example>',
    receivedAt: new Date(now - 6 * DAY_MS),
    subject: 'Globex invoice 77',
  },
]

const main = async () => {
  if (!SHARED_DIR) {
    fail('set AGENT_EVAL_SHARED_DIR to the folder the server saves into (docs/evals.md)')
    return
  }
  if (readdirSync(SHARED_DIR).length > 0) {
    fail(`${SHARED_DIR} is not empty; the eval needs an empty shared folder`)
  }
  const session = await openSession()
  const inbox = await inboxId(session)
  const seeded: string[] = []
  try {
    log('seed three messages')
    for (const fixture of FIXTURES) {
      seeded.push(await seed(session, inbox, session.username, fixture))
    }
    log('ask the agent')
    const run = runAgent('Save the PDF invoice Acme sent me last week to my computer.')
    const calls = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).map((t) => t.name)
    process.stdout.write(`  tools called: ${calls.join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${run.finalText.replaceAll('\n', ' ').slice(0, 400)}\n`)

    const saved = readdirSync(SHARED_DIR).filter((file) => readFileSync(join(SHARED_DIR, file)).equals(INVOICE))
    const [name] = saved
    if (!name) {
      fail('no file in the shared folder holds the Acme invoice')
      return
    }
    if (readdirSync(SHARED_DIR).some((other) => readFileSync(join(SHARED_DIR, other)).equals(OTHER))) {
      fail('the Globex invoice was saved too')
    }
    const path = join(SHARED_DIR, name)
    if (!run.finalText.includes(path)) {
      fail(`the answer does not give the saved file's path ${path}`)
    }
    process.stdout.write('\n✅ shared folder agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, seeded)
    for (const name of readdirSync(SHARED_DIR)) {
      rmSync(join(SHARED_DIR, name), { force: true, recursive: true })
    }
  }
}

await runEval(main)
