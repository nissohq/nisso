// The real UpdaterPort (29): the app updates itself from GitHub Releases without Apple signing (our builds carry
// our own seal, scripts/seal-app.cjs, so Squirrel.Mac cannot install them).
//
// - check: fetch `latest-nisso.json` (a JSON feed next to the DMG on the latest release) and compare its version with
//   the running one (plain semver, strictly greater);
// - download: stream the DMG into `<userData>/updates/`, verify size and sha256, keep it only when both match;
// - install: mount the DMG read-only, copy the app into a staging folder, unmount, then hand over to a detached
//   /bin/sh script that waits for this process to exit, swaps the bundle (old one kept aside until the new one is in),
//   clears the quarantine flag and relaunches. The signature (not Apple's, but it seals every file) is verified before
//   the hand-over, before the swap and after the copy. Any failure keeps or restores the old bundle and relaunches
//   that. When the bundle's folder is not writable (another user's /Applications, a translocated app) the DMG is opened instead and
//   the user drags the app over.
//
// - engine: before the update counts as ready, the packs the new app pins (the engine.lock.json inside the verified
//   DMG) are downloaded too, so its first launch already runs the new engine. When that fails the update is still
//   ready, marked `engineLater`: the new app fetches the packs itself and needs one more restart.
//
// The feed is signed (ed25519, the engine packs' release key) over its version, url, sha256 and size: a feed without a
// valid signature is no update, so write access to the GitHub repo alone cannot ship code to anyone. Only https URLs of
// the owner's release repo are fetched (GitHub may redirect to its asset CDN). Every value from the feed is validated before use; the version is a
// plain semver before it is ever part of a path, and no path is ever interpolated into shell code (the script gets
// them as quoted positional arguments).
import { createHash, createPublicKey, verify } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { IDENTITY, type Identity } from '../../shared/identity'
import { PLAIN_SEMVER, isNewer, type UpdateNotes } from '../../shared/updates'
import { PINNED_RELEASE_PUBLIC_KEY } from '../engine/release-key'
import type { InstallOutcome, UpdaterPort } from './controller'

/** The feed's asset name on every release. */
export const FEED_ASSET = 'latest-nisso.json'
/** GitHub's asset CDN: release downloads redirect there. */
const CDN_HOSTS = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com']
/** First line of the signed text. An engine pack's signature covers 32 raw bytes with the same key, so neither kind of
 * signature can ever pass as the other. scripts/release/publish.mjs signs the same text. */
export const FEED_SIGNATURE_DOMAIN = 'nisso-update-feed-v1'
const MAX_DMG_BYTES = 1024 * 1024 * 1024
const MAX_NOTES = 30
const MAX_NOTE_CHARS = 500
/** The engine lock's place inside the app bundle (electron-builder.config.cjs, extraResources). */
const LOCK_IN_APP = path.join('Contents', 'Resources', 'engine.lock.json')
const MAX_LOCK_BYTES = 1024 * 1024
const FEED_TIMEOUT_MS = 20_000
const STALL_TIMEOUT_MS = 60_000

export interface Feed {
  version: string
  url: string
  sha256: string
  size: number
  date: string | null
  notes: UpdateNotes
  /** base64 ed25519 over feedSigningText; null when the feed has none. */
  signature: string | null
}

type Repo = NonNullable<Identity['github']>

export const feedSigningText = (f: Pick<Feed, 'version' | 'url' | 'sha256' | 'size'>): string =>
  `${FEED_SIGNATURE_DOMAIN}\n${f.version}\n${f.url}\n${f.sha256}\n${f.size}\n`

/** True when the release key signed this feed's version, url, sha256 and size. */
export function verifyFeed(f: Feed, publicKeyPem: string | null): boolean {
  if (!f.signature || !publicKeyPem) return false
  try {
    const key = createPublicKey(publicKeyPem)
    return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(feedSigningText(f), 'utf8'), key, Buffer.from(f.signature, 'base64'))
  } catch {
    return false
  }
}

/** The feed URL of a repo's latest release; null while the identity has no repo. */
export function feedUrl(id: Identity = IDENTITY): string | null {
  return id.github ? `https://github.com/${id.github.owner}/${id.github.repo}/releases/latest/download/${FEED_ASSET}` : null
}

/** "What's new": the GitHub release page of that version; null while the identity has no repo. */
export function githubNotesUrl(version: string, id: Identity = IDENTITY): string | null {
  return id.github ? `https://github.com/${id.github.owner}/${id.github.repo}/releases/tag/v${encodeURIComponent(version)}` : null
}

