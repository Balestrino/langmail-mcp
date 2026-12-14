// Redeem an upload ticket: read the PUT body (capped), then either store it as
// a blob in the ticket's account with the ticket's stored bearer and answer
// with the blobId create_draft / update_draft take (upload_attachments), or
// write it to the ticket's file in the user's file storage under the ticket's
// condition (upload_files, replace_file). The body is read whole before
// anything reaches Stalwart, so an upload cut off halfway stores nothing.
// Routing lives in handler.ts; this file owns the response shaping.
//
// The answer is JSON on purpose: the agent reads it from curl's stdout, and
// the `next` line tells it what to do with the blobId without going back to
// the tool description.
//
// Logging carries only status/size — never tokens or filenames (REVIEW.md: no
// PII in logs).
//
// Buffering whole bodies is bounded across the process by an upload budget
// (langmail/langmail-mcp#142): each upload reserves its declared size, or the
// ticket's limit when it declares none, before its ticket is spent, and an
// upload that does not fit is turned away with `503 busy` and a URL that still
// works, so many uploads at once cannot run the server out of memory. Reading
// a body has a deadline that grows with its reservation
// (langmail/langmail-mcp#155): a body that stalls or trickles in is answered
// `408 timeout` once it passes, and its reservation comes back then, so a few
// stalled uploads cannot hold the budget for as long as their connections
// stay open. The deadline lives here, not in the entrypoints, because Bun.serve
// does not bound how long a body may take, node:http only at 5 minutes by
// default, and an idle timeout never fires on a body that sends a byte now and
// then.

import { MAX_ATTACHMENT_BYTES } from '../drafts/attachments.ts'
import { conditionHeaders, MAX_FILE_BYTES, unansweredWrite, writeStatusMessage } from '../files/webdav.ts'
import { blobUpload, type JmapLive } from '../jmap/index.ts'
import { logger } from '../logger/index.ts'
import { describeError } from '../observability/errors.ts'
import {
  type AttachmentUploadTicket,
  type FileUploadTicket,
  type UploadTicket,
  type UploadTicketStore,
} from './upload-tickets.ts'

export type AttachmentUpload = (token: string, req: Request) => Promise<Response>

// How long Stalwart keeps a blob no message references yet: its JMAP
// `uploadTtl`, which we leave at its default of one hour
// (crates/registry/src/schema/structs_impl.rs, `Duration::from_millis(3600000)`).
// Past that the blobId names nothing and create_draft is refused, so the
// response states the window.
export const UNREFERENCED_BLOB_TTL_MINUTES = 60

const MAX_MB = MAX_ATTACHMENT_BYTES / (1024 * 1024)
const FILE_MAX_MB = MAX_FILE_BYTES / (1024 * 1024)

const FILE_REQUEST_TIMEOUT_MS = 60_000

// The `attachments` entry create_draft needs for an uploaded file. `mimeType`
// rides along because create_draft derives a part's type from the entry, not
// from the blob: without it, a `scan` uploaded as image/tiff would arrive as
// application/octet-stream.
export const attachEntry = (blobId: string, filename: string, mimeType: string): string =>
  JSON.stringify({ blobId, filename, mimeType })

// The bytes all upload bodies may hold at once: eight full-size uploads. An
// upload briefly holds about twice its size while readCapped joins its chunks,
// so the peak is near 400 MB; sized to fit the hosted container's memory with
// room for everything else.
export const UPLOAD_BUDGET_BYTES = 200 * 1024 * 1024

// Seconds a `busy` answer asks the client to wait before retrying.
const BUSY_RETRY_SECONDS = 5

// How long reading a body may take: a fixed allowance for connection setup
// and a slow start, plus the reserved bytes at a rate any working link beats
// (about 40 seconds for 1 MB, under 5 minutes for 25 MB).
const UPLOAD_DEADLINE_BASE_MS = 30_000
export const UPLOAD_MIN_BYTES_PER_SECOND = 100 * 1024

