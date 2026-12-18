// The self-hosted server's startup check: ask Stalwart for the JMAP
// session with the configured username and app password. Wrong credentials,
// an unreachable server and a server that advertises its API somewhere other
// than STALWART_URL all stop the start with a message that names what to fix,
// instead of failing on the agent's first tool call.

import { fetchSession, JmapError } from '../jmap/session.ts'

export interface CheckedSession {
  // The account's login as Stalwart reports it; the sending identity is
  // picked by it (tools/draft-common.ts), falling back to the only identity.
  principal: string
}

export type CheckResult = { ok: true; session: CheckedSession } | { message: string; ok: false }

const TIMEOUT_MS = 15_000

export const checkStalwartCredentials = async (
  stalwartUrl: string,
  username: string,
  authorization: string,
  fetchImpl: typeof fetch = fetch
): Promise<CheckResult> => {
  try {
    const session = await fetchSession(stalwartUrl, authorization, {
      fetchImpl,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return { ok: true, session: { principal: session.username ?? username } }
  } catch (error) {
    if (error instanceof JmapError && (error.status === 401 || error.status === 403)) {
      return {
        message: `Stalwart at ${stalwartUrl} rejected username "${username}" with that password. Check STALWART_USERNAME (--username) and STALWART_PASSWORD; an app password from Stalwart's account settings works where a password with two-factor sign-in does not.`,
        ok: false,
      }
    }
    return {
      message: `Could not load the JMAP session from ${stalwartUrl} (${error instanceof Error ? error.message : String(error)}). Check STALWART_URL (--stalwart-url) and Stalwart's public URL setting.`,
      ok: false,
    }
  }
}
