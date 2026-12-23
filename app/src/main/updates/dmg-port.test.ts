// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LEGACY_IDENTITY } from '../../shared/identity'
import { DmgUpdaterPort, FEED_SIGNATURE_DOMAIN, INSTALL_SCRIPT, allowedUrl, bundleOf, feedSigningText, feedUrl, githubNotesUrl, parseFeed, releaseUrl, verifyFeed, type Feed, type FetchResponse } from './dmg-port'
import { verifyPackSignature } from '../engine/verify'

const FEED_URL = 'https://github.com/o/r/releases/latest/download/latest-nisso.json'
const DMG_URL = 'https://github.com/o/r/releases/download/v1.4.0/Nisso-1.4.0-arm64.dmg'
const CDN_URL = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc'
const DMG = Buffer.from('a fake disk image, long enough to come in a few chunks '.repeat(50))
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

const REPO = { owner: 'o', repo: 'r' }
// A throwaway key pair: the real signing key never takes part in a test.
const KEYS = generateKeyPairSync('ed25519')
const PUBLIC_KEY = KEYS.publicKey.export({ type: 'spki', format: 'pem' }) as string
const signText = (text: string | Buffer, key = KEYS.privateKey) => sign(null, Buffer.from(text as string), key).toString('base64')

/** The feed without a signature (what 0.4.0 and older published). */
const bareFeed = (over: Record<string, unknown> = {}) => ({
  version: '1.4.0',
  url: DMG_URL,
  sha256: sha(DMG),
  size: DMG.length,
  date: '2026-12-12T10:00:00Z',
  notes: { hu: ['Faster start'], en: ['Faster start'] },
  ...over
})

/** A signed feed; `signature` in `over` replaces the real one. */
const feedOf = (over: Record<string, unknown> = {}) => {
  const f = bareFeed(over)
  return { signature: signText(feedSigningText(f as unknown as Feed)), ...f }
}
const parse = (raw: unknown) => parseFeed(raw, REPO)

const res = (body: Buffer | object, over: Partial<FetchResponse> = {}): FetchResponse => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  return {
    ok: true,
    status: 200,
    url: '',
    json: async () => JSON.parse(bytes.toString('utf8')),
    // Several small chunks, so progress is reported more than once.
    body: new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 700) c.enqueue(new Uint8Array(bytes.subarray(i, i + 700)))
        c.close()
      }
    }),
    ...over
  }
}

