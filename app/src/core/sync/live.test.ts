// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppsService } from '../../main/apps/service'
import { createDesktopInstaller } from '../../main/apps/desktop'
import { tMain } from '../../main/i18n'
import { StateFile } from '../../main/state-file'
import { fileSecretBox } from '../secret-box'
import { hubClient } from './client'
import { createHub } from './hub'
import { openHubStore } from './hub-store'
import { askService, liveQueue, liveWorker, readLiveAsk, type LiveQueue } from './live'
import { newPairSecrets, writeHubPair } from './pair'
import { syncVersion } from './version'

const MAC = '11111111-1111-4111-8111-111111111111'
const VPS = '22222222-2222-4222-8222-222222222222'
const V = syncVersion({ app: '0.3.0', core: 'e-0.23.6-0.9.1-core-3' })
const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const u of undo.splice(0).reverse()) await u()
})
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'nisso-live-')))
  undo.push(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
async function listen(h: http.RequestListener): Promise<number> {
  const s = http.createServer(h)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  undo.push(() => new Promise((r) => (s.closeAllConnections(), s.close(r))))
  return (s.address() as { port: number }).port
}

async function machine() {
  const d = tmp()
  const home = join(d, 'home')
  fs.mkdirSync(join(home, 'profiles/seo/site'), { recursive: true })
  fs.writeFileSync(join(home, 'profiles/seo/site/index.html'), 'x')
  const apps = new AppsService({ dir: join(d, 'pa'), file: new StateFile(join(d, 'a.json')), engineHome: home, port0: true, createWindow: vi.fn() as never, openExternal: vi.fn(), inbox: { upsertExternal: vi.fn(() => true) }, desktop: createDesktopInstaller({ appsDir: join(d, 'Applications') } as never) })
  await apps.start()
  undo.push(() => apps.stop())
  return apps
}

/** Both machines with their real servers; `from` has published `live`, and the other one has its record. */
async function pair(from: 'mac' | 'vps') {
  const seen: { method?: string; url?: string; body: string; headers: http.IncomingHttpHeaders }[] = []
  const port = await listen((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      seen.push({ method: req.method, url: req.url, body, headers: req.headers })
      if (req.url === '/hang') return
      res.writeHead(req.url === '/bad' ? 500 : 200, { 'content-type': 'application/json', 'set-cookie': 'a=b' }).end(req.url === '/big' ? '€'.repeat(3_000_000) : '{"ok":1}')
    })
  })
  const mac = await machine()
  const vps = await machine()
  const [here, there] = from === 'mac' ? [mac, vps] : [vps, mac]
  await here.publish({ profile: 'seo', path: 'site', title: 'Live', slug: 'live', service: port })
  fs.cpSync(here.store.versionDir('live', 1), there.store.versionDir('live', 1), { recursive: true })
  await there.store.put(here.store.get('live')!, () => true)

  const dir = tmp()
  const secrets = newPairSecrets()
  writeHubPair(dir, fileSecretBox(join(dir, 'secret.key')), { macId: MAC, ...secrets })
  const store = openHubStore(dir)
  undo.push(() => store.close())
  const queue: LiveQueue = liveQueue({ goneMs: 200 })
  const hub = createHub({ dataDir: dir, self: VPS, store, version: () => V, log: () => undefined, live: { queue, serve: (a) => vps.serveLive(a) } })
  const hubPort = await listen((req, res) => void hub.handle(req, res, (req.url ?? '').split('?')[0]))
  const client = hubClient({ pair: { ...secrets, hubUrl: `http://127.0.0.1:${hubPort}`, hubId: VPS }, self: MAC, version: () => V })
  vps.setOther(queue.ask)
  mac.setOther(client.live.ask)
  const worker = liveWorker({ hub: client.live, serve: (a) => mac.serveLive(a), retryMs: 20 })
  undo.push(() => (worker.stop(), queue.stop()))
  return { mac, vps, here, there, seen, worker, queue, url: there.urlFor('live')! }
}

