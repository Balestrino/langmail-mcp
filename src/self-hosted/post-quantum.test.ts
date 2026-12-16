import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { postQuantumWarning } from './post-quantum.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts).

describe('postQuantumWarning', () => {
  test('Bun from 1.4.1 offers X25519MLKEM768: no warning', () => {
    for (const bun of ['1.4.1', '1.4.5', '1.5.0', '2.0.0']) {
      assert.equal(postQuantumWarning({ bun, openssl: '1.1.0' }), undefined, bun)
    }
  })

  test('Bun before 1.4.1 gets a warning naming the version to upgrade to', () => {
    for (const bun of ['1.4.0', '1.3.9', '1.1.30']) {
      const warning = postQuantumWarning({ bun, openssl: '1.1.0' })
      assert.ok(warning?.includes(`Bun ${bun}`), bun)
      assert.ok(warning?.includes('Bun 1.4.1 or later'), bun)
    }
  })

  test('Node linked against OpenSSL 3.5 or later: no warning', () => {
    for (const openssl of ['3.5.0', '3.5.4', '3.6.1', '4.0.0']) {
      assert.equal(postQuantumWarning({ openssl }), undefined, openssl)
    }
  })

  test('Node linked against an older OpenSSL, a distribution build included, gets a warning', () => {
    for (const openssl of ['3.0.16', '3.0.13+quic', '3.4.9', '1.1.1w']) {
      const warning = postQuantumWarning({ openssl })
      assert.ok(warning?.includes(`OpenSSL ${openssl}`), openssl)
      assert.ok(warning?.includes('Node 22.20 or later, or 24.5 or later'), openssl)
    }
  })

  test('an unknown OpenSSL warns', () => {
    assert.ok(postQuantumWarning({})?.includes('OpenSSL (unknown)'))
  })
})
