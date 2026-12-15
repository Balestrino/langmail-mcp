// A fake Stalwart on loopback for the self-hosted server's tests and the
// package check (scripts/check-package.ts): a JMAP session behind Basic auth,
// and a JMAP API where every method answers "nothing here", which is enough
// for a search to run. Every method call is recorded. A minimal CalDAV side
// answers discovery with two collections, the default calendar (events and
// tasks) and a task-only list holding one task, and takes a PUT of an object
// into either, new or the stored one, recording it, so the task tools run end
// to end. Built on the self-hosted listener, so it runs under Node and Bun.

import { listen } from '../self-hosted/listen.ts'

export interface JmapCall {
  args: Record<string, unknown>
  name: string
}

// A calendar object PUT to the CalDAV side.
export interface CalDavPut {
  body: string
  path: string
}

export interface FakeStalwart {
  calDavPuts: CalDavPut[]
  jmapCalls: JmapCall[]
  stop: () => Promise<void>
  url: string
}

export const fakeSessionBody = (base: string) => ({
  apiUrl: `${base}/jmap/`,
  capabilities: {},
  downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
  primaryAccounts: {
    'urn:ietf:params:jmap:contacts': 'acct',
    'urn:ietf:params:jmap:mail': 'acct',
    'urn:ietf:params:jmap:submission': 'acct',
  },
  uploadUrl: `${base}/jmap/upload/{accountId}/`,
  username: 'alice@example.com',
})

const emptyResponse = (args: Record<string, unknown>) => ({
  accountId: args.accountId,
  ids: [],
  list: [],
  notFound: [],
  position: 0,
  total: 0,
})

// --- CalDAV ------------------------------------------------------------------

const HOME = '/dav/cal/alice/'
const CALENDARS = [
  { components: ['VEVENT', 'VTODO'], name: 'Personal', path: `${HOME}default/` },
  { components: ['VTODO'], name: 'Errands', path: `${HOME}errands/` },
]

// The one stored object: a task in the task-only list.
export const FAKE_TASK_TITLE = 'Pick up the parcel'
const TASK_OBJECT = {
  data: [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    'UID:parcel@example.com',
    `SUMMARY:${FAKE_TASK_TITLE}`,
    'DUE;VALUE=DATE:20261210',
    'PRIORITY:1',
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n'),
  path: `${HOME}errands/parcel.ics`,
}

const multistatus = (responses: string[]): Response =>
  new Response(
    `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join('')}</d:multistatus>`,
    { headers: { 'content-type': 'application/xml; charset=utf-8' }, status: 207 }
  )

const okResponse = (href: string, props: string): string =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`

const escapeXml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')

// PROPFIND at depth 0 answers with the principal and the home on any path; at
// depth 1 on the home it lists the collections.
const propfind = (pathname: string, depth: string | null): Response => {
  if (depth === '1') {
    return multistatus([
      okResponse(HOME, '<d:resourcetype><d:collection/></d:resourcetype>'),
      ...CALENDARS.map((cal) =>
        okResponse(
          cal.path,
          `<d:displayname>${cal.name}</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype>` +
            `<c:supported-calendar-component-set>${cal.components.map((c) => `<c:comp name="${c}"/>`).join('')}</c:supported-calendar-component-set>`
        )
      ),
    ])
  }
  return multistatus([
    okResponse(
      pathname,
      `<d:current-user-principal><d:href>${HOME}</d:href></d:current-user-principal>` +
        `<c:calendar-home-set><d:href>${HOME}</d:href></c:calendar-home-set>`
    ),
  ])
}

// A calendar-query REPORT on the list that holds the task answers with it when
// it asks for tasks; a calendar-multiget there answers with it whenever it is
// named.
const report = (pathname: string, body: string): Response => {
  const asked = body.includes('calendar-multiget') ? body.includes(TASK_OBJECT.path) : body.includes('VTODO')
  const matches = pathname === `${HOME}errands/` && asked
  return multistatus(
    matches
      ? [
          okResponse(
            TASK_OBJECT.path,
            `<d:getetag>"1"</d:getetag><c:calendar-data>${escapeXml(TASK_OBJECT.data)}</c:calendar-data>`
          ),
        ]
      : []
  )
}

const caldav = async (req: Request, pathname: string, puts: CalDavPut[]): Promise<Response | undefined> => {
  if (pathname === '/.well-known/caldav') {
    return new Response(null, { headers: { location: '/dav/cal/' }, status: 301 })
  }
  if (!pathname.startsWith('/dav/cal/')) {
    return
  }
  if (req.method === 'PROPFIND') {
    return propfind(pathname, req.headers.get('depth'))
  }
  if (req.method === 'REPORT') {
    return report(pathname, await req.text())
  }
  if (req.method === 'PUT' && CALENDARS.some((cal) => pathname.startsWith(cal.path) && pathname.endsWith('.ics'))) {
    puts.push({ body: await req.text(), path: pathname })
    return new Response(null, { headers: { etag: '"new"' }, status: 201 })
  }
  return new Response('not found', { status: 404 })
}

const internalError = (error: unknown): Response => new Response(String(error), { status: 500 })

export const startFakeStalwart = async (opts: { password: string; username: string }): Promise<FakeStalwart> => {
  const basic = `Basic ${btoa(`${opts.username}:${opts.password}`)}`
  const jmapCalls: JmapCall[] = []
  const calDavPuts: CalDavPut[] = []
  let url = ''
  const server = await listen({
    fetch: async (req) => {
      if (req.headers.get('authorization') !== basic) {
        return new Response('unauthorized', { status: 401 })
      }
      const { pathname } = new URL(req.url)
      const dav = await caldav(req, pathname, calDavPuts)
      if (dav) {
        return dav
      }
      if (pathname === '/.well-known/jmap') {
        return Response.json(fakeSessionBody(url))
      }
      if (pathname === '/jmap/' && req.method === 'POST') {
        const body = (await req.json()) as { methodCalls: [string, Record<string, unknown>, string][] }
        return Response.json({
          methodResponses: body.methodCalls.map(([name, args, id]) => {
            jmapCalls.push({ args, name })
            // A Stalwart before 1.3, without booking pages: the booking
            // tools stay out, as on a server without an account.
            if (name.startsWith('x:Booking')) {
              return ['error', { type: 'unknownMethod' }, id]
            }
            return [name, emptyResponse(args), id]
          }),
          sessionState: 's',
        })
      }
      return new Response('not found', { status: 404 })
    },
    host: '127.0.0.1',
    onError: internalError,
    port: 0,
  })
  url = `http://127.0.0.1:${server.port}`
  return { calDavPuts, jmapCalls, stop: server.stop, url }
}

// A server that answers every request with the given JSON, e.g. a JMAP session
// that advertises its API on another host.
export const startJsonServer = (body: unknown) =>
  listen({ fetch: () => Promise.resolve(Response.json(body)), host: '127.0.0.1', onError: internalError, port: 0 })
