// JMAP session discovery.
//
// The session resource changes rarely (accountId is stable for the
// lifetime of a mailbox), so callers cache it (see `live.ts`). Auth is
// caller-provided: MCP passes a validated client bearer, the email-agent
// passes a credential minted by the auth service — this module never
// mints tokens itself.

import { fetchJmapOnOrigin, isJmapUrlOnOrigin } from './http.ts'
import { jmapTimeoutSignal } from './timeout.ts'
import { type JmapSession } from './types.ts'

export class JmapError extends Error {
  status: number
  // RFC 8620 method-level error type (e.g. "cannotCalculateChanges") when the
  // server answered the call with an `error` method response; undefined for
  // transport-level failures. Lets callers branch on recoverable conditions.
  errorType: string | undefined
  constructor(status: number, message: string, errorType?: string) {
    super(message)
    this.status = status
    this.errorType = errorType
    this.name = 'JmapError'
  }
}

const TRAILING_SLASHES_RE = /\/+$/u

// Build the Authorization header for a per-request Stalwart credential. Every
// JMAP wrapper takes the *full* header value, so Basic credentials (the agent's
// stalwart-credential seam) and OAuth bearers (MCP) share one seam. The
// hosted MCP passes a raw OAuth token, which becomes a Bearer header; the
// self-hosted mode (src/self-hosted/) passes a ready `Basic …` header, which
// goes through unchanged. A hosted client cannot reach the pass-through: its
// bearer is checked at Better Auth's userinfo first, which rejects `Basic …`.
const BASIC_RE = /^Basic /u
export const bearerAuthorization = (credential: string): string =>
  BASIC_RE.test(credential) ? credential : `Bearer ${credential}`

const advertisedUrl = (body: Record<string, unknown>, key: string, origin: string): string => {
  const value = body[key]
  if (typeof value !== 'string' || !value) {
    throw new JmapError(200, `malformed JMAP session response: missing ${key}`)
  }
  const target = URL.parse(value)
  if (!(target && isJmapUrlOnOrigin(target, origin))) {
    throw new JmapError(200, `JMAP ${key} must be an absolute URL on ${origin}`)
  }
  // Return the original template, with its RFC 6570 variables intact.
  return value
}

interface FetchSessionOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export const fetchSession = async (
  stalwartBase: string,
  authorization: string,
  { fetchImpl, signal = jmapTimeoutSignal() }: FetchSessionOptions = {}
): Promise<JmapSession> => {
  const url = `${stalwartBase.replace(TRAILING_SLASHES_RE, '')}/.well-known/jmap`
  const res = await fetchJmapOnOrigin(url, { headers: { authorization }, signal }, fetchImpl)
  if (res.status !== 200) {
    throw new JmapError(res.status, `jmap session returned ${res.status}`)
  }
  const body: unknown = await res.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
  })
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new JmapError(200, 'malformed JMAP session response')
  }
  const session = body as Record<string, unknown>
  const { primaryAccounts, username } = session
  if (!primaryAccounts || typeof primaryAccounts !== 'object' || Array.isArray(primaryAccounts)) {
    throw new JmapError(200, 'malformed JMAP session response: missing primaryAccounts')
  }

  const { origin } = new URL(url)
  return {
    apiUrl: advertisedUrl(session, 'apiUrl', origin),
    downloadUrl: advertisedUrl(session, 'downloadUrl', origin),
    primaryAccounts: primaryAccounts as Record<string, string>,
    uploadUrl: advertisedUrl(session, 'uploadUrl', origin),
    ...(typeof username === 'string' && username ? { username } : {}),
  }
}

export const accountIdForMail = (session: JmapSession): string => {
  const id = session.primaryAccounts['urn:ietf:params:jmap:mail']
  if (!id) {
    throw new JmapError(200, 'no primary mail account in session')
  }
  return id
}

// Stalwart serves the Sieve capability (RFC 9661) on the same account as
// mail; the fallback covers a session resource that only advertises the
// mail primary.
export const accountIdForSieve = (session: JmapSession): string =>
  session.primaryAccounts['urn:ietf:params:jmap:sieve'] ?? accountIdForMail(session)

// Same story for the contacts capability (RFC 9610): Stalwart hosts address
// books on the mail account, so fall back to the mail primary when the
// session omits a contacts primary.
export const accountIdForContacts = (session: JmapSession): string =>
  session.primaryAccounts['urn:ietf:params:jmap:contacts'] ?? accountIdForMail(session)

// And for submission (RFC 8621 §7): identities and submissions live on the
// account that owns the mail, so the mail primary is the fallback.
export const accountIdForSubmission = (session: JmapSession): string =>
  session.primaryAccounts['urn:ietf:params:jmap:submission'] ?? accountIdForMail(session)
