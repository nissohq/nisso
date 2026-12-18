// @vitest-environment node
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileSecretBox } from '../secret-box'
import { SYNC_PROTOCOL, type GatewayOwner } from '../../shared/sync'
import { hubClient, HubSkew, HubUnreachable } from './client'
import {
  configPlatforms,
  disableInConfig,
  gateConfigs,
  moveGateway,
  readOwnerCache,
  readPairingFiles,
  reconcileGateways,
  writeOwnerCache,
  writePairingFiles,
  type LocalGateway,
  type PairingFile
} from './gateway'
import { openDocStore, wireDoc, type DocStore } from './doc-store'
import { createHub, type Hub } from './hub'
import { openHubStore, SYNC_DIR, type HubStore } from './hub-store'
import { gatewayStartGate, gatewaySync } from './machine'
import { hubCheckToken, newPairSecrets, readClientPair, writeClientPair, writeHubPair } from './pair'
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

/** A machine's platforms in memory, with the pairing files of a fake profile home. */
function fakeLocal(platforms: { profile: string; platform: string; enabled: boolean }[], home = tmp('home-')) {
  const calls: string[] = []
  const local: LocalGateway = {
    list: async () => platforms.map((p) => ({ ...p })),
    setEnabled: async (profile, platform, on) => {
      calls.push(`${profile}/${platform}=${on}`)
      const p = platforms.find((x) => x.profile === profile && x.platform === platform)
      if (p) p.enabled = on
      else platforms.push({ profile, platform, enabled: on })
    },
    readPairing: (profile, platform) => readPairingFiles(join(home, profile), platform),
    writePairing: (profile, platform, files) => writePairingFiles(join(home, profile), platform, files)
  }
  return { local, calls, platforms, home }
}

function store(): HubStore {
  const s = openHubStore(tmp('hub-'))
  stores.push(s)
  return s
}

