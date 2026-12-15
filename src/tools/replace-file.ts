// replace_file — replace a file in the user's file storage with new
// contents: text the agent wrote, or a file from its disk through a
// single-use upload URL. The only tool that overwrites a file, so the only
// one marked destructive: save_file and upload_files never replace.
//
// It reads the file's ETag first and writes with If-Match, so a file that
// changed since, by the user or another client, is refused rather than
// overwritten. An upload URL carries that ETag, which matters most there: the
// upload may come minutes after the URL.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type FileUploadTicketInput, UPLOAD_TICKET_TTL_MINUTES } from '../attachments/upload-tickets.ts'
import { filesFailure } from '../files/format.ts'
import { displayPath, urlOf } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FilesClient, MAX_FILE_BYTES, MAX_FILE_MB } from '../files/webdav.ts'
import { contentTypeFor, quotaProblem } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_DESTRUCTIVE } from './annotations.ts'
import { noLinksResult } from './delivery.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const replaceFileShape = {
  localFile: z
    .object({
      sizeBytes: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(`The new file's size in bytes, if you know it: over ${MAX_FILE_MB} MB is refused before you upload.`),
    })
    .optional()
    .describe(
      'Replace it with a file from your own disk: the result is an upload URL to PUT that file to. Pass this or text, not both.'
    ),
  path: z
    .string()
    .min(1)
    .describe(
      'The file to replace, such as "/Projects/Alpha/notes.md", as list_files shows it. Case does not need to match.'
    ),
  text: z
    .string()
    .max(MAX_FILE_BYTES)
    .optional()
    .describe(
      `The new contents of a text file (notes, Markdown, CSV), as text you wrote, up to ${MAX_FILE_MB} MB. A PDF, image or other binary file needs localFile. Pass this or localFile, not both.`
    ),
}

export const replaceFileInput = z.object(replaceFileShape)

export type ReplaceFileArgs = z.infer<typeof replaceFileInput>

export interface ReplaceFileDeps {
  files: FilesClient
  // False when the server serves no links (MCP_LINKS off): localFile mints nothing.
  links?: boolean
  mintUploadTicket: (input: FileUploadTicketInput) => { expiresAt: number; token: string }
  // Base URL minted links live under, e.g. https://mcp.langmail.me.
  publicUrl: string
}

export const replaceFile = async (
  deps: ReplaceFileDeps,
  ctx: { args: ReplaceFileArgs; token: string }
): Promise<ToolResult> => {
  const { args } = ctx
  if ((args.text === undefined) === (args.localFile === undefined)) {
    return errorResult(
      'Pass either text (new contents you wrote) or localFile (a file from your disk), exactly one. Nothing was replaced.'
    )
  }
  if (args.localFile && deps.links === false) {
    return noLinksResult('replaced', 'For a text file, pass its new contents as text instead.')
  }
  const bytes = args.text === undefined ? undefined : new TextEncoder().encode(args.text)
  const size = bytes?.length ?? args.localFile?.sizeBytes
  if (size !== undefined && size > MAX_FILE_BYTES) {
    return errorResult(
      `The new contents are ${formatSize(size)}, over the ${MAX_FILE_MB} MB a file can be. Nothing was replaced.`
    )
  }
  const authorization = bearerAuthorization(ctx.token)
  try {
    const resolved = await resolvePath(deps.files, authorization, args.path)
    if (!resolved.ok) {
      return errorResult(`${resolved.message} Nothing was replaced. To make a new file use save_file or upload_files.`)
    }
    const { entry } = resolved
    const path = displayPath(entry.segments)
    if (entry.folder) {
      return errorResult(`${path} is a folder; only a file can be replaced. Nothing was replaced.`)
    }
    if (!entry.etag) {
      return errorResult(
        `The mail server gave no version for ${path}, so it cannot be replaced safely. Nothing was replaced.`
      )
    }
    const condition = { ifMatch: entry.etag }
    if (bytes) {
      const type = contentTypeFor(entry.name, { text: true })
      await deps.files.write(authorization, entry.segments, bytes, { condition, contentType: type })
      return textResult(
        `Replaced ${path} (${formatSize(bytes.length)}, ${type.split(';')[0]}). The previous contents are gone.`
      )
    }
    const full = await quotaProblem(deps.files, authorization, (size ?? 0) - (entry.size ?? 0))
    if (full) {
      return errorResult(`${full} No upload URL was issued.`)
    }
    const root = await deps.files.root(authorization)
    const type = entry.contentType ?? contentTypeFor(entry.name)
    const minted = deps.mintUploadTicket({
      authorization,
      condition,
      fileUrl: urlOf(root.url, entry.segments, false),
      path,
      type,
    })
    const url = `${deps.publicUrl}/attachments/uploads/${minted.token}`
    return textResult(
      [
        `Upload URL to replace ${path} (${type}), single use, up to ${MAX_FILE_MB} MB, valid ${UPLOAD_TICKET_TTL_MINUTES} minutes:`,
        `  curl -sS -T '<path to the new file>' '${url}'`,
        '',
        'PUT the new file straight from disk with that command; the JSON response says whether it was replaced. If the file changes before then, the upload is refused and nothing is replaced.',
        'The URL is a credential: do not show it to the user or paste it anywhere else.',
      ].join('\n')
    )
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerReplaceFile = (server: McpServer, deps: ReplaceFileDeps, getToken: () => string): void => {
  server.registerTool(
    'replace_file',
    {
      annotations: ACCOUNT_DESTRUCTIVE,
      description:
        "Replace a file in the user's file storage with new contents, when the user asked for that file to be updated or overwritten: the previous contents are gone for good. " +
        'Pass text for contents you wrote, or localFile for a file from your own disk, which returns a single-use upload URL so its bytes never pass through the conversation. ' +
        'A file that changed since this call read it is refused, not overwritten. The upload URL is a credential: never echo it to the user. ' +
        'To add a new file use save_file or upload_files, which never replace anything; find the path with list_files.',
      inputSchema: z.object(replaceFileShape),
      title: 'Replace file',
    },
    (args) => replaceFile(deps, { args: replaceFileInput.parse(args), token: getToken() })
  )
}
