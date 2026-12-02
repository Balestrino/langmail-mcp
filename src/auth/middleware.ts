// Authentication boundary for the MCP resource server.
//
// `authenticate(request)` returns either:
//   - an AuthContext (principal + raw token, for downstream JMAP calls), or
//   - a 401 Response with a WWW-Authenticate header pointing at our
//     RFC 9728 protected-resource metadata so MCP clients can self-
//     bootstrap discovery, when the token is missing or bad, or
//   - a 503 Response when auth cannot say whether the token is good. That
//     error is logged, so it reaches error tracking and the error-rate alert,
//     and nothing is cached: the next request asks auth again.
//
// Token validity and the agent's access level are established by calling
// Better Auth's /oauth2/userinfo, then caching the answer for at most a minute
// or until the token expires (token-cache.ts). See
// docs/reference/security/authentication.md in langmail/platform.

import { type AccessLevel } from '../access/levels.ts'
import { logger } from '../logger/index.ts'
import { describeError } from '../observability/errors.ts'
import { AuthUnavailableError } from './auth-unavailable-error.ts'
import { MCP_SCOPES } from './scopes.ts'
import { type TokenCache } from './token-cache.ts'
import { fetchUserinfo, UserinfoError } from './userinfo.ts'

export interface AuthContext {
  // The agent's access level (src/access/levels.ts), from userinfo's
  // `langmail_access` claim.
  access: AccessLevel
  exp: number
  principal: string
  token: string
  // The `auth.user` id (userinfo's `sub`), for the agent-activity record.
  userId: string
}

export interface AuthMiddlewareOptions {
  // Better Auth OIDC issuer, e.g. https://auth.langmail.me/api/auth. The
  // per-token principal is resolved at `${authIssuer}/oauth2/userinfo`.
  authIssuer: string
  cache: TokenCache
  publicUrl: string
}

export type AuthMiddleware = (req: Request) => Promise<AuthContext | Response>

const BEARER_RE = /^Bearer\s+(.+)$/iu

export const createAuthMiddleware = (opts: AuthMiddlewareOptions): AuthMiddleware => {
  // `scope` tells a client following the MCP spec's scope selection which
  // scopes to request on authorize (RFC 6750 §3).
  const challenge = `Bearer realm="mcp", resource_metadata="${opts.publicUrl}/.well-known/oauth-protected-resource", scope="${MCP_SCOPES.join(' ')}"`

  const unauth = (error?: string): Response => {
    const wa = error ? `${challenge}, error="${error}"` : challenge
    return new Response(null, {
      headers: { 'www-authenticate': wa },
      status: 401,
    })
  }

  // `temporarily_unavailable` is RFC 6749's code for a server that cannot
  // handle the request now. No WWW-Authenticate challenge: the token may be
  // fine, so the client must not start a new sign-in.
  const unavailable = (): Response =>
    new Response(
      JSON.stringify({
        error: 'temporarily_unavailable',
        error_description: 'Sign-in is failing on our side. Your token was not rejected; try again shortly.',
      }),
      {
        headers: { 'cache-control': 'no-store', 'content-type': 'application/json', 'retry-after': '5' },
        status: 503,
      }
    )

  return async (req) => {
    const header = req.headers.get('authorization')
    if (!header) {
      return unauth()
    }
    const m = BEARER_RE.exec(header)
    if (!m) {
      return unauth('invalid_token')
    }
    const token = (m[1] ?? '').trim()

    const cached = opts.cache.get(token)
    if (cached) {
      return { ...cached, token }
    }

    try {
      const resolved = await fetchUserinfo(opts.authIssuer, token)
      opts.cache.set(token, resolved)
      return { ...resolved, token }
    } catch (error) {
      if (error instanceof UserinfoError) {
        return unauth('invalid_token')
      }
      if (error instanceof AuthUnavailableError) {
        logger.error(describeError(error), 'mcp could not validate a token: auth is unavailable')
        return unavailable()
      }
      throw error
    }
  }
}
