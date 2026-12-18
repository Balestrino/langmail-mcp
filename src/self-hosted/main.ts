// The self-hosted MCP server: someone's own Stalwart, a username and an app
// password, no Langmail service. Started by src/self-hosted.ts; the hosted
// server is src/index.ts.
//
// It talks to STALWART_URL only. It builds no Better Auth client, no client
// for Auth's internal endpoints and no calendar feed, so calendar sharing and
// the agent-activity record are off. Log shipping and error tracking follow
// the same Better Stack settings as hosted (logger/), which are unset unless
// the operator sets them.

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { ACCESS_LEVEL_NAMES } from '../access/levels.ts'
import { createAttachmentDownload } from '../attachments/download.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createAttachmentUpload } from '../attachments/upload.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxy, createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { initErrorTracking } from '../logger/error-tracking.ts'
import { logger } from '../logger/index.ts'
import { createMcpHandler, createMcpServerFactory, type McpHandlerConfig, type ServerContext } from '../mcp/handler.ts'
import { makeBookingAvailability } from '../tools/booking-common.ts'
import { checkStalwartCredentials } from './check-credentials.ts'
import { basicAuthorization, defaultPublicUrl, type ParseResult, parseSelfHostedConfig } from './config.ts'
import { type Listener, listen } from './listen.ts'
import { postQuantumWarning } from './post-quantum.ts'
import { createSelfHostedRoutes } from './routes.ts'
import { cannotListen, internalError, type StartOptions, type StartResult } from './start.ts'
import { startUnconfigured } from './unconfigured.ts'

// The start's warnings about how the app password travels, through logger,
// which the entrypoint points at stderr: over stdio, stdout is the protocol.
const warnAboutTls = (opts: StartOptions, parsed: ParseResult): void => {
  const noPostQuantum = postQuantumWarning(opts.versions ?? process.versions)
  if (noPostQuantum) {
    logger.warn({ outcome: 'no_post_quantum_tls' }, noPostQuantum)
  }
  const config = parsed.ok && 'config' in parsed ? parsed.config : undefined
  if (config?.cleartext) {
    logger.warn(
      { jmapUpstream: config.stalwartUrl, outcome: 'cleartext_stalwart' },
      `STALWART_URL ${config.stalwartUrl} is http:// on a host other than loopback, allowed by STALWART_ALLOW_INSECURE_HTTP (--allow-insecure-http): the app password goes over the network in cleartext. Use https:// to encrypt it.`
    )
  }
}

