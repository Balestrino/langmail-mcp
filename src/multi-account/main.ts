// Dedicated multi-mailbox, read-only MCP entrypoint.
process.env.SERVICE_NAME = 'mcp-multi-account'
const { readFile } = await import('node:fs/promises')
const { createGateway } = await import('./gateway.ts')
const { listen } = await import('../self-hosted/listen.ts')
const { readSwitch } = await import('../self-hosted/config.ts')
const raw = await readFile(process.env.MCP_ACCOUNTS_FILE ?? '', 'utf8')
let config: unknown
try {
  config = JSON.parse(raw)
} catch {
  throw new Error('Invalid JSON in MCP_ACCOUNTS_FILE')
}
const allowHttp = readSwitch(undefined, process.env.STALWART_ALLOW_INSECURE_HTTP)
if (typeof allowHttp !== 'boolean') {
  throw new Error('Invalid STALWART_ALLOW_INSECURE_HTTP')
}
const gateway = createGateway(config, allowHttp)
const listener = await listen({
  fetch: gateway,
  host: '127.0.0.1',
  port: Number(process.env.MCP_PORT ?? 18_767),
  onError: () => new Response('internal error\n', { status: 500 }),
})
console.error(`Multi-account read-only MCP ready on 127.0.0.1:${listener.port}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void listener.stop()
  })
}
