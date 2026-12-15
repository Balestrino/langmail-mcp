// The self-hosted server started with no account: none of STALWART_URL,
// STALWART_USERNAME and STALWART_PASSWORD set, or STALWART_URL on a reserved
// example domain whatever the other two say (config.ts). Directories such as
// Glama and the Docker MCP Catalog start a server this way to list its tools.
//
// It answers initialize and tools/list exactly as a configured server at the
// same access level does, because it is built by the same factory. Every tool
// call gets an in-band error naming the settings to set, or the example URL
// to replace. The guard replaces
// the tools/call handler, so no tool callback runs, and the Stalwart URL is a
// placeholder that cannot resolve: nothing leaves the process. There is no
// credential check and no ticket listener; over http the listener serves
// /mcp only, behind MCP_AUTH_TOKEN.

import { type Writable } from 'node:stream'
import { type McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { ACCESS_LEVEL_NAMES } from '../access/levels.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { logger } from '../logger/index.ts'
import { createMcpServerFactory, type ServerContext, serveOverHttp } from '../mcp/handler.ts'
import { errorResult } from '../tools/result.ts'
import {
  ACCOUNT_SETTINGS,
  defaultPublicUrl,
  describeCredential,
  type UnconfiguredConfig,
  type UnconfiguredWhy,
} from './config.ts'
import { listen } from './listen.ts'
import { createSelfHostedRoutes } from './routes.ts'
import { cannotListen, internalError, type StartOptions, type StartResult } from './start.ts'

// RFC 6761: .invalid never resolves.
const PLACEHOLDER_URL = 'http://stalwart-not-configured.invalid'

// What the model reads, one text per cause, so the agent points the user at
// the setting that is wrong. No hosted service is named here (mcp-distribution
// skill, Starting without credentials).
export const notConfiguredText = (tool: string, config: UnconfiguredWhy): string => {
  if (config.why === 'no-account') {
    return [
      `${tool} did not run: this MCP server has no mail account configured, so nothing was read, changed or sent.`,
      'The user sets these where the MCP client starts the server (its environment or flags), then restarts it:',
      ACCOUNT_SETTINGS,
    ].join('\n')
  }
  // The username and password were never checked, so the text does not say
  // they are right; it names only those left unset.
  return [
    `${tool} did not run: STALWART_URL names ${config.exampleHost}, a reserved example domain that is no real mail server, so this MCP server connected to nothing and nothing was read, changed or sent.`,
    'The user replaces STALWART_URL (--stalwart-url) with the base URL of their own Stalwart server where the MCP client starts the server (its environment or flags), then restarts it.',
    ...(config.unset.length > 0
      ? ['These are unset too and need setting there:', ...config.unset.map(describeCredential)]
      : []),
  ].join('\n')
}

const HOSTED_LINE = 'No server of your own? Langmail hosts one: https://langmail.me/?ref=langmail-mcp'

// For the person who started the server, on stderr. The link is the one
// place the hosted service is mentioned. With a credential unset, a real URL
// alone would not start the server (the startup checks), so the notice names
// what is unset the way the tool error does.
const exampleUrlNotice = (config: Extract<UnconfiguredWhy, { why: 'example-url' }>): string[] => {
  const lead = `STALWART_URL names the reserved example domain ${config.exampleHost}, so no mail account is used and nothing is sent to it: every tool call fails until STALWART_URL is your Stalwart server's URL`
  if (config.unset.length === 0) {
    return [`${lead}, which starts the server with that account (langmail-mcp --help).`]
  }
  return [`${lead} and these are set too (langmail-mcp --help):`, ...config.unset.map(describeCredential)]
}

export const notConfiguredNotice = (config: UnconfiguredWhy): string =>
  [
    ...(config.why === 'example-url'
      ? exampleUrlNotice(config)
      : [
          'No mail account is configured: every tool call fails until STALWART_URL, STALWART_USERNAME and STALWART_PASSWORD are set (langmail-mcp --help).',
        ]),
    HOSTED_LINE,
    '',
  ].join('\n')

type OpaqueSetRequestHandler = (method: string, handler: (request: unknown) => unknown) => void

const calledToolName = (request: unknown): string => {
  const name = (request as { params?: { name?: unknown } } | undefined)?.params?.name
  return typeof name === 'string' ? name : 'The tool'
}

// Answers every tools/call, including one for a tool outside the access level
// from a cached list, with the not-configured error. Through the prototype's
// setRequestHandler: restrictToAccess patched the instance's, which would wrap
// this handler in its own refusal.
const answerEveryCall = (server: McpServer, config: UnconfiguredWhy): McpServer => {
  const lowLevel = server.server
  const setRequestHandler = (Object.getPrototypeOf(lowLevel) as { setRequestHandler: OpaqueSetRequestHandler })
    .setRequestHandler
  setRequestHandler.call(lowLevel, 'tools/call', (request) => {
    const tool = calledToolName(request)
    logger.warn({ outcome: 'not_configured', tool }, 'mcp tool call without an account')
    return Promise.resolve(errorResult(notConfiguredText(tool, config)))
  })
  return server
}

export const startUnconfigured = async (config: UnconfiguredConfig, opts: StartOptions): Promise<StartResult> => {
  const ctx: ServerContext = { access: config.access, principal: '', token: '', userId: '' }
  const publicUrl = config.port === undefined ? 'http://127.0.0.1' : defaultPublicUrl(config.host, config.port)
  const buildServer = createMcpServerFactory({
    imageTokens: createImageProxyStore(),
    // Only the descriptions follow these, so tools/list matches a configured
    // server's.
    links: config.links,
    live: makeJmapLive(PLACEHOLDER_URL),
    mode: 'self-hosted',
    publicUrl,
    recordAgentActivity: () => Promise.resolve(),
    ...(config.sharedFolder ? { sharedFolder: config.sharedFolder } : {}),
    stalwartUrl: PLACEHOLDER_URL,
    tickets: createTicketStore(),
    uploadTickets: createUploadTicketStore(),
  })
  const stderr: Writable = opts.stderr ?? process.stderr

  if (config.transport === 'http' && config.authToken) {
    const handler = serveOverHttp((requestCtx) => answerEveryCall(buildServer(requestCtx), config))
    const authCtx = { ...ctx, exp: 0 }
    const routes = createSelfHostedRoutes({
      mcp: { authToken: config.authToken, handle: (req) => handler(req, authCtx) },
    })
    try {
      const server = await listen({ fetch: routes, host: config.host, onError: internalError, port: config.port ?? 0 })
      const listenUrl = defaultPublicUrl(config.host, server.port)
      stderr.write(notConfiguredNotice(config))
      logger.info(
        { access: config.access, listenUrl, transport: 'http', why: config.why },
        `self-hosted mcp ready without an account at ${ACCESS_LEVEL_NAMES[config.access]} access`
      )
      return { ok: true, started: { listenUrl, stop: () => server.stop(), transport: 'http' } }
    } catch (error) {
      return cannotListen(config.host, config.port ?? 0, error)
    }
  }

  const mcpServer = answerEveryCall(buildServer(ctx), config)
  await mcpServer.connect(new StdioServerTransport(opts.stdin, opts.stdout))
  mcpServer.server.onclose = () => opts.onStdioClosed?.()
  stderr.write(notConfiguredNotice(config))
  logger.info(
    { access: config.access, transport: 'stdio', why: config.why },
    `self-hosted mcp ready without an account at ${ACCESS_LEVEL_NAMES[config.access]} access`
  )
  return { ok: true, started: { stop: () => mcpServer.close(), transport: 'stdio' } }
}
