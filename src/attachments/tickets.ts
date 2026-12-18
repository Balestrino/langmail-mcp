// In-memory store of short-lived attachment download tickets.
//
// download_attachment (and download_email, for a whole message) mints a ticket binding an unguessable token to
// (bearer, accountId, blobId, name, type); GET /attachments/:token redeems
// it — the token *is* the credential, same model as a presigned URL. The
// bearer therefore never reaches the model or the wire. Single-process
// state is fine: the server is one container, and a restart merely
// invalidates outstanding URLs (the agent re-calls the tool).
//
// download_files mints a file ticket instead: it binds the token to one file
// in the user's file storage (its WebDAV URL) and works once, so the first
// redeem removes it.

export const TICKET_TTL_HOURS = 24
export const DOWNLOAD_TICKET_TTL_MINUTES = 15
const DOWNLOAD_TICKET_TTL_MS = DOWNLOAD_TICKET_TTL_MINUTES * 60 * 1000
// The preview can reopen from scrollback, so only its inline raster images
// get the longer window. Stalwart still checks the bound credential on use.
const INLINE_IMAGE_TICKET_TTL_MS = TICKET_TTL_HOURS * 60 * 60 * 1000

export interface BlobTicket {
  accountId: string
  // Full Authorization header value forwarded to Stalwart on redeem.
  authorization: string
  blobId: string
  expiresAt: number
  inlineImage?: true
  name: string
  type: string
}

// One file in the user's file storage, redeemable once.
export interface FileTicket {
  authorization: string
  expiresAt: number
  // The file's WebDAV URL on Stalwart.
  fileUrl: string
  name: string
  type: string
}

export type Ticket = BlobTicket | FileTicket

export type TicketInput = Omit<BlobTicket, 'expiresAt'>

export type FileTicketInput = Omit<FileTicket, 'expiresAt'>

export interface TicketStore {
  // Returns the ticket, or null when unknown/expired (indistinguishable). A
  // file ticket is removed by the lookup that returns it.
  lookup: (token: string) => Ticket | null
  // Returns the minted token (base64url, 256-bit).
  mint: (input: TicketInput | FileTicketInput) => string
}

export const mintToken = (): string => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  // base64url, unpadded — URL-safe without further encoding.
  return Buffer.from(bytes).toString('base64url')
}

export const createTicketStore = (now: () => number = Date.now): TicketStore => {
  const tickets = new Map<string, Ticket>()

  // Lazy sweep on mint/lookup keeps the map bounded without a timer.
  const sweep = (): void => {
    const t = now()
    for (const [token, ticket] of tickets) {
      if (ticket.expiresAt <= t) {
        tickets.delete(token)
      }
    }
  }

  return {
    lookup: (token) => {
      sweep()
      const ticket = tickets.get(token) ?? null
      if (ticket && 'fileUrl' in ticket) {
        tickets.delete(token)
      }
      return ticket
    },
    mint: (input) => {
      sweep()
      const token = mintToken()
      const ttl = 'fileUrl' in input || input.inlineImage ? INLINE_IMAGE_TICKET_TTL_MS : DOWNLOAD_TICKET_TTL_MS
      tickets.set(token, { ...input, expiresAt: now() + ttl })
      return token
    },
  }
}
