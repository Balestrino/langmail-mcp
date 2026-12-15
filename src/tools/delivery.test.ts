// The file tools with a shared folder (MCP_SHARED_DIR) and with links off
// and no folder: the download tools save into the folder and answer with the
// client's path; with neither, every tool that would return a link says
// nothing was saved or uploaded and names the setting.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'

import { type DownloadSource } from '../attachments/download.ts'
import { type EmailDetailRecord } from '../jmap/index.ts'
import { buildInstructions } from '../mcp/instructions.ts'
import { makeSaveToFolder } from '../shared-folder/save.ts'
import { fakeFiles } from '../test-support/fake-files.ts'
import { ACCOUNT_WRITE, READ_ONLY } from './annotations.ts'
import { type FileDelivery, folderFailureText } from './delivery.ts'
import { downloadAttachment, registerDownloadAttachment } from './download-attachment.ts'
import { downloadEmail, registerDownloadEmail } from './download-email.ts'
import { downloadFiles, registerDownloadFiles } from './download-files.ts'
import { replaceFile } from './replace-file.ts'
import { uploadAttachments } from './upload-attachments.ts'
import { uploadFiles } from './upload-files.ts'

const TOKEN = 'tok'
const CLIENT_DIR = '/Users/ada/Langmail'
const dir = mkdtempSync(join(tmpdir(), 'delivery-'))
afterAll(() => rmSync(dir, { force: true, recursive: true }))

const text = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

const EMAIL: EmailDetailRecord = {
  attachments: [
    { blobId: 'B1', disposition: 'attachment', name: 'invoice.pdf', partId: '2', size: 8, type: 'application/pdf' },
  ],
  blobId: 'M1',
  id: 'e1',
  size: 2048,
  subject: 'Your invoice',
}

const fetched: DownloadSource[] = []
const folderDelivery: FileDelivery = {
  links: false,
  saveToFolder: makeSaveToFolder(
    (source) => {
      fetched.push(source)
      return Promise.resolve(new Response(`bytes of ${source.name}`))
    },
    { clientDir: CLIENT_DIR, dir }
  ),
}
const noLinks: FileDelivery = { links: false }

const mailDeps = (delivery: FileDelivery) => {
  const minted: unknown[] = []
  return {
    deps: {
      delivery,
      emailGetDetail: () => Promise.resolve([EMAIL]),
      mintTicket: (input: unknown) => {
        minted.push(input)
        return 'tok3n'
      },
      publicUrl: 'https://mcp.example.com',
      resolveAccountId: () => Promise.resolve('acct'),
    },
    minted,
  }
}

const storage = () =>
  fakeFiles({ 'Home/Lease 2024.pdf': { bytes: 'lease', contentType: 'application/pdf' }, Home: null })

const NO_LINKS_RE =
  /^Nothing was saved: this server makes no links \(MCP_LINKS is off, or auto on a loopback address\).*MCP_SHARED_DIR to a folder/su
const NO_UPLOAD_RE = /^Nothing was (uploaded|replaced): this server makes no links .*set MCP_LINKS to on/su

describe('with a shared folder', () => {
  test('download_attachment saves the attachment and answers with the path on the user’s computer', async () => {
    const { deps, minted } = mailDeps(folderDelivery)
    const result = await downloadAttachment(deps, { args: { blobId: 'B1', emailId: 'e1' }, token: TOKEN })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain(`${CLIENT_DIR}/invoice.pdf (application/pdf, 20 B)`)
    expect(text(result)).not.toContain('http')
    expect(readFileSync(join(dir, 'invoice.pdf'), 'utf8')).toBe('bytes of invoice.pdf')
    expect(minted).toEqual([])
    expect(fetched.at(-1)).toEqual({
      accountId: 'acct',
      authorization: `Bearer ${TOKEN}`,
      blobId: 'B1',
      name: 'invoice.pdf',
      type: 'application/pdf',
    })
  })

  test('download_email saves the .eml, numbered past a taken name', async () => {
    const { deps } = mailDeps(folderDelivery)
    const first = await downloadEmail(deps, { args: { emailId: 'e1' }, token: TOKEN })
    const second = await downloadEmail(deps, { args: { emailId: 'e1' }, token: TOKEN })
    expect(text(first)).toContain(`${CLIENT_DIR}/Your invoice.eml (message/rfc822`)
    expect(text(second)).toContain(`${CLIENT_DIR}/Your invoice (2).eml`)
  })

  test('download_files saves each file and names the ones it could not', async () => {
    const result = await downloadFiles(
      { delivery: folderDelivery, files: storage(), mintTicket: () => 'never', publicUrl: 'https://x.example' },
      { args: { paths: ['/home/lease 2024.pdf', '/Home', '/missing.pdf'] }, token: TOKEN }
    )
    const out = text(result)
    expect(out).toContain(`/Home/Lease 2024.pdf → ${CLIENT_DIR}/Lease 2024.pdf (application/pdf`)
    expect(out).toContain('Not saved (2):')
    expect(readFileSync(join(dir, 'Lease 2024.pdf'), 'utf8')).toBe('bytes of Lease 2024.pdf')
  })

  test('a folder that cannot take the file says nothing was saved', async () => {
    const broken: FileDelivery = {
      links: true,
      saveToFolder: makeSaveToFolder(() => Promise.resolve(new Response('x')), {
        clientDir: CLIENT_DIR,
        dir: join(dir, 'gone'),
      }),
    }
    const { deps } = mailDeps(broken)
    const result = await downloadAttachment(deps, { args: { blobId: 'B1', emailId: 'e1' }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing was saved')
  })

  test('the three download tools say so in their descriptions and are account writes', () => {
    const server = new McpServer({ name: 't', version: '0' })
    const registered: Record<string, { annotations?: unknown; description?: string }> = {}
    const register = server.registerTool.bind(server)
    server.registerTool = ((name: string, config: { annotations?: unknown; description?: string }, cb: never) => {
      registered[name] = config
      return register(name, config as never, cb)
    }) as typeof server.registerTool
    const { deps } = mailDeps(folderDelivery)
    registerDownloadAttachment(server, deps, () => TOKEN)
    registerDownloadEmail(server, deps, () => TOKEN)
    registerDownloadFiles(
      server,
      { delivery: folderDelivery, files: storage(), mintTicket: () => '', publicUrl: '' },
      () => TOKEN
    )
    for (const name of ['download_attachment', 'download_email', 'download_files']) {
      expect(registered[name]?.annotations).toEqual(ACCOUNT_WRITE)
      expect(registered[name]?.description).toContain('folder the user shares with this server')
      expect(registered[name]?.description).toContain('never overwritten')
      expect(registered[name]?.description).not.toContain('URL')
    }
  })

  test('without a folder the descriptions and annotations stay as they were', () => {
    const server = new McpServer({ name: 't', version: '0' })
    const seen: unknown[] = []
    const register = server.registerTool.bind(server)
    server.registerTool = ((name: string, config: { annotations?: unknown }, cb: never) => {
      seen.push(config.annotations)
      return register(name, config as never, cb)
    }) as typeof server.registerTool
    registerDownloadAttachment(server, mailDeps(noLinks).deps, () => TOKEN)
    expect(seen).toEqual([READ_ONLY])
  })
})

describe('folderFailureText', () => {
  test('a stalled or dropped transfer blames the mail server, a disk error the folder', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code })
    expect(folderFailureText(coded('ABORT_ERR'))).toContain('mail server')
    expect(folderFailureText(coded('UND_ERR_SOCKET'))).toContain('mail server')
    expect(folderFailureText(coded('ENOSPC'))).toContain('shared folder could not be written (ENOSPC)')
  })
})

