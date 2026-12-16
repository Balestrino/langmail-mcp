import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import {
  basicAuthorization,
  defaultPublicUrl,
  exampleHost,
  HELP,
  isLoopbackHost,
  parseSelfHostedConfig,
} from './config.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts).

// A host that is no reserved example domain: those start without an account.
const STALWART = {
  STALWART_PASSWORD: 'app-pass',
  STALWART_URL: 'https://mail.localhost/',
  STALWART_USERNAME: 'alice',
}

// The config carries at least these fields with these values.
const assertIncludes = (r: ReturnType<typeof parseSelfHostedConfig>, expected: Record<string, unknown>): void => {
  assert.ok(r.ok && 'config' in r, r.ok ? 'started without an account' : r.message)
  const config = r.config as unknown as Record<string, unknown>
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, config[key]])), expected)
}

describe('parseSelfHostedConfig', () => {
  test('stdio by default, on loopback, with no port and no token needed', () => {
    const r = parseSelfHostedConfig([], STALWART)
    assert.deepEqual(r, {
      config: {
        access: 'everything',
        host: '127.0.0.1',
        links: true,
        password: 'app-pass',
        stalwartUrl: 'https://mail.localhost',
        transport: 'stdio',
        username: 'alice',
      },
      ok: true,
    })
  })

  test('http defaults to 127.0.0.1:8080 and carries the token', () => {
    const r = parseSelfHostedConfig(['--transport', 'http'], { ...STALWART, MCP_AUTH_TOKEN: 'secret' })
    assertIncludes(r, { authToken: 'secret', host: '127.0.0.1', port: 8080, transport: 'http' })
  })

  test('STALWART_EMAIL (--email) is optional and carried through', () => {
    const r = parseSelfHostedConfig(['--email', 'alice@example.com'], STALWART)
    assert.equal(r.ok && 'config' in r && r.config.email, 'alice@example.com')
    const env = parseSelfHostedConfig([], { ...STALWART, STALWART_EMAIL: 'a@example.com' })
    assert.equal(env.ok && 'config' in env && env.config.email, 'a@example.com')
  })

  test('flags win over the environment', () => {
    const r = parseSelfHostedConfig(
      ['--stalwart-url', 'https://other.localhost', '--username', 'bob', '--host', '0.0.0.0', '--port', '9000'],
      { ...STALWART, MCP_HOST: '127.0.0.1', MCP_PORT: '1234' }
    )
    assertIncludes(r, {
      host: '0.0.0.0',
      port: 9000,
      stalwartUrl: 'https://other.localhost',
      username: 'bob',
    })
  })

  test('names every missing setting, with its flag and what to put there', () => {
    const r = parseSelfHostedConfig(['--transport', 'http'], {})
    assert.equal(r.ok, false)
    const message = r.ok ? '' : r.message
    assert.ok(message.includes('STALWART_URL (--stalwart-url): the base URL of your Stalwart server'))
    assert.ok(message.includes('STALWART_USERNAME (--username)'))
    assert.ok(message.includes('STALWART_PASSWORD: an app password'))
    assert.ok(message.includes('MCP_AUTH_TOKEN: a long random secret'))
  })

  test('http refuses to start without a token, on loopback too', () => {
    const r = parseSelfHostedConfig([], { ...STALWART, MCP_HOST: '127.0.0.1', MCP_TRANSPORT: 'http' })
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).includes('MCP_AUTH_TOKEN'))
  })

  test('the secrets have no flag', () => {
    for (const flag of ['--password', '--auth-token']) {
      const r = parseSelfHostedConfig([flag, 'x'], STALWART)
      assert.equal(r.ok, false)
      assert.ok((r.ok ? '' : r.message).includes(`Unknown option '${flag}'`))
    }
  })

  test('MCP_ACCESS (--access) sets the access level, the flag winning', () => {
    for (const access of ['read-only', 'no-send', 'everything']) {
      assertIncludes(parseSelfHostedConfig(['--access', access], STALWART), { access })
    }
    assertIncludes(parseSelfHostedConfig([], { ...STALWART, MCP_ACCESS: 'read-only' }), { access: 'read-only' })
    assertIncludes(parseSelfHostedConfig(['--access', 'no-send'], { ...STALWART, MCP_ACCESS: 'read-only' }), {
      access: 'no-send',
    })
  })

  test('an unknown access level stops startup and lists the valid ones', () => {
    const r = parseSelfHostedConfig(['--access', 'read'], STALWART)
    const message = r.ok ? '' : r.message
    assert.ok(
      message.includes('MCP_ACCESS (--access): "read" is not an access level; use read-only, no-send, everything')
    )
  })

  test('rejects an unknown transport, a bad port and a non-http URL', () => {
    assert.equal(parseSelfHostedConfig(['--port', '0x50'], STALWART).ok, false)
    const r = parseSelfHostedConfig(['--transport', 'sse', '--port', 'eighty'], {
      ...STALWART,
      STALWART_URL: 'mail.example.com',
    })
    const message = r.ok ? '' : r.message
    assert.ok(message.includes('"sse" is not a transport'))
    assert.ok(message.includes('"eighty" is not a port number'))
    assert.ok(message.includes('"mail.example.com" is not an http(s) URL'))
  })
})

