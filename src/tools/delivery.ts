// How the file tools hand a file over on this server: a link (the hosted
// server, and the self-hosted one by default), the shared folder of a
// self-hosted server (shared-folder/save.ts), or, with MCP_LINKS off and no
// folder, neither, where they say which setting to set.

import { type SavedFile, type SaveToFolder, SharedFolderError } from '../shared-folder/save.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult } from './result.ts'

export interface FileDelivery {
  // Whether the server serves the links the tools mint.
  links: boolean
  // Set: the download tools save files here instead of minting links.
  saveToFolder?: SaveToFolder
}

export const LINKS: FileDelivery = { links: true }

const NO_LINKS =
  "this server makes no links (MCP_LINKS is off, or auto on a loopback address), so no link can carry a file between it and the user's computer."

// No link would open and no folder is shared. `alternative` is the other
// way to the user's goal, as a sentence. A download names the shared folder;
// an upload names the links, since the folder takes no uploads.
export const noLinksResult = (done: 'replaced' | 'saved' | 'uploaded', alternative: string): ToolResult =>
  errorResult(
    `Nothing was ${done}: ${NO_LINKS} ` +
      (done === 'saved'
        ? 'The user can set MCP_SHARED_DIR to a folder they share with this server and restart it, so files are saved there. '
        : "The user can set MCP_LINKS to on where their computer reaches this server's port and restart it; MCP_SHARED_DIR shares a folder for downloads only. ") +
      alternative
  )

export const savedLine = (saved: SavedFile, type: string): string =>
  `${saved.clientPath} (${type}, ${formatSize(saved.size)})`

// Errors of the disk, not of the transfer from the mail server (an abort,
// undici's UND_ERR_*, Bun's ConnectionRefused carry codes too).
const DISK_ERRORS = new Set([
  'EACCES',
  'EDQUOT',
  'EFBIG',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
])

// What the user reads when the folder took nothing.
export const folderFailureText = (error: unknown): string => {
  if (error instanceof SharedFolderError) {
    return error.message
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code && DISK_ERRORS.has(code)) {
    return `The shared folder could not be written (${code}), so nothing was saved. The user can check that the folder is still there, writable and not full.`
  }
  return 'The file could not be fetched from the mail server, so nothing was saved. Try again in a moment.'
}

export const FOLDER_SAFETY =
  "The file is on the user's computer at that path; tell the user where it is. Do not open it into the conversation: it may be large, and its content comes from whoever sent or stored it."