const parseHttps = (u: unknown): URL | null => {
  if (typeof u !== 'string') return null
  try {
    const url = new URL(u)
    return url.protocol === 'https:' && !url.username && !url.password && url.port === '' ? url : null
  } catch {
    return null
  }
}

/** An https URL under the repo's releases on github.com (no credentials, default port): the only kind fetched. */
export function releaseUrl(u: unknown, repo: Repo): boolean {
  const url = parseHttps(u)
  // `new URL` resolved the dot segments; an encoded slash could still hide one.
  return !!url && url.hostname === 'github.com' && url.pathname.startsWith(`/${repo.owner}/${repo.repo}/releases/`) && !/%2f|%5c/i.test(url.pathname)
}

/** Where a fetch may end after redirects: the repo's releases or GitHub's asset CDN. */
export function allowedUrl(u: unknown, repo: Repo): boolean {
  const url = parseHttps(u)
  return !!url && (CDN_HOSTS.includes(url.hostname) || releaseUrl(u, repo))
}

const noteList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .slice(0, MAX_NOTES)
        .map((x) => x.trim().slice(0, MAX_NOTE_CHARS))
    : []

/** Validates a feed's shape (not its signature: verifyFeed); throws with the reason on a bad one. */
export function parseFeed(raw: unknown, repo: Repo): Feed {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('feed is not an object')
  const o = raw as Record<string, unknown>
  if (typeof o.version !== 'string' || !PLAIN_SEMVER.test(o.version)) throw new Error('feed version is not a plain semver')
  const assets = `https://github.com/${repo.owner}/${repo.repo}/releases/download/v${o.version}/`
  if (typeof o.url !== 'string' || !o.url.startsWith(assets) || !/^[A-Za-z0-9._-]+\.dmg$/.test(o.url.slice(assets.length))) throw new Error("feed url is not a DMG of that version's release")
  if (typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(o.sha256)) throw new Error('feed sha256 is not a hex digest')
  if (typeof o.size !== 'number' || !Number.isSafeInteger(o.size) || o.size <= 0 || o.size > MAX_DMG_BYTES) throw new Error('feed size is not a byte count')
  const n = o.notes && typeof o.notes === 'object' ? (o.notes as Record<string, unknown>) : {}
  return {
    version: o.version,
    url: o.url,
    sha256: o.sha256.toLowerCase(),
    size: o.size,
    date: typeof o.date === 'string' ? o.date : null,
    notes: { hu: noteList(n.hu), en: noteList(n.en) },
    signature: typeof o.signature === 'string' ? o.signature : null
  }
}

/** The `.app` bundle the executable lives in (`…/Nisso.app/Contents/MacOS/Nisso`); null when it is not one. */
export function bundleOf(exe: string): string | null {
  const macos = path.dirname(exe)
  const contents = path.dirname(macos)
  const bundle = path.dirname(contents)
  return path.basename(macos) === 'MacOS' && path.basename(contents) === 'Contents' && bundle.endsWith('.app') ? bundle : null
}

/**
 * The detached installer. Arguments: pid to wait for, the bundle to replace, the staged bundle, a log file, and
 * (tests only) the command that relaunches. Paths arrive as positional arguments and are always quoted.
 */
export const INSTALL_SCRIPT = `#!/bin/sh
PID="$1"
TARGET="$2"
STAGED="$3"
LOG="$4"
OPENER="\${5:-/usr/bin/open}"
exec >>"$LOG" 2>&1
# Right after the swap macOS sometimes refuses the first launch; without a retry the app would stay closed.
relaunch() {
  n=1
  until "$OPENER" "$TARGET"; do
    if [ "$n" -ge 5 ]; then
      echo "update: could not start the app"
      return 1
    fi
    n=$((n + 1))
    sleep 1
  done
}
echo "update: waiting for $PID"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 600 ]; then
    echo "update: the app did not quit, nothing changed"
    exit 1
  fi
  sleep 0.2
done
if ! /usr/bin/codesign --verify --deep --strict "$STAGED"; then
  echo "update: the new app is damaged, nothing changed"
  relaunch
  exit 1
fi
BACKUP="$TARGET.update-old"
rm -rf "$BACKUP"
if ! mv "$TARGET" "$BACKUP"; then
  echo "update: could not move the old app aside"
  relaunch
  exit 1
fi
if /usr/bin/ditto "$STAGED" "$TARGET" && /usr/bin/codesign --verify --deep --strict "$TARGET"; then
  /usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null
  rm -rf "$BACKUP"
  rm -rf "$STAGED"
  echo "update: installed"
  relaunch
  exit 0
fi
echo "update: copy failed, restoring the old app"
rm -rf "$TARGET"
mv "$BACKUP" "$TARGET"
relaunch
exit 1
`

