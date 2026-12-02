// The dependency probes MCP's /readyz runs. The runner that times them out
// and caches a ready result is `readiness-runner.ts`, a copy of the one auth uses.

import { type Check } from './readiness-runner.ts'

const TRAILING_SLASHES_RE = /\/+$/u

// Auth's own readiness at the issuer's origin (`https://auth.langmail.me/readyz`
// for the issuer `https://auth.langmail.me/api/auth`), the endpoint the "Auth
// ready" uptime monitor reads. Auth counts as ready only on a 200, so MCP is
// not ready whenever auth is not, including when auth cannot read its tables
// and sign-in fails. A probe of userinfo without a token only proved auth
// answers HTTP, and it did while sign-in was broken on 2026-11-30.
export const authReady =
  (authIssuer: string): Check =>
  async (timeoutMs) => {
    const res = await fetch(`${new URL(authIssuer).origin}/readyz`, { signal: AbortSignal.timeout(timeoutMs) })
    if (res.status !== 200) {
      throw new Error(`HTTP ${res.status}`)
    }
    return `HTTP ${res.status}`
  }

// Reachability of Stalwart's JMAP/DAV egress — where the validated bearer is
// forwarded for every tool call. Probes the JMAP session endpoint; any HTTP
// response (it answers 200 even unauthenticated) proves the path is alive.
export const stalwartReachable =
  (stalwartUrl: string): Check =>
  async (timeoutMs) => {
    const base = stalwartUrl.replace(TRAILING_SLASHES_RE, '')
    const res = await fetch(`${base}/jmap/session`, { signal: AbortSignal.timeout(timeoutMs) })
    return `HTTP ${res.status}`
  }
