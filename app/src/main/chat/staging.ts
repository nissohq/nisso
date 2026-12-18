import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { chmod, lstat, mkdir, readdir, rm, rmdir, stat, statfs, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { APP_NAMES } from '../../shared/coexist'
import { MAX_ATTACHED_BYTES } from '../../shared/chat'
import { MAX_STAGED, MAX_STAGED_DEVICE, MAX_UPLOAD, MIN_FREE, MIN_FREE_SMALL } from '../../shared/mobile'

/**
 * Picked chat files are kept on this machine until the message goes out; `file.attach` then hands the
 * gateway the path (or, if it cannot see it, the bytes as a data URL). The dashboard's
 * /api/chat/file-upload only exists on the browser webapp surface, so it is not used.
 *
 * In the folder itself: what came as bytes (`stageFile`). In HERE: what was copied on this machine. In a folder of each
 * device: what came in pieces (uploads.ts), under its id and `.part` until it is complete.
 */
export const STAGING_DIR = join(tmpdir(), APP_NAMES.uploadsDir)
/** On a server: /tmp is memory on some of them, and the bots' folder, where the engine uses a file without copying it, may be the home. */
export const SERVER_STAGING_DIR = join('/var/tmp', APP_NAMES.uploadsDir)
const HOUR = 3600_000
const KEEP_MS = 24 * HOUR
/** When there is no room, a finished file goes that nobody touched for so long: one of whoever asks, and one of others. */
const OWN_IDLE_MS = HOUR
const OTHERS_IDLE_MS = 6 * HOUR
const HERE = 'here'
const FOLDER = /^(here|d-[0-9a-f]{16})$/
/** A complete file's name; the random part keeps two of one name apart. */
const STAGED = /^[0-9a-f]{12}-/
/** An unfinished one; a finished one may be called `film.part` by its owner. */
const PART = /^[0-9a-f]{32}\.part$/
const NAME_BYTES = 200
const GB = 1024 ** 3

let current = STAGING_DIR
export const stagingDir = (): string => current
export function setStagingDir(dir: string): void {
  current = dir
}

export function safeName(name: string): string {
  const base = basename(String(name || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f/:]/g, '-').trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  const ext = /[^.](\.[^.]{1,10})$/.exec(base)?.[1] ?? ''
  const stem = [...base.slice(0, base.length - ext.length)].slice(0, 120)
  // A folder takes 255 bytes for a name, the prefix included.
  while (Buffer.byteLength(stem.join('') + ext) > NAME_BYTES) stem.pop()
  return stem.join('') + ext
}

/** `id`: that of an upload, whose file can be found by it again. */
export const stagedName = (name: string, id = randomBytes(6).toString('hex')): string => `${id.slice(0, 12)}-${safeName(name)}`
export const partName = (id: string): string => `${id}.part`
export const isPart = (path: string): boolean => PART.test(basename(path))

/** A folder that only we can look into. It may lie where everybody can make folders, so one of somebody else is refused. */
export async function ownDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const s = await lstat(dir)
  if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) throw new Error('The folder for attached files belongs to somebody else')
  if (s.mode & 0o077) await chmod(dir, 0o700)
  return dir
}

export async function freeBytesAt(dir: string): Promise<number> {
  const s = await statfs(dir)
  return s.bavail * s.bsize
}

type Free = { freeBytes?: () => number | Promise<number> }

export async function stageFile(bytes: Uint8Array, name: string, dir = current, o: Free = {}): Promise<{ path: string; size: number }> {
  if (bytes.byteLength === 0) throw new LocalizedError('common.emptyFile')
  if (bytes.byteLength > MAX_ATTACHED_BYTES) throw new LocalizedError('chat.tooLargeFile', { mb: MAX_ATTACHED_BYTES / 1024 / 1024 })
  return take(dir, null, name, bytes.byteLength, o, (to) => writeFile(to, bytes, { mode: 0o600 }))
}

/** What the system says has the path in it. Our own sentences, and a disk that is full, pass. */
function unreadable(e: unknown): unknown {
  const code = (e as NodeJS.ErrnoException | null)?.code
  if (!code || isFull(e)) return e
  if (code === 'ENOENT') return new LocalizedError('chat.fileGone')
  return new LocalizedError(code === 'EACCES' || code === 'EPERM' ? 'chat.fileNoAccess' : 'chat.fileUnreadable')
}

