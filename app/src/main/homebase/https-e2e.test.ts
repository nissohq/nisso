// @vitest-environment node
// Spec https pairing §12 "End-to-end Mac ↔ hub": the Mac's real hub client, the VPS API client and the phone's browser
// key flow, through a TLS edge with a self-signed certificate, the public listener and device sessions, to a real hub.
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authLog } from '../../core/auth/audit'
import { newMacDeviceKey } from '../../core/auth/keys'
import { pinnedFetch } from '../../core/auth/pinned-fetch'
import { writeHomeState } from '../../core/homebase/state'
import { fileSecretBox } from '../../core/secret-box'
import { hubClient, HubRevoked } from '../../core/sync/client'
import { createHub } from '../../core/sync/hub'
import { openHubStore, type HubStore } from '../../core/sync/hub-store'
import { newPairSecrets, writeClientPair, writeHubPair, type ClientPair } from '../../core/sync/pair'
import { syncVersion } from '../../core/sync/version'
import { makeSelfSigned } from '../../core/vps/selfsigned'
import { webSigner, type WebDevice, type WebKeyStore } from '../../renderer/mobile/web-signer'
import { createDeviceAuth, AuthRefusedError } from '../../shared/bridge/device-auth'
import { decodeError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { createBridgeAuth, type BridgeAuth } from '../mobile/auth'
import { DeviceStore } from '../mobile/devices'
import { startBridge, type Bridge, type BridgeOpts } from '../mobile/server'
import { StateFile } from '../state-file'
import { forgetVpsSessions, vpsNet } from '../sync/vps-net'
import { vpsApi } from './vps-api'

const MAC = '11111111-1111-4111-8111-111111111111'
const VPS = '22222222-2222-4222-8222-222222222222'
const V = syncVersion({ app: '0.4.0', core: 'e-0.23.6-0.9.1-core-4' })
const OWNER = 'anna@example.com'

let tmp: string
let macDir: string
let store: HubStore
let devices: DeviceStore
let bridge: Bridge
let auth: BridgeAuth
let edge: https.Server
let origin: string
let pair: ClientPair
let pin: string
const box = { seal: (p: string) => Buffer.from(p), open: (b: Buffer) => b.toString() }

beforeEach(async () => {
  tmp = fs.mkdtempSync(join(os.tmpdir(), 'https-e2e-'))
  macDir = join(tmp, 'mac')
  const vpsDir = join(tmp, 'vps')
  const www = join(tmp, 'www')
  for (const d of [macDir, vpsDir, www]) fs.mkdirSync(d)
  fs.writeFileSync(join(www, 'mobile.html'), '<!doctype html><title>m</title>')
  const secrets = newPairSecrets()
  writeHubPair(vpsDir, fileSecretBox(join(vpsDir, 'secret.key')), { macId: MAC, ...secrets })
  store = openHubStore(vpsDir)
  const hub = createHub({ dataDir: vpsDir, self: VPS, store, local: { list: async () => [], setEnabled: async () => undefined } as never, version: () => V, peer: () => MAC, log: () => undefined })
  devices = new DeviceStore(new StateFile(join(vpsDir, 'mobile-devices.json')))
  let origins: string[] = []
  auth = createBridgeAuth({ id: VPS, devices, origins: () => origins, log: authLog(join(vpsDir, 'auth-log.jsonl')) })
  bridge = await startBridge({
    handlers: { [IPC.inbox]: async () => [] },
    devices,
    broadcaster: { send: () => undefined, addSink: () => () => undefined },
    chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: {}, inbox: [] }),
    staticDir: www,
    push: { publicKey: () => 'VAPID', subscribe: (id, sub) => void devices.setPush(id, sub), unsubscribe: (id) => void devices.setPush(id, null), test: async () => undefined, when: () => ({ when: 'always', choices: ['always', 'never'] }), setWhen: () => undefined },
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    publicPort: 0,
    auth,
    homeState: () => ({ home: 'h', generation: 1, url: 'x' }),
    sync: ((req: http.IncomingMessage, res: http.ServerResponse, p: string, who?: { machineId: string | null }) => hub.handle(req, res, p, who)) as BridgeOpts['sync']
  })
  const cert = makeSelfSigned('127.0.0.1')
  pin = cert.pin
  edge = https.createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, 'x-nisso-client-ip': '198.51.100.7' }
    for (const h of Object.keys(headers)) if (h.startsWith('tailscale-')) delete headers[h]
    req.pipe(
      http.request({ host: '127.0.0.1', port: bridge.publicPort!, path: req.url, method: req.method, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers)
        r.pipe(res)
      })
    )
  })
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', () => r()))
  const port = (edge.address() as { port: number }).port
  origin = `https://127.0.0.1:${port}`
  origins = [origin]
  const key = newMacDeviceKey()
  const d = devices.addKeyDevice({ name: 'Mac', kind: 'mac', machineId: MAC, alg: key.alg, publicKey: key.publicKey })
  pair = { ...secrets, hubUrl: origin, hubId: VPS, deviceId: d.id, deviceKey: key.privateKey, pin }
  writeClientPair(macDir, box, pair)
  writeHomeState(join(macDir, 'homebase'), {
    homeId: 'h', generation: 1, home: MAC, since: 1, mode: 'shared',
    peers: [
      { id: MAC, kind: 'mac', name: 'Mac', transport: 'https', url: '', address: null },
      { id: VPS, kind: 'vps', name: 'VPS', transport: 'https', url: origin, address: { kind: 'ip', host: '127.0.0.1', port, pin } }
    ]
  })
  forgetVpsSessions()
})
afterEach(async () => {
  await bridge.close()
  edge.closeAllConnections()
  await new Promise((r) => edge.close(r))
  store.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const client = (p: ClientPair = pair) => {
  const net = vpsNet(p, { transport: 'https' })
  return hubClient({ pair: p, self: MAC, version: () => V, fetch: net.fetch, auth: net.auth })
}

describe('Mac ↔ hub over the public address', () => {
  it('syncs with a device session and the sync token; a restarted VPS costs one refresh', async () => {
    const c = client()
    expect((await c.hello()).skew).toBeNull()
    expect(await c.owners()).toEqual([])
    // Every session is gone (a brain restart): the 401 is followed by one fresh session.
    auth.sessions.dropAll()
    expect(await c.owners()).toEqual([])
    expect(c.revoked?.()).toBe(false)
  })

  it('without the device key the sync token alone gets nothing; a revoked Mac hears it', async () => {
    const bare = hubClient({ pair, self: MAC, version: () => V, fetch: pinnedFetch(origin, pin) })
    await expect(bare.owners()).rejects.toThrow(/http 401/)
    const c = client()
    await c.owners()
    devices.revoke(pair.deviceId!)
    await expect(c.owners()).rejects.toBeInstanceOf(HubRevoked)
    expect(c.revoked?.()).toBe(true)
  })

  it('another Mac\'s key with this sync token is refused (D28)', async () => {
    const key = newMacDeviceKey()
    const other = devices.addKeyDevice({ name: 'Other', kind: 'mac', machineId: '33333333-3333-4333-8333-333333333333', alg: key.alg, publicKey: key.publicKey })
    await expect(client({ ...pair, deviceId: other.id, deviceKey: key.privateKey }).owners()).rejects.toThrow(/auth/)
  })

  it('a wrong pin never sends anything', async () => {
    await expect(client({ ...pair, pin: makeSelfSigned('127.0.0.1').pin }).hello()).rejects.toThrow(/unreachable/i)
  })
})

describe('the Mac pairs, lists and revokes devices; the phone proves its key', () => {
  const memory = (): WebKeyStore & { v: WebDevice | null } => ({
    v: null,
    async get() { return this.v },
    async put(d, { privateKey }) { this.v = { ...d, privateKey } },
    async clear() { this.v = null }
  })

  it.each([['Ed25519', false], ['P-256 (a browser without Ed25519)', true]] as const)('%s: code, session, device list, revoke', async (_n, noEd) => {
    const api = vpsApi({ userData: macDir, box })
    const code = await api.pairingCode()
    expect(code.url).toBe(`${origin}/pair#code=${code.code}`)
    const subtle = new Proxy(webcrypto.subtle, {
      get: (t, k) => {
        if (noEd && k === 'generateKey') return (a: { name: string }, ...r: [boolean, string[]]) => (a.name === 'Ed25519' ? Promise.reject(new Error('NotSupported')) : t.generateKey(a as never, ...(r as [boolean, never])))
        const v = Reflect.get(t, k) as unknown
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v
      }
    }) as unknown as SubtleCrypto
    const keys = memory()
    const f = pinnedFetch(origin, pin)
    const phone = createDeviceAuth({ base: origin, store: keys, fetch: f, signerFor: webSigner(subtle) })
    await phone.load()
    expect(phone.paired()).toBe(false)
    await phone.pair(code.code.replace('-', ''), 'iPhone', 'phone')
    expect(keys.v).toMatchObject({ alg: noEd ? 'p256' : 'ed25519', kind: 'phone' })
    // Page code can never read the key out.
    expect(keys.v!.privateKey.extractable).toBe(false)
    const token = await phone.token()
    // The page opened again: the stored key signs.
    const reopened = createDeviceAuth({ base: origin, store: keys, fetch: f, signerFor: webSigner(subtle) })
    await reopened.load()
    expect(reopened.deviceId()).toBe(phone.deviceId())
    expect(await reopened.token()).toBeTruthy()
    const rpc = (t: string) => f(`${origin}/api/rpc/inbox`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: '{"args":[]}' })
    expect((await rpc(token)).status).toBe(200)
    // Push on the VPS for a phone paired over https: the subscription hangs on its key device and goes with it.
    const sub = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }
    expect((await f(`${origin}/api/push/subscription`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(sub) })).status).toBe(200)
    expect(devices.pushTargets()).toEqual([{ id: phone.deviceId(), push: sub }])
    // A phone makes no code for another device and removes nobody else (D27).
    const post = (p: string, body: object) => f(`${origin}${p}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post('/api/auth/pairing/start', {})).status).toBe(403)
    expect((await post('/api/auth/devices/revoke', { id: pair.deviceId })).status).toBe(403)
    const list = await api.devices()
    expect(list.map((d) => [d.kind, d.self])).toEqual([['mac', true], ['phone', false]])
    expect(list[1].lastSeenIp).toBe('198.51.100.7')
    expect((await api.log(50)).map((e) => e.event)).toContain('pair')
    // The used code is dead.
    await expect(phone.pair(code.code, 'again', 'phone')).rejects.toThrow()
    await api.revoke(list[1].id)
    expect((await rpc(token)).status).toBe(401)
    expect(devices.pushTargets()).toEqual([])
    phone.invalidate()
    await expect(phone.token()).rejects.toBeInstanceOf(AuthRefusedError)
    await phone.forget()
    expect(keys.v).toBeNull()
  })

  it('a revoked Mac is told to repair; an unreachable VPS is named as such', async () => {
    const api = vpsApi({ userData: macDir, box })
    await api.devices()
    devices.revoke(pair.deviceId!)
    expect(decodeError(await api.devices().catch((e) => e))?.code).toBe('homebase.edge.macRevoked')
    edge.closeAllConnections()
    await new Promise((r) => edge.close(r))
    expect(decodeError(await api.devices().catch((e) => e))?.code).toBe('homebase.edge.vpsDown')
  })
})