let root: string
let userData: string
let apps: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-port-'))
  userData = path.join(root, 'userData')
  apps = path.join(root, 'Applications')
  fs.mkdirSync(path.join(apps, 'Nisso.app', 'Contents', 'MacOS'), { recursive: true })
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function mk(opts: { feed?: object; dmg?: Buffer; dmgRes?: Partial<FetchResponse>; feedRes?: Partial<FetchResponse>; current?: string; writable?: boolean; exe?: string; broken?: boolean; plist?: { id?: string; version?: string }; lock?: object | null; prepareEngine?: (lock: unknown, onPercent: (n: number) => void) => Promise<void> } = {}) {
  const fetch = vi.fn(async (url: string) => (url === FEED_URL ? res(opts.feed ?? feedOf(), opts.feedRes) : res(opts.dmg ?? DMG, { url: CDN_URL, ...opts.dmgRes })))
  const calls: string[][] = []
  const run = vi.fn(async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    if (cmd.endsWith('hdiutil') && args[0] === 'attach') {
      const mp = args[args.indexOf('-mountpoint') + 1]
      fs.mkdirSync(path.join(mp, 'Nisso.app', 'Contents'), { recursive: true })
      fs.writeFileSync(path.join(mp, 'Nisso.app', 'Contents', 'Info.plist'), 'plist')
      fs.symlinkSync('/Applications', path.join(mp, 'Applications'))
      if (opts.lock !== null) {
        fs.mkdirSync(path.join(mp, 'Nisso.app', 'Contents', 'Resources'), { recursive: true })
        fs.writeFileSync(path.join(mp, 'Nisso.app', 'Contents', 'Resources', 'engine.lock.json'), JSON.stringify(opts.lock ?? { schema: 1 }))
      }
    }
    if (cmd.endsWith('hdiutil') && args[0] === 'detach') {
      for (const n of fs.readdirSync(args.at(-1)!)) fs.rmSync(path.join(args.at(-1)!, n), { recursive: true, force: true })
    }
    if (cmd === '/bin/rm') fs.rmSync(args.at(-1)!, { recursive: true, force: true })
    if (cmd.endsWith('codesign') && opts.broken) throw new Error('a sealed resource is missing or invalid')
    if (cmd.endsWith('ditto')) fs.cpSync(args[0], args[1], { recursive: true })
    if (cmd.endsWith('plutil')) return args[1] === 'CFBundleIdentifier' ? (opts.plist?.id ?? 'app.nisso.desktop') + '\n' : (opts.plist?.version ?? '1.4.0') + '\n'
    return ''
  })
  const order: string[] = []
  const spawnDetached = vi.fn(() => void order.push('spawn'))
  const openPath = vi.fn(async () => '')
  const quit = vi.fn(() => void order.push('quit'))
  const port = new DmgUpdaterPort({
    feedUrl: FEED_URL,
    currentVersion: opts.current ?? '1.3.0',
    userData,
    exePath: opts.exe ?? path.join(apps, 'Nisso.app', 'Contents', 'MacOS', 'Nisso'),
    fetch,
    repo: REPO,
    publicKey: PUBLIC_KEY,
    appId: 'app.nisso.desktop',
    pid: 4242,
    run,
    spawnDetached,
    openPath,
    quit,
    writable: async () => opts.writable ?? true,
    tmpDir: root,
    prepareEngine: opts.prepareEngine
  })
  const events: [string, unknown][] = []
  for (const ev of ['checking-for-update', 'update-available', 'update-not-available', 'download-progress', 'update-downloaded', 'error'] as const) port.on(ev, (a) => events.push([ev, a]))
  return { port, fetch, run, calls, spawnDetached, openPath, quit, order, events, names: () => events.map(([e]) => e) }
}

const updatesDir = () => path.join(userData, 'updates')
const listUpdates = () => (fs.existsSync(updatesDir()) ? fs.readdirSync(updatesDir()).sort() : [])

/** A check with automatic download, waited until the download ends (either way). */
async function checkAndDownload(m: ReturnType<typeof mk>) {
  await m.port.checkForUpdates()
  await vi.waitFor(() => expect(m.names().some((e) => e === 'update-downloaded' || e === 'error')).toBe(true))
}

