import { describe, expect, mock, test } from 'bun:test'

import { MAX_ATTACHMENT_BYTES } from '../drafts/attachments.ts'
import { MAX_FILE_BYTES } from '../files/webdav.ts'
import { type JmapLive } from '../jmap/index.ts'
import {
  createAttachmentUpload,
  createUploadBudget,
  UPLOAD_MIN_BYTES_PER_SECOND,
  type UploadBudget,
  uploadDeadlineMs,
} from './upload.ts'
import { createUploadTicketStore, type FileUploadTicketInput, type UploadTicketInput } from './upload-tickets.ts'

const STALWART = 'https://mail.example.com'
const PUBLIC = 'https://mcp.example.com'

const live: JmapLive = {
  getSession: () =>
    Promise.resolve({
      apiUrl: `${STALWART}/jmap/`,
      downloadUrl: `${STALWART}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct' },
      uploadUrl: `${STALWART}/jmap/upload/{accountId}/`,
    }),
  resolveAccountId: () => Promise.resolve('acct'),
}

const INPUT: UploadTicketInput = {
  accountId: 'acct',
  authorization: 'Bearer stalwart-tok',
  filename: 'Bescheid 2025.pdf',
  type: 'application/pdf',
}

const withFetch = <T>(
  impl: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>
): Promise<T> => {
  const original = globalThis.fetch
  globalThis.fetch = impl as unknown as typeof fetch
  return fn().finally(() => {
    globalThis.fetch = original
  })
}

const put = (body: RequestInit['body'], headers: Record<string, string> = {}): Request =>
  new Request(`${PUBLIC}/attachments/uploads/t`, { body, headers, method: 'PUT' })

const setup = () => {
  const tickets = createUploadTicketStore()
  const upload = createAttachmentUpload(live, tickets)
  const { token } = tickets.mint(INPUT)
  return { tickets, token, upload }
}

const stalwartAccepts = () =>
  mock((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify({ blobId: 'Gblob1' }), { status: 200 }))
  )

describe('attachment upload', () => {
  test('stores the body under the ticket bearer and pinned type, and answers with the blobId', async () => {
    const { token, upload } = setup()
    const pdf = new TextEncoder().encode('%PDF-1.7 fake')
    const f = stalwartAccepts()
    // The caller's own Content-Type is ignored — the ticket pinned the type.
    const res = await withFetch(f, () => upload(token, put(pdf, { 'content-type': 'text/html' })))
    expect(res.status).toBe(200)
    const [url, init] = f.mock.calls[0] ?? []
    expect(url).toBe(`${STALWART}/jmap/upload/acct/`)
    const headers = init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer stalwart-tok')
    expect(headers['content-type']).toBe('application/pdf')
    expect(new Uint8Array(init?.body as Uint8Array)).toEqual(pdf)

    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      blobId: 'Gblob1',
      filename: 'Bescheid 2025.pdf',
      mimeType: 'application/pdf',
      size: pdf.byteLength,
    })
    expect(body.next).toContain('{"blobId":"Gblob1","filename":"Bescheid 2025.pdf","mimeType":"application/pdf"}')
    expect(body.next).toContain('60 minutes')
    // Never the bearer.
    expect(JSON.stringify(body)).not.toContain('stalwart-tok')
  })

  test('a body sent in several chunks is stored byte for byte', async () => {
    const { token, upload } = setup()
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6, 7, 8, 9])]
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of chunks) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    })
    const f = stalwartAccepts()
    const res = await withFetch(f, () => upload(token, put(stream)))
    expect(res.status).toBe(200)
    expect(new Uint8Array(f.mock.calls[0]?.[1]?.body as Uint8Array)).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])
    )
  })

  test('a client that drops mid-upload gets a 400, not a server error', async () => {
    const { token, upload } = setup()
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        controller.error(new Error('connection reset'))
      },
    })
    const f = stalwartAccepts()
    const res = await withFetch(f, () => upload(token, put(stream)))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('incomplete')
    expect(body.message).toContain('now used')
    expect(f).not.toHaveBeenCalled()
  })

  test('a URL is single use', async () => {
    const { token, upload } = setup()
    const f = stalwartAccepts()
    expect((await withFetch(f, () => upload(token, put('a')))).status).toBe(200)
    const again = await withFetch(f, () => upload(token, put('a')))
    expect(again.status).toBe(404)
    expect(f).toHaveBeenCalledTimes(1)
  })

  test('an unknown token is a 404 that names the tool to call', async () => {
    const { upload } = setup()
    const f = stalwartAccepts()
    const res = await withFetch(f, () => upload('garbage', put('a')))
    expect(res.status).toBe(404)
    expect(((await res.json()) as { message: string }).message).toContain('upload_attachments')
    expect(f).not.toHaveBeenCalled()
  })

  test('a declared oversize body is refused without spending the ticket', async () => {
    const { tickets, token, upload } = setup()
    const f = stalwartAccepts()
    const res = await withFetch(f, () =>
      upload(token, put('a', { 'content-length': String(MAX_ATTACHMENT_BYTES + 1) }))
    )
    expect(res.status).toBe(413)
    const { message } = (await res.json()) as { message: string }
    expect(message).toContain('25 MB')
    expect(message).toContain('Retry this URL')
    expect(tickets.lookup(token)).not.toBeNull()
    expect(f).not.toHaveBeenCalled()
  })

  test('an oversize body without a Content-Length is cut off at the cap', async () => {
    const { token, upload } = setup()
    const f = stalwartAccepts()
    const chunk = new Uint8Array(1024 * 1024)
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += chunk.byteLength
        if (sent > MAX_ATTACHMENT_BYTES + 2 * chunk.byteLength) {
          controller.close()
          return
        }
        controller.enqueue(chunk)
      },
    })
    const res = await withFetch(f, () => upload(token, put(stream)))
    expect(res.status).toBe(413)
    expect(((await res.json()) as { message: string }).message).toContain('now used')
    expect(f).not.toHaveBeenCalled()
  })

  test('an empty body stores nothing', async () => {
    const { token, upload } = setup()
    const f = stalwartAccepts()
    const res = await withFetch(f, () => upload(token, put(null)))
    expect(res.status).toBe(400)
    expect(f).not.toHaveBeenCalled()
  })

  test('a Stalwart refusal is a 502 that says nothing was stored', async () => {
    const { token, upload } = setup()
    const f = mock(() => Promise.resolve(new Response('quota', { status: 429 })))
    const res = await withFetch(f, () => upload(token, put('a')))
    expect(res.status).toBe(502)
    expect(((await res.json()) as { message: string }).message).toContain('nothing was stored')
  })
})

describe('file upload', () => {
  const FILE_URL = `${STALWART}/dav/file/ada%40example.com/Scans/scan.pdf`

  const setupFile = (condition: FileUploadTicketInput['condition'] = { create: true }) => {
    const tickets = createUploadTicketStore()
    const upload = createAttachmentUpload(live, tickets)
    const { token } = tickets.mint({
      authorization: 'Bearer stalwart-tok',
      condition,
      fileUrl: FILE_URL,
      path: '/Scans/scan.pdf',
      type: 'application/pdf',
    })
    return { token, upload }
  }

  const stalwartAnswers = (status: number) =>
    mock((_url: string, _init?: RequestInit) => Promise.resolve(new Response(null, { status })))

  test('a create writes the body to the bound file only when nothing is there', async () => {
    const { token, upload } = setupFile()
    const f = stalwartAnswers(201)
    const bytes = new TextEncoder().encode('%PDF-1.7 scan')
    const res = await withFetch(f, () => upload(token, put(bytes, { 'content-type': 'text/html' })))
    expect(res.status).toBe(200)
    const [url, init] = f.mock.calls[0] ?? []
    expect(url).toBe(FILE_URL)
    expect(init?.method).toBe('PUT')
    const headers = init?.headers as Record<string, string>
    expect(headers).toMatchObject({
      authorization: 'Bearer stalwart-tok',
      'content-type': 'application/pdf',
      'if-none-match': '*',
    })
    expect(new Uint8Array(init?.body as Uint8Array)).toEqual(bytes)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ saved: '/Scans/scan.pdf', size: bytes.byteLength })
    expect(JSON.stringify(body)).not.toContain('stalwart-tok')
  })

  test('a replace sends If-Match with the version it was issued for', async () => {
    const { token, upload } = setupFile({ ifMatch: '"v1"' })
    const f = stalwartAnswers(204)
    const res = await withFetch(f, () => upload(token, put('new')))
    expect(res.status).toBe(200)
    const headers = (f.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>
    expect(headers['if-match']).toBe('"v1"')
    expect(((await res.json()) as Record<string, unknown>).replaced).toBe('/Scans/scan.pdf')
  })

  test('a file already there, or changed, is a conflict that names the tool for a new URL', async () => {
    const created = setupFile()
    const res = await withFetch(stalwartAnswers(412), () => created.upload(created.token, put('a')))
    expect(res.status).toBe(412)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('conflict')
    expect(body.message).toContain('already exists. Nothing was saved.')
    expect(body.message).toContain('call upload_files for a new one')

    const replaced = setupFile({ ifMatch: '"v1"' })
    const changed = await withFetch(stalwartAnswers(412), () => replaced.upload(replaced.token, put('a')))
    const message = ((await changed.json()) as { message: string }).message
    expect(message).toContain('changed or was removed since it was read')
    expect(message).toContain('call replace_file for a new one')
  })

  test('a missing folder is folder_missing, any other refusal a 502, and redirects are never followed', async () => {
    const missing = setupFile()
    const f = stalwartAnswers(409)
    const res = await withFetch(f, () => missing.upload(missing.token, put('a')))
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('folder_missing')
    expect(f.mock.calls[0]?.[1]?.redirect).toBe('manual')

    const other = setupFile()
    const failed = await withFetch(stalwartAnswers(500), () => other.upload(other.token, put('a')))
    expect(failed.status).toBe(502)
    const body = (await failed.json()) as { error: string; message: string }
    expect(body.error).toBe('upstream_error')
    expect(body.message).toContain('Nothing was saved')
  })

  test('an empty file is a file', async () => {
    const { token, upload } = setupFile()
    const f = stalwartAnswers(201)
    const res = await withFetch(f, () => upload(token, put(null)))
    expect(res.status).toBe(200)
    expect(f).toHaveBeenCalledTimes(1)
  })

  test('full storage is a 507 that says nothing was saved', async () => {
    const { token, upload } = setupFile()
    const res = await withFetch(stalwartAnswers(507), () => upload(token, put('a')))
    expect(res.status).toBe(507)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('storage_full')
    expect(body.message).toContain('Nothing was saved')
  })

  test('an upload cut off halfway never reaches the mail server', async () => {
    const { token, upload } = setupFile()
    const f = stalwartAnswers(201)
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        controller.error(new Error('connection reset'))
      },
    })
    const res = await withFetch(f, () => upload(token, put(stream)))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('upload_files')
    expect(f).not.toHaveBeenCalled()
  })

  test('a declared oversize body names the file limit and keeps the URL', async () => {
    const { token, upload } = setupFile()
    const f = stalwartAnswers(201)
    const res = await withFetch(f, () => upload(token, put('a', { 'content-length': String(MAX_FILE_BYTES + 1) })))
    expect(res.status).toBe(413)
    expect(((await res.json()) as { message: string }).message).toContain("a file in the user's files can be")
    expect(f).not.toHaveBeenCalled()
  })
})

describe('upload budget', () => {
  const FILE_URL = `${STALWART}/dav/file/ada%40example.com/Scans/scan.pdf`

  // A budget that records what it holds, so a test can see it come back to zero.
  const recording = (maxBytes: number) => {
    const inner = createUploadBudget(maxBytes)
    let held = 0
    const budget: UploadBudget = {
      release: (bytes) => {
        held -= bytes
        inner.release(bytes)
      },
      reserve: (bytes) => {
        const ok = inner.reserve(bytes)
        if (ok) {
          held += bytes
        }
        return ok
      },
    }
    return { budget, held: () => held }
  }

  const setupBudget = (maxBytes: number, deadlineMs?: (reserved: number) => number) => {
    const tickets = createUploadTicketStore()
    const rec = recording(maxBytes)
    const upload = createAttachmentUpload(live, tickets, { budget: rec.budget, deadlineMs })
    const mintAttachment = () => tickets.mint(INPUT).token
    const mintFile = () =>
      tickets.mint({
        authorization: 'Bearer stalwart-tok',
        condition: { create: true },
        fileUrl: FILE_URL,
        path: '/Scans/scan.pdf',
        type: 'application/pdf',
      }).token
    return { ...rec, mintAttachment, mintFile, tickets, upload }
  }

  // A body that sends `size` bytes once `go` is called, so an upload can be held mid-read.
  const heldBody = (size: number) => {
    const { promise: started, resolve: go } = Promise.withResolvers<void>()
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        await started
        controller.enqueue(new Uint8Array(size))
        controller.close()
      },
    })
    return { go, stream }
  }

  test('past the bound, one more upload is a 503 busy that keeps its URL, and its retry succeeds', async () => {
    const { mintAttachment, tickets, upload } = setupBudget(10)
    const f = stalwartAccepts()
    await withFetch(f, async () => {
      const first = heldBody(8)
      const running = upload(mintAttachment(), put(first.stream, { 'content-length': '8' }))

      const token = mintAttachment()
      const refused = await upload(token, put('abc', { 'content-length': '3' }))
      expect(refused.status).toBe(503)
      expect(refused.headers.get('retry-after')).toBe('5')
      const body = (await refused.json()) as { error: string; message: string }
      expect(body.error).toBe('busy')
      expect(body.message).toContain('nothing was stored')
      expect(body.message).toContain('Retry this same URL in a few seconds')
      expect(tickets.lookup(token)).not.toBeNull()

      first.go()
      expect((await running).status).toBe(200)
      expect((await upload(token, put('abc', { 'content-length': '3' }))).status).toBe(200)
    })
    expect(f).toHaveBeenCalledTimes(2)
  })

  test('a body without a Content-Length reserves the ticket limit', async () => {
    const { budget, mintAttachment, upload } = setupBudget(MAX_ATTACHMENT_BYTES + 10)
    expect(budget.reserve(11)).toBe(true)
    const f = stalwartAccepts()
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new Uint8Array([1]))
        controller.close()
      },
    })
    const res = await withFetch(f, () => upload(mintAttachment(), put(stream)))
    expect(res.status).toBe(503)
    budget.release(11)
    expect((await withFetch(f, () => upload(mintAttachment(), put('a')))).status).toBe(200)
  })

  test('an upload never buffers more than it reserved', async () => {
    const { held, mintAttachment, upload } = setupBudget(100)
    const f = stalwartAccepts()
    const res = await withFetch(f, () => upload(mintAttachment(), put('abcdef', { 'content-length': '3' })))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('bad_length')
    expect(f).not.toHaveBeenCalled()
    expect(held()).toBe(0)
  })

  test('the reservation is released however the upload ends', async () => {
    const { held, mintAttachment, mintFile, upload } = setupBudget(MAX_ATTACHMENT_BYTES)
    const cutOff = () =>
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          controller.error(new Error('connection reset'))
        },
      })
    const oversize = () => {
      const chunk = new Uint8Array(1024 * 1024)
      let sent = 0
      return new ReadableStream<Uint8Array>({
        pull: (controller) => {
          sent += chunk.byteLength
          if (sent > MAX_ATTACHMENT_BYTES + 2 * chunk.byteLength) {
            controller.close()
            return
          }
          controller.enqueue(chunk)
        },
      })
    }
    const cases: [string, () => Promise<Response>, number][] = [
      ['stored', () => withFetch(stalwartAccepts(), () => upload(mintAttachment(), put('a'))), 200],
      [
        'refused by the mail server',
        () =>
          withFetch(
            mock(() => Promise.resolve(new Response(null, { status: 507 }))),
            () => upload(mintFile(), put('a'))
          ),
        507,
      ],
      ['too large', () => withFetch(stalwartAccepts(), () => upload(mintAttachment(), put(oversize()))), 413],
      ['cut off', () => withFetch(stalwartAccepts(), () => upload(mintAttachment(), put(cutOff()))), 400],
      [
        'upstream error',
        () =>
          withFetch(
            mock(() => Promise.reject(new Error('down'))),
            () => upload(mintFile(), put('a'))
          ),
        502,
      ],
      ['spent URL', () => upload('garbage', put('a')), 404],
    ]
    for (const [name, run, status] of cases) {
      expect([name, (await run()).status]).toEqual([name, status])
      expect([name, held()]).toEqual([name, 0])
    }
    // The whole budget is free again: a full-size upload fits.
    const full = await withFetch(stalwartAccepts(), () =>
      upload(mintAttachment(), put(new Uint8Array(MAX_ATTACHMENT_BYTES)))
    )
    expect(full.status).toBe(200)
  })

  // A body that never ends: it sends nothing, or a byte every few milliseconds.
  // `cancelled` resolves when the server cancels it.
  const endless = (drip: boolean) => {
    const { promise: cancelled, resolve } = Promise.withResolvers<void>()
    let timer: ReturnType<typeof setInterval> | undefined
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        clearInterval(timer)
        resolve()
      },
      start: (controller) => {
        if (drip) {
          timer = setInterval(() => controller.enqueue(new Uint8Array([1])), 2)
        }
      },
    })
    return { cancelled, stream }
  }

  for (const [name, drip] of [
    ['sends nothing', false],
    ['drips a byte at a time', true],
  ] as const) {
    test(`a body that ${name} is a 408 timeout that spends the URL and frees its reservation`, async () => {
      const { held, mintAttachment, tickets, upload } = setupBudget(100, () => 50)
      const f = stalwartAccepts()
      const body = endless(drip)
      const token = mintAttachment()
      const res = await withFetch(f, () => upload(token, put(body.stream, { 'content-length': '80' })))
      expect(res.status).toBe(408)
      // Released by the time the answer goes out, not when the connection closes.
      expect(held()).toBe(0)
      const answer = (await res.json()) as { error: string; message: string }
      expect(answer.error).toBe('timeout')
      expect(answer.message).toContain('nothing was stored')
      expect(answer.message).toContain('now used; call upload_attachments')
      expect(tickets.lookup(token)).toBeNull()
      expect(f).not.toHaveBeenCalled()
      await body.cancelled
    })
  }

  test('once the deadline frees the budget, an upload refused as busy goes through', async () => {
    const { mintAttachment, upload } = setupBudget(10, () => 50)
    const f = stalwartAccepts()
    await withFetch(f, async () => {
      const stalled = upload(mintAttachment(), put(endless(false).stream, { 'content-length': '8' }))
      const token = mintAttachment()
      expect((await upload(token, put('abc', { 'content-length': '3' }))).status).toBe(503)
      expect((await stalled).status).toBe(408)
      expect((await upload(token, put('abc', { 'content-length': '3' }))).status).toBe(200)
    })
    expect(f).toHaveBeenCalledTimes(1)
  })

  test('a slow body that finishes before its deadline is stored', async () => {
    const { mintFile, upload } = setupBudget(100, () => 1000)
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        await Bun.sleep(5)
        if (sent === 5) {
          controller.close()
          return
        }
        sent += 1
        controller.enqueue(new Uint8Array([sent]))
      },
    })
    const res = await withFetch(
      mock(() => Promise.resolve(new Response(null, { status: 201 }))),
      () => upload(mintFile(), put(stream, { 'content-length': '5' }))
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { size: number }).size).toBe(5)
  })

  test('the deadline leaves an upload at the minimum rate time to finish, at every size up to the limits', () => {
    const sizes = [0, 1, 1024 * 1024, MAX_ATTACHMENT_BYTES, MAX_FILE_BYTES]
    for (const size of sizes) {
      const sending = (size / UPLOAD_MIN_BYTES_PER_SECOND) * 1000
      expect(uploadDeadlineMs(size)).toBeGreaterThanOrEqual(sending + 30_000)
    }
    // Not unbounded: a stalled full-size upload is let go within 5 minutes.
    expect(uploadDeadlineMs(Math.max(MAX_ATTACHMENT_BYTES, MAX_FILE_BYTES))).toBeLessThanOrEqual(5 * 60_000)
  })

  test('one full-size upload works on an idle server, for attachments and for files', async () => {
    const { mintAttachment, mintFile, upload } = setupBudget(200 * 1024 * 1024)
    const attachment = await withFetch(stalwartAccepts(), () =>
      upload(mintAttachment(), put(new Uint8Array(MAX_ATTACHMENT_BYTES)))
    )
    expect(attachment.status).toBe(200)
    const file = await withFetch(
      mock(() => Promise.resolve(new Response(null, { status: 201 }))),
      () => upload(mintFile(), put(new Uint8Array(MAX_FILE_BYTES)))
    )
    expect(file.status).toBe(200)
  })
})
