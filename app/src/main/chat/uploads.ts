// A device's big files, in pieces straight to disk. Nothing is in memory but the chunk that is being written.
import { randomBytes } from 'node:crypto'
import { open, readdir, rename, stat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { LocalizedError, type ErrorParams } from '../../shared/i18n/errors'
import { MAX_OPEN_UPLOADS, MAX_UPLOAD, UPLOAD_PIECE } from '../../shared/mobile'
import { countUploads, deviceFolder, deviceFolders, dropFolder, freeBytesAt, inLine, isFull, isHeld, isPart, isSent, makeRoom, noRoom, ownDir, partName, removeStaged, stagedFiles, stagedName, stagingDir, sweepOld, type SilentUpload } from './staging'

/** No byte of a piece for this long: the connection is gone, though nobody said so, and the file is free for the next. */
const STALL_MS = 20_000
/** A phone goes on trying for 30 minutes. After this long without a piece, what is still to come of a file does not count any more, and it makes room for others. */
const IDLE_MS = 40 * 60_000
/** So long without a piece, its phone may have ended the page without a word: it goes when the same phone needs the place. */
const SILENT_MS = 60_000
const SWEEP_MS = 3600_000

/** Why nothing (more) is taken. `status`: what the bridge answers with. */
export class UploadRefused extends LocalizedError {
  constructor(readonly status: number, code: string, params?: ErrorParams) {
    super(code, params)
  }
}

function full(size: number): UploadRefused {
  const { errorCode, params } = noRoom(size)
  return new UploadRefused(507, errorCode, params)
}

/** How far a file is; `path` once it is complete. */
export interface UploadAt {
  at: number
  path?: string
}

export interface Uploads {
  /** Throws UploadRefused. */
  begin(device: string, file: { name: unknown; size: unknown }): Promise<{ id: string; at: 0 }>
  /**
   * The piece from `at` on. `ok: false`: the file is elsewhere by now, or another piece is being written; nothing was taken.
   * null: there is no such upload of this device, as after a restart. Rejects when the piece breaks off (what came of it
   * is kept, `at` tells how much), and with UploadRefused when it is too much or the disk is full.
   */
  append(device: string, id: string, at: number, body: Readable): Promise<({ ok: boolean } & UploadAt) | null>
  at(device: string, id: string): UploadAt | null
  /** Also in the middle of a piece, and when it is complete, be it since before a restart. False: there is none. One that went out with a message stays where it is. Throws UploadRefused while a message is being sent with it. */
  drop(device: string, id: string): Promise<boolean>
  /** All of a device that is no more, what waits to be sent included. */
  dropDevice(device: string): Promise<void>
  /** Deletes what is older than a day. */
  sweep(): Promise<void>
}

interface Upload {
  id: string
  device: string
  name: string
  size: number
  folder: string
  part: string
  at: number
  path?: string
  /** It was let in. */
  begun: boolean
  busy: boolean
  /** Dropped; whoever is at work on it cleans up behind himself. */
  gone: boolean
  /** Ends the piece that is being written. */
  stop?: () => void
  /** The last piece. */
  seen: number
}

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false)
const codeOf = (e: unknown): string => String((e as NodeJS.ErrnoException | null)?.code ?? 'failed')

async function writeAll(file: FileHandle, data: Buffer, at: number): Promise<void> {
  for (let n = 0; n < data.length; ) n += (await file.write(data, n, data.length - n, at + n)).bytesWritten
}

