import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { APP_LIMITS, type AppVersion, type PublishedApp } from '../../shared/apps'
import { APP_PORTS, DEV_PORTS, LEGACY_PORTS } from '../../shared/coexist'
import type { StateFile } from '../state-file'
import { LocalizedError, type ErrorParams } from '../../shared/i18n/errors'

/** A refusal with a translation code the user (and, decoded, the bot) can read. */
export class PublishError extends LocalizedError {
  constructor(code: string, params?: ErrorParams) {
    super(code, params)
    this.name = 'PublishError'
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /-----BEGIN/,
  /api[_-]?key["']?\s*[=:]\s*["']?[A-Za-z0-9_\-./+]{8,}/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/
]
/** Key/credential files are refused by name, whatever their content. */
const SECRET_NAME = /(\.(pem|key|p12|pfx|keystore)$|^id_rsa|^id_ed25519|^credentials.*\.json$|^\.?(npmrc|netrc)$)/i

/** A file with a NUL byte in its head is binary (image, font, wasm): not worth scanning. */
function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0)
}

function hasSecret(buf: Buffer): boolean {
  if (looksBinary(buf)) return false
  const text = buf.toString('latin1')
  return SECRET_PATTERNS.some((p) => p.test(text))
}

export function slugify(s: string): string {
  const out = s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  return out || 'app'
}

export interface StoreOptions {
  /** where the versions live: `<root>/<slug>/v<n>/` */
  root: string
  file: StateFile
  /** Folders a bot may publish from; a relative path resolves against the first. */
  roots: (profile: string) => string[]
  now?: () => number
}

interface Persisted {
  apps: PublishedApp[]
  /** Taken away here, newest last: the other machine then takes them away too, and never because this file was lost. */
  removed?: string[]
}
const KEEP_REMOVED = 500

export interface PublishInput {
  profile: string
  path: string
  title: string
  slug?: string
  note?: string
  /** Port of the bot's own service on this computer, for live data. */
  service?: number
}

const OWN_PORTS: ReadonlySet<number> = new Set([APP_PORTS, DEV_PORTS, LEGACY_PORTS].flatMap((p) => Object.values(p)))

/** A page must not get through to this app's own servers, nor to a system service. */
export const isServicePort = (port: unknown): port is number => typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535 && !OWN_PORTS.has(port)

function within(child: string, parent: string): boolean {
  const r = path.relative(parent, child)
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}

/** Immutable copies of bot-built static sites, with versions; metadata in a StateFile. */
export class PublishedAppsStore extends EventEmitter {
  private apps: PublishedApp[]
  private removed: string[]
  private queue: Promise<unknown> = Promise.resolve()
  private readonly now: () => number

  constructor(private readonly opts: StoreOptions) {
    super()
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    const was = opts.file.read<Persisted>({ apps: [] })
    this.apps = was.apps ?? []
    this.removed = was.removed ?? []
  }

  list(): PublishedApp[] {
    return this.apps.map((a) => structuredClone(a))
  }

  get(slug: string): PublishedApp | undefined {
    const a = this.apps.find((x) => x.slug === slug)
    return a ? structuredClone(a) : undefined
  }

  versionDir(slug: string, n: number): string {
    return path.join(this.opts.root, slug, `v${n}`)
  }

  thumbnailPath(slug: string, n: number): string {
    return path.join(this.opts.root, slug, `thumb-v${n}.png`)
  }

  /** Serialised: two publishes never race on a slug or a version number. */
  publish(input: PublishInput): Promise<{ app: PublishedApp; version: AppVersion }> {
    return this.serial(() => this.doPublish(input))
  }

  setCurrent(slug: string, n: number): PublishedApp {
    const a = this.need(slug)
    if (!a.versions.some((v) => v.n === n)) throw new PublishError('apps.noVersion')
    a.currentVersion = n
    a.updatedAt = this.now()
    this.save()
    return structuredClone(a)
  }

  rename(slug: string, title: string): PublishedApp {
    const t = title.trim()
    if (!t) throw new PublishError('apps.emptyTitle')
    const a = this.need(slug)
    a.title = t.slice(0, 120)
    a.updatedAt = this.now()
    this.save()
    return structuredClone(a)
  }

  remove(slug: string): Promise<void> {
    return this.serial(async () => {
      this.need(slug)
      this.apps = this.apps.filter((a) => a.slug !== slug)
      this.removed = [...this.removed, slug].slice(-KEEP_REMOVED)
      this.save()
      this.emit('removed', slug)
      await fs.promises.rm(path.join(this.opts.root, slug), { recursive: true, force: true })
    })
  }

  // ---- the other machine (core/sync/apps-sync.ts) ----

  removedSlugs(): string[] {
    return [...this.removed]
  }