describe('no account configured', () => {
  test('none of the three account settings starts without an account, at the access level given', () => {
    assert.deepEqual(parseSelfHostedConfig([], {}), {
      ok: true,
      unconfigured: { access: 'everything', host: '127.0.0.1', links: true, transport: 'stdio', why: 'no-account' },
    })
    assert.deepEqual(parseSelfHostedConfig(['--access', 'read-only'], { STALWART_EMAIL: 'a@example.com' }), {
      ok: true,
      unconfigured: { access: 'read-only', host: '127.0.0.1', links: true, transport: 'stdio', why: 'no-account' },
    })
    // Blank counts as unset.
    assert.equal('unconfigured' in parseSelfHostedConfig([], { STALWART_PASSWORD: '', STALWART_URL: ' ' }), true)
  })

  test('over http it needs MCP_AUTH_TOKEN as a configured server does', () => {
    assert.deepEqual(parseSelfHostedConfig(['--transport', 'http'], { MCP_AUTH_TOKEN: 'secret' }), {
      ok: true,
      unconfigured: {
        access: 'everything',
        authToken: 'secret',
        host: '127.0.0.1',
        links: true,
        port: 8080,
        transport: 'http',
        why: 'no-account',
      },
    })
    const r = parseSelfHostedConfig(['--transport', 'http'], {})
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).startsWith('The self-hosted Langmail MCP server cannot start.'))
  })

  test('one or two of the three set still stops the start, naming the rest', () => {
    for (const env of [
      { STALWART_URL: 'https://mail.localhost' },
      { STALWART_USERNAME: 'alice' },
      { STALWART_PASSWORD: 'app-pass' },
      { STALWART_PASSWORD: 'app-pass', STALWART_USERNAME: 'alice' },
    ]) {
      const r = parseSelfHostedConfig([], env)
      assert.equal(r.ok, false, JSON.stringify(env))
      assert.ok((r.ok ? '' : r.message).includes('Missing settings:'))
    }
    assert.equal(parseSelfHostedConfig(['--username', 'alice'], {}).ok, false)
  })

  test('an invalid setting still stops the start', () => {
    for (const argv of [
      ['--access', 'read'],
      ['--transport', 'sse'],
      ['--port', 'eighty'],
      ['--public-url', 'mcp.example.com'],
      ['--links', 'maybe'],
      ['--shared-dir', '/does/not/exist'],
    ]) {
      const r = parseSelfHostedConfig(argv, {})
      assert.equal(r.ok, false, argv.join(' '))
      assert.ok((r.ok ? '' : r.message).includes('Invalid settings:'), argv.join(' '))
    }
  })
})

