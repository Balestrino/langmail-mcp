import { describe, expect, mock, test } from 'bun:test'

import { EMAIL_VIEWER_RESOURCE_URI, PREVIEW_META_KEY } from '../email-render/meta.ts'
import { type EmailDetailRecord } from '../jmap/index.ts'
import { type PreviewEmailDeps, previewEmail, registerPreviewEmail } from './preview-email.ts'

const PUBLIC = 'https://mcp.example.org'

const ticketEmail: EmailDetailRecord = {
  attachments: [
    {
      blobId: 'Gqr',
      cid: 'qr@mailer.example.com',
      disposition: 'inline',
      name: 'qr.png',
      partId: '3',
      size: 4200,
      type: 'image/png',
    },
  ],
  from: [{ email: 'box-office@cinema.example.com', name: 'Picture Palace' }],
  htmlBody: [{ blobId: 'Ghtml', partId: '2', size: 9000, type: 'text/html' }],
  id: 'e1',
  keywords: { $seen: true, '$type:ticket': true },
  receivedAt: '2026-07-30T18:02:11Z',
  subject: 'Your tickets for tonight',
  to: [{ email: 'user@langmail.example' }],
}

const HTML =
  '<script>evil()</script>' +
  '<table><tr><td><img src="cid:qr@mailer.example.com" alt="QR"></td></tr></table>' +
  '<img src="https://cdn.cinema.example.com/banner.png">'

