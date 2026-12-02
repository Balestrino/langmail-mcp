// Auth could not say whether the token is good: userinfo answered a status
// other than 200, 401 or 403, answered a body that is not JSON, timed out, or
// could not be reached. On 2026-11-30 auth answered 500 while sign-in was
// broken, and every agent was told its token was invalid.
export class AuthUnavailableError extends Error {
  status?: number
  constructor(message: string, opts: { cause?: unknown; status?: number } = {}) {
    super(message, { cause: opts.cause })
    if (opts.status !== undefined) {
      this.status = opts.status
    }
    this.name = 'AuthUnavailableError'
  }
}
