import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'

/**
 * One machine's side of a folder that both machines have (spec 2026-12-23 §5). A path is relative, with `/`, in NFC (a
 * Mac may keep a name in NFD). A write and a trash name what they expect to find, so nothing newer is ever replaced.
 */
export interface TreeFile {
  path: string
  sha: string
  /** Last change, ms, this machine's clock. */
  at: number
}

export interface TreeList {
  /** Which folder of which machine this is: with another one, nothing agreed on before counts. */
  id: string
  files: TreeFile[]
  /** Changed a moment ago: left alone in this pass. */
  busy: string[]
  /** Over MAX_FILE: they stay where they are. */
  tooBig: string[]
}

/** `missing`: no such folder, or it cannot be read. `over`: too much to keep on two machines. */
export type TreeAnswer = TreeList | 'missing' | 'over'
/** `changed`: something else is there than expected. `full`: the disk has no room for it. */
export type WriteAnswer = 'ok' | 'changed' | 'full'

export interface Tree {
  list(): Promise<TreeAnswer>
  /** Null: it is not there any more as `sha`. */
  read(path: string, sha: string): Promise<Buffer | null>
  /** `expect` null: nothing is there yet. */
  write(path: string, data: Buffer, sha: string, expect: string | null, at: number): Promise<WriteAnswer>
  trash(path: string, expect: string): Promise<boolean>
}

export const MAX_FILE = 100 * 1024 * 1024
export const MAX_TOTAL = 5 * 1024 * 1024 * 1024
export const MAX_FILES = 20_000
/** A file saved less than this ago may still be written. */
export const SETTLE_MS = 3_000
/** So much stays free on the disk. */
const KEEP_FREE = 2 * 1024 * 1024 * 1024
const SKIP = new Set(['node_modules'])

const okName = (n: string): boolean =>
  // eslint-disable-next-line no-control-regex
  n !== '' && !n.startsWith('.') && !/[\\\u0000-\u001f\u007f]/.test(n) && Buffer.byteLength(n) <= 255

export const isTreePath = (p: unknown): p is string => typeof p === 'string' && p.length <= 4096 && p === p.normalize('NFC') && p.split('/').every(okName)

export const shaOf = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')))
  })
}

const isCode = (e: unknown, ...codes: string[]): boolean => codes.includes((e as NodeJS.ErrnoException)?.code ?? '')

type Remembered = [size: number, mtime: number, ctime: number, sha: string]

