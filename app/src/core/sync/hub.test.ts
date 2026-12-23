// @vitest-environment node
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { fileSecretBox } from '../secret-box'
import { SYNC_PROTOCOL } from '../../shared/sync'
import { hubClient, HubSkew, HubUnreachable } from './client'
import { openDocStore, wireDoc, type DocStore } from './doc-store'
import { createHub, type Hub } from './hub'
import { HUB_DB, openHubStore, SYNC_DIR, type HubStore } from './hub-store'
import { readSelection, SELECTION_FILE, selectionSync } from './machine'
import { hubCheckToken, newPairSecrets, readClientPair, writeClientPair, writeHubPair } from './pair'
import { localTree, shaOf } from './tree'
import { parseVersion, skewOf, syncVersion } from './version'

const dirs: string[] = []
const tmp = (p = 'sync-'): string => {
  const d = fs.mkdtempSync(join(os.tmpdir(), p))
  dirs.push(d)
  return d
}
const servers: http.Server[] = []
const stores: HubStore[] = []
const docStores: DocStore[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
  for (const s of stores.splice(0)) s.close()
  for (const s of docStores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const MAC = '11111111-1111-4111-8111-111111111111'
const VPS = '22222222-2222-4222-8222-222222222222'
const V = syncVersion({ app: '0.3.0', core: 'e-0.23.6-0.9.1-core-3' })

function store(dir = tmp('hub-')): HubStore {
  const s = openHubStore(dir)
  stores.push(s)
  return s
}

/** The hub.db an older Nisso left: platform owners in the `gateway` table, one handover pending. */
function oldHubDb(dir: string): void {
  fs.mkdirSync(join(dir, SYNC_DIR), { recursive: true })
  const db = new DatabaseSync(join(dir, SYNC_DIR, HUB_DB))
  db.exec(`
    CREATE TABLE machines (id TEXT PRIMARY KEY, kind TEXT NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE gateway (profile TEXT NOT NULL, platform TEXT NOT NULL, owner TEXT NOT NULL, epoch INTEGER NOT NULL, pending_to TEXT, pending_at INTEGER, PRIMARY KEY (profile, platform));
    CREATE TABLE active (id INTEGER PRIMARY KEY CHECK (id = 1), machine TEXT NOT NULL, epoch INTEGER NOT NULL);
    INSERT INTO gateway VALUES ('finder', 'telegram', '${MAC}', 3, '${VPS}', 1), ('default', 'discord', '${VPS}', 1, NULL, NULL);
    INSERT INTO active VALUES (1, '${MAC}', 4);
    INSERT INTO machines VALUES ('${MAC}', 'mac', 42);
    PRAGMA user_version = 1;
  `)
  db.close()
}

const gatewayRows = (dir: string): unknown[] => {
  const db = new DatabaseSync(join(dir, SYNC_DIR, HUB_DB))
  try {
    return db.prepare('SELECT profile, platform, owner, epoch, pending_to FROM gateway ORDER BY profile').all()
  } finally {
    db.close()
  }
}

describe('hub store', () => {
  it('remembers when each machine talked to the hub and the selected machine', () => {
    const s = store()
    s.seen(MAC, 'mac', 42)
    expect(s.lastSeen(MAC)).toBe(42)
    expect(s.lastSeen(VPS)).toBeNull()
    expect(s.active()).toBeNull()
    expect(s.setActive(VPS)).toBe(1)
    expect(s.setActive(MAC)).toBe(2)
    expect(s.active()).toEqual({ machine: MAC, epoch: 2 })
  })

  it("an older Nisso's hub.db with platform owners opens without error; the owners are left alone and read by nothing", () => {
    const dir = tmp('hub-')
    oldHubDb(dir)
    const before = gatewayRows(dir)
    const s = store(dir)
    expect(s.lastSeen(MAC)).toBe(42)
    expect(s.active()).toEqual({ machine: MAC, epoch: 4 })
    expect(s.setActive(VPS)).toBe(5)
    expect('owners' in s).toBe(false)
    s.close()
    stores.splice(stores.indexOf(s), 1)
    expect(gatewayRows(dir)).toEqual(before)
  })
})

describe('pairing and versions', () => {
  it('keeps the token only as a hash on the hub and sealed on the Mac', () => {
    const hub = tmp()
    const mac = tmp()
    const secrets = newPairSecrets()
    writeHubPair(hub, fileSecretBox(join(hub, 'secret.key')), { macId: MAC, ...secrets })
    expect(fs.readFileSync(join(hub, SYNC_DIR, 'pair.json'), 'utf8')).not.toContain(secrets.token)
    expect(fs.statSync(join(hub, SYNC_DIR, 'pair.json')).mode & 0o777).toBe(0o600)
    expect(hubCheckToken(hub, secrets.token)).toBe(MAC)
    expect(hubCheckToken(hub, newPairSecrets().token)).toBeNull()
    const box = fileSecretBox(join(mac, 'secret.key'))
    writeClientPair(mac, box, { ...secrets, hubUrl: 'https://vps.example.ts.net', hubId: VPS })
    expect(fs.readFileSync(join(mac, SYNC_DIR, 'pair.bin')).toString('latin1')).not.toContain(secrets.token)
    expect(readClientPair(mac, box)?.hubId).toBe(VPS)
    expect(() => writeHubPair(hub, fileSecretBox(join(hub, 'secret.key')), { macId: MAC, token: 'short', key: secrets.key })).toThrow()
  })

  it('pauses on a protocol or core pack mismatch, not on an app version that differs', () => {
    expect(skewOf(V, { ...V, app: '0.3.1' })).toBeNull()
    expect(skewOf(V, { ...V, core: 'e-0.23.6-0.9.1-core-2' })).toBe('core')
    expect(skewOf(V, { ...V, protocol: SYNC_PROTOCOL + 1 })).toBe('protocol')
    // A Nisso from before the projects: its hub would drop their documents without a word.
    expect(skewOf(V, { ...V, protocol: 1 })).toBe('protocol')
    expect(skewOf(V, { ...V, core: 'none' })).toBeNull()
    expect(parseVersion(JSON.stringify(V))).toEqual(V)
    expect(parseVersion('nope')).toBeNull()
  })
})

/** A hub on a real loopback HTTP server, and a Mac client against it. */
async function rig(o: { macVersion?: typeof V; waiting?: () => number; docs?: boolean; hubDir?: string; trees?: Parameters<typeof createHub>[0]['trees'] } = {}) {
  const hubDir = o.hubDir ?? tmp('hubdata-')
  const macDir = tmp('macdata-')
  const secrets = newPairSecrets()
  writeHubPair(hubDir, fileSecretBox(join(hubDir, 'secret.key')), { macId: MAC, ...secrets })
  const s = store(hubDir)
  const docs = o.docs ? openDocStore(hubDir) : undefined
  if (docs) docStores.push(docs)
  const hub: Hub = createHub({ dataDir: hubDir, self: VPS, store: s, version: () => V, peer: () => MAC, log: () => undefined, waiting: o.waiting, docs, trees: o.trees })
  const server = http.createServer((req, res) => {
    void hub.handle(req, res, (req.url ?? '').split('?')[0]).then((handled) => {
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const client = hubClient({ pair: { ...secrets, hubUrl: `http://127.0.0.1:${port}`, hubId: VPS }, self: MAC, version: () => o.macVersion ?? V })
  /** A raw request as an older Nisso on the Mac sends it. */
  const raw = async (method: string, path: string, body?: unknown, version: typeof V = V): Promise<{ status: number; json: Record<string, unknown> }> => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nisso-sync': secrets.token, 'x-nisso-machine': MAC, 'x-nisso-version': JSON.stringify(version) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    return { status: r.status, json: (await r.json()) as Record<string, unknown> }
  }
  return { hubDir, macDir, store: s, hub, client, secrets, port, docs, raw }
}

describe('hub over HTTP', () => {
  it('serves its side of a shared folder: bytes both ways, only what is expected is replaced', async () => {
    const root = tmp('docs-')
    const bin: string[] = []
    const docs = localTree({ machine: VPS, root: () => root, cacheFile: join(tmp(), 'c.json'), trash: async (p) => (bin.push(p), fs.rmSync(p)), now: () => Date.now() + 60_000, limits: { keepFree: 0 } })
    const r = await rig({ trees: { docs } })
    const t = r.client.tree('docs')
    const data = Buffer.from([0, 255, 200, 10, 0])
    expect(await t.write('Škola/måne.png', data, shaOf(data), null, 1_700_000_000_000)).toBe('ok')
    expect(fs.readFileSync(join(root, 'Škola/måne.png'))).toEqual(data)
    expect(await t.list()).toMatchObject({ files: [{ path: 'Škola/måne.png', sha: shaOf(data), at: 1_700_000_000_000 }] })
    expect(await t.read('Škola/måne.png', shaOf(data))).toEqual(data)
    expect(await t.read('Škola/måne.png', shaOf(Buffer.from('x')))).toBeNull()
    const other = Buffer.from('b')
    expect(await t.write('Škola/måne.png', other, shaOf(other), null, 1)).toBe('changed')
    await expect(t.write('../x', other, shaOf(other), null, 1)).rejects.toBeInstanceOf(HubUnreachable)
    expect(await t.trash('Škola/måne.png', shaOf(other))).toBe(false)
    expect(await t.trash('Škola/måne.png', shaOf(data))).toBe(true)
    expect(bin).toHaveLength(1)
    // An empty file is a file too.
    const none = Buffer.alloc(0)
    expect(await t.write('ures.md', none, shaOf(none), null, 1)).toBe('ok')
    expect(await t.read('ures.md', shaOf(none))).toEqual(none)
    // No apps here, as on an older VPS.
    expect(await r.client.tree('apps').list()).toBeNull()
  })

  it('public path (spec https pairing §6.7): the device session must belong to the sync token\'s Mac', async () => {
    const r = await rig()
    for (const [device, ok] of [[{ machineId: MAC }, true], [{ machineId: VPS }, false], [{ machineId: null }, false], [null, false]] as const) {
      const server = http.createServer((req, res) => void r.hub.handle(req, res, (req.url ?? '').split('?')[0], device))
      servers.push(server)
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      const c = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hubId: VPS }, self: MAC, version: () => V })
      if (ok) expect(await c.active()).toBeNull()
      else await expect(c.active()).rejects.toBeInstanceOf(HubUnreachable)
    }
  })

  it('public path: a Mac that was revoked while its body came changes nothing', async () => {
    const r = await rig()
    let gone = false
    const server = http.createServer((req, res) => void r.hub.handle(req, res, (req.url ?? '').split('?')[0], { machineId: MAC, gone: () => gone }))
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const c = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hubId: VPS }, self: MAC, version: () => V })
    expect(await c.setActive(MAC)).toBe(1)
    gone = true
    await expect(c.setActive(VPS)).rejects.toBeInstanceOf(HubUnreachable)
    expect(r.store.active()).toEqual({ machine: MAC, epoch: 1 })
  })

  it('refuses a wrong token or a machine that is not the paired Mac', async () => {
    const r = await rig()
    const bad = hubClient({ pair: { token: newPairSecrets().token, key: '', hubUrl: `http://127.0.0.1:${r.port}`, hubId: VPS }, self: MAC, version: () => V })
    await expect(bad.active()).rejects.toBeInstanceOf(HubUnreachable)
    const other = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${r.port}`, hubId: VPS }, self: VPS, version: () => V })
    await expect(other.active()).rejects.toBeInstanceOf(HubUnreachable)
    expect(await r.client.active()).toBeNull()
    expect(r.client.clockOffset()).not.toBeNull()
  })

  it('every answer carries the VPS inbox count for the switcher (§10)', async () => {
    let n = 2
    const r = await rig({ waiting: () => n })
    expect(r.client.waiting()).toBeNull()
    await r.client.active()
    expect(r.client.waiting()).toBe(2)
    n = 0
    await r.client.hello()
    expect(r.client.waiting()).toBe(0)
  })

  it("keeps the skew of the Mac's last request, over a restart: the VPS's own cron gate reads it", async () => {
    const r = await rig({ macVersion: { ...V, core: 'e-0.23.6-0.9.1-core-2' } })
    expect(r.store.lastSkew(MAC)).toBeUndefined()
    await r.client.hello()
    expect(r.store.lastSkew(MAC)).toBe('core')
    await r.raw('POST', '/api/sync/hello', {}, { ...V, protocol: 2 })
    expect(r.store.lastSkew(MAC)).toBe('protocol')
    await r.raw('POST', '/api/sync/hello', {})
    expect(r.store.lastSkew(MAC)).toBeNull()
    r.store.close()
    stores.splice(stores.indexOf(r.store), 1)
    expect(store(r.hubDir).lastSkew(MAC)).toBeNull()
  })

  it('a core pack mismatch pauses every route but hello', async () => {
    const r = await rig({ macVersion: { ...V, core: 'e-0.23.6-0.9.1-core-2' } })
    expect((await r.client.hello()).skew).toBe('core')
    await expect(r.client.active()).rejects.toBeInstanceOf(HubSkew)
  })

  it("a Mac on sync protocol 2 (before job homes) is paused on every route but hello, its gateway routes too; the old gateway table is left alone", async () => {
    const hubDir = tmp('hubdata-')
    oldHubDb(hubDir)
    const before = gatewayRows(hubDir)
    const r = await rig({ hubDir })
    const old = { ...V, protocol: 2 }
    const hello = await r.raw('POST', '/api/sync/hello', {}, old)
    expect(hello).toEqual({ status: 200, json: expect.objectContaining({ skew: 'protocol' }) })
    for (const [method, path, body] of [['GET', '/api/sync/gateway'], ['POST', '/api/sync/gateway/claim', { profile: 'finder', platform: 'slack' }], ['GET', '/api/sync/active'], ['POST', '/api/sync/active', { to: 'hub' }], ['GET', '/api/sync/changes?since=0']] as const)
      expect(await r.raw(method, path, body, old)).toEqual({ status: 409, json: expect.objectContaining({ error: 'skew', skew: 'protocol' }) })
    expect(r.store.active()).toEqual({ machine: MAC, epoch: 4 })
    // An updated Mac does not ask them; were it to, there are none.
    expect((await r.raw('GET', '/api/sync/gateway')).status).toBeGreaterThanOrEqual(404)
    r.store.close()
    stores.splice(stores.indexOf(r.store), 1)
    expect(gatewayRows(hubDir)).toEqual(before)
  })
})

describe('the selected machine (only what the switcher shows: nothing moves with it)', () => {
  it('a switch on the Mac sets the selection on the hub and asks no gateway route', async () => {
    const r = await rig()
    const paths: string[] = []
    const spy = (async (url: string | URL | Request, init?: RequestInit) => {
      paths.push(new URL(String(url)).pathname)
      return fetch(url, init)
    }) as typeof fetch
    const client = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${r.port}`, hubId: VPS }, self: MAC, version: () => V, fetch: spy })
    const sync = selectionSync({ dataDir: r.macDir, self: MAC, hub: client, log: () => undefined })
    await sync.pass()
    expect(await sync.switchTo(VPS)).toBe('moved')
    expect(r.store.active()?.machine).toBe(VPS)
    expect(sync.active()).toBe(VPS)
    expect(sync.selection()).toEqual({ machine: VPS, epoch: 1 })
    expect(await sync.switchTo(MAC)).toBe('moved')
    expect(sync.selection()).toEqual({ machine: MAC, epoch: 2 })
    expect(paths.filter((p) => p.includes('/gateway'))).toEqual([])
  })

  it("an older Mac's cache with platform owners is read without error; the owners are dropped at the next pass", async () => {
    const r = await rig()
    r.store.setActive(VPS)
    const syncDir = join(r.macDir, SYNC_DIR)
    fs.mkdirSync(syncDir, { recursive: true })
    const owners = [{ profile: 'finder', platform: 'telegram', owner: VPS, epoch: 3, pendingTo: null }]
    fs.writeFileSync(join(syncDir, SELECTION_FILE), JSON.stringify({ owners, forced: owners, at: 1, active: MAC, activeEpoch: 7, forcedActive: null }))
    const sync = selectionSync({ dataDir: r.macDir, self: MAC, hub: r.client, log: () => undefined })
    expect(sync.selection()).toEqual({ machine: MAC, epoch: 7 })
    const st = await sync.pass()
    expect(st).toMatchObject({ reachable: true, skew: null })
    expect(sync.selection()).toEqual({ machine: VPS, epoch: 1 })
    const file = JSON.parse(fs.readFileSync(join(syncDir, SELECTION_FILE), 'utf8')) as Record<string, unknown>
    expect(file.owners).toBeUndefined()
    expect(file.forced).toBeUndefined()
    // Garbage in the file is no selection, not an error.
    fs.writeFileSync(join(syncDir, SELECTION_FILE), '{nope')
    expect(readSelection(syncDir)).toEqual({ at: 0, active: null, activeEpoch: null })
  })

  it('the hub is down: a switch asks nothing and remembers nothing to set later (it only changes what this Mac shows)', async () => {
    const r = await rig()
    r.store.setActive(VPS)
    const syncDir = join(r.macDir, SYNC_DIR)
    fs.mkdirSync(syncDir, { recursive: true })
    fs.writeFileSync(join(syncDir, SELECTION_FILE), JSON.stringify({ at: 1, active: VPS, activeEpoch: 1 }))
    const down = hubClient({ pair: { ...r.secrets, hubUrl: 'http://127.0.0.1:9', hubId: VPS }, self: MAC, version: () => V, timeoutMs: 500 })
    const offline = selectionSync({ dataDir: r.macDir, self: MAC, hub: down, log: () => undefined })
    expect(await offline.switchTo(MAC)).toBe('moved')
    expect(await offline.switchTo(VPS)).toBe('moved')
    expect(offline.selection()).toEqual({ machine: VPS, epoch: 1 })
    expect(JSON.parse(fs.readFileSync(join(syncDir, SELECTION_FILE), 'utf8'))).toEqual({ at: 1, active: VPS, activeEpoch: 1 })
    const online = selectionSync({ dataDir: r.macDir, self: MAC, hub: r.client, log: () => undefined })
    await online.pass()
    expect(r.store.active()).toEqual({ machine: VPS, epoch: 1 })
  })

  it("an older Mac's offline switch back (forcedActive) is not taken up: the hub's selection stays", async () => {
    const r = await rig()
    r.store.setActive(VPS)
    const syncDir = join(r.macDir, SYNC_DIR)
    fs.mkdirSync(syncDir, { recursive: true })
    fs.writeFileSync(join(syncDir, SELECTION_FILE), JSON.stringify({ at: 1, active: VPS, activeEpoch: 1, forcedActive: MAC }))
    const sync = selectionSync({ dataDir: r.macDir, self: MAC, hub: r.client, log: () => undefined })
    expect(sync.selection()).toEqual({ machine: VPS, epoch: 1 })
    expect(sync.active()).toBe(VPS)
    await sync.pass()
    expect(r.store.active()).toEqual({ machine: VPS, epoch: 1 })
    expect(JSON.parse(fs.readFileSync(join(syncDir, SELECTION_FILE), 'utf8'))).not.toHaveProperty('forcedActive')
  })
})