describe.each(['mac', 'vps'] as const)('live data of an app whose service runs on the %s', (from) => {
  let t: Awaited<ReturnType<typeof pair>>
  beforeEach(async () => {
    t = await pair(from)
    t.worker.start()
    if (from === 'mac') await vi.waitFor(async () => expect((await fetch(`${t.url}_live/first`)).status).toBe(200))
    t.seen.length = 0
  })

  it('reaches the page on the other machine, and nothing of the page but the request goes', async () => {
    const r = await fetch(`${t.url}_live/refresh?full=1`, { method: 'POST', body: '{"a":"€"}', headers: { 'content-type': 'application/json', cookie: 'secret=1', authorization: 'Bearer x' } })
    expect([r.status, await r.json()]).toEqual([200, { ok: 1 }])
    expect(r.headers.get('set-cookie')).toBeNull()
    expect(r.headers.get('content-security-policy')).toContain("connect-src 'self'")
    expect(t.seen).toMatchObject([{ method: 'POST', url: '/refresh?full=1', body: '{"a":"€"}' }])
    expect(t.seen[0].headers).not.toHaveProperty('cookie')
    expect(t.seen[0].headers).not.toHaveProperty('authorization')
    expect((await fetch(`${t.url}v1/_live/bad`)).status).toBe(500)
    expect((await (await fetch(`${t.url}_live/big`)).text()).length).toBe(3_000_000)
  })

  it('several at once, one that hangs holds up no other', async () => {
    const stop = new AbortController()
    const hung = fetch(`${t.url}_live/hang`, { signal: stop.signal }).catch(() => null)
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`${t.url}_live/n${i}`).then((r) => r.status)))
    expect(all).toEqual([200, 200, 200, 200, 200, 200])
    stop.abort()
    await hung
  })

  it('only what was published there is asked: no other app, port or version', async () => {
    const v = t.here.store.get('live')!.versions[0]
    const ask = { slug: 'live', createdAt: v.createdAt, method: 'GET' as const, path: '/' }
    expect(await t.here.serveLive(ask)).toMatchObject({ status: 200 })
    expect(await t.here.serveLive({ ...ask, slug: 'other' })).toBeNull()
    expect(await t.here.serveLive({ ...ask, createdAt: v.createdAt + 1 })).toBeNull()
    // Never passed on: the machine that only has the copy asks nobody for a third.
    expect(await t.there.serveLive(ask)).toBeNull()
    expect((await fetch(`${t.url}_live/x`, { headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })
})

it('the Mac is away: the page on the VPS is told at once', async () => {
  const t = await pair('mac')
  const at = Date.now()
  const r = await fetch(`${t.url}_live/refresh`, { method: 'POST' })
  expect([r.status, await r.text()]).toEqual([502, tMain('errors.apps.serviceAway')])
  expect(Date.now() - at).toBeLessThan(2000)
})

it('a Mac that went while it was asking counts as away', async () => {
  const q = liveQueue()
  const gone = new AbortController()
  const next = q.next(5000, gone.signal)
  gone.abort()
  expect(await next).toBeNull()
  expect(await q.ask({ slug: 'a', createdAt: 1, method: 'GET', path: '/' })).toBeNull()
})

it('a VPS that does not know this is asked rarely; one that fails is asked again', async () => {
  const next = vi.fn(async (): Promise<null | 'old'> => 'old')
  const old = liveWorker({ hub: { next, ask: vi.fn(), answer: vi.fn() }, serve: vi.fn(), oldMs: 10_000, retryMs: 1 })
  old.start()
  await new Promise((r) => setTimeout(r, 50))
  expect(next).toHaveBeenCalledTimes(1)
  old.stop()
  const failing = vi.fn(async (): Promise<null> => { throw new Error('x') })
  const w = liveWorker({ hub: { next: failing, ask: vi.fn(), answer: vi.fn() }, serve: vi.fn(), retryMs: 1 })
  w.start()
  await vi.waitFor(() => expect(failing.mock.calls.length).toBeGreaterThan(2))
  w.stop()
})

it('refuses a request that is not one, and a service that never ends', async () => {
  const ok = { slug: 'a', createdAt: 1, method: 'GET', path: '/x?y=1' }
  expect(readLiveAsk(ok)).toEqual(ok)
  for (const bad of [{ path: 'http://x/' }, { path: '/a\r\nx: y' }, { path: '/a b' }, { method: 'DELETE' }, { slug: '../a' }, { type: 'a\nb' }, { createdAt: '1' }]) expect(readLiveAsk({ ...ok, ...bad })).toBeNull()
  const port = await listen((_q, res) => void res.writeHead(200).write('x'))
  expect(await askService(port, { slug: 'a', createdAt: 1, method: 'GET', path: '/' }, 100)).toBeNull()
})
