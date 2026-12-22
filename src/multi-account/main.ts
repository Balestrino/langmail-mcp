// Dedicated multi-mailbox, read-only MCP entrypoint.
process.env.SERVICE_NAME = 'mcp-multi-account'
const { readFile } = await import('node:fs/promises')
const { DEFAULT_HOST, parsePort, readSwitch } = await import('../self-hosted/config.ts')

function fail(message: string): never {
  console.error(message)
  process.exit(2)
}

const { MCP_ACCOUNTS_FILE, MCP_HOST, MCP_PORT, MCP_TRANSPORT, STALWART_ALLOW_INSECURE_HTTP } = process.env
if (MCP_TRANSPORT !== undefined && MCP_TRANSPORT !== 'http') {
  fail('MCP_TRANSPORT must be http when MCP_ACCOUNTS_FILE is set.')
}
const host = MCP_HOST?.trim() || DEFAULT_HOST
const port = MCP_PORT === undefined ? 18_767 : parsePort(MCP_PORT.trim())
if (!port) {
  fail('Invalid MCP_PORT. Expected an integer between 1 and 65535.')
}
const allowHttp = readSwitch(undefined, STALWART_ALLOW_INSECURE_HTTP)
if (typeof allowHttp !== 'boolean') {
  fail('Invalid STALWART_ALLOW_INSECURE_HTTP. Use true, false, 1 or 0.')
}

// File and parser exceptions can include paths, passwords or bearer tokens.
const raw = await readFile(MCP_ACCOUNTS_FILE ?? '', 'utf8').catch(() => fail('Cannot read MCP_ACCOUNTS_FILE.'))
let config: unknown
try {
  config = JSON.parse(raw)
} catch {
  fail('Invalid JSON in MCP_ACCOUNTS_FILE.')
}
const { createGateway, GatewayConfigError } = await import('./gateway.ts')
const { listen } = await import('../self-hosted/listen.ts')
let gateway: ReturnType<typeof createGateway>
try {
  gateway = createGateway(config, allowHttp)
} catch (error) {
  fail(error instanceof GatewayConfigError ? `MCP_ACCOUNTS_FILE: ${error.message}` : 'Invalid MCP_ACCOUNTS_FILE.')
}
const listener = await listen({
  fetch: gateway,
  host,
  port,
  onError: () => new Response('internal error\n', { status: 500 }),
}).catch(() => fail('Cannot start the multi-account listener. Check MCP_HOST and MCP_PORT.'))
console.error(`Multi-account read-only MCP ready on ${host}:${listener.port}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void listener.stop()
  })
}