describe('STALWART_URL on a reserved example domain', () => {
  const EXAMPLE_URLS = [
    'https://mail.example.com',
    'https://example.com/',
    'http://example.net:8080',
    'https://jmap.mail.example.org/path',
    'https://MAIL.EXAMPLE.COM./',
    'https://stalwart.example',
    'https://mail.corp.example',
    'https://stalwart-not-configured.invalid',
  ]

  test('exampleHost matches the reserved domains and their subdomains on the whole host', () => {
    for (const url of EXAMPLE_URLS) {
      assert.ok(exampleHost(url), url)
    }
    assert.equal(exampleHost('https://MAIL.EXAMPLE.COM./'), 'mail.example.com')
    for (const url of [
      'https://mail.example.co',
      'https://myexample.com',
      'https://example.com.evil.localhost',
      'https://example',
      'https://stalwart.test',
      'https://mail.localhost',
      'https://192.0.2.1',
      'mail.example.com',
      'ftp://mail.example.com',
    ]) {
      assert.equal(exampleHost(url), undefined, url)
    }
  })

  test('starts without an account, whatever the account settings and access level say', () => {
    for (const url of EXAMPLE_URLS) {
      for (const env of [
        { ...STALWART, STALWART_URL: url },
        { STALWART_PASSWORD: '<STALWART_PASSWORD>', STALWART_URL: url, STALWART_USERNAME: 'alice' },
        { STALWART_URL: url },
        { MCP_ACCESS: 'read-only', STALWART_PASSWORD: 'app-pass', STALWART_URL: url },
      ]) {
        const r = parseSelfHostedConfig([], env)
        assert.ok(r.ok && 'unconfigured' in r, `${url} ${JSON.stringify(env)}`)
        assert.equal(r.unconfigured.why, 'example-url')
        assert.equal(r.unconfigured.access, env.MCP_ACCESS ?? 'everything')
      }
    }
    // The flag counts as the variable does.
    const flag = parseSelfHostedConfig(['--stalwart-url', 'https://mail.example.com'], STALWART)
    assert.deepEqual(flag, {
      ok: true,
      unconfigured: {
        access: 'everything',
        exampleHost: 'mail.example.com',
        host: '127.0.0.1',
        links: true,
        transport: 'stdio',
        unset: [],
        why: 'example-url',
      },
    })
  })

  test('with an example URL, it names the account credentials left unset', () => {
    const unset = (env: Record<string, string>): unknown => {
      const r = parseSelfHostedConfig([], { STALWART_URL: 'https://mail.example.com', ...env })
      return r.ok && 'unconfigured' in r && r.unconfigured.why === 'example-url' ? r.unconfigured.unset : r
    }
    assert.deepEqual(unset({ STALWART_PASSWORD: 'app-pass', STALWART_USERNAME: 'alice' }), [])
    assert.deepEqual(unset({ STALWART_PASSWORD: 'app-pass' }), ['STALWART_USERNAME'])
    assert.deepEqual(unset({ STALWART_USERNAME: ' alice ', STALWART_PASSWORD: '' }), ['STALWART_PASSWORD'])
    assert.deepEqual(unset({}), ['STALWART_USERNAME', 'STALWART_PASSWORD'])
  })

  test('over http it still needs MCP_AUTH_TOKEN', () => {
    const env = { ...STALWART, STALWART_URL: 'https://mail.example.com' }
    const r = parseSelfHostedConfig(['--transport', 'http'], { ...env, MCP_AUTH_TOKEN: 'secret' })
    assert.ok(r.ok && 'unconfigured' in r)
    assert.equal(r.unconfigured.authToken, 'secret')
    const refused = parseSelfHostedConfig(['--transport', 'http'], env)
    assert.equal(refused.ok, false)
    assert.ok((refused.ok ? '' : refused.message).includes('MCP_AUTH_TOKEN'))
  })

  test('a look-alike or an invalid URL still starts or stops as before', () => {
    for (const url of ['https://mail.example.co', 'https://myexample.com']) {
      const r = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: url })
      assert.ok(r.ok && 'config' in r, url)
      assert.equal(r.config.stalwartUrl, url)
      assert.equal(parseSelfHostedConfig([], { STALWART_URL: url }).ok, false, url)
    }
    const invalid = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: 'mail.example.com' })
    assert.equal(invalid.ok, false)
    assert.ok((invalid.ok ? '' : invalid.message).includes('"mail.example.com" is not an http(s) URL'))
  })

  test('an invalid setting still stops the start', () => {
    const r = parseSelfHostedConfig(['--access', 'read'], { ...STALWART, STALWART_URL: 'https://mail.example.com' })
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).includes('Invalid settings:'))
  })
})

