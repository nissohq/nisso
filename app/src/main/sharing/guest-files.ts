import fs from 'node:fs'
import os from 'node:os'
import { basename, extname, join } from 'node:path'
import { UPLOAD_FOLDER } from '../../shared/sharing-protocol'
import { quarantine } from './quarantine'

// The guests' way to the files of a folder that is shared with them. The bot works in there for the guest, so whatever
// is in it may change, or become a link, at any moment. So nothing is looked at before it is opened, only after, and
// the kernel is told to follow no link anywhere on the path.

/** open(2) of macOS: fails when any part of the path is a link. Shares run on macOS only. */
const O_NOFOLLOW_ANY = 0x20000000
const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_NONBLOCK, O_DIRECTORY } = fs.constants
const COPY_BYTES = 1024 * 1024
const MAX_NAME_BYTES = 200
const MAX_SAME_NAME = 1000

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code

function openNoLinks(path: string, flags: number): number {
  if (process.platform !== 'darwin') throw new Error('Shared folders need macOS')
  return fs.openSync(path, flags | O_NOFOLLOW_ANY, 0o644)
}

/** The parts of a path in the folder; null when it is none. */
function partsOf(folder: string, path: string): string[] | null {
  if (path.includes('\0')) return null
  let rest = path.normalize('NFC')
  if (rest.startsWith('/')) {
    const root = `${folder.normalize('NFC')}/`
    if (!rest.startsWith(root)) return null
    rest = rest.slice(root.length)
  }
  const parts = rest.split('/').filter((p) => p !== '' && p !== '.')
  return parts.length === 0 || parts.includes('..') ? null : parts
}

/** Opens a regular file in the folder, for reading; null when there is none. `path`: absolute, or from the folder. */
export function openFile(folder: string, path: string): { fd: number; size: number; name: string } | null {
  const parts = partsOf(folder, path)
  if (!parts) return null
  let fd: number
  try {
    // Of a FIFO that nobody writes into, a plain open would wait for ever.
    fd = openNoLinks(join(folder, ...parts), O_RDONLY | O_NONBLOCK)
  } catch {
    return null
  }
  const stat = fs.fstatSync(fd)
  if (stat.isFile()) return { fd, size: stat.size, name: parts[parts.length - 1] }
  fs.closeSync(fd)
  return null
}

/** Whether this is what `saveUpload` gave, and still there. */
export function isUpload(folder: string, name: string): boolean {
  const last = name.slice(UPLOAD_FOLDER.length + 1)
  if (name !== `${UPLOAD_FOLDER}/${last}` || cleanName(last) !== last) return false
  const file = openFile(folder, name)
  if (!file) return false
  fs.closeSync(file.fd)
  return true
}

/** What the owner's own bots or git obey when it lies in a folder they work in. The jail keeps it from the bot that is
 * lent, under any name by which the disk may find it (nisso_jail/seatbelt.py). Those with a dot in front cannot come up here. */
const OBEYED = new Set(['head', 'hermes.md', 'agents.override.md', 'agents.md', 'claude.md', 'claude.local.md', 'gemini.md', 'mise.toml', 'mise.local.toml'])
/** mise takes every mise.<env>.toml as well. */
const isObeyed = (name: string): boolean => {
  const n = name.toLowerCase().replace(/\u017f/g, 's')
  return OBEYED.has(n) || /^mise\..*\.toml$/.test(n)
}

/** The last part of a name, fit for a file and for a message's text (where the engine takes `@…:…` for a reference). */
export function cleanName(name: string): string {
  const last = name.normalize('NFC').split(/[/\\]/).pop() ?? ''
  const plain = last.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/[:@]/g, '_').replace(/^[.\s]+|\s+$/g, '')
  return shortened(isObeyed(plain) ? `_${plain}` : plain || 'file')
}

function shortened(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name
  const ext = Buffer.byteLength(extname(name)) <= 20 ? extname(name) : ''
  let stem = ''
  for (const char of name.slice(0, name.length - ext.length)) {
    if (Buffer.byteLength(stem + char + ext) > MAX_NAME_BYTES) break
    stem += char
  }
  return stem.trimEnd() + ext
}