describe('hub store', () => {
  it('claims once, hands over with epochs, and refuses stale epochs', () => {
    const s = store()
    expect(s.claim('finder', 'telegram', MAC)).toEqual({ profile: 'finder', platform: 'telegram', owner: MAC, epoch: 1, pendingTo: null })
    expect(s.claim('finder', 'telegram', VPS).owner).toBe(MAC)
    expect(s.askHandover('finder', 'telegram', VPS, 0)).toBeNull()
    expect(s.askHandover('finder', 'telegram', VPS, 1)?.pendingTo).toBe(VPS)
    expect(s.commit('finder', 'telegram', VPS, 1)).toEqual({ profile: 'finder', platform: 'telegram', owner: VPS, epoch: 2, pendingTo: null })
    expect(s.commit('finder', 'telegram', MAC, 1)).toBeNull()
    s.renameProfile('finder', 'researcher')
    expect(s.owners().map((o) => o.profile)).toEqual(['researcher'])
    s.seen(MAC, 'mac', 42)
    expect(s.lastSeen(MAC)).toBe(42)
    expect(s.lastSeen(VPS)).toBeNull()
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

describe('config.yaml start gate', () => {
  it('switches off only the platforms another machine owns, keeping comments', () => {
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles', 'finder'), { recursive: true })
    fs.writeFileSync(join(home, 'config.yaml'), '# main bot\nmodel: x\nplatforms:\n  telegram:\n    enabled: true # mine\n  discord:\n    enabled: true\n')
    fs.writeFileSync(join(home, 'profiles', 'finder', 'config.yaml'), 'platforms:\n  telegram:\n    enabled: true\n')
    expect(configPlatforms(home)).toEqual(['telegram', 'discord'])
    const owners: GatewayOwner[] = [
      { profile: 'default', platform: 'telegram', owner: VPS, epoch: 2, pendingTo: null },
      { profile: 'default', platform: 'discord', owner: MAC, epoch: 1, pendingTo: null },
      { profile: 'finder', platform: 'telegram', owner: MAC, epoch: 1, pendingTo: null }
    ]
    const stopped = gateConfigs([{ profile: 'default', home }, { profile: 'finder', home: join(home, 'profiles', 'finder') }], owners, MAC)
    expect(stopped).toEqual([{ profile: 'default', platform: 'telegram' }])
    const text = fs.readFileSync(join(home, 'config.yaml'), 'utf8')
    expect(text).toContain('# main bot')
    expect(configPlatforms(home)).toEqual(['discord'])
    expect(fs.readFileSync(join(home, 'profiles', 'finder', 'config.yaml'), 'utf8')).toContain('enabled: true')
    // Idempotent.
    expect(disableInConfig(home, ['telegram'])).toBe(false)
  })

  it('pairing files: only <dir>/<platform>-approved.json names are written', () => {
    const home = tmp()
    const files: PairingFile[] = [
      { rel: 'platforms/pairing/telegram-approved.json', content: '{"1":{}}' },
      { rel: '../evil', content: 'x' },
      { rel: 'platforms/pairing/discord-approved.json', content: '{}' }
    ]
    writePairingFiles(home, 'telegram', files)
    expect(readPairingFiles(home, 'telegram')).toEqual([files[0]])
    expect(fs.existsSync(join(home, '..', 'evil'))).toBe(false)
    expect(fs.existsSync(join(home, 'platforms/pairing/discord-approved.json'))).toBe(false)
  })
})

/** A hub on a real loopback HTTP server, and a Mac client against it. */
async function rig(o: { vpsPlatforms?: { profile: string; platform: string; enabled: boolean }[]; macVersion?: typeof V; waiting?: () => number; docs?: boolean } = {}) {
  const hubDir = tmp('hubdata-')
  const macDir = tmp('macdata-')
  const secrets = newPairSecrets()
  writeHubPair(hubDir, fileSecretBox(join(hubDir, 'secret.key')), { macId: MAC, ...secrets })
  const s = openHubStore(hubDir)
  stores.push(s)
  const vps = fakeLocal(o.vpsPlatforms ?? [])
  const docs = o.docs ? openDocStore(hubDir) : undefined
  if (docs) docStores.push(docs)
  const hub: Hub = createHub({ dataDir: hubDir, self: VPS, store: s, local: vps.local, version: () => V, peer: () => MAC, log: () => undefined, waiting: o.waiting, docs })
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
  return { hubDir, macDir, store: s, hub, vps, client, secrets, port, docs }
}

describe('hub over HTTP', () => {
  it('public path (spec https pairing §6.7): the device session must belong to the sync token\'s Mac', async () => {
    const r = await rig()
    for (const [device, ok] of [[{ machineId: MAC }, true], [{ machineId: VPS }, false], [{ machineId: null }, false], [null, false]] as const) {
      const server = http.createServer((req, res) => void r.hub.handle(req, res, (req.url ?? '').split('?')[0], device))
      servers.push(server)
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      const c = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hubId: VPS }, self: MAC, version: () => V })
      if (ok) expect(await c.owners()).toEqual([])
      else await expect(c.owners()).rejects.toBeInstanceOf(HubUnreachable)
    }
  })

  it('public path: a Mac that was revoked while its body came changes nothing', async () => {
    const r = await rig()
    let gone = false
    const server = http.createServer((req, res) => void r.hub.handle(req, res, (req.url ?? '').split('?')[0], { machineId: MAC, gone: () => gone }))
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const c = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hubId: VPS }, self: MAC, version: () => V })
    const claim = () => c.claim('work', 'telegram')
    await claim()
    expect(r.store.owner('work', 'telegram')?.owner).toBe(MAC)
    gone = true
    await expect(c.claim('work', 'slack')).rejects.toBeInstanceOf(HubUnreachable)
    expect(r.store.owner('work', 'slack')).toBeNull()
  })

  it('refuses a wrong token or a machine that is not the paired Mac', async () => {
    const r = await rig()
    const bad = hubClient({ pair: { token: newPairSecrets().token, key: '', hubUrl: `http://127.0.0.1:${r.port}`, hubId: VPS }, self: MAC, version: () => V })
    await expect(bad.owners()).rejects.toBeInstanceOf(HubUnreachable)
    const other = hubClient({ pair: { ...r.secrets, hubUrl: `http://127.0.0.1:${r.port}`, hubId: VPS }, self: VPS, version: () => V })
    await expect(other.owners()).rejects.toBeInstanceOf(HubUnreachable)
    expect(await r.client.owners()).toEqual([])
    expect(r.client.clockOffset()).not.toBeNull()
  })

  it('every answer carries the VPS inbox count for the switcher (§10)', async () => {
    let n = 2
    const r = await rig({ waiting: () => n })
    expect(r.client.waiting()).toBeNull()
    await r.client.owners()
    expect(r.client.waiting()).toBe(2)
    n = 0
    await r.client.hello()
    expect(r.client.waiting()).toBe(0)
  })

  it('a core pack mismatch pauses every route but hello', async () => {
    const r = await rig({ macVersion: { ...V, core: 'e-0.23.6-0.9.1-core-2' } })
    expect((await r.client.hello()).skew).toBe('core')
    await expect(r.client.owners()).rejects.toBeInstanceOf(HubSkew)
  })

  it('moves a Mac bot to the VPS: the Mac stops first, the VPS gets the pairing and starts', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: false }] })
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: true }])
    writePairingFiles(join(mac.home, 'finder'), 'telegram', [{ rel: 'platforms/pairing/telegram-approved.json', content: '{"42":{}}' }])
    const first = await reconcileGateways({ self: MAC, hub: r.client, local: mac.local, owners: await r.client.owners() })
    expect(first.claimed).toEqual([{ profile: 'finder', platform: 'telegram' }])
    const row = (await r.client.owners())[0]
    const res = await moveGateway({ self: MAC, hub: r.client, local: mac.local, row, to: VPS })
    expect(res.state).toBe('committed')
    expect(mac.calls).toEqual(['finder/telegram=false'])
    expect(r.vps.calls).toEqual(['finder/telegram=true'])
    expect(readPairingFiles(join(r.vps.home, 'finder'), 'telegram')[0]?.content).toBe('{"42":{}}')
    expect(r.store.owner('finder', 'telegram')).toMatchObject({ owner: VPS, epoch: 2 })
  })

  it('moves a VPS bot to the Mac: the VPS lets go before the hub commits', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'default', platform: 'discord', enabled: true }] })
    r.store.claim('default', 'discord', VPS)
    writePairingFiles(join(r.vps.home, 'default'), 'discord', [{ rel: 'pairing/discord-approved.json', content: '{"a":1}' }])
    const mac = fakeLocal([{ profile: 'default', platform: 'discord', enabled: false }])
    const row = r.store.owner('default', 'discord')!
    const res = await moveGateway({ self: MAC, hub: r.client, local: mac.local, row, to: MAC })
    expect(res.state).toBe('committed')
    expect(r.vps.calls).toEqual(['default/discord=false'])
    expect(mac.calls).toEqual(['default/discord=true'])
    expect(readPairingFiles(join(mac.home, 'default'), 'discord')[0]?.content).toBe('{"a":1}')
  })

  it('a handover asked on the VPS of a Mac bot completes on the Mac\'s next pass (release)', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: false }] })
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: true }])
    const sync = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    await sync.pass()
    const vpsSide = r.hub.forCaller(VPS)
    const asked = await vpsSide.handover('finder', 'telegram', VPS, 1)
    expect(asked.state).toBe('pending')
    expect(r.vps.calls).toEqual([])
    const st = await sync.pass()
    expect(mac.calls).toEqual(['finder/telegram=false'])
    expect(r.vps.calls).toEqual(['finder/telegram=true'])
    expect(st.owners[0]).toMatchObject({ owner: VPS, epoch: 2 })
  })

  it('a move made on the VPS to the Mac switches the Mac on at its next pass, once', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: true }] })
    r.store.claim('finder', 'telegram', VPS)
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: false }])
    const sync = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    await sync.pass()
    expect(mac.calls).toEqual([])
    const done = await r.hub.forCaller(VPS).handover('finder', 'telegram', MAC, 1)
    expect(done.state).toBe('committed')
    await sync.pass()
    await sync.pass()
    expect(mac.calls).toEqual(['finder/telegram=true'])
  })
})