export const uploadDeadlineMs = (reserved: number): number =>
  UPLOAD_DEADLINE_BASE_MS + Math.ceil((reserved / UPLOAD_MIN_BYTES_PER_SECOND) * 1000)

export interface UploadBudget {
  release(bytes: number): void
  // Holds `bytes` of the budget; false, holding nothing, when they don't fit.
  reserve(bytes: number): boolean
}

export const createUploadBudget = (maxBytes: number): UploadBudget => {
  let held = 0
  return {
    release: (bytes) => {
      held -= bytes
    },
    reserve: (bytes) => {
      if (held + bytes > maxBytes) {
        return false
      }
      held += bytes
      return true
    },
  }
}

// One budget for the process, shared by every handler that does not bring its own.
const processBudget = createUploadBudget(UPLOAD_BUDGET_BYTES)

const json = (body: Record<string, unknown>, status: number, headers: Record<string, string> = {}): Response =>
  new Response(`${JSON.stringify(body)}\n`, {
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json', ...headers },
    status,
  })

// The tool that mints a fresh URL for this ticket's kind of upload.
const toolFor = (ticket: UploadTicket): string => {
  if (!('fileUrl' in ticket)) {
    return 'upload_attachments'
  }
  return 'create' in ticket.condition ? 'upload_files' : 'replace_file'
}

const usedNow = (ticket: UploadTicket): string => `This URL is now used; call ${toolFor(ticket)} for a new one.`

// The ticket is unknown here, so the answer names every tool that mints one.
const notFound = (): Response =>
  json(
    {
      error: 'not_found',
      message:
        'This upload URL is unknown, expired, or already used. Call the tool that gave it ' +
        '(upload_attachments, upload_files or replace_file) for a new one.',
    },
    404
  )

// `spent` says whether the URL still works: a declared oversize body is refused
// before the ticket is taken, one found oversize while reading is not.
const tooLarge = (ticket: UploadTicket, spent: boolean): Response =>
  json(
    {
      error: 'too_large',
      message:
        ('fileUrl' in ticket
          ? `The file is over the ${FILE_MAX_MB} MB a file in the user's files can be. Nothing was stored. `
          : `The file is over the ${MAX_MB} MB an attachment can be. Nothing was stored. `) +
        (spent ? usedNow(ticket) : 'Retry this URL with a smaller file.'),
    },
    413
  )

const limitFor = (ticket: UploadTicket): number => ('fileUrl' in ticket ? MAX_FILE_BYTES : MAX_ATTACHMENT_BYTES)

// Refused before the ticket is spent, like a declared oversize body: the
// refusal has nothing to do with the file, so the same URL is retried.
const busy = (): Response =>
  json(
    {
      error: 'busy',
      message:
        'The server is handling too many uploads right now, so nothing was stored. ' +
        'Retry this same URL in a few seconds; it still works.',
    },
    503,
    { 'retry-after': String(BUSY_RETRY_SECONDS) }
  )

// What an upload reserves: its declared Content-Length, or the ticket's limit
// when it declares none (or one that is not a byte count).
const reservationFor = (req: Request, limit: number): number => {
  const declared = req.headers.get('content-length')
  const bytes = declared === null || declared.trim() === '' ? Number.NaN : Number(declared)
  return Number.isSafeInteger(bytes) && bytes >= 0 ? Math.min(bytes, limit) : limit
}

// Stalwart's answer to a refused write, as the error code the agent reads.
const FILE_ERRORS: Record<number, string> = {
  404: 'folder_missing',
  409: 'folder_missing',
  412: 'conflict',
  413: 'too_large',
  507: 'storage_full',
}