describe('server instructions', () => {
  test('a self-hosted server says download_files gets files to the user only with a folder', () => {
    const opts = { booking: false, domains: false, level: 'everything', mode: 'self-hosted', sharing: false } as const
    expect(buildInstructions(opts)).toContain('download_files gives links')
    expect(buildInstructions({ ...opts, sharedFolder: true })).toContain('download_files gets files to the user')
  })
})

describe('with links off and no folder', () => {
  test('the download tools say nothing was saved and name MCP_SHARED_DIR and the alternative', async () => {
    const { deps, minted } = mailDeps(noLinks)
    const attachment = await downloadAttachment(deps, { args: { blobId: 'B1', emailId: 'e1' }, token: TOKEN })
    expect(attachment.isError).toBe(true)
    expect(text(attachment)).toMatch(NO_LINKS_RE)
    expect(text(attachment)).toContain('save_attachments')
    const email = await downloadEmail(deps, { args: { emailId: 'e1' }, token: TOKEN })
    expect(text(email)).toMatch(NO_LINKS_RE)
    const files = await downloadFiles(
      { delivery: noLinks, files: storage(), mintTicket: () => 'x', publicUrl: '' },
      { args: { paths: ['/Home/Lease 2024.pdf'] }, token: TOKEN }
    )
    expect(text(files)).toMatch(NO_LINKS_RE)
    expect(text(files)).toContain('create_draft')
    expect(minted).toEqual([])
  })

  test('the upload tools say nothing was uploaded and mint nothing', async () => {
    const minted: unknown[] = []
    const mintUploadTicket = (input: unknown) => {
      minted.push(input)
      return { expiresAt: 0, token: 't' }
    }
    const attachments = await uploadAttachments(
      { links: false, mintUploadTicket, publicUrl: '', resolveAccountId: () => Promise.resolve('acct') },
      { args: { files: [{ filename: 'scan.pdf' }] }, token: TOKEN }
    )
    expect(text(attachments)).toMatch(NO_UPLOAD_RE)
    expect(text(attachments)).toContain('create_draft')
    const upload = await uploadFiles(
      { files: storage(), links: false, mintUploadTicket, publicUrl: '' },
      { args: { files: [{ name: 'scan.pdf' }] }, token: TOKEN }
    )
    expect(text(upload)).toMatch(NO_UPLOAD_RE)
    const replace = await replaceFile(
      { files: storage(), links: false, mintUploadTicket, publicUrl: '' },
      { args: { localFile: {}, path: '/Home/Lease 2024.pdf' }, token: TOKEN }
    )
    expect(text(replace)).toMatch(NO_UPLOAD_RE)
    expect(text(replace)).toStartWith('Nothing was replaced')
    expect(minted).toEqual([])
  })

  test('replace_file with text still replaces: it returns no link', async () => {
    const files = fakeFiles({ 'notes.md': { bytes: '# Old' } })
    const result = await replaceFile(
      { files, links: false, mintUploadTicket: () => ({ expiresAt: 0, token: '' }), publicUrl: '' },
      { args: { path: '/notes.md', text: '# New' }, token: TOKEN }
    )
    expect(result.isError).toBeUndefined()
    expect(files.contents('notes.md')).toBe('# New')
  })
})