describe('feed', () => {
  it('a valid feed parses; hex is lowercased; notes are trimmed lists', () => {
    const f = parse(feedOf({ sha256: sha(DMG).toUpperCase(), notes: { hu: [' a ', '', 3], en: 'x' } }))
    expect(f).toMatchObject({ version: '1.4.0', url: DMG_URL, sha256: sha(DMG), size: DMG.length, date: '2026-12-12T10:00:00Z', notes: { hu: ['a'], en: [] } })
    expect(parse(feedOf({ notes: undefined, date: 5 })).notes).toEqual({ hu: [], en: [] })
  })

  it('a bad version string is refused before it can reach a path', () => {
    for (const version of ['1.4', '1.4.0-beta.1', '../1.4.0', '1.4.0/..', '01.4.0', ' 1.4.0', '1.4.0\n', 'v1.4.0', '1.4.0;rm -rf ~', 140])
      expect(() => parse(feedOf({ version })), String(version)).toThrow(/version/)
  })

  it('only https URLs of the owner’s release repo; GitHub’s asset CDN only as a redirect target', () => {
    for (const ok of [FEED_URL, DMG_URL]) {
      expect(releaseUrl(ok, REPO), ok).toBe(true)
      expect(allowedUrl(ok, REPO), ok).toBe(true)
    }
    for (const cdn of [CDN_URL, 'https://objects.githubusercontent.com/x']) {
      expect(allowedUrl(cdn, REPO), cdn).toBe(true)
      expect(releaseUrl(cdn, REPO), cdn).toBe(false)
    }
    const bad = [
      'http://github.com/o/r/releases/x.dmg', 'https://evil.com/x.dmg', 'https://github.com.evil.com/o/r/releases/x.dmg', 'https://user:pw@github.com/o/r/releases/x.dmg',
      'https://github.com:8443/o/r/releases/x.dmg', 'file:///tmp/x.dmg', 'not a url', null,
      'https://github.com/evil/r/releases/download/v1.4.0/x.dmg', 'https://github.com/o/r2/releases/download/v1.4.0/x.dmg', 'https://github.com/o/r/raw/main/x.dmg',
      'https://github.com/o/r/releases/../../../evil/r/releases/x.dmg', 'https://github.com/o/r/releases/%2e%2e/%2e%2e/x.dmg', 'https://github.com/o/r/releases/..%2f..%2fx.dmg'
    ]
    for (const u of bad) {
      expect(allowedUrl(u, REPO), String(u)).toBe(false)
      expect(releaseUrl(u, REPO), String(u)).toBe(false)
    }
  })

  it('the feed’s DMG must be an asset of that version’s release', () => {
    for (const url of ['https://evil.com/x.dmg', CDN_URL, 'https://github.com/evil/r/releases/download/v1.4.0/N.dmg', 'https://github.com/o/r/releases/download/v1.3.0/N.dmg', `${DMG_URL}?x=1`, `${DMG_URL}#x`, 'https://github.com/o/r/releases/download/v1.4.0/a%2fb.dmg'])
      expect(() => parse(feedOf({ url })), url).toThrow(/url/)
  })

  it('the signature covers version, url, digest and size', () => {
    const ok = parse(feedOf())
    expect(verifyFeed(ok, PUBLIC_KEY)).toBe(true)
    for (const over of [{ version: '1.4.1' }, { url: DMG_URL.replace('Nisso', 'Other') }, { sha256: 'a'.repeat(64) }, { size: 1 }]) expect(verifyFeed({ ...ok, ...over }, PUBLIC_KEY), JSON.stringify(over)).toBe(false)
  })

  it('a missing, garbled or foreign signature does not verify, nor does a bad key', () => {
    const f = parse(bareFeed())
    for (const signature of [null, '', 'x', signText(feedSigningText(f), generateKeyPairSync('ed25519').privateKey)]) expect(verifyFeed({ ...f, signature }, PUBLIC_KEY), String(signature)).toBe(false)
    for (const signature of [undefined, 5, {}, []]) expect(parse(feedOf({ signature })).signature).toBeNull()
    expect(verifyFeed(parse(feedOf()), null)).toBe(false)
    expect(verifyFeed(parse(feedOf()), 'not a key')).toBe(false)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) as string
    expect(verifyFeed(parse(feedOf()), rsa)).toBe(false)
  })

  it('an engine-pack signature never passes as a feed signature, nor the reverse', () => {
    const f = parse(feedOf())
    expect(feedSigningText(f).startsWith(`${FEED_SIGNATURE_DOMAIN}
`)).toBe(true)
    const pack = signText(Buffer.from(f.sha256, 'hex'))
    expect(verifyPackSignature(f.sha256, pack, PUBLIC_KEY)).toBe(true)
    expect(verifyFeed({ ...f, signature: pack }, PUBLIC_KEY)).toBe(false)
    expect(verifyPackSignature(f.sha256, f.signature!, PUBLIC_KEY)).toBe(false)
  })

  it('a bad digest or size is refused', () => {
    expect(() => parse(feedOf({ sha256: 'abc' }))).toThrow(/sha256/)
    for (const size of [0, -1, 1.5, '100', 2 ** 40]) expect(() => parse(feedOf({ size }))).toThrow(/size/)
    expect(() => parse(null)).toThrow()
    expect(() => parse([])).toThrow()
  })

  it('feed and notes URLs come from the identity repo', () => {
    const id = { ...LEGACY_IDENTITY, github: { owner: 'o', repo: 'r' } }
    expect(feedUrl(id)).toBe(FEED_URL)
    expect(githubNotesUrl('1.4.0', id)).toBe('https://github.com/o/r/releases/tag/v1.4.0')
    expect(feedUrl({ ...id, github: null })).toBeNull()
    expect(githubNotesUrl('1.4.0', { ...id, github: null })).toBeNull()
  })

  it('the bundle is three levels above the executable, and must be an .app', () => {
    expect(bundleOf('/Applications/Nisso.app/Contents/MacOS/Nisso')).toBe('/Applications/Nisso.app')
    expect(bundleOf('/usr/local/bin/electron')).toBeNull()
    expect(bundleOf('/tmp/Nisso/Contents/MacOS/Nisso')).toBeNull()
  })

  it('a non-GitHub feed URL is refused at construction', () => {
    expect(() => new DmgUpdaterPort({ feedUrl: 'https://evil.com/f.json', currentVersion: '1.0.0', userData, exePath: '/x', fetch: vi.fn(), repo: REPO })).toThrow()
    expect(() => new DmgUpdaterPort({ feedUrl: 'https://github.com/evil/r/releases/latest/download/latest-nisso.json', currentVersion: '1.0.0', userData, exePath: '/x', fetch: vi.fn(), repo: REPO })).toThrow()
  })
})