// A file ticket's write: one conditional PUT of the whole body to the file.
const writeFile = async (ticket: FileUploadTicket, bytes: Uint8Array): Promise<Response> => {
  let res: Response
  try {
    res = await fetch(ticket.fileUrl, {
      body: bytes,
      headers: {
        authorization: ticket.authorization,
        'content-type': ticket.type,
        ...conditionHeaders(ticket.condition),
      },
      method: 'PUT',
      // Never followed: the credential goes nowhere else.
      redirect: 'manual',
      signal: AbortSignal.timeout(FILE_REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    logger.warn({ ...describeError(err), status: 502 }, 'file upload failed')
    return json(
      {
        error: 'upstream_error',
        message: `${unansweredWrite(ticket.path, 'no answer')} ${usedNow(ticket)}`,
      },
      502
    )
  }
  await res.body?.cancel()
  if (!res.ok) {
    const status = FILE_ERRORS[res.status] ? res.status : 502
    logger.warn({ status, upstreamStatus: res.status }, 'file upload refused')
    return json(
      {
        error: FILE_ERRORS[res.status] ?? 'upstream_error',
        message: `${writeStatusMessage(res.status, ticket.path, ticket.condition)} ${usedNow(ticket)}`,
      },
      status
    )
  }
  logger.info({ size: bytes.byteLength, status: 200 }, 'file uploaded')
  const replaced = 'ifMatch' in ticket.condition
  return json(
    {
      ...(replaced ? { replaced: ticket.path } : { saved: ticket.path }),
      size: bytes.byteLength,
      type: ticket.type,
      next: `${replaced ? 'Replaced' : 'Saved'} ${ticket.path} in the user's files; list_files shows it. Nothing else to do.`,
    },
    200
  )
}

const TIMED_OUT = Symbol('timed out')

// The body; null once it runs past `limit`, read chunk by chunk, so an upload
// that lied about (or omitted) its Content-Length is cut off at what it
// reserved rather than buffered whole; TIMED_OUT once `deadlineMs` passes. At
// the deadline the body is cancelled, which ends the pending read whether or
// not the client ever sends again; a body left unfinished otherwise is
// cancelled too, so what it buffered is let go.
const readCapped = async (
  body: ReadableStream<Uint8Array>,
  limit: number,
  deadlineMs: number
): Promise<Uint8Array | null | typeof TIMED_OUT> => {
  const reader = body.getReader()
  // Not awaited: a stalled source may never settle its cancel, and the answer
  // must not wait for it. Cancelling an errored stream rejects.
  const cancel = () => reader.cancel().catch(() => undefined)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    cancel()
  }, deadlineMs)
  const chunks: Uint8Array[] = []
  let total = 0
  let finished = false
  try {
    while (true) {
      const next = await reader.read()
      if (timedOut) {
        return TIMED_OUT
      }
      if (next.done) {
        finished = true
        return Buffer.concat(chunks)
      }
      total += next.value.byteLength
      if (total > limit) {
        return null
      }
      chunks.push(next.value)
    }
  } finally {
    clearTimeout(timer)
    if (!(finished || timedOut)) {
      cancel()
    }
  }
}

export interface AttachmentUploadOptions {
  // Defaults to the process budget.
  budget?: UploadBudget
  // How long reading a body of the reserved size may take; defaults to uploadDeadlineMs.
  deadlineMs?: (reserved: number) => number
}

export const createAttachmentUpload = (
  live: JmapLive,
  tickets: UploadTicketStore,
  { budget = processBudget, deadlineMs = uploadDeadlineMs }: AttachmentUploadOptions = {}
): AttachmentUpload => {
  return async (token, req) => {
    // Unknown, used, and expired tokens are indistinguishable on purpose.
    const looked = tickets.lookup(token)
    if (!looked) {
      return notFound()
    }
    const limit = limitFor(looked)
    // Refused before the ticket is spent, so a caller who picked the wrong
    // file can retry the same URL with the right one.
    if (Number(req.headers.get('content-length') ?? 0) > limit) {
      return tooLarge(looked, false)
    }
    const reserved = reservationFor(req, limit)
    if (!budget.reserve(reserved)) {
      logger.warn({ reserved, status: 503 }, 'upload refused: budget full')
      return busy()
    }
    try {
      const ticket = tickets.take(token)
      if (!ticket) {
        return notFound()
      }
      return await redeem(live, ticket, req, reserved, deadlineMs(reserved))
    } finally {
      budget.release(reserved)
    }
  }
}

// Read the body, at most `reserved` bytes of it, and store it as the ticket says.
const redeem = async (
  live: JmapLive,
  ticket: UploadTicket,
  req: Request,
  reserved: number,
  deadlineMs: number
): Promise<Response> => {
  let bytes: Uint8Array | null | typeof TIMED_OUT
  try {
    bytes = req.body ? await readCapped(req.body, reserved, deadlineMs) : new Uint8Array()
  } catch (err) {
    // The client went away mid-PUT (reset, curl killed). Routine on a flaky
    // network, so a warn and a plain answer rather than the server's
    // error-level handler and an error-tracking alert.
    logger.warn({ ...describeError(err), status: 400 }, 'attachment upload body incomplete')
    return json(
      {
        error: 'incomplete',
        message: `The upload was cut off before it finished, so nothing was stored. ${usedNow(ticket)}`,
      },
      400
    )
  }
  if (bytes === TIMED_OUT) {
    logger.warn({ deadlineMs, reserved, status: 408 }, 'upload body timed out')
    return json(
      {
        error: 'timeout',
        message:
          `The upload did not finish within ${Math.ceil(deadlineMs / 1000)} seconds, so nothing was stored. ` +
          usedNow(ticket),
      },
      408
    )
  }
  if (!bytes) {
    // Past the ticket's limit it is too large; short of it, the body ran past
    // the Content-Length it declared, which the HTTP servers we run on already
    // refuse, so this answer is a backstop.
    if (reserved >= limitFor(ticket)) {
      return tooLarge(ticket, true)
    }
    return json(
      {
        error: 'bad_length',
        message: `The upload was longer than its Content-Length, so nothing was stored. ${usedNow(ticket)}`,
      },
      400
    )
  }
  // An empty attachment is a mistake; an empty file is a file.
  if (bytes.byteLength === 0 && !('fileUrl' in ticket)) {
    return json(
      {
        error: 'empty',
        message:
          'The upload had no bytes, so nothing was stored. Send the file as the request body, e.g. ' +
          `curl -T '<file>' '<url>'. ${usedNow(ticket)}`,
      },
      400
    )
  }
  return 'fileUrl' in ticket ? writeFile(ticket, bytes) : storeBlob(live, ticket, bytes)
}

// An attachment ticket's store: the body as a blob in the ticket's account.
const storeBlob = async (live: JmapLive, ticket: AttachmentUploadTicket, bytes: Uint8Array): Promise<Response> => {
  let blobId: string
  try {
    const session = await live.getSession(ticket.authorization)
    blobId = await blobUpload({
      accountId: ticket.accountId,
      authorization: ticket.authorization,
      content: bytes,
      type: ticket.type,
      uploadUrl: session.uploadUrl,
    })
  } catch (err) {
    // E.g. the bound bearer expired, or Stalwart's upload quota is spent.
    // `status` is what we answered, as on every other line here; Stalwart's
    // own status, when it gave one, is `upstreamStatus`.
    const detail = describeError(err)
    logger.warn({ ...detail, status: 502, upstreamStatus: detail.status }, 'attachment blob upload failed')
    return json(
      {
        error: 'upstream_error',
        message:
          'The mail server did not accept the file, so nothing was stored. Call upload_attachments ' +
          'for a new URL and try again.',
      },
      502
    )
  }

  logger.info({ size: bytes.byteLength, status: 200 }, 'attachment uploaded')
  return json(
    {
      blobId,
      filename: ticket.filename,
      mimeType: ticket.type,
      next:
        `Attach it within ${UNREFERENCED_BLOB_TTL_MINUTES} minutes by passing ` +
        `${attachEntry(blobId, ticket.filename, ticket.type)} in the \`attachments\` of ` +
        'create_draft or update_draft. An upload no draft references by then is discarded.',
      size: bytes.byteLength,
    },
    200
  )
}
