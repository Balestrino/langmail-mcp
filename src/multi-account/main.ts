// Dedicated multi-mailbox, read-only MCP entrypoint.
process.env.SERVICE_NAME = 'mcp-multi-account'
const { readFile } = await import('node:fs/promises')
const { createGateway } = await import('./gateway.ts')
const { listen } = await import('../self-hosted/listen.ts')
const config = JSON.parse(await readFile(process.env.MCP_ACCOUNTS_FILE ?? '', 'utf8'))
const { auditDirectory } = await import('./audit.ts')
const directory = process.env.MCP_AUDIT_DIR
const gateway = createGateway(
  config,
  directory
    ? {
        write: auditDirectory(directory),
        trustCloudflare: process.env.MCP_AUDIT_TRUST_CLOUDFLARE === 'true',
      }
    : undefined
)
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