describe('http:// STALWART_URL', () => {
  const cleartextOf = (r: ReturnType<typeof parseSelfHostedConfig>): unknown => {
    assert.ok(r.ok && 'config' in r, r.ok ? 'started without an account' : r.message)
    return r.config.cleartext
  }

  test('on a host other than loopback stops the start, naming the opt-in', () => {
    for (const url of ['http://mail.localhost.dev', 'http://192.168.1.10:8080', 'http://[2001:db8::1]/']) {
      const r = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: url })
      assert.equal(r.ok, false, url)
      const message = r.ok ? '' : r.message
      assert.ok(message.includes('in cleartext'), message)
      assert.ok(message.includes('STALWART_ALLOW_INSECURE_HTTP=1 (--allow-insecure-http)'), message)
    }
  })

  test('starts in cleartext with the opt-in, from the flag or the variable', () => {
    const env = { ...STALWART, STALWART_URL: 'http://192.168.1.10' }
    assert.equal(cleartextOf(parseSelfHostedConfig(['--allow-insecure-http'], env)), true)
    for (const value of ['1', 'true', 'TRUE']) {
      assert.equal(cleartextOf(parseSelfHostedConfig([], { ...env, STALWART_ALLOW_INSECURE_HTTP: value })), true, value)
    }
    for (const value of ['0', 'false', '']) {
      assert.equal(parseSelfHostedConfig([], { ...env, STALWART_ALLOW_INSECURE_HTTP: value }).ok, false, value)
    }
  })

  test('a variable value that is neither on nor off is an invalid setting', () => {
    const r = parseSelfHostedConfig([], { ...STALWART, STALWART_ALLOW_INSECURE_HTTP: 'yes please' })
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).includes('STALWART_ALLOW_INSECURE_HTTP: "yes please" is neither on nor off'))
  })

  test('on loopback, and every https:// URL, start as before, with or without the opt-in', () => {
    for (const url of [
      'http://localhost:8080',
      'http://LOCALHOST',
      'http://127.0.0.1:8080',
      'http://127.1.2.3',
      'http://[::1]:8080',
      'https://192.168.1.10',
      'https://mail.localhost',
    ]) {
      assert.equal(cleartextOf(parseSelfHostedConfig([], { ...STALWART, STALWART_URL: url })), undefined, url)
      assert.equal(
        cleartextOf(parseSelfHostedConfig(['--allow-insecure-http'], { ...STALWART, STALWART_URL: url })),
        undefined,
        url
      )
    }
  })

  test('on an example domain starts without an account, since nothing is sent', () => {
    const r = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: 'http://mail.example.com' })
    assert.ok(r.ok && 'unconfigured' in r)
    const invalid = parseSelfHostedConfig(['--port', 'x'], { ...STALWART, STALWART_URL: 'http://mail.example.com' })
    assert.ok(!(invalid.ok || invalid.message.includes('cleartext')), invalid.ok ? '' : invalid.message)
  })
})

describe('--help', () => {
  test('lists every setting with its environment variable, and needs none of them', () => {
    for (const flag of ['--help', '-h']) {
      const r = parseSelfHostedConfig([flag], {})
      assert.deepEqual(r, { help: true, message: HELP, ok: false })
    }
    for (const variable of [
      'STALWART_URL (--stalwart-url)',
      'STALWART_USERNAME (--username)',
      'STALWART_PASSWORD:',
      'STALWART_ALLOW_INSECURE_HTTP (--allow-insecure-http)',
      'STALWART_EMAIL (--email)',
      'MCP_ACCESS (--access)',
      'MCP_TRANSPORT (--transport)',
      'MCP_HOST (--host)',
      'MCP_PORT (--port)',
      'MCP_PUBLIC_URL (--public-url)',
      'MCP_AUTH_TOKEN:',
      'LOG_LEVEL:',
      'NODE_ENV:',
      'BETTERSTACK_SOURCE_TOKEN:',
      'BETTERSTACK_ENDPOINT:',
      'BETTERSTACK_ERRORS_DSN:',
    ]) {
      assert.ok(HELP.includes(`\n  ${variable}`), variable)
    }
  })
})

