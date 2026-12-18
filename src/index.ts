// MCP resource server entrypoint.
//
// Routing + auth live in `handler.ts`; this file owns process-level
// concerns: reading env, spinning up Bun.serve, and (phase 2) handing
// the authenticated request stream to StreamableHTTPServerTransport.
//
// See spec/02-mcp.md for the design; spec/03 §MCP RS auth model for
// why we trust /auth/userinfo rather than verifying JWTs locally.

import { agentActivityRecorderFromEnv } from './activity/record-agent-activity.ts'
import { createAttachmentDownload } from './attachments/download.ts'
import { createTicketStore } from './attachments/tickets.ts'
import { createAttachmentUpload } from './attachments/upload.ts'
import { createUploadTicketStore } from './attachments/upload-tickets.ts'
import { internalAuthFromEnv } from './auth-internal.ts'
import { calendarFeedFromEnv } from './calendar-feeds/live-deps.ts'
import { makeCalendarShareStore } from './calendar-feeds/shares.ts'
import { makeCustomDomainStore } from './custom-domains/store.ts'
import { createImageProxy, createImageProxyStore } from './email-render/image-proxy.ts'
import { createRoutes } from './handler.ts'
import { makeJmapLive } from './jmap/index.ts'
import { initErrorTracking } from './logger/error-tracking.ts'
import { logger } from './logger/index.ts'
import { createMcpHandler } from './mcp/handler.ts'
import { logObservabilityConfig } from './observability/config.ts'
import { describeError } from './observability/errors.ts'
import { makeBookingAvailability } from './tools/booking-common.ts'

initErrorTracking('mcp')

const TRAILING_SLASHES_RE = /\/+$/u

const PORT = Number(process.env.MCP_PORT ?? 8080)
const HOST = process.env.MCP_HOST ?? '127.0.0.1'

const PUBLIC_URL = (process.env.MCP_PUBLIC_URL ?? `http://${HOST}:${PORT}`).replace(TRAILING_SLASHES_RE, '')
const STALWART_URL = (process.env.STALWART_PUBLIC_URL ?? 'https://mail.langmail.me').replace(TRAILING_SLASHES_RE, '')

// Better Auth is the OpenID Provider for the MCP server (as for the web app):
// clients authenticate against it, and we validate every bearer at its userinfo.
// The issuer mirrors services/auth's `${baseURL}/api/auth` derivation.
const AUTH_URL = (process.env.AUTH_PUBLIC_URL ?? 'https://auth.langmail.me').replace(TRAILING_SLASHES_RE, '')
const AUTH_ISSUER = `${AUTH_URL}/api/auth`

// One JMAP session cache + one ticket store shared between the MCP tool
// surface (download_attachment and download_email mint) and the plain-HTTP download route
// (GET /attachments/:token redeems); the upload ticket store does the same
// for upload_attachments and PUT /attachments/uploads/:token. The
// image-proxy store follows the same mint/redeem split for preview_email's
// remote images.
const jmapLive = makeJmapLive(STALWART_URL)
const tickets = createTicketStore()
const uploadTickets = createUploadTicketStore()
const imageTokens = createImageProxyStore()
// Auth's internal endpoints: calendar sharing, the share feeds, the user's own
// domain and the agent-activity record, and what runs without them (auth-internal.ts).
const internalAuth = internalAuthFromEnv({
  authInternalToken: process.env.AUTH_INTERNAL_TOKEN,
  authServiceUrl: (process.env.AUTH_SERVICE_URL ?? AUTH_URL).replace(TRAILING_SLASHES_RE, ''),
})

const routes = createRoutes({
  attachmentDownload: createAttachmentDownload(jmapLive, tickets),
  attachmentUpload: createAttachmentUpload(jmapLive, uploadTickets),
  authIssuer: AUTH_ISSUER,
  // Calendar share feeds: the share and the owner's Stalwart credential from
  // Auth's internal endpoints.
  calendarFeed: calendarFeedFromEnv(internalAuth, STALWART_URL),
  imageProxy: createImageProxy(imageTokens),
  mcpHandler: createMcpHandler({
    bookingAvailable: makeBookingAvailability(jmapLive),
    ...(internalAuth
      ? { calendarShares: makeCalendarShareStore(internalAuth), customDomains: makeCustomDomainStore(internalAuth) }
      : {}),
    allowRemoteImages: process.env.MCP_ALLOW_REMOTE_IMAGES === 'true',
    imageTokens,
    live: jmapLive,
    publicUrl: PUBLIC_URL,
    recordAgentActivity: agentActivityRecorderFromEnv(internalAuth),
    stalwartUrl: STALWART_URL,
    tickets,
    uploadTickets,
  }),
  publicUrl: PUBLIC_URL,
  stalwartUrl: STALWART_URL,
})

const server = Bun.serve({
  // Without this, an exception escaping the handler becomes Bun's default 500
  // and no system records it (L-2 in the 2026-06-18 security review). With it,
  // the failure reaches Better Stack error tracking through pinoIntegration's
  // capture of `error`-level lines — no further wiring.
  error: (error: Error): Response => {
    logger.error(describeError(error), 'mcp unhandled request error')
    return new Response(JSON.stringify({ error: 'internal_error' }), {
      headers: { 'content-type': 'application/json' },
      status: 500,
    })
  },
  fetch: routes.fetch,
  hostname: HOST,
  port: PORT,
})

logObservabilityConfig()

logger.info(
  {
    address: `http://${server.hostname}:${server.port}`,
    publicUrl: PUBLIC_URL,
    authIssuer: AUTH_ISSUER,
    jmapUpstream: STALWART_URL,
  },
  'mcp listening'
)