/** A file of this machine, for its own window: copied by the system, where it can without taking any room. */
export async function stageFromPath(path: string, o: Free = {}): Promise<{ path: string; size: number }> {
  const look = () =>
    stat(path).catch((e: NodeJS.ErrnoException) => {
      throw unreadable(e)
    })
  const before = await look()
  if (!before.isFile()) throw new LocalizedError('chat.notPlainFile')
  const { size } = before
  if (size === 0) throw new LocalizedError('common.emptyFile')
  if (size > MAX_UPLOAD) throw new LocalizedError('chat.fileOver', { gb: MAX_UPLOAD / GB })
  return take(current, HERE, path, size, o, async (to) => {
    await fs.promises.copyFile(path, to, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL)
    // The copy has the rights of its source, and a clone its age too.
    await chmod(to, 0o600)
    await utimes(to, new Date(), new Date())
    const after = await look()
    if (after.size !== size || after.mtimeMs !== before.mtimeMs || (await stat(to)).size !== size) throw new LocalizedError('chat.fileChanged')
  }).catch((e) => {
    throw unreadable(e)
  })
}

/** Makes room for a file and has it written there. Until that is done it counts, for the others that ask, with its full size. */
async function take(dir: string, folder: string | null, name: string, size: number, o: Free, write: (to: string) => Promise<void>): Promise<{ path: string; size: number }> {
  const { copies } = deskOf(dir)
  const file = await inLine(dir, async () => {
    await ownDir(dir)
    await sweepOld(dir)
    await makeRoom(dir, { folder, size, freeBytes: o.freeBytes ?? (() => freeBytesAt(dir)), now: Date.now() })
    const path = join(folder ? await ownDir(join(dir, folder)) : dir, stagedName(name))
    copies.set(path, { path, folder, size })
    return path
  })
  try {
    await write(file)
    return { path: file, size }
  } catch (e) {
    await rm(file, { force: true }).catch(() => undefined)
    throw isFull(e) ? noRoom(size) : e
  } finally {
    copies.delete(file)
  }
}