describe('helpers', () => {
  test('basicAuthorization', () => {
    assert.equal(basicAuthorization('alice', 'pa:ss'), `Basic ${btoa('alice:pa:ss')}`)
  })

  test('defaultPublicUrl replaces a wildcard bind with loopback', () => {
    assert.equal(defaultPublicUrl('0.0.0.0', 8080), 'http://127.0.0.1:8080')
    assert.equal(defaultPublicUrl('::1', 8080), 'http://[::1]:8080')
    assert.equal(defaultPublicUrl('mcp.internal', 80), 'http://mcp.internal:80')
  })
})

describe('links and the shared folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-dir-config-'))
  after(() => rmSync(dir, { force: true, recursive: true }))

  const failure = (argv: string[], env: Record<string, string> = {}): string => {
    const r = parseSelfHostedConfig(argv, { ...STALWART, ...env })
    assert.equal(r.ok, false, argv.join(' '))
    return r.ok ? '' : r.message
  }

  test('MCP_SHARED_DIR (--shared-dir) is the folder as the server sees it; the client path defaults to it', () => {
    const r = parseSelfHostedConfig([], { ...STALWART, MCP_SHARED_DIR: dir })
    assertIncludes(r, { links: true, sharedFolder: { clientDir: dir, dir } })
    const both = parseSelfHostedConfig(['--shared-dir', dir, '--client-shared-dir', 'C:\\Users\\ada\\Mail'], STALWART)
    assertIncludes(both, { sharedFolder: { clientDir: 'C:\\Users\\ada\\Mail', dir } })
  })

  test('the shared folder must be an existing writable directory, and the client path needs it', () => {
    assert.ok(failure(['--shared-dir', join(dir, 'missing')]).includes('MCP_SHARED_DIR (--shared-dir):'))
    const file = join(dir, 'a-file')
    writeFileSync(file, 'x')
    assert.ok(failure([], { MCP_SHARED_DIR: file }).includes('is not a directory'))
    assert.ok(
      failure(['--client-shared-dir', '/Users/ada/Mail']).includes('MCP_CLIENT_SHARED_DIR (--client-shared-dir)')
    )
    // root writes anywhere, so the read-only case only shows for other users.
    if (process.getuid?.() !== 0) {
      const readOnly = mkdtempSync(join(dir, 'ro-'))
      chmodSync(readOnly, 0o500)
      assert.ok(failure(['--shared-dir', readOnly]).includes('is not writable'))
    }
  })

  test('MCP_LINKS (--links) is on, off or auto; auto is on off loopback or with a public URL', () => {
    const links = (argv: string[], env: Record<string, string> = {}): unknown => {
      const r = parseSelfHostedConfig(argv, { ...STALWART, ...env })
      return r.ok && 'config' in r ? r.config.links : r
    }
    assert.equal(links(['--links', 'off']), false)
    assert.equal(links([], { MCP_LINKS: 'off' }), false)
    assert.equal(links(['--links', 'on'], { MCP_LINKS: 'off' }), true)
    assert.equal(links(['--links', 'auto']), false)
    assert.equal(links(['--links', 'auto', '--host', '0.0.0.0']), true)
    assert.equal(links(['--links', 'auto', '--public-url', 'http://127.0.0.1:8095']), true)
    assert.ok(failure(['--links', 'yes']).includes('MCP_LINKS (--links): "yes"'))
  })

  test('loopback is 127.0.0.0/8, ::1 and localhost; a wildcard bind is not', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', 'localhost', 'LOCALHOST']) {
      assert.equal(isLoopbackHost(host), true, host)
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'mcp.example.com', '128.0.0.1']) {
      assert.equal(isLoopbackHost(host), false, host)
    }
  })

  test('a start without an account carries them too, for the tool descriptions', () => {
    const r = parseSelfHostedConfig(['--links', 'off'], { MCP_SHARED_DIR: dir })
    assert.ok(r.ok && 'unconfigured' in r)
    assert.equal(r.unconfigured.links, false)
    assert.deepEqual(r.unconfigured.sharedFolder, { clientDir: dir, dir })
  })
})