describe('check and download', () => {
  it('not newer: update-not-available, nothing downloaded', async () => {
    for (const current of ['1.4.0', '1.5.0', '2.0.0']) {
      const m = mk({ current })
      expect(await m.port.checkForUpdates()).toBeNull()
      expect(m.names()).toEqual(['checking-for-update', 'update-not-available'])
      expect(m.fetch).toHaveBeenCalledTimes(1)
    }
    expect(listUpdates()).toEqual([])
  })

  it('the version numbers started over: a higher DMG left by an earlier app is neither offered nor kept', async () => {
    fs.mkdirSync(updatesDir(), { recursive: true })
    fs.writeFileSync(path.join(updatesDir(), 'update-9.4.0.dmg'), DMG)
    const m = mk({ current: '1.4.0' })
    expect(await m.port.checkForUpdates()).toBeNull()
    expect(listUpdates()).toEqual([])
    await expect(m.port.quitAndInstall()).rejects.toThrow('no downloaded update')
  })

  it('newer: downloads with progress, verifies, keeps only the final DMG', async () => {
    const m = mk()
    await checkAndDownload(m)
    expect(m.names()[0]).toBe('checking-for-update')
    expect(m.names()[1]).toBe('update-available')
    expect(m.events[1][1]).toMatchObject({ version: '1.4.0', notes: { hu: ['Faster start'], en: ['Faster start'] } })
    const progress = m.events.filter(([e]) => e === 'download-progress').map(([, a]) => (a as { percent: number }).percent)
    expect(progress.length).toBeGreaterThan(2)
    expect(progress.at(-1)).toBe(100)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(m.names().at(-1)).toBe('update-downloaded')
    expect(listUpdates()).toEqual(['update-1.4.0.dmg'])
    expect(fs.readFileSync(path.join(updatesDir(), 'update-1.4.0.dmg'))).toEqual(DMG)
    expect(m.fetch).toHaveBeenLastCalledWith(DMG_URL, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('the engine the new app pins is downloaded before the update counts as ready', async () => {
    const seen: unknown[] = []
    const m = mk({
      lock: { schema: 1, packs: 'new' },
      prepareEngine: async (lock, onPercent) => {
        seen.push(lock)
        expect(m.names()).not.toContain('update-downloaded')
        onPercent(50)
      }
    })
    await checkAndDownload(m)
    expect(seen).toEqual([{ schema: 1, packs: 'new' }])
    expect(m.events).toContainEqual(['download-progress', { percent: 50, part: 'engine' }])
    expect(m.events.at(-1)).toEqual(['update-downloaded', expect.objectContaining({ version: '1.4.0', engineLater: false })])
    // The DMG was mounted read-only for it, and is unmounted again.
    expect(m.calls.filter((c) => c[1] === 'attach').every((c) => c.includes('-readonly'))).toBe(true)
    expect(fs.readdirSync(root).filter((n) => n.startsWith('nisso-update-'))).toEqual([])
  })

  it('an engine that cannot be downloaded, or a DMG without a lock, never holds the app update back', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const o of [{ prepareEngine: async () => Promise.reject(new Error('offline')) }, { lock: null }]) {
      fs.rmSync(userData, { recursive: true, force: true })
      const m = mk(o)
      await checkAndDownload(m)
      expect(m.names()).not.toContain('error')
      expect(m.events.at(-1)).toEqual(['update-downloaded', expect.objectContaining({ engineLater: true })])
      expect(fs.readdirSync(root).filter((n) => n.startsWith('nisso-update-'))).toEqual([])
      // It installs all the same, and the next check still says so.
      await m.port.checkForUpdates()
      expect(m.events.at(-1)).toEqual(['update-downloaded', expect.objectContaining({ engineLater: true })])
      expect(await m.port.quitAndInstall()).toBe('installing')
    }
    quiet.mockRestore()
  })

  it('automatic download off: available only, then downloadUpdate fetches it', async () => {
    const m = mk()
    m.port.autoDownload = false
    await m.port.checkForUpdates()
    expect(m.names()).toEqual(['checking-for-update', 'update-available'])
    expect(m.fetch).toHaveBeenCalledTimes(1)
    await m.port.downloadUpdate()
    expect(m.names().at(-1)).toBe('update-downloaded')
  })

  it('sha256 mismatch: error, no file left', async () => {
    const m = mk({ feed: feedOf({ sha256: 'f'.repeat(64) }) })
    await checkAndDownload(m)
    expect(m.names().at(-1)).toBe('error')
    expect(String(m.events.at(-1)![1])).toMatch(/sha256/)
    expect(listUpdates()).toEqual([])
  })

  it('size mismatch: shorter or longer than the feed says, no file left', async () => {
    const short = mk({ dmg: DMG.subarray(0, 100), feed: feedOf({ sha256: sha(DMG.subarray(0, 100)) }) })
    await checkAndDownload(short)
    expect(String(short.events.at(-1)![1])).toMatch(/size/)
    expect(listUpdates()).toEqual([])
    const long = mk({ dmg: Buffer.concat([DMG, Buffer.from('x')]) })
    await checkAndDownload(long)
    expect(String(long.events.at(-1)![1])).toMatch(/larger/)
    expect(listUpdates()).toEqual([])
  })

  it('a missing or bad signature: the check fails, nothing is downloaded', async () => {
    const tampered = { ...feedOf(), sha256: 'f'.repeat(64) }
    for (const feed of [bareFeed(), feedOf({ signature: 'AAAA' }), tampered]) {
      const m = mk({ feed })
      await expect(m.port.checkForUpdates()).rejects.toThrow(/signature/)
      expect(m.names()).toEqual(['checking-for-update'])
      expect(m.fetch).toHaveBeenCalledTimes(1)
    }
    expect(listUpdates()).toEqual([])
  })

  it('a redirect to another GitHub repo is refused', async () => {
    const m = mk({ dmgRes: { url: 'https://github.com/evil/r/releases/download/v1.4.0/Nisso-1.4.0-arm64.dmg' } })
    await checkAndDownload(m)
    expect(String(m.events.at(-1)![1])).toMatch(/redirected/)
    expect(listUpdates()).toEqual([])
  })

  it('a bad URL host in the feed: the check fails, nothing is fetched', async () => {
    const m = mk({ feed: feedOf({ url: 'https://evil.example/x.dmg' }) })
    await expect(m.port.checkForUpdates()).rejects.toThrow(/url/)
    expect(m.fetch).toHaveBeenCalledTimes(1)
  })

  it('a bad version string in the feed: the check fails', async () => {
    const m = mk({ feed: feedOf({ version: '../../9.9.9' }) })
    await expect(m.port.checkForUpdates()).rejects.toThrow(/version/)
    expect(listUpdates()).toEqual([])
  })

  it('a download redirected off GitHub is refused', async () => {
    const m = mk({ dmgRes: { url: 'https://evil.example/x.dmg' } })
    await checkAndDownload(m)
    expect(String(m.events.at(-1)![1])).toMatch(/redirected/)
    expect(listUpdates()).toEqual([])
  })

  it('an HTTP error on the feed fails the check', async () => {
    const m = mk({ feedRes: { ok: false, status: 404 } })
    await expect(m.port.checkForUpdates()).rejects.toThrow(/404/)
  })

  it('a verified DMG on disk is reused; leftovers of older updates are pruned', async () => {
    fs.mkdirSync(path.join(updatesDir(), 'staging', '1.2.0'), { recursive: true })
    fs.writeFileSync(path.join(updatesDir(), 'update-1.3.0.dmg'), 'old')
    fs.writeFileSync(path.join(updatesDir(), 'update-1.4.0.dmg'), DMG)
    const m = mk()
    await checkAndDownload(m)
    expect(m.fetch).toHaveBeenCalledTimes(1)
    expect(listUpdates()).toEqual(['update-1.4.0.dmg'])
  })
})

describe('install', () => {
  const ready = async (opts: Parameters<typeof mk>[0] = {}) => {
    const m = mk(opts)
    await checkAndDownload(m)
    expect(m.names().at(-1)).toBe('update-downloaded')
    return m
  }

  it('mounts read-only, stages the app, unmounts, then hands over to the detached script and quits', async () => {
    const m = await ready()
    const beforeQuit = vi.fn(() => void m.order.push('beforeQuit'))
    expect(await m.port.quitAndInstall(beforeQuit)).toBe('installing')
    const attach = m.calls.find((c) => c[1] === 'attach')!
    expect(attach.slice(0, 6)).toEqual(['/usr/bin/hdiutil', 'attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint'])
    expect(attach.at(-1)).toBe(path.join(updatesDir(), 'update-1.4.0.dmg'))
    expect(m.calls.some((c) => c[1] === 'detach')).toBe(true)
    const staged = path.join(updatesDir(), 'staging', '1.4.0', 'Nisso.app')
    expect(fs.existsSync(path.join(staged, 'Contents', 'Info.plist'))).toBe(true)
    const script = path.join(updatesDir(), 'install.sh')
    expect(m.spawnDetached).toHaveBeenCalledWith('/bin/sh', [script, '4242', path.join(apps, 'Nisso.app'), staged, path.join(updatesDir(), 'install.log')])
    expect(fs.readFileSync(script, 'utf8')).toBe(INSTALL_SCRIPT)
    expect(fs.statSync(script).mode & 0o777).toBe(0o700)
    expect(m.order).toEqual(['spawn', 'beforeQuit', 'quit'])
    expect(m.openPath).not.toHaveBeenCalled()
    // The temporary mount point is gone.
    expect(fs.readdirSync(root).filter((n) => n.startsWith('nisso-update-'))).toEqual([])
  })

  it('a DMG changed on disk after the download is never installed or opened: it is fetched and verified again', async () => {
    for (const writable of [true, false]) {
      const m = await ready({ writable })
      const file = path.join(updatesDir(), 'update-1.4.0.dmg')
      fs.writeFileSync(file, Buffer.alloc(DMG.length, 'x'))
      const opened: Buffer[] = []
      m.openPath.mockImplementation(async () => (opened.push(fs.readFileSync(file)), ''))
      await m.port.quitAndInstall()
      expect(fs.readFileSync(file)).toEqual(DMG)
      expect(opened).toEqual(writable ? [] : [DMG])

      // ...and when the new copy cannot be fetched, nothing is installed.
      fs.writeFileSync(file, 'tampered')
      m.fetch.mockRejectedValueOnce(new Error('offline'))
      m.calls.length = 0
      m.openPath.mockClear()
      m.spawnDetached.mockClear()
      await expect(m.port.quitAndInstall()).rejects.toThrow(/offline/)
      expect(m.calls).toEqual([])
      expect(m.openPath).not.toHaveBeenCalled()
      expect(m.spawnDetached).not.toHaveBeenCalled()
      fs.rmSync(updatesDir(), { recursive: true, force: true })
    }
  })

  it('unwritable parent folder: the DMG opens for a manual drag, the app keeps running', async () => {
    const m = await ready({ writable: false })
    const beforeQuit = vi.fn()
    expect(await m.port.quitAndInstall(beforeQuit)).toBe('manual')
    expect(m.openPath).toHaveBeenCalledWith(path.join(updatesDir(), 'update-1.4.0.dmg'))
    expect(m.spawnDetached).not.toHaveBeenCalled()
    expect(m.quit).not.toHaveBeenCalled()
    expect(beforeQuit).not.toHaveBeenCalled()
    // Mounted once, after the download, to read the engine lock; nothing was copied.
    expect(m.calls.filter((c) => c[1] === 'attach')).toHaveLength(1)
    expect(m.calls.some((c) => c[0].endsWith('ditto'))).toBe(false)
  })

  it('not running from an .app bundle: manual too', async () => {
    const m = await ready({ exe: '/usr/local/bin/electron' })
    expect(await m.port.quitAndInstall()).toBe('manual')
    expect(m.spawnDetached).not.toHaveBeenCalled()
  })

  it('a DMG with another app or version is refused (and still unmounted)', async () => {
    for (const plist of [{ id: 'com.evil.app' }, { version: '1.3.9' }]) {
      const m = await ready({ plist })
      await expect(m.port.quitAndInstall()).rejects.toThrow()
      expect(m.calls.some((c) => c[1] === 'detach')).toBe(true)
      expect(m.spawnDetached).not.toHaveBeenCalled()
      expect(m.quit).not.toHaveBeenCalled()
    }
  })

  it('an app whose signature does not verify is refused, the app keeps running', async () => {
    const m = await ready({ broken: true })
    await expect(m.port.quitAndInstall()).rejects.toThrow(/sealed resource/)
    expect(m.spawnDetached).not.toHaveBeenCalled()
    expect(m.quit).not.toHaveBeenCalled()
  })

  // Electron's fs takes app.asar for a folder: its recursive rm deletes everything else in the bundle, then fails
  // with ENOTEMPTY. So bundles are only ever deleted by /bin/rm.
  it('staged bundles are deleted by /bin/rm, never by fs', async () => {
    const rm = vi.spyOn(fs.promises, 'rm')
    const m = await ready()
    await m.port.quitAndInstall()
    const staging = path.join(updatesDir(), 'staging')
    expect(m.calls.filter((c) => c[0] === '/bin/rm')).toEqual([
      ['/bin/rm', '-rf', staging],
      ['/bin/rm', '-rf', path.join(staging, '1.4.0')]
    ])
    expect(rm.mock.calls.filter(([p]) => String(p).startsWith(staging))).toEqual([])
    rm.mockRestore()
  })

  it('nothing downloaded: install refuses', async () => {
    const m = mk()
    await expect(m.port.quitAndInstall()).rejects.toThrow(/no downloaded update/)
  })
})

describe.runIf(process.platform === 'darwin')('the install script (real /bin/sh, ditto)', () => {
  /** A pid that has already exited. */
  const deadPid = () => String(spawnSync('/usr/bin/true').pid)
  const app = (dir: string, marker: string) => {
    fs.mkdirSync(path.join(dir, 'Contents', 'MacOS'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Contents', 'Resources'), { recursive: true })
    fs.copyFileSync('/usr/bin/true', path.join(dir, 'Contents', 'MacOS', 'Nisso'))
    fs.writeFileSync(path.join(dir, 'Contents', 'Resources', 'app.asar'), marker)
    fs.writeFileSync(
      path.join(dir, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.nisso.test</string><key>CFBundleExecutable</key><string>Nisso</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>'
    )
    const r = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', dir], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(r.stderr)
  }
  const markerOf = (dir: string) => fs.readFileSync(path.join(dir, 'Contents', 'Resources', 'app.asar'), 'utf8')
  const runScript = (target: string, staged: string, log: string, opener: string) => {
    const script = path.join(root, 'install.sh')
    fs.writeFileSync(script, INSTALL_SCRIPT)
    return spawnSync('/bin/sh', [script, deadPid(), target, staged, log, opener], { encoding: 'utf8' })
  }

  it('swaps the bundle, removes the backup and the staged copy, relaunches the new one', () => {
    const target = path.join(root, 'Apps With Space', 'Nisso.app')
    const staged = path.join(root, 'staging dir', 'Nisso.app')
    app(target, 'old')
    app(staged, 'new')
    const opened = path.join(root, 'opened')
    const opener = path.join(root, 'opener.sh')
    fs.writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > "${opened}"\n`, { mode: 0o755 })
    const r = runScript(target, staged, path.join(root, 'install.log'), opener)
    expect(r.status).toBe(0)
    expect(markerOf(target)).toBe('new')
    expect(fs.existsSync(`${target}.update-old`)).toBe(false)
    expect(fs.existsSync(staged)).toBe(false)
    expect(fs.readFileSync(opened, 'utf8')).toBe(target)
    expect(fs.readFileSync(path.join(root, 'install.log'), 'utf8')).toContain('update: installed')
  })

  it('macOS refuses the first launch after the swap: it is tried again', () => {
    const target = path.join(root, 'Apps', 'Nisso.app')
    const staged = path.join(root, 'staging', 'Nisso.app')
    app(target, 'old')
    app(staged, 'new')
    const tries = path.join(root, 'tries')
    const opener = path.join(root, 'opener.sh')
    fs.writeFileSync(opener, `#!/bin/sh\necho x >> "${tries}"\n[ "$(wc -l < "${tries}")" -ge 2 ]\n`, { mode: 0o755 })
    const r = runScript(target, staged, path.join(root, 'install.log'), opener)
    expect(r.status).toBe(0)
    expect(markerOf(target)).toBe('new')
    expect(fs.readFileSync(tries, 'utf8')).toBe('x\nx\n')
  })

  it('a gutted staged app (only app.asar left) never replaces the installed one', () => {
    const target = path.join(root, 'Apps', 'Nisso.app')
    const staged = path.join(root, 'staging', 'Nisso.app')
    app(target, 'old')
    app(staged, 'new')
    for (const n of ['MacOS', 'Info.plist', '_CodeSignature']) fs.rmSync(path.join(staged, 'Contents', n), { recursive: true })
    const opened = path.join(root, 'opened')
    const opener = path.join(root, 'opener.sh')
    fs.writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > "${opened}"\n`, { mode: 0o755 })
    const r = runScript(target, staged, path.join(root, 'install.log'), opener)
    expect(r.status).toBe(1)
    expect(markerOf(target)).toBe('old')
    expect(fs.existsSync(path.join(target, 'Contents', 'MacOS', 'Nisso'))).toBe(true)
    expect(fs.readFileSync(opened, 'utf8')).toBe(target)
    expect(fs.readFileSync(path.join(root, 'install.log'), 'utf8')).toContain('nothing changed')
  })

  it('a missing staged app leaves the old bundle in place and relaunches it', () => {
    const target = path.join(root, 'Apps', 'Nisso.app')
    app(target, 'old')
    const r = runScript(target, path.join(root, 'missing', 'Nisso.app'), path.join(root, 'install.log'), '/usr/bin/true')
    expect(r.status).toBe(1)
    expect(markerOf(target)).toBe('old')
    expect(fs.existsSync(`${target}.update-old`)).toBe(false)
    expect(fs.readFileSync(path.join(root, 'install.log'), 'utf8')).toContain('nothing changed')
  })
})