export function createUploads(o: {
  dir: string
  freeBytes: () => number | Promise<number>
  now: () => number
  /** The devices that there are; what is here of others goes at the start. */
  known?: () => string[]
  /** For tests. */
  piece?: number
  stallMs?: number
}): Uploads {
  const piece = o.piece ?? UPLOAD_PIECE
  const all = new Map<string, Upload>()
  const place = (u: Upload): UploadAt => ({ at: u.at, ...(u.path ? { path: u.path } : {}) })
  const find = (device: string, id: string): Upload | null => {
    const u = all.get(id)
    return u?.begun && u.device === device ? u : null
  }

  async function end(u: Upload): Promise<void> {
    u.gone = true
    all.delete(u.id)
    u.stop?.()
    await removeStaged(u.path ?? u.part)
  }

  const isMoving = (u: Upload): boolean => o.now() - u.seen <= IDLE_MS
  countUploads(o.dir, () => [...all.values()].filter((u) => u.begun && !u.path && isMoving(u)).map((u) => ({ path: u.part, folder: deviceFolder(u.device), size: u.size })))

  void inLine(o.dir, async () => {
    // What an earlier run left unfinished: nobody knows how far it got.
    for (const f of await stagedFiles(o.dir)) if (f.folder && isPart(f.path)) await removeStaged(f.path)
    const folders = await deviceFolders(o.dir)
    const known = o.known && new Set(o.known().map(deviceFolder))
    for (const f of folders) if (known && !known.has(f)) await dropFolder(o.dir, f)
  }).catch(() => undefined)

  async function sweep(): Promise<void> {
    await sweepOld(o.dir, o.now())
    for (const u of [...all.values()]) {
      if (!u.begun || u.busy) continue
      const { at, path } = u
      // Sent and deleted, or too old. Not if a piece came meanwhile: it may have got its name just now.
      if (!(await isFile(path ?? u.part)) && !u.busy && u.at === at && u.path === path) all.delete(u.id)
    }
  }

  async function room(u: Upload, size: number, silent?: SilentUpload[]): Promise<void> {
    try {
      await makeRoom(o.dir, { folder: deviceFolder(u.device), size, whole: u.size, freeBytes: o.freeBytes, now: o.now(), keep: u.part, silent })
    } catch (e) {
      if (e instanceof LocalizedError) throw new UploadRefused(e.errorCode === 'chat.tooMuchWaiting' ? 429 : 507, e.errorCode, e.params)
      throw e
    }
  }

  async function letIn(u: Upload): Promise<void> {
    await ownDir(o.dir)
    await sweep()
    const mine = (): Upload[] => [...all.values()].filter((x) => x.device === u.device && x.begun && !x.path)
    for (const x of mine()) if (!x.busy && !isMoving(x)) await end(x)
    const isSilent = (x: Upload): boolean => !x.busy && !x.gone && !x.path && o.now() - x.seen > SILENT_MS
    const silent = (): Upload[] => mine().filter(isSilent).sort((a, b) => a.seen - b.seen)
    const isCrowded = (): boolean => mine().length >= MAX_OPEN_UPLOADS
    const tooMany = (): UploadRefused => new UploadRefused(429, 'chat.tooManyFiles')
    if (isCrowded() && !silent().length) throw tooMany()
    await room(u, u.size, silent().map((x) => ({ path: x.part, end: async () => void (isSilent(x) && (await end(x))) })))
    // Only now: without room for the new one it would have ended in vain.
    while (isCrowded()) {
      const [x] = silent()
      if (!x) throw tooMany()
      await end(x)
    }
    await ownDir(u.folder)
    await (await open(u.part, 'wx', 0o600)).close()
  }

  async function complete(u: Upload): Promise<void> {
    const path = join(u.folder, stagedName(u.name, u.id))
    await rename(u.part, path)
    if (u.gone) return removeStaged(path)
    u.path = path
  }

  return {
    async begin(device, { name, size }) {
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new UploadRefused(400, 'mobile.badRequest')
      if (size === 0) throw new UploadRefused(400, 'common.emptyFile')
      if (size > MAX_UPLOAD) throw new UploadRefused(413, 'chat.fileOver', { gb: MAX_UPLOAD / 1024 ** 3 })
      const id = randomBytes(16).toString('hex')
      const folder = join(o.dir, deviceFolder(device))
      const u: Upload = { id, device, name: typeof name === 'string' ? name : '', size, folder, part: join(folder, partName(id)), at: 0, begun: false, busy: false, gone: false, seen: o.now() }
      // Already now, so that it goes with its device.
      all.set(id, u)
      try {
        await inLine(o.dir, async () => {
          if (u.gone) return
          await letIn(u)
          u.seen = o.now()
          u.begun = !u.gone
        })
        if (u.gone) throw new UploadRefused(401, 'common.noPermission')
        return { id, at: 0 }
      } catch (e) {
        await end(u)
        if (e instanceof UploadRefused) throw e
        throw isFull(e) ? full(size) : new Error(`upload ${id}: ${codeOf(e)}`)
      }
    },

    async append(device, id, at, body) {
      const u = find(device, id)
      if (!u) return null
      if (u.busy || u.path || at !== u.at) return { ok: false, ...place(u) }
      u.busy = true
      const hasPlace = isMoving(u)
      // From now on, not from its end: others may ask for room while it is written.
      if (hasPlace) u.seen = o.now()
      // Between the opening of the file and the first chunk nobody else listens; an error there would end the app.
      body.on('error', () => undefined)
      u.stop = () => body.destroy(new Error('The upload was dropped'))
      let quiet: NodeJS.Timeout | undefined
      const listen = (): void => {
        clearTimeout(quiet)
        quiet = setTimeout(() => body.destroy(new Error('No more came of the piece')), o.stallMs ?? STALL_MS)
      }
      let failed: { e: unknown } | null = null
      try {
        const file = await open(u.part, 'r+')
        try {
          // Its place may have gone to others since its last piece.
          if (!hasPlace) {
            await inLine(o.dir, async () => {
              await room(u, u.size - u.at)
              u.seen = o.now()
            })
          }
          listen()
          // Left early it stays open: whoever sent too much still gets an answer.
          for await (const chunk of body.iterator({ destroyOnReturn: false })) {
            const data = chunk as Buffer
            listen()
            if (u.gone) break
            if (u.at + data.length > Math.min(at + piece, u.size)) {
              u.at = at
              throw new UploadRefused(413, 'mobile.tooLarge')
            }
            await writeAll(file, data, u.at)
            u.at += data.length
          }
        } finally {
          clearTimeout(quiet)
          if (isMoving(u)) u.seen = o.now()
          await file.close()
        }
      } catch (e) {
        failed = { e }
      }
      try {
        // Also when the connection broke behind the last byte.
        if (u.at === u.size && !u.gone) await complete(u)
      } catch (e) {
        failed ??= { e }
      } finally {
        u.busy = false
        u.stop = undefined
      }
      if (u.gone) return null
      if (!failed) return { ok: true, ...place(u) }
      const { e } = failed
      if (e instanceof UploadRefused) throw e
      if (isFull(e)) throw full(u.size)
      // Somebody cleaned up: the device has to begin again.
      if (codeOf(e) === 'ENOENT') {
        await end(u)
        return null
      }
      // Never the error itself: it has the file's name in it.
      throw new Error(`upload ${id}: ${codeOf(e)}`)
    },

    at(device, id) {
      const u = find(device, id)
      return u && place(u)
    },

    async drop(device, id) {
      const u = find(device, id)
      const folder = join(o.dir, deviceFolder(device))
      const name = u ? null : (await readdir(folder).catch(() => [])).find((f) => !isPart(f) && f.startsWith(`${id.slice(0, 12)}-`))
      const path = u?.path ?? (name && join(folder, name))
      if (path && isHeld(path)) throw new UploadRefused(409, 'chat.fileSending')
      if (path && isSent(path)) return true
      if (u) await end(u)
      else if (path) await removeStaged(path)
      return !!(u || path)
    },

    async dropDevice(device) {
      await Promise.all([...all.values()].filter((u) => u.device === device).map(end))
      await dropFolder(o.dir, deviceFolder(device))
    },

    sweep
  }
}

/** What DeviceStore tells. */
interface Devices {
  list(): { id: string }[]
  on(event: 'revoked', f: (id: string) => void): unknown
  off(event: 'revoked', f: (id: string) => void): unknown
}

export type KeptUploads = Uploads & { stop(): void }

/** The uploads to this machine: they end with their device, and what was abandoned goes after a day. */
export function keepUploads(devices: Devices, o: { freeBytes?: () => number | Promise<number> } = {}): KeptUploads {
  const dir = stagingDir()
  const uploads = createUploads({ dir, freeBytes: o.freeBytes ?? (() => freeBytesAt(dir)), now: Date.now, known: () => devices.list().map((d) => d.id) })
  const onRevoked = (id: string): void => void uploads.dropDevice(id)
  devices.on('revoked', onRevoked)
  const timer = setInterval(() => void uploads.sweep().catch(() => undefined), SWEEP_MS)
  timer.unref()
  return {
    ...uploads,
    stop: () => {
      clearInterval(timer)
      devices.off('revoked', onRevoked)
    }
  }
}