export const startSelfHosted = async (opts: StartOptions): Promise<StartResult> => {
  const parsed = parseSelfHostedConfig(opts.argv, opts.env)
  if (!parsed.ok) {
    return parsed
  }
  warnAboutTls(opts, parsed)
  if ('unconfigured' in parsed) {
    return startUnconfigured(parsed.unconfigured, opts)
  }
  const { config } = parsed
  const authorization = basicAuthorization(config.username, config.password)

  const checked = await checkStalwartCredentials(config.stalwartUrl, config.username, authorization)
  if (!checked.ok) {
    return checked
  }

  // The one context every tool call acts with: the Basic credential goes
  // where the hosted server puts the client's bearer.
  // The principal picks the sending identity: STALWART_EMAIL when set, else
  // the login Stalwart reports.
  const ctx: ServerContext = {
    access: config.access,
    principal: config.email ?? checked.session.principal,
    token: authorization,
    userId: '',
  }

  const jmapLive = makeJmapLive(config.stalwartUrl)
  const tickets = createTicketStore()
  const uploadTickets = createUploadTicketStore()
  const imageTokens = createImageProxyStore()
  const ticketRoutes = {
    attachmentDownload: createAttachmentDownload(jmapLive, tickets),
    attachmentUpload: createAttachmentUpload(jmapLive, uploadTickets),
    imageProxy: createImageProxy(imageTokens),
  }

  // The listener comes first: the tools mint links under its URL, and over
  // stdio with no port set it takes whatever port is free. With links off,
  // it serves no ticket route, and over stdio there is none.
  let handleMcp: ((req: Request) => Promise<Response>) | undefined
  const routes = createSelfHostedRoutes({
    ...(config.links ? { tickets: ticketRoutes } : {}),
    ...(config.transport === 'http' && config.authToken
      ? {
          mcp: {
            authToken: config.authToken,
            handle: (req: Request) =>
              handleMcp ? handleMcp(req) : Promise.resolve(new Response(null, { status: 503 })),
          },
        }
      : {}),
  })
  let server: Listener | undefined
  if (config.links || config.transport === 'http') {
    try {
      server = await listen({ fetch: routes, host: config.host, onError: internalError, port: config.port ?? 0 })
    } catch (error) {
      return cannotListen(config.host, config.port ?? 0, error)
    }
  }
  const listenUrl = server ? defaultPublicUrl(config.host, server.port) : undefined
  // Without a listener no link is minted that opens: the download and upload
  // tools say so (tools/delivery.ts), and preview_email embeds its images
  // (email-render/embed-images.ts).
  const publicUrl = config.publicUrl ?? listenUrl ?? defaultPublicUrl(config.host, 80)
  const stopListener = async (): Promise<void> => {
    await server?.stop()
  }

  const bookingAvailable = makeBookingAvailability(jmapLive)
  const mcpConfig: McpHandlerConfig = {
    bookingAvailable,
    allowRemoteImages: opts.env.MCP_ALLOW_REMOTE_IMAGES === 'true',
    imageTokens,
    links: config.links,
    live: jmapLive,
    mode: 'self-hosted',
    publicUrl,
    recordAgentActivity: () => Promise.resolve(),
    ...(config.sharedFolder ? { sharedFolder: config.sharedFolder } : {}),
    stalwartUrl: config.stalwartUrl,
    tickets,
    uploadTickets,
  }

  let closeStdio: (() => Promise<void>) | undefined
  if (config.transport === 'http') {
    const handler = createMcpHandler(mcpConfig)
    const authCtx = { ...ctx, exp: 0 }
    handleMcp = (req) => handler(req, authCtx)
  } else {
    // One session for the life of the process: booking is checked once, at
    // start; turning it on later needs a restart.
    const mcpServer = createMcpServerFactory(mcpConfig)({ ...ctx, booking: await bookingAvailable(ctx.token) })
    const transport = new StdioServerTransport(opts.stdin, opts.stdout)
    await mcpServer.connect(transport)
    closeStdio = () => mcpServer.close()
    // The client closing stdin ends the session: stop the listener too.
    mcpServer.server.onclose = () => {
      closeStdio = undefined
      stopListener().then(
        () => opts.onStdioClosed?.(),
        () => opts.onStdioClosed?.()
      )
    }
  }

  logger.info(
    {
      access: config.access,
      jmapUpstream: config.stalwartUrl,
      links: config.links,
      listenUrl,
      publicUrl,
      sharedFolder: config.sharedFolder !== undefined,
      transport: config.transport,
    },
    `self-hosted mcp ready at ${ACCESS_LEVEL_NAMES[config.access]} access`
  )

  return {
    ok: true,
    started: {
      ...(listenUrl ? { listenUrl } : {}),
      ...(config.links ? { publicUrl } : {}),
      stop: async () => {
        await closeStdio?.()
        await stopListener()
      },
      transport: config.transport,
    },
  }
}

// What the entrypoint runs: start, or say why not on stderr and exit non-zero.
export const run = async (): Promise<void> => {
  // A no-op unless NODE_ENV=production and BETTERSTACK_ERRORS_DSN are set.
  initErrorTracking('mcp-self-hosted')
  const result = await startSelfHosted({
    argv: process.argv.slice(2),
    env: process.env,
    onStdioClosed: () => process.exit(0),
  })
  if (!result.ok) {
    if (result.help) {
      process.stdout.write(result.message)
      process.exit(0)
    }
    process.stderr.write(`${result.message}\n`)
    process.exit(2)
  }
}