describe('config routes over HTTP (§5.5)', () => {
  it('push, changes, history, restore and Mac-only places go through the paired client; a clock ahead is clamped', async () => {
    const r = await rig({ docs: true })
    const b64 = (t: string) => Buffer.from(t).toString('base64')
    const sha = (t: string) => createHash('sha256').update(t).digest('hex')
    const pushed = await r.client.push(Date.now() + 3_600_000, [{ path: 'bot/default/SOUL.md', baseRev: 0, sha256: sha('a'), content: b64('a') }], [])
    expect(pushed.revs['bot/default/SOUL.md']).toBe(1)
    expect(r.docs!.doc('bot/default/SOUL.md')!.editedAt).toBeLessThanOrEqual(Date.now() + 1000)
    await r.client.push(Date.now(), [{ path: 'bot/default/SOUL.md', baseRev: 1, sha256: sha('b'), content: b64('b') }], [])
    const ch = await r.client.changes(0)
    expect(ch.changes.map((c) => [c.path, c.kind, c.rev])).toEqual([['bot/default/SOUL.md', 'put', 2]])
    expect(Buffer.from(ch.changes[0].content!, 'base64').toString()).toBe('b')
    const h = await r.client.history('bot/default/SOUL.md')
    expect(h.map((x) => x.rev)).toContain(1)
    expect(await r.client.restore('bot/default/SOUL.md', 1)).toBe(3)
    expect(r.docs!.doc('bot/default/SOUL.md')!.content.toString()).toBe('a')
    await r.client.setMcpPlace('default', 'agenda', 'here')
    expect(await r.client.mcpPlaces()).toEqual([{ profile: 'default', server: 'agenda', place: MAC }])
    // a path outside the logical doc space is dropped
    await r.client.push(Date.now(), [{ path: '../../etc/passwd', baseRev: 0, sha256: sha('x'), content: b64('x') }], [])
    expect(r.docs!.doc('../../etc/passwd')).toBeNull()
    expect(await r.client.doc('bot/default/SOUL.md')).toEqual(wireDoc(r.docs!.doc('bot/default/SOUL.md')))
    expect(await r.client.doc('bot/default/none')).toBeNull()
    expect(typeof r.client.now()).toBe('number')
  })
})

