// Redeem a download ticket: fetch the blob (or, for a file ticket, the file
// over WebDAV) from Stalwart with the ticket's stored bearer and stream it
// through. Routing lives in
// handler.ts; this file owns the response shaping.
//
// Logging deliberately carries only status/size — never tokens or
// filenames (REVIEW.md: no PII in logs).

import { blobDownload, JmapError, type JmapLive } from '../jmap/index.ts'
import { logger } from '../logger/index.ts'
import { type FileTicket, type FileTicketInput, type TicketInput, type TicketStore } from './tickets.ts'

export type AttachmentDownload = (token: string) => Promise<Response>

const CONTROL_QUOTE_RE = /[\p{Cc}"\\]/gu
const NON_ASCII_RE = /[^ -~]/gu
// RFC 5987 attr-char does NOT include !'()* — encodeURIComponent leaves
// those bare, so they get a second pass.
const RFC5987_EXTRA_RE = /[!'()*]/gu

const rfc5987Encode = (value: string): string =>
  encodeURIComponent(value).replaceAll(RFC5987_EXTRA_RE, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// Build a header-safe content-disposition. Strip quotes/backslashes/control
// chars (header smuggling), then — because fetch header values are Latin-1
// ByteStrings and Bun's Headers constructor throws on anything above U+00FF
// (an em dash or CJK filename would 500 the route) — send an ASCII fallback
// in filename= and the real UTF-8 name via RFC 6266/5987 filename*.
const contentDisposition = (name: string): string => {
  const cleaned = name.replaceAll(CONTROL_QUOTE_RE, '').trim() || 'attachment'
  const ascii = cleaned.replaceAll(NON_ASCII_RE, '_').trim() || 'attachment'
  return `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987Encode(cleaned)}`
}

const notFound = (): Response => new Response('not found\n', { status: 404 })

// A file from the user's file storage (download_files), fetched over WebDAV.
const fileDownload = async (ticket: Pick<FileTicket, 'authorization' | 'fileUrl'>): Promise<Response> => {
  const res = await fetch(ticket.fileUrl, {
    headers: { authorization: ticket.authorization },
    // Never followed: the credential goes nowhere else.
    redirect: 'manual',
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new FileDownloadError(res.status)
  }
  return res
}

class FileDownloadError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`file download returned HTTP ${status}`)
    this.status = status
  }
}

// What a ticket stands for, fetched from Stalwart: the response whose body is
// the file. The route streams it to whoever opens the link; the shared folder
// (shared-folder/save.ts) writes it to disk.
export type DownloadSource = TicketInput | FileTicketInput
export type FetchDownload = (source: DownloadSource) => Promise<Response>

export const makeFetchDownload = (live: JmapLive): FetchDownload => {
  const blobFetch = async (ticket: TicketInput): Promise<Response> => {
    const session = await live.getSession(ticket.authorization)
    return blobDownload({
      accountId: ticket.accountId,
      authorization: ticket.authorization,
      blobId: ticket.blobId,
      downloadUrl: session.downloadUrl,
      name: ticket.name,
      type: ticket.type,
    })
  }
  return (source) => ('fileUrl' in source ? fileDownload(source) : blobFetch(source))
}

export const createAttachmentDownload = (live: JmapLive, tickets: TicketStore): AttachmentDownload => {
  const fetchDownload = makeFetchDownload(live)
  return async (token) => {
    // Unknown and expired tokens are indistinguishable on purpose.
    const ticket = tickets.lookup(token)
    if (!ticket) {
      return notFound()
    }
    let upstream: Response
    try {
      upstream = await fetchDownload(ticket)
    } catch (err) {
      // E.g. the bound bearer expired before the ticket did — the agent
      // re-calls download_attachment, download_email or download_files for a fresh URL.
      const status = err instanceof JmapError || err instanceof FileDownloadError ? err.status : 502
      logger.warn({ status }, 'attachment blob fetch failed')
      return new Response('upstream error\n', { status: 502 })
    }

    const inlineImage = 'inlineImage' in ticket && ticket.inlineImage
    const headers = new Headers({
      'cache-control': 'no-store',
      'content-disposition': contentDisposition(ticket.name),
      'content-type': inlineImage ? ticket.type : (upstream.headers.get('content-type') ?? ticket.type),
      'x-content-type-options': 'nosniff',
    })
    if (inlineImage) {
      headers.set('content-security-policy', "sandbox; default-src 'none'")
    }
    const contentLength = upstream.headers.get('content-length')
    if (contentLength) {
      headers.set('content-length', contentLength)
    }
    logger.info({ size: contentLength ? Number(contentLength) : null, status: 200 }, 'attachment downloaded')
    // Pass the upstream body through as a stream — never buffered.
    return new Response(upstream.body, { headers })
  }
}
