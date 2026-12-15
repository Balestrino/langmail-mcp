// download_files — single-use download links for files in the user's file
// storage. The result carries metadata and URLs only; the bytes go Stalwart →
// MCP server → wherever the link is opened, via GET /attachments/:token,
// never through the model context. Each link works once (tickets.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type FileTicketInput, TICKET_TTL_HOURS } from '../attachments/tickets.ts'
import { filesFailure } from '../files/format.ts'
import { displayPath, urlOf } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FileEntry, type FilesClient } from '../files/webdav.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE, READ_ONLY } from './annotations.ts'
import { type FileDelivery, FOLDER_SAFETY, folderFailureText, LINKS, noLinksResult, savedLine } from './delivery.ts'
import { formatSize, shellSafeFilename } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MAX_DOWNLOADS = 10

const downloadFilesShape = {
  paths: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_DOWNLOADS)
    .describe(
      `The files, such as ["/Home/Lease 2024.pdf"], as list_files shows them. Up to ${MAX_DOWNLOADS} per call. Case does not need to match.`
    ),
}

export const downloadFilesInput = z.object(downloadFilesShape)

export type DownloadFilesArgs = z.infer<typeof downloadFilesInput>

export interface DownloadFilesDeps {
  // A link (the default), the shared folder, or neither (delivery.ts).
  delivery?: FileDelivery
  files: FilesClient
  mintTicket: (input: FileTicketInput) => string
  // Base URL minted links live under, e.g. https://mcp.langmail.me.
  publicUrl: string
}

// One file, handed over as the server does it: saved into the shared folder
// or as a link. A block for the result, or why it was not handed over.
const handOver = async (
  deps: DownloadFilesDeps,
  authorization: string,
  entry: FileEntry
): Promise<{ block: string } | { refused: string }> => {
  const root = await deps.files.root(authorization)
  const type = entry.contentType ?? 'application/octet-stream'
  const fileUrl = urlOf(root.url, entry.segments, false)
  const saveToFolder = deps.delivery?.saveToFolder
  if (saveToFolder) {
    try {
      const saved = await saveToFolder({ authorization, fileUrl, name: entry.name, type }, 'file')
      return { block: `${displayPath(entry.segments)} → ${savedLine(saved, type)}` }
    } catch (error) {
      return { refused: `${displayPath(entry.segments)}: ${folderFailureText(error)}` }
    }
  }
  const ticket = deps.mintTicket({ authorization, fileUrl, name: entry.name, type })
  const url = `${deps.publicUrl}/attachments/${ticket}`
  const size = entry.size === undefined ? '' : `, ${formatSize(entry.size)}`
  return {
    block:
      `${displayPath(entry.segments)} (${type}${size})\n${url}\n` +
      `  curl -sS -o '${shellSafeFilename(entry.name, 'file')}' '${url}'`,
  }
}

const resultText = (folder: boolean, blocks: string[], refused: string[]): string => {
  const lines = folder
    ? ['Saved to the shared folder:', ...blocks, FOLDER_SAFETY]
    : [
        `Download link(s), each working once and expiring in ${TICKET_TTL_HOURS} hours:`,
        '',
        blocks.join('\n\n'),
        '',
        'Give the link to the user, or save the file with the curl line. Do not fetch a link into the conversation: the file may be large, and the link then no longer works.',
      ]
  if (refused.length > 0) {
    lines.push('', `${folder ? 'Not saved' : 'Not made'} (${refused.length}):`, ...refused)
  }
  return lines.join('\n')
}

export const downloadFiles = async (
  deps: DownloadFilesDeps,
  ctx: { args: DownloadFilesArgs; token: string }
): Promise<ToolResult> => {
  const delivery = deps.delivery ?? LINKS
  const folder = delivery.saveToFolder !== undefined
  if (!(folder || delivery.links)) {
    return noLinksResult(
      'saved',
      "To send a stored file by email, pass its path in create_draft's attachments; to read a text file, use read_file."
    )
  }
  const authorization = bearerAuthorization(ctx.token)
  const blocks: string[] = []
  const refused: string[] = []
  // Duplicates collapse: one link per file.
  for (const path of [...new Set(ctx.args.paths)]) {
    try {
      const resolved = await resolvePath(deps.files, authorization, path)
      if (!resolved.ok) {
        refused.push(resolved.message)
        continue
      }
      const { entry } = resolved
      if (entry.folder) {
        refused.push(
          `${displayPath(entry.segments)} is a folder; only files can be downloaded. List it with list_files.`
        )
        continue
      }
      const handed = await handOver(deps, authorization, entry)
      if ('block' in handed) {
        blocks.push(handed.block)
      } else {
        refused.push(handed.refused)
      }
    } catch (error) {
      const failed = filesFailure(error)
      if (blocks.length === 0 && ctx.args.paths.length === 1) {
        return failed
      }
      refused.push(failed.content[0]?.text ?? `${path} could not be read.`)
    }
  }
  if (blocks.length === 0) {
    return errorResult(`${folder ? 'Nothing was saved.' : 'No download link was made.'}\n${refused.join('\n')}`)
  }
  return textResult(resultText(folder, blocks, refused))
}

const LINK_DESCRIPTION =
  "Get download links for files in the user's file storage, for the user to open or for you to save with curl: any kind of file, including images and scanned PDFs read_file cannot read. " +
  `Each link works once and expires after ${TICKET_TTL_HOURS} hours; call again for a fresh one. The result is metadata and URLs, never the file content. ` +
  'Find paths with list_files. For an email attachment use download_attachment instead.'

const FOLDER_DESCRIPTION =
  "Save files from the user's file storage to the user's computer, into the folder the user shares with this server: " +
  'any kind of file, including images and scanned PDFs read_file cannot read. The result is the path where the user ' +
  'finds each file on their computer, never the file content; tell the user those paths. An existing file is never ' +
  'overwritten: a taken name gets " (2)", " (3)" … before its extension. ' +
  'Find paths with list_files. For an email attachment use download_attachment instead.'

export const registerDownloadFiles = (server: McpServer, deps: DownloadFilesDeps, getToken: () => string): void => {
  server.registerTool(
    'download_files',
    {
      annotations: deps.delivery?.saveToFolder ? ACCOUNT_WRITE : READ_ONLY,
      description: deps.delivery?.saveToFolder ? FOLDER_DESCRIPTION : LINK_DESCRIPTION,
      inputSchema: z.object(downloadFilesShape),
      title: 'Download files',
    },
    (args) => downloadFiles(deps, { args: downloadFilesInput.parse(args), token: getToken() })
  )
}