const makeDeps = (email: EmailDetailRecord | undefined, html: string): PreviewEmailDeps => ({
  downloadHtmlPart: mock(() => Promise.resolve(new TextEncoder().encode(html))),
  emailGetDetail: mock(() => Promise.resolve(email ? [email] : [])),
  mintAttachmentTicket: mock(() => 'att-tok'),
  downloadImagePart: mock(() => Promise.resolve({ bytes: PNG, more: false })),
  links: true,
  publicUrl: PUBLIC,
  resolveAccountId: mock(() => Promise.resolve('acct')),
})

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const PNG_DATA_URI = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`

describe('previewEmail', () => {
  test('returns model metadata in structuredContent and sanitized HTML in _meta', async () => {
    const deps = makeDeps(ticketEmail, HTML)
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })

    expect(out.isError).toBeUndefined()
    expect(out.structuredContent).toEqual({
      // The QR is an inline cid part already rendered in the preview, not a
      // document — same exclusion format.ts applies to attachment listings.
      attachmentCount: 0,
      date: '2026-07-30T18:02:11Z',
      from: 'Picture Palace <box-office@cinema.example.com>',
      renderSource: 'html',
      subject: 'Your tickets for tonight',
      tags: ['ticket'],
    })

    const meta = out._meta as Record<string, { html: string }>
    const html = meta[PREVIEW_META_KEY]?.html ?? ''
    // Model-facing text must not carry the body; the HTML rides in _meta only.
    expect(out.content[0]?.text ?? '').not.toContain('<table')
    expect(html).not.toContain('script')
    expect(html).toContain(`src="${PUBLIC}/attachments/att-tok"`)
    expect(html).not.toContain('/image-proxy/')
    expect(html).not.toContain('cdn.cinema.example.com')
  })

  test('mints the cid ticket with the part identity from the message', async () => {
    const deps = makeDeps(ticketEmail, HTML)
    await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    expect(deps.mintAttachmentTicket).toHaveBeenCalledWith({
      accountId: 'acct',
      authorization: 'Bearer tok',
      blobId: 'Gqr',
      inlineImage: true,
      name: 'qr.png',
      type: 'image/png',
    })
  })

  test('proxies remote images only when enabled', async () => {
    const deps = { ...makeDeps(ticketEmail, HTML), mintImageToken: mock(() => 'img-tok') }
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    const meta = out._meta as Record<string, { html: string }>
    expect(meta[PREVIEW_META_KEY]?.html).toContain(`src="${PUBLIC}/image-proxy/img-tok"`)
    expect(deps.mintImageToken).toHaveBeenCalledTimes(1)
  })

  test('drops non-raster CID parts before minting an inline ticket', async () => {
    const attachments = ticketEmail.attachments?.map((part) => ({ ...part, type: 'image/svg+xml' }))
    const deps = makeDeps({ ...ticketEmail, attachments }, HTML)
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    const meta = out._meta as Record<string, { html: string }>
    expect(meta[PREVIEW_META_KEY]?.html).not.toContain('/attachments/')
    expect(deps.mintAttachmentTicket).not.toHaveBeenCalled()
  })

  test('renders a CID marked as an attachment using the regular download lifetime', async () => {
    const attachments = ticketEmail.attachments?.map((part) => ({ ...part, disposition: 'attachment' }))
    const deps = makeDeps({ ...ticketEmail, attachments }, HTML)
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    expect(out.structuredContent).toHaveProperty('attachmentCount', 1)
    expect(deps.mintAttachmentTicket).toHaveBeenCalledWith({
      accountId: 'acct',
      authorization: 'Bearer tok',
      blobId: 'Gqr',
      name: 'qr.png',
      type: 'image/png',
    })
  })

  test('falls back to an escaped text rendering when the message has no HTML part', async () => {
    const email: EmailDetailRecord = {
      ...ticketEmail,
      attachments: [
        {
          blobId: 'Gpdf',
          disposition: 'attachment',
          name: 'invoice.pdf',
          partId: '4',
          size: 8000,
          type: 'application/pdf',
        },
      ],
      bodyValues: { '1': { value: 'Seats: A1 & A2 <balcony>' } },
      htmlBody: [],
      textBody: [{ partId: '1', type: 'text/plain' }],
    }
    const deps = makeDeps(email, '')
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    const structured = out.structuredContent as { attachmentCount: number; renderSource: string }
    expect(structured.renderSource).toBe('text')
    // A genuine (non-inline) document still counts.
    expect(structured.attachmentCount).toBe(1)
    const meta = out._meta as Record<string, { html: string }>
    expect(meta[PREVIEW_META_KEY]?.html).toContain('Seats: A1 &amp; A2 &lt;balcony&gt;')
    expect(deps.downloadHtmlPart).not.toHaveBeenCalled()
  })

  test('errors when the email does not exist', async () => {
    const deps = makeDeps(undefined, '')
    const out = await previewEmail(deps, { args: { id: 'missing' }, token: 'tok' })
    expect(out.isError).toBe(true)
  })
})

describe('previewEmail without links', () => {
  const noLinks = (email: EmailDetailRecord, html: string): PreviewEmailDeps => ({
    ...makeDeps(email, html),
    links: false,
    mintImageToken: mock(() => 'img-tok'),
    remoteImage: mock(() => Promise.resolve({ bytes: PNG, type: 'image/png' })),
  })

  test('embeds the inline and remote images as data: images, with no server URL', async () => {
    const deps = noLinks(ticketEmail, HTML)
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    const html = (out._meta as Record<string, { html: string }>)[PREVIEW_META_KEY]?.html ?? ''
    expect(html.split(`src="${PNG_DATA_URI}"`).length - 1).toBe(2)
    expect(html).not.toContain(PUBLIC)
    expect(html).not.toContain('cdn.cinema.example.com')
    expect(deps.mintAttachmentTicket).not.toHaveBeenCalled()
    expect(deps.mintImageToken).not.toHaveBeenCalled()
    expect(deps.downloadImagePart).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acct', authorization: 'Bearer tok', blobId: 'Gqr' })
    )
    expect(deps.remoteImage).toHaveBeenCalledWith(
      'https://cdn.cinema.example.com/banner.png',
      1024 * 1024,
      expect.any(AbortSignal)
    )
    expect(out.structuredContent).toMatchObject({ imagesLeftOut: 0 })
    expect(out.content[0]?.text).toContain('0 of its images were left out')
  })

  test('does not fetch remote images without opt-in even when links are off', async () => {
    const deps = { ...makeDeps(ticketEmail, HTML), links: false }
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    const html = (out._meta as Record<string, { html: string }>)[PREVIEW_META_KEY]?.html ?? ''
    expect(html.split(`src="${PNG_DATA_URI}"`).length - 1).toBe(1)
    expect(html).not.toContain('cdn.cinema.example.com')
    expect(out.structuredContent).toMatchObject({ imagesLeftOut: 1 })
  })

  test('counts an inline image over the cap, without downloading it, and says so', async () => {
    const big = { ...ticketEmail.attachments![0]!, size: 2 * 1024 * 1024 }
    const deps = noLinks({ ...ticketEmail, attachments: [big] }, HTML)
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    expect(deps.downloadImagePart).not.toHaveBeenCalled()
    expect(out.structuredContent).toMatchObject({ imagesLeftOut: 1 })
    expect(out.content[0]?.text).toContain('1 of its images could not be shown')
  })

  test('counts an inline part that is not a raster image, and a refused remote one', async () => {
    const svg = { ...ticketEmail.attachments![0]!, type: 'image/svg+xml' }
    const deps = noLinks({ ...ticketEmail, attachments: [svg] }, HTML)
    deps.remoteImage = mock(() => Promise.resolve(null))
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    expect(out.structuredContent).toMatchObject({ imagesLeftOut: 2 })
    const html = (out._meta as Record<string, { html: string }>)[PREVIEW_META_KEY]?.html ?? ''
    expect(html).not.toContain('<img')
  })

  test('counts an inline part whose download holds more than the cap', async () => {
    const deps = noLinks(ticketEmail, HTML)
    deps.downloadImagePart = mock(() => Promise.resolve({ bytes: PNG, more: true }))
    const out = await previewEmail(deps, { args: { id: 'e1' }, token: 'tok' })
    expect(out.structuredContent).toMatchObject({ imagesLeftOut: 1 })
  })

  test('with links, the result has no count', async () => {
    const out = await previewEmail(makeDeps(ticketEmail, HTML), { args: { id: 'e1' }, token: 'tok' })
    expect(out.structuredContent).not.toHaveProperty('imagesLeftOut')
    expect(out.content[0]?.text).not.toContain('images')
  })
})

describe('registerPreviewEmail', () => {
  test('registers with the viewer template linked via _meta.ui and an output schema', () => {
    const registerTool = mock(() => ({}))
    const server = { registerTool } as unknown as Parameters<typeof registerPreviewEmail>[0]
    registerPreviewEmail(server, makeDeps(ticketEmail, HTML), () => 'tok')

    expect(registerTool).toHaveBeenCalledTimes(1)
    const [name, config] = registerTool.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(name).toBe('preview_email')
    const meta = config._meta as { ui?: { resourceUri?: string } }
    expect(meta.ui?.resourceUri).toBe(EMAIL_VIEWER_RESOURCE_URI)
    expect(config.outputSchema).toBeDefined()
    expect(config.annotations).toMatchObject({ readOnlyHint: true })
    expect(String(config.description)).toContain('get_email')
    expect(Object.keys((config.outputSchema as { shape: object }).shape)).not.toContain('imagesLeftOut')
  })

  test('without links, the output schema has the optional count', () => {
    const registerTool = mock(() => ({}))
    const server = { registerTool } as unknown as Parameters<typeof registerPreviewEmail>[0]
    registerPreviewEmail(server, { ...makeDeps(ticketEmail, HTML), links: false }, () => 'tok')
    const [, config] = registerTool.mock.calls[0] as unknown as [string, { outputSchema: { shape: object } }]
    expect(Object.keys(config.outputSchema.shape)).toContain('imagesLeftOut')
  })
})