describe('B4: both machines saving the same config.yaml while apart is not a conflict', () => {
  const file = (text: string, baseRev: number) => {
    const b = Buffer.from(text)
    return { path: 'bot/default/config.yaml', baseRev, sha256: createHash('sha256').update(b).digest('hex'), content: b.toString('base64') }
  }
  const open = () => {
    const s = openDocStore(tmp('docs-'))
    docStores.push(s)
    return s
  }
  const base = 'model:\n  default: m\nauth:\n  adopt_external_logins: false\nplatforms:\n  telegram:\n    token: t\n'
  // The trial's two saves after the channels cleanup: the VPS's, then the Mac's, whose engine also wrote its schema
  // version and put `auth` last.
  const vps = 'model:\n  default: m\nauth:\n  adopt_external_logins: false\nplatforms: {}\n'
  const mac = 'model:\n  default: m\nplatforms: {}\n_config_version: 56\nauth:\n  adopt_external_logins: false\n'

  it('the same settings in another key order (and the engine\'s schema version) raise no conflict; the later save is kept', () => {
    const s = open()
    s.push(MAC, 1, [file(base, 0)])
    s.push(VPS, 2, [file(vps, 1)])
    const r = s.push(MAC, 3, [file(mac, 1)])
    expect(r.conflicts).toEqual([])
    expect(s.conflictsSince(0)).toEqual([])
    expect(s.doc('bot/default/config.yaml')!.content.toString()).toBe(mac)
    expect(r.revs['bot/default/config.yaml']).toBe(3)
  })

  it("the app's own pin of a side task on one machine only is no conflict; two different ones are", () => {
    const pin = (m: string) => `auxiliary:\n  nisso_hindsight:\n    provider: p\n    model: ${m}\n`
    const s = open()
    s.push(MAC, 1, [file(base, 0)])
    s.push(VPS, 2, [file(vps, 1)])
    expect(s.push(MAC, 3, [file(mac + pin('a'), 1)]).conflicts).toEqual([])
    const t = open()
    t.push(MAC, 1, [file(base, 0)])
    t.push(VPS, 2, [file(vps + pin('b'), 1)])
    expect(t.push(MAC, 3, [file(mac + pin('a'), 1)]).conflicts).toHaveLength(1)
  })

  it('a new VPS wrote what the app sets at the start, the Mac has not yet: no conflict', () => {
    const s = open()
    s.push(VPS, 1, [file('model:\n  default: m\nauth:\n  adopt_external_logins: false\n', 0)])
    expect(s.push(MAC, 2, [file('model:\n  default: m\n', 0)]).conflicts).toEqual([])
  })

  it('an older save with the same settings: no conflict either, the current one stays', () => {
    const s = open()
    s.push(MAC, 1, [file(base, 0)])
    s.push(VPS, 5, [file(vps, 1)])
    expect(s.push(MAC, 3, [file(mac, 1)]).conflicts).toEqual([])
    expect(s.doc('bot/default/config.yaml')!.content.toString()).toBe(vps)
  })

  it.each([
    ['enabled: "on"\n', 'enabled: on\n'],
    ['mode: 755\n', 'mode: 0755\n'],
    ['flag: "yes"\n', 'flag: yes\n']
  ])('read as the engine reads it (YAML 1.1): %j and %j differ, a conflict', (a, b) => {
    const s = open()
    s.push(MAC, 1, [file(base, 0)])
    s.push(VPS, 2, [file(base + a, 1)])
    expect(s.push(MAC, 3, [file(base + b, 1)]).conflicts).toHaveLength(1)
  })

  it('B6: both machines giving a job its first home at once is no conflict; the hub keeps the tie-break winner (the Mac)', () => {
    const s = open()
    const path = 'bot/default/cron/3e80d68c7f7a.json'
    const job = (o: Record<string, unknown>) => JSON.stringify({ name: 'Bot job', paused: false, schedule: 'every 1m', ...o })
    const doc = (text: string, baseRev: number) => ({ ...file(text, baseRev), path })
    s.push(VPS, 1, [doc(job({}), 0)])
    // The VPS stamps its home first, then the Mac (which ran it by the old rule) pushes its own on the same base.
    s.push(VPS, 2, [doc(job({ home: 'vps', homeEpoch: 0 }), 1)])
    expect(s.push(MAC, 3, [doc(job({ home: 'mac', homeEpoch: 0 }), 1)]).conflicts).toEqual([])
    expect(JSON.parse(s.doc(path)!.content.toString())).toMatchObject({ home: 'mac', homeEpoch: 0 })
    // The other order: the Mac's stamp stays.
    const t = open()
    t.push(VPS, 1, [doc(job({}), 0)])
    t.push(MAC, 2, [doc(job({ home: 'mac', homeEpoch: 0 }), 1)])
    expect(t.push(VPS, 3, [doc(job({ home: 'vps', homeEpoch: 0 }), 1)]).conflicts).toEqual([])
    expect(JSON.parse(t.doc(path)!.content.toString())).toMatchObject({ home: 'mac' })
    expect([...s.conflictsSince(0), ...t.conflictsSince(0)]).toEqual([])
    // An edit of the job itself on both machines is still a conflict.
    expect(t.push(VPS, 4, [doc(job({ name: 'Renamed', home: 'mac', homeEpoch: 0 }), 1)]).conflicts).toHaveLength(1)
  })

  it('B8: a machine never conflicts with itself, and a single-writer doc (cronlast-<machine>.json) never records a conflict', () => {
    const s = open()
    const doc = (path: string, text: string, baseRev: number) => ({ ...file(text, baseRev), path })
    s.push(MAC, 1, [doc('bot/default/cronlast-mac.json', '{"a":1}', 0)])
    s.push(MAC, 2, [doc('bot/default/cronlast-mac.json', '{"a":2}', 1)])
    expect(s.push(MAC, 3, [doc('bot/default/cronlast-mac.json', '{"a":3}', 1)]).conflicts).toEqual([])
    expect(s.push(MAC, 4, [doc('bot/default/SOUL.md', 'x', 0)]).conflicts).toEqual([])
    s.push(MAC, 5, [doc('bot/default/SOUL.md', 'y', 1)])
    expect(s.push(MAC, 6, [doc('bot/default/SOUL.md', 'z', 1)]).conflicts).toEqual([])
    // The VPS sends the Mac's doc on as it came, maybe late: still no conflict on the Mac's own doc.
    expect(s.push(VPS, 7, [doc('bot/default/cronlast-mac.json', '{"a":2}', 2)]).conflicts).toEqual([])
    expect(s.conflictsSince(0)).toEqual([])
    expect(s.doc('bot/default/cronlast-mac.json')!.content.toString()).toBe('{"a":3}')
  })

  it('M-B8a: the writer\'s own newer cronlast doc is written over a copy the other machine sent on; an older copy sent on is not', () => {
    const s = open()
    const cl = (runs: Record<string, number>, baseRev: number) => ({ ...file(JSON.stringify({ by: 'mac', runs }), baseRev), path: 'bot/default/cronlast-mac.json' })
    s.push(MAC, 1, [cl({ a: 1 }, 0)])
    // The VPS sent the Mac's doc on (the row is the VPS's now).
    s.push(VPS, 2, [cl({ a: 1, b: 1 }, 1)])
    // The Mac, from an older base, with newer runs: written, no conflict, the Mac's rev is the new one.
    const r = s.push(MAC, 3, [cl({ a: 2, b: 1 }, 1)])
    expect(r.conflicts).toEqual([])
    expect(r.revs['bot/default/cronlast-mac.json']).toBe(3)
    expect(JSON.parse(s.doc('bot/default/cronlast-mac.json')!.content.toString())).toEqual({ by: 'mac', runs: { a: 2, b: 1 } })
    // An older copy sent on late: the newer one stays.
    expect(s.push(VPS, 4, [cl({ a: 1, b: 1 }, 2)]).conflicts).toEqual([])
    expect(JSON.parse(s.doc('bot/default/cronlast-mac.json')!.content.toString())).toEqual({ by: 'mac', runs: { a: 2, b: 1 } })
    expect(s.conflictsSince(0)).toEqual([])
  })

  it('a real difference is still a conflict', () => {
    const s = open()
    s.push(MAC, 1, [file(base, 0)])
    s.push(VPS, 2, [file(vps, 1)])
    const r = s.push(MAC, 3, [file(mac.replace('default: m', 'default: other'), 1)])
    expect(r.conflicts).toHaveLength(1)
    // Other docs keep the byte rule: a SOUL.md that differs is a conflict.
    const soul = (t: string, b: number) => ({ ...file(t, b), path: 'bot/default/SOUL.md', sha256: createHash('sha256').update(t).digest('hex') })
    s.push(MAC, 4, [soul('a: 1\nb: 2\n', 0)])
    s.push(VPS, 5, [soul('a: 1\nb: 3\n', 1)])
    expect(s.push(MAC, 6, [soul('b: 2\na: 1\n', 1)]).conflicts).toHaveLength(1)
  })
})