/** The slice of a fetch Response the port reads (Electron's net.fetch and the global fetch both fit). */
export interface FetchResponse {
  ok: boolean
  status: number
  url: string
  json(): Promise<unknown>
  body: ReadableStream<Uint8Array> | null
}
export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<FetchResponse>

export interface DmgPortDeps {
  feedUrl: string
  currentVersion: string
  userData: string
  /** `app.getPath('exe')`. */
  exePath: string
  fetch: FetchLike
  /** The release repo every URL must belong to (default: the identity's). */
  repo?: Repo
  /** The ed25519 key feeds are signed with (default: the pinned release key, never a test build's DEV key). */
  publicKey?: string
  appId?: string
  pid?: number
  /** Runs a command (execFile, no shell); resolves with stdout. */
  run?: (cmd: string, args: string[]) => Promise<string>
  /** Starts a detached process that outlives the app. */
  spawnDetached?: (cmd: string, args: string[]) => void
  /** shell.openPath: '' on success, an error text otherwise. */
  openPath?: (p: string) => Promise<string>
  quit?: () => void
  writable?: (dir: string) => Promise<boolean>
  tmpDir?: string
  /** Downloads the engine packs the new app's lock pins; rejects when one could not be had. */
  prepareEngine?: (lock: unknown, onPercent: (percent: number) => void) => Promise<void>
  feedTimeoutMs?: number
  stallTimeoutMs?: number
}

type Ev = Parameters<UpdaterPort['on']>[0]

const runFile = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => execFile(cmd, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out))))

const spawnDetachedReal = (cmd: string, args: string[]): void => {
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref()
}