export const isFull = (e: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes(String((e as NodeJS.ErrnoException | null)?.code))
const reserveFor = (size: number): number => (size > MAX_ATTACHED_BYTES ? MIN_FREE : MIN_FREE_SMALL)
export const noRoom = (size: number): LocalizedError =>
  size > MAX_ATTACHED_BYTES ? new LocalizedError('chat.noRoomFile', { gb: MIN_FREE / GB }) : new LocalizedError('chat.noRoomSmallFile', { mb: MIN_FREE_SMALL / 1024 ** 2 })

export interface StagedFile {
  path: string
  /** The folder it is in; null: none. */
  folder: string | null
  size: number
  mtimeMs: number
  /** It went out with a message (`markSent`). */
  isSent: boolean
}

/** What is staged, unfinished pieces included. */
export async function stagedFiles(dir: string): Promise<StagedFile[]> {
  const out: StagedFile[] = []
  const walk = async (folder: string | null): Promise<void> => {
    const at = folder ? join(dir, folder) : dir
    for (const f of await readdir(at).catch(() => [])) {
      const path = join(at, f)
      const s = await lstat(path).catch(() => null)
      if (s?.isDirectory() && !folder && FOLDER.test(f)) await walk(f)
      else if (s && !s.isDirectory()) out.push({ path, folder, size: s.size, mtimeMs: s.mtimeMs, isSent: isMarked(s) })
    }
  }
  await walk(null)
  return out
}

/** Forget staged files older than a day (sent or abandoned). */
export async function sweepOld(dir: string, now = Date.now()): Promise<void> {
  for (const f of await stagedFiles(dir)) if (now - f.mtimeMs > KEEP_MS && !isHeld(f.path) && !deskOf(dir).copies.has(f.path)) await removeStaged(f.path)
}

/** An upload that may have been left behind; `end` leaves one alone that goes on after all. */
export interface SilentUpload {
  path: string
  end(): Promise<void>
}

/** A file that is still growing. It counts with all that it will have. */
export interface Growing {
  path: string
  folder: string | null
  size: number
}

interface Desk {
  line: Promise<unknown>
  copies: Map<string, Growing>
  uploads: () => Growing[]
}
const desks = new Map<string, Desk>()
function deskOf(dir: string): Desk {
  let d = desks.get(dir)
  if (!d) desks.set(dir, (d = { line: Promise.resolve(), copies: new Map(), uploads: () => [] }))
  return d
}

/** Whoever asks for room in this folder, one after the other: each counts those before it. */
export function inLine<T>(dir: string, job: () => Promise<T>): Promise<T> {
  const d = deskOf(dir)
  const run = d.line.then(job)
  d.line = run.catch(() => undefined)
  return run
}

/** `uploads`: those that are under way to this folder. */
export function countUploads(dir: string, uploads: () => Growing[]): void {
  deskOf(dir).uploads = uploads
}

/**
 * Lets in `size` more bytes, or throws. What counts is what is on the disk and what is still to come of the files that
 * grow. When that is too much, others go first: what is left of an upload that was given up, then the finished files that
 * were not touched for a while, the oldest first and those in `folder` before any other. But none goes in vain, and never
 * one that a message is being sent with. A big one that gives the disk nothing back, as a clone, is the last to go for it.
 * The last to go are the `silent` uploads of whoever asks, in their order. Only `inLine`.
 */
export async function makeRoom(dir: string, o: { folder: string | null; size: number; freeBytes: () => number | Promise<number>; now: number; /** Not this one: it is to go on. */ keep?: string; /** All of the file, when `size` is only what is to come. */ whole?: number; silent?: SilentUpload[] }): Promise<void> {
  const whole = o.whole ?? o.size
  const desk = deskOf(dir)
  const isDevice = !!o.folder && o.folder !== HERE
  const tried = new Set<string>()
  let isVain = false
  for (;;) {
    const free = await o.freeBytes()
    const files = await stagedFiles(dir)
    const growing = new Map([...desk.copies.values(), ...desk.uploads()].map((g) => [g.path, g]))
    const lying = files.filter((f) => !growing.has(f.path))
    const sum = (list: Iterable<{ folder: string | null; size: number }>, all: boolean): number => [...list].reduce((n, f) => n + (all || f.folder === o.folder ? f.size : 0), 0)
    const there = files.reduce((n, f) => n + (growing.has(f.path) ? f.size : 0), 0)
    /** By how much it is too much: for the device, for the machine, for the disk. */
    let mine = isDevice ? sum(lying.filter((f) => !f.isSent), false) + sum(growing.values(), false) + o.size - MAX_STAGED_DEVICE : 0
    let all = sum(lying, true) + sum(growing.values(), true) + o.size - MAX_STAGED
    let disk = reserveFor(whole) - (free - (sum(growing.values(), true) - there) - o.size)
    if (mine <= 0 && all <= 0 && disk <= 0) return
    if (isVain && disk > 0) throw noRoom(whole)

    const refusal = mine > 0 || all > 0 ? new LocalizedError('chat.tooMuchWaiting') : noRoom(whole)
    const may = (f: StagedFile): number | null => {
      if (f.path === o.keep || tried.has(f.path) || isHeld(f.path)) return null
      if (f.folder && isPart(f.path)) return 0
      const own = f.folder !== null && f.folder === o.folder
      return o.now - f.mtimeMs > (own ? OWN_IDLE_MS : OTHERS_IDLE_MS) ? (own ? 1 : 2) : null
    }
    const go: StagedFile[] = []
    const isForDisk = disk > 0
    for (const rank of [0, 1, 2]) {
      for (const f of lying.filter((x) => may(x) === rank).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
        const own = f.folder === o.folder && !f.isSent
        if (!(all > 0 || disk > 0 || (own && mine > 0))) continue
        go.push(f)
        all -= f.size
        disk -= f.size
        if (own) mine -= f.size
      }
    }
    const end: SilentUpload[] = []
    for (const u of o.silent ?? []) {
      const { size } = growing.get(u.path) ?? { size: 0 }
      if (!size || tried.has(u.path) || (mine <= 0 && all <= 0 && disk <= 0)) continue
      end.push(u)
      mine -= size
      all -= size
      disk -= size
    }
    if (mine > 0 || all > 0 || disk > 0) throw refusal
    for (const u of end) {
      tried.add(u.path)
      await u.end()
    }
    let before = free
    for (const { path, size } of go) {
      tried.add(path)
      if (isHeld(path)) continue
      await removeStaged(path)
      if (!isForDisk) continue
      const after = await o.freeBytes()
      // Not by a small one: what others write meanwhile is more than that.
      isVain = size > 1024 ** 2 && after <= before
      if (isVain) break
      before = after
    }
    // And look again: something may have been needed meanwhile, or took no room of its own.
  }
}

/** The folder of what a device sends in pieces; also after a restart it tells whose a file is. */
export const deviceFolder = (device: string): string => `d-${createHash('sha256').update(device).digest('hex').slice(0, 16)}`

/** Where a complete staged file is: its folder, or null. Undefined for any other path, however it is written. */
function placeOf(path: string): string | null | undefined {
  if (!path.startsWith(current + sep)) return undefined
  const parts = path.slice(current.length + 1).split(sep)
  const name = parts.pop()!
  if (!STAGED.test(name) || parts.length > 1 || (parts.length === 1 && !FOLDER.test(parts[0]))) return undefined
  return parts[0] ?? null
}

/** Whether a message of this device may take this file along: its own upload, or one that came as bytes. */
export function isFrom(path: string, device: string): boolean {
  const folder = placeOf(path)
  return folder === null || folder === deviceFolder(device)
}

/** The files that messages are being sent with; `drop`: to be deleted after that. */
const held = new Map<string, { by: number; drop: boolean }>()
export const isHeld = (path: string): boolean => held.has(path)

/** Nothing deletes these until the function is called that comes back; it resolves once those are gone that had to go meanwhile. */
export function holdStaged(paths: readonly string[]): () => Promise<void> {
  const mine = [...new Set(paths)].filter((p) => placeOf(p) !== undefined)
  for (const p of mine) {
    const h = held.get(p)
    if (h) h.by++
    else held.set(p, { by: 1, drop: false })
    try {
      fs.utimesSync(p, new Date(), new Date())
    } catch {
      /* gone: whoever sends it says so */
    }
  }
  return async () => {
    for (const p of mine.splice(0)) {
      const h = held.get(p)!
      if (--h.by) continue
      held.delete(p)
      if (h.drop) await removeStaged(p)
    }
  }
}

/** Deletes one of the files here, as soon as no message is being sent with it. */
export async function removeStaged(path: string): Promise<void> {
  const h = held.get(path)
  if (h) h.drop = true
  else await rm(path, { force: true }).catch(() => undefined)
}

/** In the rights of the file, where it outlives a restart; they mean nothing in a folder that is ours alone. */
const SENT = 0o001
const isMarked = (s: { mode: number }): boolean => !!(s.mode & SENT)
/** These go out with a message now. Whatever comes back, a bot may be using them: only the usual cleanup takes them from here on.
 * The result takes it back, for an answer that says for certain that they did not go; not for those that were marked before. */
export function markSent(paths: readonly string[]): () => void {
  const now = paths.filter((p) => placeOf(p) !== undefined && !isSent(p))
  setRights(now, 0o600 | SENT)
  return () => setRights(now, 0o600)
}
function setRights(paths: readonly string[], mode: number): void {
  for (const p of paths) {
    try {
      fs.chmodSync(p, mode)
    } catch {
      /* gone */
    }
  }
}
export function isSent(path: string): boolean {
  try {
    return isMarked(fs.lstatSync(path))
  } catch {
    return false
  }
}

/** Deletes a staged file that somebody took off the message. One that went out, or that goes out now, stays. */
export async function forgetStaged(path: string): Promise<void> {
  if (!isHeld(path) && !isSent(path)) await dropStaged(path)
}

/** Deletes a staged file; any other path is left alone. */
export async function dropStaged(path: string): Promise<void> {
  if (placeOf(path) !== undefined) await removeStaged(path)
}

export async function dropFolder(dir: string, folder: string): Promise<void> {
  for (const f of await stagedFiles(dir)) if (f.folder === folder) await removeStaged(f.path)
  await rmdir(join(dir, folder)).catch(() => undefined)
}

/** The folders that devices have here. */
export const deviceFolders = async (dir: string): Promise<string[]> => (await readdir(dir).catch(() => [])).filter((f) => f !== HERE && FOLDER.test(f))

/** Those of a message's files that were staged here and are no more: too old, or they had to make room for newer ones. */
export async function goneFrom(paths: readonly string[]): Promise<string[]> {
  const isThere = await Promise.all(paths.map((p) => placeOf(p) === undefined || lstat(p).then((s) => s.isFile(), () => false)))
  return paths.filter((_, i) => !isThere[i])
}

/** `file`: what they are called here, by which the composer finds them; no name has a slash in it. */
export const goneError = (paths: readonly string[]): LocalizedError =>
  new LocalizedError('chat.attachedGone', { name: paths.map(originalName).join(', '), file: paths.map((p) => basename(p)).join('/') })

/** The staged file's original name (without the random prefix). */
export const originalName = (path: string): string => basename(path).replace(STAGED, '')

const MIME: Record<string, string> = {
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', html: 'text/html'
}
export function dataUrl(bytes: Uint8Array, name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return `data:${MIME[ext] ?? 'application/octet-stream'};base64,${Buffer.from(bytes).toString('base64')}`
}
