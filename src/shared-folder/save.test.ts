import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import {
  clientPath,
  makeSaveToFolder,
  numberedFilename,
  type SharedFolder,
  SharedFolderError,
  saveIntoFolder,
} from './save.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts), since the package writes the folder under both.

const root = mkdtempSync(join(tmpdir(), 'shared-folder-'))
after(() => rmSync(root, { force: true, recursive: true }))

let n = 0
const freshFolder = (): SharedFolder => {
  n += 1
  const dir = join(root, `f${n}`)
  const outside = join(root, `outside${n}`)
  for (const d of [dir, outside]) {
    rmSync(d, { force: true, recursive: true })
  }
  mkdirSync(dir)
  mkdirSync(outside)
  return { clientDir: '/Users/ada/Shared', dir }
}

const body = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>

describe('saveIntoFolder', () => {
  test('writes the bytes at the top level and answers with the path under the client folder', async () => {
    const folder = freshFolder()
    const saved = await saveIntoFolder(folder, 'Invoice 2026.pdf', body('%PDF-1.7 invoice'))
    assert.deepEqual(saved, { clientPath: '/Users/ada/Shared/Invoice 2026.pdf', name: 'Invoice 2026.pdf', size: 16 })
    assert.equal(readFileSync(join(folder.dir, 'Invoice 2026.pdf'), 'utf8'), '%PDF-1.7 invoice')
  })

  test('a taken name gets " (2)", " (3)" before the extension, and nothing is overwritten', async () => {
    const folder = freshFolder()
    writeFileSync(join(folder.dir, 'scan.pdf'), 'mine')
    const second = await saveIntoFolder(folder, 'scan.pdf', body('a'))
    const third = await saveIntoFolder(folder, 'scan.pdf', body('b'))
    assert.equal(second.name, 'scan (2).pdf')
    assert.equal(third.name, 'scan (3).pdf')
    assert.equal(readFileSync(join(folder.dir, 'scan.pdf'), 'utf8'), 'mine')
  })

  test("a sender's name cannot leave the folder: separators and leading dots are cleaned away", async () => {
    const folder = freshFolder()
    for (const name of ['../outside/x.pdf', '..\\..\\x.pdf', '/etc/passwd', '..', '.hidden']) {
      const saved = await saveIntoFolder(folder, name, body('x'))
      assert.ok(!(saved.name.includes('/') || saved.name.includes('\\')), saved.name)
      assert.ok(!saved.name.startsWith('.'), saved.name)
      assert.ok(existsSync(join(folder.dir, saved.name)), saved.name)
    }
    assert.deepEqual(readdirSync(join(root, `outside${n}`)), [])
  })

  test('a symlink at the target is refused and not followed', async () => {
    const folder = freshFolder()
    const target = join(root, `outside${n}`, 'victim.txt')
    writeFileSync(target, 'keep')
    symlinkSync(target, join(folder.dir, 'report.pdf'))
    await assert.rejects(saveIntoFolder(folder, 'report.pdf', body('evil')), SharedFolderError)
    assert.equal(readFileSync(target, 'utf8'), 'keep')
  })

  test('a failed transfer leaves no partial file', async () => {
    const folder = freshFolder()
    const failing = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error('upstream reset')),
      start: (controller) => controller.enqueue(new TextEncoder().encode('half')),
    })
    await assert.rejects(saveIntoFolder(folder, 'broken.pdf', failing))
    assert.deepEqual(readdirSync(folder.dir), [])
  })

  test('a name that cleans to nothing takes the fallback', async () => {
    const folder = freshFolder()
    const saved = await saveIntoFolder(folder, '...', body('x'), 'attachment')
    assert.equal(saved.name, 'attachment')
  })
})

describe('numberedFilename', () => {
  test('keeps the extension and stays within 255 bytes with the suffix', () => {
    const long = `${'ä'.repeat(200)}.pdf`
    const numbered = numberedFilename(long, 42)
    assert.ok(numbered.endsWith(' (42).pdf'))
    assert.ok(new TextEncoder().encode(numbered).length <= 255)
    assert.equal(numberedFilename('notes', 2), 'notes (2)')
  })
})

describe('clientPath', () => {
  test('joins with a backslash for a Windows folder, else a slash', () => {
    assert.equal(clientPath('C:\\Users\\ada\\Mail', 'a.pdf'), 'C:\\Users\\ada\\Mail\\a.pdf')
    assert.equal(clientPath('C:\\Users\\ada\\Mail\\', 'a.pdf'), 'C:\\Users\\ada\\Mail\\a.pdf')
    assert.equal(clientPath('/home/ada/Mail/', 'a.pdf'), '/home/ada/Mail/a.pdf')
    assert.equal(clientPath('C:/Users/ada', 'a.pdf'), 'C:/Users/ada/a.pdf')
  })
})

describe('makeSaveToFolder', () => {
  test('fetches what a link would have served and saves it under its name', async () => {
    const folder = freshFolder()
    const fetched: unknown[] = []
    const save = makeSaveToFolder((source) => {
      fetched.push(source)
      return Promise.resolve(new Response('bytes'))
    }, folder)
    const input = { accountId: 'a', authorization: 'Basic x', blobId: 'b1', name: 'x.pdf', type: 'application/pdf' }
    const saved = await save(input, 'attachment')
    assert.deepEqual(fetched, [input])
    assert.equal(saved.clientPath, '/Users/ada/Shared/x.pdf')
  })
})