export function localTree(o: {
  machine: string
  /** The folder; null: there is none now. */
  root(): string | null
  /** Where the hashes are remembered. */
  cacheFile: string
  trash(path: string): Promise<void>
  /** Also what a documents folder leaves out (SKIP). */
  all?: boolean
  now?: () => number
  limits?: { file?: number; total?: number; files?: number; keepFree?: number }
}): Tree {
  const now = o.now ?? Date.now
  const maxFile = o.limits?.file ?? MAX_FILE
  let cache: Map<string, Remembered> | null = null
  /** The names as they are on the disk, of the last listing. */
  let onDisk = new Map<string, string>()

  async function remembered(): Promise<Map<string, Remembered>> {
    if (!cache) {
      try {
        cache = new Map(Object.entries(JSON.parse(await fs.readFile(o.cacheFile, 'utf8')) as Record<string, Remembered>))
      } catch {
        cache = new Map()
      }
    }
    return cache
  }

  async function realRoot(): Promise<string | null> {
    const r = o.root()
    if (!r) return null
    try {
      const real = await fs.realpath(r)
      return (await fs.stat(real)).isDirectory() ? real : null
    } catch {
      return null
    }
  }

  /** The file's place on the disk; null: outside the folder, or through a link. */
  async function placeOf(root: string, path: string): Promise<string | null> {
    if (!isTreePath(path)) return null
    const file = join(root, ...(onDisk.get(path) ?? path).split('/'))
    for (let at = file; at !== root; at = dirname(at)) {
      if (!at.startsWith(root + sep)) return null
      try {
        const st = await fs.lstat(at)
        if (at !== file && !st.isDirectory()) return null
        // A Mac's disk finds `Plan.md` under `plan.md` too: that is another file, not this one.
        const name = basename(at).normalize('NFC')
        if (!(await fs.readdir(dirname(at))).some((n) => n.normalize('NFC') === name)) return null
      } catch (e) {
        if (!isCode(e, 'ENOENT', 'ENOTDIR')) throw e
      }
    }
    return file
  }

  /** The hash of what is there; null: nothing. A link or a folder is something else than any file. */
  async function hashAt(file: string): Promise<string | null> {
    try {
      if (!(await fs.lstat(file)).isFile()) return 'other'
      return await hashFile(file)
    } catch (e) {
      if (isCode(e, 'ENOENT', 'ENOTDIR')) return null
      throw e
    }
  }

  return {
    async list() {
      const root = await realRoot()
      if (!root) return 'missing'
      const known = await remembered()
      const next = new Map<string, Remembered>()
      const names = new Map<string, string>()
      const files: TreeFile[] = []
      const busy: string[] = []
      const tooBig: string[] = []
      let total = 0
      const todo = ['']
      while (todo.length) {
        const rel = todo.pop() as string
        let entries
        try {
          entries = await fs.readdir(join(root, rel), { withFileTypes: true })
        } catch (e) {
          // A folder that went away meanwhile is one thing; one that cannot be read must not look empty.
          if (rel && isCode(e, 'ENOENT')) continue
          return 'missing'
        }
        for (const e of entries) {
          const disk = rel ? `${rel}/${e.name}` : e.name
          const path = disk.normalize('NFC')
          if (!okName(e.name) || (!o.all && SKIP.has(e.name))) continue
          if (e.isDirectory()) {
            todo.push(disk)
            continue
          }
          if (!e.isFile() || names.has(path)) continue
          let st
          try {
            st = await fs.stat(join(root, disk))
          } catch (err) {
            if (isCode(err, 'ENOENT')) continue
            return 'missing'
          }
          names.set(path, disk)
          if (st.size > maxFile) {
            tooBig.push(path)
            continue
          }
          total += st.size
          if (total > (o.limits?.total ?? MAX_TOTAL) || names.size > (o.limits?.files ?? MAX_FILES)) return 'over'
          if (Math.abs(now() - st.ctimeMs) < SETTLE_MS) {
            busy.push(path)
            continue
          }
          const was = known.get(path)
          let sha: string
          if (was && was[0] === st.size && was[1] === st.mtimeMs && was[2] === st.ctimeMs) sha = was[3]
          else {
            try {
              sha = await hashFile(join(root, disk))
            } catch (err) {
              if (isCode(err, 'ENOENT')) continue
              // There, but not readable: like one that is being written, neither changed nor gone.
              busy.push(path)
              continue
            }
          }
          next.set(path, [st.size, st.mtimeMs, st.ctimeMs, sha])
          files.push({ path, sha, at: Math.round(st.mtimeMs) })
        }
      }
      onDisk = names
      if (next.size !== known.size || [...next].some(([p, r]) => known.get(p)?.[2] !== r[2] || known.get(p)?.[3] !== r[3])) {
        cache = next
        await fs.mkdir(dirname(o.cacheFile), { recursive: true, mode: 0o700 })
        await fs.writeFile(`${o.cacheFile}.tmp`, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 })
        await fs.rename(`${o.cacheFile}.tmp`, o.cacheFile)
      }
      return { id: `${o.machine}:${shaOf(Buffer.from(root)).slice(0, 16)}`, files, busy, tooBig }
    },

    async read(path, sha) {
      const root = await realRoot()
      const file = root && (await placeOf(root, path))
      if (!file) return null
      try {
        const st = await fs.lstat(file)
        if (!st.isFile() || st.size > maxFile) return null
        const data = await fs.readFile(file)
        return shaOf(data) === sha ? data : null
      } catch (e) {
        if (isCode(e, 'ENOENT', 'ENOTDIR')) return null
        throw e
      }
    },

    async write(path, data, sha, expect, at) {
      const root = await realRoot()
      const file = root && (await placeOf(root, path))
      if (!root || !file || data.length > maxFile || shaOf(data) !== sha) return 'changed'
      const here = await hashAt(file)
      if (here === sha) return 'ok'
      if (here !== expect) return 'changed'
      const disk = await fs.statfs(root)
      if (disk.bavail * disk.bsize - data.length < (o.limits?.keepFree ?? KEEP_FREE)) return 'full'
      await fs.mkdir(dirname(file), { recursive: true })
      const tmp = join(dirname(file), `.nisso-${randomBytes(6).toString('hex')}.tmp`)
      try {
        await fs.writeFile(tmp, data, { flag: 'wx', mode: 0o644 })
        await fs.utimes(tmp, new Date(at), new Date(at))
        // Asked again: writing a big file takes a while.
        if ((await hashAt(file)) !== expect) return 'changed'
        await fs.rename(tmp, file)
      } finally {
        await fs.rm(tmp, { force: true })
      }
      return 'ok'
    },

    async trash(path, expect) {
      const root = await realRoot()
      const file = root && (await placeOf(root, path))
      if (!root || !file) return false
      const here = await hashAt(file)
      if (here === null) return true
      if (here !== expect) return false
      await o.trash(file)
      // The folder went with its last file on the other machine.
      for (let dir = dirname(file); dir !== root && dir.startsWith(root + sep); dir = dirname(dir)) {
        const left = await fs.readdir(dir).catch(() => ['?'])
        if (left.some((n) => n !== '.DS_Store')) break
        await fs.rm(join(dir, '.DS_Store'), { force: true })
        await fs.rmdir(dir).catch(() => undefined)
      }
      return true
    }
  }
}
