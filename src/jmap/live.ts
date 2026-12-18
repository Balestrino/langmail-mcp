// Shared JMAP live-deps plumbing: a per-credential session cache plus the
// account-id resolution every JMAP call needs. Extracted so consumers
// (MCP tools, the email-agent's enrichment writer) don't each re-implement
// it (DRY).

import { accountIdForMail, fetchSession } from './session.ts'
import { type JmapSession } from './types.ts'

export interface JmapLive {
  getSession: (authorization: string) => Promise<JmapSession>
  resolveAccountId: (authorization: string) => Promise<string>
}

export const makeJmapLive = (stalwartUrl: string, validateSession?: (session: JmapSession) => void): JmapLive => {
  // Cache by the Authorization header value (single process) rather than by
  // principal — cheaper than re-deriving the principal from another userinfo
  // call. The JMAP session resource is stable for a mailbox's lifetime.
  const sessionByAuthorization = new Map<string, JmapSession>()

  const getSession = async (authorization: string): Promise<JmapSession> => {
    const hit = sessionByAuthorization.get(authorization)
    if (hit) {
      return hit
    }
    const session = await fetchSession(stalwartUrl, authorization)
    validateSession?.(session)
    sessionByAuthorization.set(authorization, session)
    return session
  }

  return {
    getSession,
    resolveAccountId: async (authorization) => accountIdForMail(await getSession(authorization)),
  }
}