describe('the machine loop with the hub unreachable', () => {
  it('enforces the last known owners and claims nothing', async () => {
    const macDir = tmp()
    writeOwnerCache(join(macDir, SYNC_DIR), { owners: [{ profile: 'finder', platform: 'telegram', owner: VPS, epoch: 3, pendingTo: null }], forced: [], at: 1 })
    const mac = fakeLocal([
      { profile: 'finder', platform: 'telegram', enabled: true },
      { profile: 'default', platform: 'slack', enabled: true }
    ])
    const down = hubClient({ pair: { token: 'x', key: '', hubUrl: 'http://127.0.0.1:9', hubId: VPS }, self: MAC, version: () => V, timeoutMs: 500 })
    const sync = gatewaySync({ dataDir: macDir, self: MAC, hub: down, local: mac.local, log: () => undefined })
    const st = await sync.pass()
    expect(st.reachable).toBe(false)
    expect(mac.calls).toEqual(['finder/telegram=false'])
  })

  it('a takeover by hand while the VPS is down: remembered, and told to the hub first when it answers', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: true }] })
    r.store.claim('finder', 'telegram', VPS)
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: false }])
    const syncDir = join(r.macDir, SYNC_DIR)
    writeOwnerCache(syncDir, { owners: r.store.owners(), forced: [], at: 1 })
    const down = hubClient({ pair: { ...r.secrets, hubUrl: 'http://127.0.0.1:9', hubId: VPS }, self: MAC, version: () => V, timeoutMs: 500 })
    const offline = gatewaySync({ dataDir: r.macDir, self: MAC, hub: down, local: mac.local, log: () => undefined })
    expect(await offline.move('finder', 'telegram', MAC)).toBe('unreachable')
    expect(mac.calls).toEqual([])
    expect(await offline.move('finder', 'telegram', MAC, { force: true })).toBe('moved')
    expect(mac.calls).toEqual(['finder/telegram=true'])
    expect(readOwnerCache(syncDir).forced).toHaveLength(1)
    // The start gate keeps the takeover (this Mac's own), before the hub has heard of it.
    const gate = await gatewayStartGate({ dataDir: r.macDir, self: MAC, home: tmp(), profiles: ['default'], pull: null })
    expect(gate.owners.find((x) => x.platform === 'telegram')?.owner).toBe(MAC)
    // The VPS answers again: the takeover goes first, the VPS stops.
    const online = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    const st = await online.pass()
    expect(r.vps.calls).toEqual(['finder/telegram=false'])
    expect(st.owners[0]).toMatchObject({ owner: MAC, epoch: 2 })
    expect(readOwnerCache(syncDir).forced).toEqual([])
  })

  it('an offline takeover the hub cannot accept (it moved on) is dropped, and the hub wins', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: true }] })
    r.store.claim('finder', 'telegram', VPS)
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: true }])
    const syncDir = join(r.macDir, SYNC_DIR)
    writeOwnerCache(syncDir, { owners: [], forced: [{ profile: 'finder', platform: 'telegram', owner: MAC, epoch: 0, pendingTo: null }], at: 1 })
    const sync = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    const st = await sync.pass()
    expect(st.owners[0]).toMatchObject({ owner: VPS })
    expect(mac.calls).toEqual(['finder/telegram=false'])
  })

  it('the start gate waits at most waitMs for the hub, then uses the last known owners', async () => {
    const dataDir = tmp()
    const home = tmp()
    fs.writeFileSync(join(home, 'config.yaml'), 'platforms:\n  telegram:\n    enabled: true\n')
    writeOwnerCache(join(dataDir, SYNC_DIR), { owners: [{ profile: 'default', platform: 'telegram', owner: VPS, epoch: 2, pendingTo: null }], forced: [], at: 1 })
    const pull = vi.fn(() => new Promise<GatewayOwner[]>(() => undefined))
    const t0 = Date.now()
    const r = await gatewayStartGate({ dataDir, self: MAC, home, profiles: ['default'], pull, waitMs: 50 })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.fromHub).toBe(false)
    expect(r.stopped).toEqual([{ profile: 'default', platform: 'telegram' }])
    expect(configPlatforms(home)).toEqual([])
  })
})

