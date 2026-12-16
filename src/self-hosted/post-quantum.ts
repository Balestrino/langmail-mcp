// Whether the runtime's TLS offers the post-quantum key exchange
// X25519MLKEM768, read from version numbers so the package runs under Node and
// Bun alike without a Bun API (AGENTS.md, Runtime). Under Node it follows the
// OpenSSL Node is linked against, not Node's own version: a distribution's
// build against an older system OpenSSL offers no ML-KEM whatever its version.
// Measured per runtime in langmail/langmail-mcp#97: OpenSSL 3.5 (Node 22.20,
// 24.5) and Bun 1.4.1 are the first that offer it.

const VERSION_RE = /^(\d+)\.(\d+)(?:\.(\d+))?/u

type Version = [number, number, number]

const parseVersion = (raw: string | undefined): Version | undefined => {
  const match = raw ? VERSION_RE.exec(raw) : null
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : undefined
}

const atLeast = (version: Version, floor: Version): boolean => {
  for (let i = 0; i < 3; i += 1) {
    if (version[i] !== floor[i]) {
      return (version[i] ?? 0) > (floor[i] ?? 0)
    }
  }
  return true
}

const BUN_FLOOR: Version = [1, 4, 1]
const OPENSSL_FLOOR: Version = [3, 5, 0]

const WHY = 'so the app password reaches Stalwart over classical key exchange only'

// The startup warning for a runtime without X25519MLKEM768, or undefined when
// it offers it. versions is process.versions, or a test's.
export const postQuantumWarning = (versions: { bun?: string; openssl?: string }): string | undefined => {
  if (versions.bun !== undefined) {
    const bun = parseVersion(versions.bun)
    return bun && atLeast(bun, BUN_FLOOR)
      ? undefined
      : `Bun ${versions.bun} does not offer post-quantum key exchange (X25519MLKEM768), ${WHY}. Upgrade to Bun 1.4.1 or later.`
  }
  const openssl = parseVersion(versions.openssl)
  return openssl && atLeast(openssl, OPENSSL_FLOOR)
    ? undefined
    : `This Node is linked against OpenSSL ${versions.openssl ?? '(unknown)'}, which does not offer post-quantum key exchange (X25519MLKEM768), ${WHY}. Upgrade to Node 22.20 or later, or 24.5 or later, built against OpenSSL 3.5 or later.`
}
