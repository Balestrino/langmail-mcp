// The shared folder of a self-hosted server (MCP_SHARED_DIR): a folder on the
// user's computer that the server can write to, such as a directory mounted
// into its container. download_attachment, download_email and download_files
// write into its top level and answer with the path the user's computer sees
// (MCP_CLIENT_SHARED_DIR), so no link has to open on that computer.
//
// The name comes from the message or the stored file, so from a sender: it is
// cleaned as the curl examples clean it (separators become `_`, leading dots
// go), and what is still unsafe after that is refused. A name that is taken
// gets " (2)", " (3)" … before its extension; nothing is overwritten, and a
// symlink at the target is refused, never followed.

import { createWriteStream, open } from 'node:fs'
import { lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { type DownloadSource, type FetchDownload } from '../attachments/download.ts'
import { shellSafeFilename } from '../tools/format.ts'

export interface SharedFolder {
  // The folder as the user's computer sees it; the path results name.
  clientDir: string
  // The folder as this server sees it, absolute.
  dir: string
}

export interface SavedFile {
  // Where the user finds it on their computer.
  clientPath: string
  // The name it was saved under.
  name: string
  // Bytes written.
  size: number
}

// Refused before anything is written: the text says what to do next.
export class SharedFolderError extends Error {}

// A transfer that receives nothing for this long is given up, and the
// partial file removed: the tool call would otherwise hang.
const IDLE_TIMEOUT_MS = 60_000

// Filesystems cap a name at 255 bytes; the suffix and extension need room.
const MAX_NAME_BYTES = 255
const MAX_SUFFIX = 99
const EXTENSION_RE = /(?<=.)\.[^.\s]{1,10}$/u
const SEPARATOR_RE = /[/\\]/u
const BACKSLASH_RE = /\\/u
const SLASH_RE = /\//u
const TRAILING_SEPARATORS_RE = /[/\\]+$/u

const utf8 = new TextEncoder()

// Whole code points only, so a multi-byte character is never cut in half.
const capUtf8 = (text: string, maxBytes: number): string => {
  let out = ''
  let bytes = 0
  for (const ch of text) {
    bytes += utf8.encode(ch).length
    if (bytes > maxBytes) {
      break
    }
    out += ch
  }
  return out
}

// `name` with " (n)" before its extension, within MAX_NAME_BYTES.
export const numberedFilename = (name: string, n: number): string => {
  const extension = EXTENSION_RE.exec(name)?.[0] ?? ''
  const suffix = n <= 1 ? '' : ` (${n})`
  const stemRoom = MAX_NAME_BYTES - utf8.encode(extension + suffix).length
  const stem = capUtf8(name.slice(0, name.length - extension.length), stemRoom).trimEnd()
  return `${stem}${suffix}${extension}`
}

// The path under the client's view of the folder. A Windows path (a
// backslash and no slash) is joined with a backslash.
export const clientPath = (clientDir: string, name: string): string => {
  const windows = BACKSLASH_RE.test(clientDir) && !SLASH_RE.test(clientDir)
  const separator = windows ? '\\' : '/'
  return `${clientDir.replace(TRAILING_SEPARATORS_RE, '')}${separator}${name}`
}

// The name a sender's filename is saved under, or a refusal.
export const folderFilename = (name: string, fallback: string): string => {
  const cleaned = shellSafeFilename(name, fallback)
  if (SEPARATOR_RE.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw new SharedFolderError(`The name "${cleaned}" cannot be saved in the shared folder.`)
  }
  return cleaned
}

const isTaken = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'

// A plain descriptor, not a FileHandle: the write stream closes it, and a
// FileHandle would close it a second time when collected. Undefined when the
// name is taken.
const openNew = (path: string): Promise<number | undefined> =>
  new Promise((resolveFd, reject) => {
    open(path, 'wx', (error, fd) => {
      if (!error) {
        resolveFd(fd)
      } else if (isTaken(error)) {
        resolveFd(undefined)
      } else {
        reject(error)
      }
    })
  })

// Writes `body` into the folder's top level under `name` (a sender's
// filename), numbered past names that are taken.
export const saveIntoFolder = async (
  folder: SharedFolder,
  name: string,
  body: ReadableStream<Uint8Array> | null,
  fallback = 'file'
): Promise<SavedFile> => {
  const base = folderFilename(name, fallback)
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const candidate = numberedFilename(base, n)
    const target = join(folder.dir, candidate)
    const existing = await lstat(target).catch(() => undefined)
    if (existing?.isSymbolicLink()) {
      throw new SharedFolderError(
        `${candidate} in the shared folder is a symbolic link, so nothing was saved. The user can remove it and ask again.`
      )
    }
    if (existing) {
      continue
    }
    // `wx`: created here or not at all; a symlink made since the lstat is
    // not followed but makes the open fail, and the next number is tried.
    const fd = await openNew(target)
    if (fd === undefined) {
      continue
    }
    const out = createWriteStream('', { fd })
    let size = 0
    const idle = new AbortController()
    let timer = setTimeout(() => idle.abort(new Error('the mail server stopped sending')), IDLE_TIMEOUT_MS)
    try {
      const source = body ? Readable.fromWeb(body as import('node:stream/web').ReadableStream) : Readable.from([])
      source.on('data', (chunk: Uint8Array) => {
        size += chunk.length
        clearTimeout(timer)
        timer = setTimeout(() => idle.abort(new Error('the mail server stopped sending')), IDLE_TIMEOUT_MS)
      })
      await pipeline(source, out, { signal: idle.signal })
    } catch (error) {
      out.destroy()
      await unlink(target).catch(() => undefined)
      throw error
    } finally {
      clearTimeout(timer)
    }
    return { clientPath: clientPath(folder.clientDir, candidate), name: candidate, size }
  }
  throw new SharedFolderError(
    `${base} and ${MAX_SUFFIX - 1} numbered copies are already in the shared folder, so nothing was saved.`
  )
}

// Fetches what a download tool would have linked to and saves it in the
// folder. `fallback` names a file whose name cleans to nothing.
export type SaveToFolder = (source: DownloadSource, fallback: string) => Promise<SavedFile>

export const makeSaveToFolder =
  (fetchDownload: FetchDownload, folder: SharedFolder): SaveToFolder =>
  async (source, fallback) => {
    // The name is checked before anything is fetched.
    folderFilename(source.name, fallback)
    const res = await fetchDownload(source)
    try {
      return await saveIntoFolder(folder, source.name, res.body, fallback)
    } catch (error) {
      // Refused before the body was read: release the connection to Stalwart.
      await res.body?.cancel().catch(() => undefined)
      throw error
    }
  }
