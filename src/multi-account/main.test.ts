import { expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startJsonServer } from '../test-support/fake-stalwart.ts'

const invalidStart = (file: string, setting: string, env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, ['--no-env-file', join(import.meta.dirname, '../self-hosted.ts')], {
    encoding: 'utf8',
    env: { MCP_ACCOUNTS_FILE: file, ...env },
    timeout: 5000,
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr.trim().split('\n')).toHaveLength(1)
  expect(result.stderr).toContain(setting)
  expect(result.stderr).not.toContain('private-value')
}

test('multi-account startup names the invalid setting without printing secrets or stack traces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-gateway-'))
  const file = join(dir, 'private-value.json')
  try {
    invalidStart(file, 'MCP_ACCOUNTS_FILE')
    writeFileSync(file, '{"authToken": "private-value",}')
    invalidStart(file, 'MCP_ACCOUNTS_FILE')
    writeFileSync(file, '{"authToken": "private-value"}')
    invalidStart(file, 'MCP_ACCOUNTS_FILE')
    invalidStart(file, 'STALWART_ALLOW_INSECURE_HTTP', { STALWART_ALLOW_INSECURE_HTTP: 'private-value' })
    invalidStart(file, 'MCP_TRANSPORT', { MCP_TRANSPORT: 'stdio' })
    for (const port of ['abc', '1.5', '0', '65536']) {
      invalidStart(file, 'MCP_PORT', { MCP_PORT: port })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test('multi-account HTTP listens on the requested host and port', async () => {
  const probe = await startJsonServer({})
  const port = String(probe.port)
  await probe.stop()
  const host = process.platform === 'linux' ? '127.0.0.2' : '127.0.0.1'
  const dir = mkdtempSync(join(tmpdir(), 'mail-gateway-'))
  const file = join(dir, 'accounts.json')
  writeFileSync(
    file,
    JSON.stringify({
      accounts: [{ address: 'alice@example.com', username: 'alice', password: 'app', backend: 'work' }],
      authToken: 'test-token',
      backends: { work: 'https://mail.example.com' },
      publicUrl: 'https://mcp.example.com',
    })
  )
  const child = spawn(process.execPath, ['--no-env-file', join(import.meta.dirname, '../self-hosted.ts')], {
    env: { MCP_ACCOUNTS_FILE: file, MCP_HOST: host, MCP_PORT: port, MCP_TRANSPORT: 'http' },
    timeout: 10_000,
  })
  try {
    const [ready] = await once(child.stderr, 'data', { signal: AbortSignal.timeout(8000) })
    expect(String(ready)).toContain(`ready on ${host}:${port}`)
    const response = await fetch(`http://${host}:${port}/mcp`, { method: 'POST', body: '{}' })
    expect(response.status).toBe(401)
  } finally {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