  /** Files of a version that no record names. */
  clearVersion(slug: string, n: number): Promise<boolean> {
    return this.serial(async () => {
      if (this.apps.some((a) => a.slug === slug && a.versions.some((v) => v.n === n))) return false
      await this.dropVersion(slug, n)
      return true
    })
  }

  /** The app as the other machine has it too: its version folders are here already. False: one is missing. */
  put(app: PublishedApp, stands: () => boolean): Promise<boolean> {
    return this.serial(async () => {
      if (!stands()) return false
      for (const v of app.versions) if (!fs.existsSync(path.join(this.versionDir(app.slug, v.n), 'index.html'))) return false
      const old = this.apps.find((a) => a.slug === app.slug)
      const versions = app.versions.map(({ away: _, ...v }): AppVersion => {
        const own = old?.versions.some((x) => !x.away && x.n === v.n && x.createdAt === v.createdAt && x.service === v.service)
        return v.service === undefined || own ? v : { ...v, away: true }
      })
      this.apps = [...this.apps.filter((a) => a !== old), { ...structuredClone(app), versions }]
      this.save()
      for (const v of old?.versions ?? []) if (!app.versions.some((x) => x.n === v.n)) await this.dropVersion(app.slug, v.n)
      return true
    })
  }

  /** A version number that the other machine used too. */
  renumber(slug: string, from: number, to: number, stands: () => boolean): Promise<boolean> {
    return this.serial(async () => {
      const a = this.apps.find((x) => x.slug === slug)
      const v = a?.versions.find((x) => x.n === from)
      if (!a || !v || a.versions.some((x) => x.n === to) || !stands()) return false
      await fs.promises.rm(this.versionDir(slug, to), { recursive: true, force: true })
      // Copied, and the old one taken away once the list names the new one: a crash between the two loses nothing.
      await fs.promises.cp(this.versionDir(slug, from), this.versionDir(slug, to), { recursive: true })
      await fs.promises.copyFile(this.thumbnailPath(slug, from), this.thumbnailPath(slug, to)).catch(() => undefined)
      v.n = to
      a.versions.sort((x, y) => x.n - y.n)
      if (a.currentVersion === from) a.currentVersion = to
      this.save()
      await this.dropVersion(slug, from)
      return true
    })
  }

  /** Another address for the app: the other machine has another app under this one. */
  readdress(slug: string, to: string, stands: () => boolean): Promise<boolean> {
    return this.serial(async () => {
      const a = this.apps.find((x) => x.slug === slug)
      if (!a || this.apps.some((x) => x.slug === to) || !stands()) return false
      await fs.promises.rm(path.join(this.opts.root, to), { recursive: true, force: true })
      await fs.promises.cp(path.join(this.opts.root, slug), path.join(this.opts.root, to), { recursive: true })
      a.slug = to
      this.save()
      await fs.promises.rm(path.join(this.opts.root, slug), { recursive: true, force: true })
      return true
    })
  }

  private async dropVersion(slug: string, n: number): Promise<void> {
    await fs.promises.rm(this.versionDir(slug, n), { recursive: true, force: true })
    await fs.promises.rm(this.thumbnailPath(slug, n), { force: true })
  }

  /** A bot hides its own app only. */
  async unpublish(profile: string, slug: string): Promise<void> {
    const a = this.apps.find((x) => x.slug === slug)
    if (!a || a.profile !== profile) throw new PublishError('apps.notYours')
    await this.remove(slug)
  }

  // ---- internals ----

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private need(slug: string): PublishedApp {
    const a = this.apps.find((x) => x.slug === slug)
    if (!a) throw new PublishError('apps.appGone')
    return a
  }

  private save(): void {
    this.removed = this.removed.filter((s) => !this.apps.some((a) => a.slug === s))
    this.opts.file.write({ apps: this.apps, ...(this.removed.length ? { removed: this.removed } : {}) } satisfies Persisted)
    this.emit('changed')
  }

  private pickSlug(profile: string, wanted: string): string {
    const base = slugify(wanted)
    const own = this.apps.find((a) => a.slug === base)
    if (!own || own.profile === profile) return base
    for (let i = 2; ; i++) {
      const s = `${base}-${i}`.slice(-64)
      const hit = this.apps.find((a) => a.slug === s)
      if (!hit || hit.profile === profile) return s
    }
  }

