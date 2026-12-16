// What starting the self-hosted server takes and gives, shared by the start
// with an account (main.ts) and without one (unconfigured.ts).

import { type Readable, type Writable } from 'node:stream'

import { logger } from '../logger/index.ts'
import { describeError } from '../observability/errors.ts'
import { type Transport } from './config.ts'

export interface StartOptions {
  argv: string[]
  env: Record<string, string | undefined>
  // Called once the stdio client has closed the connection and the server
  // has stopped; run() exits the process there. Without it the ticket
  // listener would keep an orphaned process alive after the client quits.
  onStdioClosed?: () => void
  // Where the notice of a start without an account goes; process stderr
  // when left out.
  stderr?: Writable
  // The stdio transport's streams; process stdin/stdout when left out.
  stdin?: Readable
  stdout?: Writable
  // The runtime's versions, for the post-quantum check (post-quantum.ts);
  // process.versions when left out.
  versions?: { bun?: string; openssl?: string }
}

export interface Started {
  // The HTTP listener's address: /mcp over http, the ticket routes either
  // way. Absent over stdio without an account, where nothing listens.
  listenUrl?: string
  publicUrl?: string
  stop: () => Promise<void>
  transport: Transport
}

export type StartResult = { ok: true; started: Started } | { help?: true; message: string; ok: false }

// As in index.ts: an exception escaping a handler is logged, not lost.
export const internalError = (error: unknown): Response => {
  logger.error(describeError(error), 'mcp unhandled request error')
  return new Response(JSON.stringify({ error: 'internal_error' }), {
    headers: { 'content-type': 'application/json' },
    status: 500,
  })
}

// The listener failed to bind.
export const cannotListen = (host: string, port: number, error: unknown): StartResult => ({
  message: `Could not listen on ${host}:${port} (${error instanceof Error ? error.message : String(error)}). Check MCP_HOST (--host) and MCP_PORT (--port).`,
  ok: false,
})