/**
 * Takes in a body, into a temporary file of the app's own that has no name any more, so that nothing is left of it
 * whatever happens. The caller closes it. Null when it is too big.
 */
export async function receive(body: AsyncIterable<Buffer>, limit: number): Promise<number | null> {
  const fd = openTemp()
  try {
    let size = 0
    for await (const chunk of body) {
      size += chunk.length
      if (size > limit) {
        fs.closeSync(fd)
        return null
      }
      fs.writeSync(fd, chunk)
    }
    return fd
  } catch (e) {
    fs.closeSync(fd)
    throw e
  }
}

function openTemp(): number {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'nisso-upload-'))
  try {
    return fs.openSync(join(dir, 'body'), O_RDWR | O_CREAT | O_EXCL, 0o600)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Copies what was received into the folder's `feltoltes`, under a name of its own. Gives that name from the folder, or
 * null when the folder is not there. A copy, as a file can only be moved by its path, which may be a link by then.
 */
export function saveUpload(folder: string, from: number, name: string): string | null {
  let saved: { fd: number; name: string; dir: string }
  try {
    fs.closeSync(openNoLinks(folder, O_RDONLY | O_DIRECTORY))
    saved = createNew(join(folder, UPLOAD_FOLDER), cleanName(name))
  } catch (e) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(codeOf(e) ?? '')) return null
    throw e
  }
  try {
    copy(from, saved.fd)
  } catch (e) {
    remove(saved)
    throw e
  } finally {
    fs.closeSync(saved.fd)
  }
  return `${UPLOAD_FOLDER}/${saved.name}`
}

/** Marks what `saveUpload` gave as come from elsewhere. By its number, as its path may lead elsewhere by now. */
export async function markUpload(folder: string, name: string): Promise<void> {
  const file = openFile(folder, name)
  if (!file) return
  const { dev, ino } = fs.fstatSync(file.fd, { bigint: true })
  fs.closeSync(file.fd)
  await quarantine(`/.vol/${dev}/${ino}`)
}

/** Removes what was just made, and nothing else: by now its path may lead elsewhere. */
function remove(made: { fd: number; name: string; dir: string }): void {
  try {
    fs.ftruncateSync(made.fd, 0)
    const { dev, ino } = fs.fstatSync(made.fd, { bigint: true })
    const path = `${made.dir}/${made.name}`
    const found = fs.lstatSync(path, { bigint: true })
    if (found.dev === dev && found.ino === ino) fs.unlinkSync(path)
  } catch {
    // an empty file is left
  }
}

/** A directory whatever its path leads to later: macOS finds one by its number, with no link on the way. */
function dirByNumber(path: string): string {
  const fd = openNoLinks(path, O_RDONLY | O_DIRECTORY)
  try {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true })
    return `/.vol/${dev}/${ino}`
  } finally {
    fs.closeSync(fd)
  }
}

/** A new file, beside those of the same name. */
function createNew(path: string, name: string): { fd: number; name: string; dir: string } {
  try {
    fs.mkdirSync(path)
  } catch (e) {
    if (codeOf(e) !== 'EEXIST') throw e
  }
  const dir = dirByNumber(path)
  const ext = extname(name)
  const stem = basename(name, ext)
  for (let n = 1; n <= MAX_SAME_NAME; n++) {
    const free = n === 1 ? name : `${stem} (${n})${ext}`
    try {
      return { fd: openNoLinks(join(path, free), O_WRONLY | O_CREAT | O_EXCL), name: free, dir }
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e
    }
  }
  throw new Error('Too many files of that name')
}

function copy(from: number, to: number): void {
  const chunk = Buffer.allocUnsafe(COPY_BYTES)
  let at = 0
  for (;;) {
    const n = fs.readSync(from, chunk, 0, chunk.length, at)
    if (n === 0) return
    for (let written = 0; written < n; ) written += fs.writeSync(to, chunk, written, n - written)
    at += n
  }
}