describe('an older hub (the Mac updated first)', () => {
  it('is remembered from its hello, kept while it cannot be reached and over a restart, and forgotten once it speaks this protocol', async () => {
    const dir = tmp('older-')
    let hello: { skew: 'protocol' | null; version: { protocol: number; app: string; core: string } } | 'down' = { skew: 'protocol', version: { protocol: SYNC_PROTOCOL - 1, app: '0.1.3', core: 'c' } }
    const hub = {
      hello: async () => {
        if (hello === 'down') throw new HubUnreachable('down')
        return { ...hello, hub: VPS }
      },
      active: async () => ({ machine: VPS, epoch: 2 }),
      setActive: async () => 2
    } as unknown as Parameters<typeof selectionSync>[0]['hub']
    const sync = selectionSync({ dataDir: dir, self: MAC, hub, log: () => undefined })
    await sync.pass()
    expect(sync.state().skew).toBe('protocol')
    expect(sync.hubOlder()).toBe(true)
    hello = 'down'
    await sync.pass()
    expect(selectionSync({ dataDir: dir, self: MAC, hub, log: () => undefined }).hubOlder()).toBe(true)
    // A newer hub is not "older": this Mac is the one to update.
    hello = { skew: 'protocol', version: { protocol: SYNC_PROTOCOL + 1, app: '9', core: 'c' } }
    await sync.pass()
    expect(sync.hubOlder()).toBe(false)
    hello = { skew: null, version: { protocol: SYNC_PROTOCOL, app: '0.1.4', core: 'c' } }
    await sync.pass()
    expect(sync.hubOlder()).toBe(false)
    expect(sync.selection()).toEqual({ machine: VPS, epoch: 2 })
  })
})