const isWritable = async (dir: string): Promise<boolean> => {
  try {
    await fsp.access(dir, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer)
  return h.digest('hex')
}

/** A verified DMG already on disk (same size and digest)? */
async function alreadyThere(file: string, feed: Feed): Promise<boolean> {
  try {
    const st = await fsp.stat(file)
    return st.isFile() && st.size === feed.size && (await sha256Of(file)) === feed.sha256
  } catch {
    return false
  }
}

export class DmgUpdaterPort implements UpdaterPort {
  autoDownload = true
  autoInstallOnAppQuit = false
  allowDowngrade = false
  allowPrerelease = false

  private readonly handlers = new Map<Ev, ((arg?: unknown) => void)[]>()
  private found: Feed | null = null
  private downloaded: { feed: Feed; file: string; engineLater: boolean } | null = null
  private downloading: Promise<string> | null = null
  private pruned = false
  private readonly d: Required<DmgPortDeps>

  constructor(deps: DmgPortDeps) {
    this.d = {
      ...deps,
      repo: deps.repo ?? IDENTITY.github,
      publicKey: deps.publicKey ?? PINNED_RELEASE_PUBLIC_KEY,
      appId: deps.appId ?? IDENTITY.appId,
      pid: deps.pid ?? process.pid,
      run: deps.run ?? runFile,
      spawnDetached: deps.spawnDetached ?? spawnDetachedReal,
      openPath: deps.openPath ?? (async () => 'no opener'),
      quit: deps.quit ?? (() => undefined),
      writable: deps.writable ?? isWritable,
      tmpDir: deps.tmpDir ?? os.tmpdir(),
      prepareEngine: deps.prepareEngine ?? (async () => undefined),
      feedTimeoutMs: deps.feedTimeoutMs ?? FEED_TIMEOUT_MS,
      stallTimeoutMs: deps.stallTimeoutMs ?? STALL_TIMEOUT_MS
    } as DmgUpdaterPort['d']
    if (!this.d.repo || !releaseUrl(deps.feedUrl, this.d.repo)) throw new Error('update feed URL is not a release URL of the app\'s repo')
  }

  get dir(): string {
    return path.join(this.d.userData, 'updates')
  }

  on(ev: Ev, cb: (arg?: unknown) => void): void {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), cb])
  }

  private emit(ev: Ev, arg?: unknown): void {
    for (const cb of this.handlers.get(ev) ?? []) cb(arg)
  }

  /** GET on a URL of the release repo; the final URL after redirects must be allowed too. */
  private async get(url: string, signal: AbortSignal): Promise<FetchResponse> {
    if (!releaseUrl(url, this.d.repo)) throw new Error("refused to fetch a URL outside the app's release repo")
    const res = await this.d.fetch(url, { signal })
    if (res.url && !allowedUrl(res.url, this.d.repo)) throw new Error("the download was redirected off the app's release repo")
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res
  }

  async checkForUpdates(): Promise<Feed | null> {
    this.emit('checking-for-update')
    await this.prune()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('the update feed timed out')), this.d.feedTimeoutMs)
    let feed: Feed
    try {
      const res = await this.get(this.d.feedUrl, ac.signal)
      feed = parseFeed(await res.json(), this.d.repo)
    } finally {
      clearTimeout(timer)
    }
    if (!verifyFeed(feed, this.d.publicKey)) throw new Error('the update feed has no valid signature')
    if (!isNewer(feed.version, this.d.currentVersion)) {
      this.found = null
      if (!this.downloading) {
        this.downloaded = null
        await this.dropDownloads()
      }
      this.emit('update-not-available', { version: feed.version })
      return null
    }
    if (this.downloaded && this.downloaded.feed.version === feed.version && this.downloaded.feed.sha256 === feed.sha256) {
      this.emit('update-downloaded', { ...this.downloaded.feed, engineLater: this.downloaded.engineLater })
      return feed
    }
    this.found = feed
    this.emit('update-available', feed)
    if (this.autoDownload) void this.downloadUpdate().catch(() => undefined)
    return feed
  }

  /** Downloads the found update; a failure emits 'error' (and rejects). */
  downloadUpdate(): Promise<string> {
    const feed = this.found
    if (!feed) return Promise.reject(new Error('no update to download'))
    this.downloading ??= this.fetchDmg(feed)
      .then(async (file) => {
        const engineLater = !(await this.fetchEngine(file))
        this.downloaded = { feed, file, engineLater }
        this.emit('update-downloaded', { ...feed, engineLater })
        return file
      })
      .catch((e: unknown) => {
        this.emit('error', e)
        throw e
      })
      .finally(() => {
        this.downloading = null
      })
    return this.downloading
  }

  /** The new app's engine packs. False when they could not be had: never a reason to hold the app update back. */
  private async fetchEngine(file: string): Promise<boolean> {
    try {
      const lock = await this.mounted(file, async (app) => {
        const p = path.join(app, LOCK_IN_APP)
        const st = await fsp.stat(p)
        if (!st.isFile() || st.size > MAX_LOCK_BYTES) throw new Error('bad engine lock in the DMG')
        return JSON.parse(await fsp.readFile(p, 'utf8')) as unknown
      })
      await this.d.prepareEngine(lock, (percent) => this.emit('download-progress', { percent, part: 'engine' }))
      return true
    } catch (e) {
      console.error('Update: the new engine could not be downloaded ahead:', e instanceof Error ? e.message : e)
      return false
    }
  }

  /** Mounts the DMG read-only, runs `use` on the one app in it, and always unmounts. */
  private async mounted<T>(file: string, use: (app: string) => Promise<T>): Promise<T> {
    const mount = await fsp.mkdtemp(path.join(this.d.tmpDir, 'nisso-update-'))
    let attached = false
    try {
      await this.d.run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, file])
      attached = true
      const apps: string[] = []
      for (const e of await fsp.readdir(mount, { withFileTypes: true })) if (e.isDirectory() && e.name.endsWith('.app')) apps.push(e.name)
      if (apps.length !== 1) throw new Error(`the DMG has ${apps.length} apps, expected 1`)
      return await use(path.join(mount, apps[0]))
    } finally {
      if (attached) await this.d.run('/usr/bin/hdiutil', ['detach', mount]).catch(() => this.d.run('/usr/bin/hdiutil', ['detach', '-force', mount]).catch(() => ''))
      await fsp.rmdir(mount).catch(() => undefined)
    }
  }

  /**
   * Deletes a folder that may hold an app bundle. Never with fs: Electron's fs takes app.asar for a folder, so its
   * recursive rm deletes everything else in the bundle and then fails with ENOTEMPTY.
   */
  private async removeTree(dir: string): Promise<void> {
    await this.d.run('/bin/rm', ['-rf', dir])
  }

  /** Removes what an earlier update left: partial downloads, staging copies, DMGs not newer than this app. */
  private async prune(): Promise<void> {
    if (this.pruned) return
    this.pruned = true
    try {
      await this.removeTree(path.join(this.dir, 'staging'))
      for (const name of await fsp.readdir(this.dir)) {
        const m = /^update-(.+)\.dmg$/.exec(name)
        if (name.endsWith('.part') || (m && !isNewer(m[1], this.d.currentVersion))) await fsp.rm(path.join(this.dir, name), { force: true })
      }
    } catch {
      /* nothing there yet */
    }
  }

  /** Nothing newer is offered, so no DMG here will be installed: one of a withdrawn version, or a higher one that an
   * earlier app downloaded before the version numbers started over. */
  private async dropDownloads(): Promise<void> {
    try {
      for (const name of await fsp.readdir(this.dir)) if (/^update-.+\.dmg$/.test(name)) await fsp.rm(path.join(this.dir, name), { force: true })
    } catch {
      /* nothing there yet */
    }
  }

  private async fetchDmg(feed: Feed): Promise<string> {
    if (!PLAIN_SEMVER.test(feed.version)) throw new Error('bad version')
    await fsp.mkdir(this.dir, { recursive: true })
    const file = path.join(this.dir, `update-${feed.version}.dmg`)
    if (await alreadyThere(file, feed)) return file
    // One update at a time: older downloads go.
    for (const name of await fsp.readdir(this.dir)) if (/\.(dmg|part)$/.test(name)) await fsp.rm(path.join(this.dir, name), { force: true })
    const part = `${file}.part`
    const ac = new AbortController()
    let stall: ReturnType<typeof setTimeout> | null = null
    const kick = () => {
      if (stall) clearTimeout(stall)
      stall = setTimeout(() => ac.abort(new Error('the download stalled')), this.d.stallTimeoutMs)
    }
    let out: fs.WriteStream | null = null
    try {
      kick()
      const res = await this.get(feed.url, ac.signal)
      if (!res.body) throw new Error('empty download')
      const hash = createHash('sha256')
      out = fs.createWriteStream(part, { mode: 0o600 })
      const ws = out
      const failed = new Promise<never>((_, reject) => ws.once('error', reject))
      failed.catch(() => undefined)
      let got = 0
      let shown = -1
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), failed])
        if (done) break
        kick()
        got += value.byteLength
        if (got > feed.size) throw new Error('the download is larger than the feed says')
        hash.update(value)
        if (!ws.write(value)) await Promise.race([new Promise((r) => ws.once('drain', r)), failed])
        const percent = Math.floor((got / feed.size) * 100)
        if (percent !== shown) {
          shown = percent
          this.emit('download-progress', { percent, transferred: got, total: feed.size })
        }
      }
      await Promise.race([new Promise<void>((r) => ws.end(r)), failed])
      out = null
      if (got !== feed.size) throw new Error(`size mismatch: got ${got} bytes, expected ${feed.size}`)
      if (hash.digest('hex') !== feed.sha256) throw new Error('sha256 mismatch')
      await fsp.rename(part, file)
      return file
    } catch (e) {
      out?.destroy()
      await fsp.rm(part, { force: true }).catch(() => undefined)
      throw e
    } finally {
      if (stall) clearTimeout(stall)
    }
  }

  /** Swaps the bundle after the app quits; or, when that is impossible here, opens the DMG for a manual drag. */
  async quitAndInstall(beforeQuit?: () => void): Promise<InstallOutcome> {
    const done = this.downloaded
    if (!done) throw new Error('no downloaded update')
    const { feed } = done
    // Hashed again right before use (the file may have sat there for days); a changed one is downloaded again.
    const file = await this.fetchDmg(feed)
    const bundle = bundleOf(this.d.exePath)
    if (!bundle || !(await this.d.writable(path.dirname(bundle))) || !(await this.d.writable(bundle))) return this.manual(file)

    const staging = path.join(this.dir, 'staging', feed.version)
    const staged = path.join(staging, path.basename(bundle))
    await this.removeTree(staging)
    await fsp.mkdir(staging, { recursive: true })
    await this.mounted(file, (app) => this.d.run('/usr/bin/ditto', [app, staged]))
    const plist = path.join(staged, 'Contents', 'Info.plist')
    const id = (await this.d.run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist])).trim()
    const ver = (await this.d.run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist])).trim()
    if (id !== this.d.appId) throw new Error(`the DMG's app is ${id}, not ${this.d.appId}`)
    if (ver !== feed.version) throw new Error(`the DMG's app is version ${ver}, the feed says ${feed.version}`)
    await this.d.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged])

    const script = path.join(this.dir, 'install.sh')
    await fsp.writeFile(script, INSTALL_SCRIPT, { mode: 0o700 })
    await fsp.chmod(script, 0o700)
    this.d.spawnDetached('/bin/sh', [script, String(this.d.pid), bundle, staged, path.join(this.dir, 'install.log')])
    beforeQuit?.()
    this.d.quit()
    return 'installing'
  }

  private async manual(file: string): Promise<InstallOutcome> {
    const err = await this.d.openPath(file)
    if (err) throw new Error(`could not open the DMG: ${err}`)
    return 'manual'
  }
}
