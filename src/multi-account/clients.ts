import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

const clientList = z
  .array(
    z
      .object({
        id: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/u),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        expiresAt: z.iso.datetime().optional(),
      })
      .strict()
  )
  .min(1)

export type ClientCredential = z.infer<typeof clientList>[number]

export const clientAuthenticator = (input: ClientCredential[]) => {
  const parsed = clientList.safeParse(input)
  if (!parsed.success) {
    throw new Error('Invalid client credentials')
  }
  const clients = parsed.data
  if (
    new Set(clients.map((c) => c.id)).size !== clients.length ||
    new Set(clients.map((c) => c.sha256)).size !== clients.length
  ) {
    throw new Error('Each client needs a distinct ID and token')
  }
  const keys = clients.map(({ id, sha256, expiresAt }) => ({
    id,
    digest: Buffer.from(sha256, 'hex'),
    expiry: expiresAt ? Date.parse(expiresAt) : Number.POSITIVE_INFINITY,
  }))
  return (token: string): string | undefined => {
    const digest = createHash('sha256').update(token).digest()
    const now = Date.now()
    let client: string | undefined
    for (const key of keys) {
      if (timingSafeEqual(digest, key.digest) && key.expiry > now) {
        client = key.id
      }
    }
    return client
  }
}