describe('the selected machine (owner decision 2026-12-12: the switcher picks where every bot runs)', () => {
  it('switching the Mac to the VPS hands every messaging bot over; switching back brings them all back', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: false }, { profile: 'author', platform: 'discord', enabled: false }] })
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: true }, { profile: 'author', platform: 'discord', enabled: true }])
    const sync = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    await sync.pass()
    expect(r.store.owners().map((x) => x.owner)).toEqual([MAC, MAC])
    expect(await sync.switchTo(VPS)).toBe('moved')
    expect(r.store.active()?.machine).toBe(VPS)
    expect(r.store.owners().map((x) => x.owner)).toEqual([VPS, VPS])
    expect(mac.platforms.every((p) => !p.enabled)).toBe(true)
    expect(r.vps.platforms.every((p) => p.enabled)).toBe(true)
    expect(sync.active()).toBe(VPS)
    expect(await sync.switchTo(MAC)).toBe('moved')
    // The VPS lets go at its own next pass (the hub commits once it stopped): run the VPS's loop in process.
    const vpsLoop = gatewaySync({ dataDir: r.hubDir, self: VPS, hub: r.hub.forCaller(VPS), local: r.vps.local, log: () => undefined })
    await vpsLoop.pass()
    await sync.pass()
    expect(r.store.owners().map((x) => x.owner)).toEqual([MAC, MAC])
    expect(mac.platforms.every((p) => p.enabled)).toBe(true)
    expect(r.vps.platforms.every((p) => !p.enabled)).toBe(true)
  })

  it('a bot connected to a messaging app later goes to the selected machine, wherever it was set up', async () => {
    const r = await rig({ vpsPlatforms: [] })
    r.store.setActive(VPS)
    const mac = fakeLocal([{ profile: 'fresh', platform: 'telegram', enabled: true }])
    const sync = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    await sync.pass()
    expect(r.store.owner('fresh', 'telegram')?.owner).toBe(VPS)
    expect(mac.platforms[0].enabled).toBe(false)
  })

  it('switching back to the Mac while the VPS is down: only by hand (force), remembered and set on the hub first', async () => {
    const r = await rig({ vpsPlatforms: [{ profile: 'finder', platform: 'telegram', enabled: true }] })
    r.store.setActive(VPS)
    r.store.claim('finder', 'telegram', VPS)
    const mac = fakeLocal([{ profile: 'finder', platform: 'telegram', enabled: false }])
    const syncDir = join(r.macDir, SYNC_DIR)
    writeOwnerCache(syncDir, { owners: r.store.owners(), forced: [], at: 1, active: VPS })
    const down = hubClient({ pair: { ...r.secrets, hubUrl: 'http://127.0.0.1:9', hubId: VPS }, self: MAC, version: () => V, timeoutMs: 500 })
    const offline = gatewaySync({ dataDir: r.macDir, self: MAC, hub: down, local: mac.local, log: () => undefined })
    expect(await offline.switchTo(MAC)).toBe('unreachable')
    expect(mac.calls).toEqual([])
    expect(await offline.switchTo(MAC, { force: true })).toBe('moved')
    expect(mac.calls).toEqual(['finder/telegram=true'])
    expect(offline.active()).toBe(MAC)
    const online = gatewaySync({ dataDir: r.macDir, self: MAC, hub: r.client, local: mac.local, log: () => undefined })
    await online.pass()
    expect(r.store.active()?.machine).toBe(MAC)
    expect(r.store.owner('finder', 'telegram')?.owner).toBe(MAC)
    expect(r.vps.calls).toEqual(['finder/telegram=false'])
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