  /** Validates the bot-given path against the allowed roots; returns the real directory. */
  private async resolveSource(profile: string, raw: string): Promise<string> {
    if (typeof raw !== 'string' || !raw.trim()) throw new PublishError('apps.missingFolder')
    if (raw.split(/[\\/]/).includes('..')) throw new PublishError('apps.dotDot')
    const roots: string[] = []
    for (const r of this.opts.roots(profile)) {
      try {
        roots.push(await fs.promises.realpath(r))
      } catch {
        /* a root that does not exist allows nothing */
      }
    }
    const first = this.opts.roots(profile)[0]
    const abs = path.isAbsolute(raw) ? raw : path.join(first ?? '', raw)
    let real: string
    try {
      real = await fs.promises.realpath(abs)
    } catch {
      throw new PublishError('apps.folderNotFound')
    }
    if (!roots.some((r) => within(real, r))) throw new PublishError('apps.outsideWorkspace')
    const st = await fs.promises.stat(real)
    if (!st.isDirectory()) throw new PublishError('apps.notFolder')
    return real
  }

  /** Walks the source once: name/size/type refusals, then the file list to copy. Content is scanned on the staged copy. */
  private async inspect(dir: string): Promise<{ files: string[]; size: number }> {
    const files: string[] = []
    let size = 0
    const walk = async (rel: string): Promise<void> => {
      for (const e of await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.name.startsWith('.')) throw new PublishError('apps.dotFile', { path: r })
        if (e.isSymbolicLink()) throw new PublishError('apps.symlink', { path: r })
        if (e.isDirectory()) {
          await walk(r)
          continue
        }
        if (!e.isFile()) throw new PublishError('apps.oddFile', { path: r })
        if (SECRET_NAME.test(e.name)) throw new PublishError('apps.secretFile', { path: r })
        const st = await fs.promises.stat(path.join(dir, r))
        files.push(r)
        size += st.size
        if (files.length > APP_LIMITS.maxFiles) throw new PublishError('apps.fileLimit', { max: APP_LIMITS.maxFiles })
        if (size > APP_LIMITS.maxBytes) throw new PublishError('apps.sizeLimit')
      }
    }
    await walk('')
    if (!files.includes('index.html')) throw new PublishError('apps.needIndex')
    return { files, size }
  }

  private async doPublish(input: PublishInput): Promise<{ app: PublishedApp; version: AppVersion }> {
    const title = (input.title ?? '').trim()
    if (!title) throw new PublishError('apps.emptyTitle')
    if (input.service !== undefined && !isServicePort(input.service)) throw new PublishError('apps.badPort')
    const dir = await this.resolveSource(input.profile, input.path)
    const { files, size } = await this.inspect(dir)
    const slug = this.pickSlug(input.profile, input.slug?.trim() || title)
    const existing = this.apps.find((a) => a.slug === slug)
    const n = existing ? Math.max(...existing.versions.map((v) => v.n), existing.currentVersion) + 1 : 1
    const dest = this.versionDir(slug, n)
    const tmp = `${dest}.tmp`
    await fs.promises.rm(tmp, { recursive: true, force: true })
    try {
      for (const f of files) {
        const to = path.join(tmp, f)
        await fs.promises.mkdir(path.dirname(to), { recursive: true })
        // O_NOFOLLOW: a file swapped for a symlink after inspect() is refused, not followed.
        const fh = await fs.promises.open(path.join(dir, f), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => {
          throw new PublishError('apps.fileChanged', { path: f })
        })
        let buf: Buffer
        try {
          buf = await fh.readFile()
        } finally {
          await fh.close()
        }
        await fs.promises.writeFile(to, buf)
        if (hasSecret(await fs.promises.readFile(to))) throw new PublishError('apps.secretContent', { path: f })
      }
      // What a cut-off copy from the other machine left there: no record names it.
      await fs.promises.rm(dest, { recursive: true, force: true })
      await fs.promises.rename(tmp, dest)
    } catch (e) {
      await fs.promises.rm(tmp, { recursive: true, force: true })
      if (!existing) await fs.promises.rm(path.join(this.opts.root, slug), { recursive: true, force: true })
      throw e
    }
    const at = this.now()
    const version: AppVersion = { n, createdAt: at, note: (input.note ?? '').trim().slice(0, 300), size, files: files.length, ...(input.service === undefined ? {} : { service: input.service }) }
    let app = existing
    if (app) {
      app.versions.push(version)
      app.currentVersion = n
      app.updatedAt = at
    } else {
      app = { slug, title: title.slice(0, 120), profile: input.profile, createdAt: at, updatedAt: at, currentVersion: n, versions: [version] }
      this.apps.push(app)
    }
    const drop = app.versions.filter((v) => v.n !== app.currentVersion).sort((a, b) => b.n - a.n).slice(APP_LIMITS.keepVersions - 1)
    app.versions = app.versions.filter((v) => !drop.includes(v)).sort((a, b) => a.n - b.n)
    this.save()
    for (const v of drop) await this.dropVersion(slug, v.n)
    return { app: structuredClone(app), version }
  }
}
