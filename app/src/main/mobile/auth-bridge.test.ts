// @vitest-environment node
// Spec https pairing §12 "Bridge integration": both listeners on loopback, a fake edge in front of the public one.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib, { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { randomBytes, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { Broadcaster } from '../broadcast'
import { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { DeviceStore } from './devices'
import { MAX_PENDING_WS, startBridge, type Bridge, type BridgeOpts } from './server'
import { createBridgeAuth, type BridgeAuth } from './auth'
import { FUNNEL_LIMITS } from './funnel-limits'
import { MAX_PCM, transcribeLimitMs } from '../../shared/dictation'
import { newMacDeviceKey, signedText, signWithMacKey, type MacDeviceKey } from '../../core/auth/keys'
import { authLog } from '../../core/auth/audit'

const OWNER = 'owner@example.com'
const VPS_ID = randomUUID()

// Nothing here may depend on how fast the machine is: a test waits for what happens, as long as that takes.
vi.setConfig({ testTimeout: 60_000 })
const until = <T>(look: () => T | Promise<T>) => vi.waitFor(look, { timeout: 30_000, interval: 5 })

const broadcaster: Broadcaster = { send: () => undefined, addSink: () => () => undefined }

let tmp: string
let devices: DeviceStore
let auth: BridgeAuth
let bridge: Bridge
let edge: http.Server
let clock = 0
let edgeIp = '198.51.100.7'
let tailnet: string
let pub: string
let ORIGIN: string
let sync: ReturnType<typeof vi.fn>
let handlers: BridgeOpts['handlers']
let subscribed: ReturnType<typeof vi.fn<(id: string, sub: unknown) => void>>

async function startEdge(target: number): Promise<number> {
  // Plain HTTP stand-in for Caddy: sets X-Nisso-Client-IP (overwriting), strips Tailscale-* like the real config.
  edge = http.createServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, 'x-nisso-client-ip': edgeIp }
    for (const h of Object.keys(headers)) if (h.startsWith('tailscale-')) delete headers[h]
    const up = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers)
      r.pipe(res)
    })
    req.pipe(up)
  })
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', () => r()))
  return (edge.address() as { port: number }).port
}

let bridgeOpts: BridgeOpts
let deskEnv: Mock<(...a: unknown[]) => Promise<unknown>>

beforeEach(async () => {
  clock = 0
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'authbridge-'))
  const www = path.join(tmp, 'www')
  fs.mkdirSync(www)
  fs.writeFileSync(path.join(www, 'mobile.html'), '<!doctype html><title>m</title>')
  devices = new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json')))
  handlers = { [IPC.inbox]: vi.fn(async () => [{ id: 1 }]) }
  subscribed = vi.fn()
  sync = vi.fn(async (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
    return true
  })
  let origins: string[] = []
  auth = createBridgeAuth({ id: VPS_ID, devices, origins: () => origins, log: authLog(path.join(tmp, 'auth-log.jsonl')), now: () => Date.now() + clock })
  deskEnv = vi.fn(async () => ({ ok: true }))
  bridgeOpts = {
    handlers,
    deskHandlers: { [IPC.adminSetEnvKey]: deskEnv, [IPC.inbox]: async () => 'desk' },
    devices,
    broadcaster,
    chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: {}, inbox: [] }),
    staticDir: www,
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    publicPort: 0,
    auth,
    homeState: () => ({ home: 'h', generation: 1, url: 'x' }),
    sync: sync as unknown as BridgeOpts['sync'],
    push: {
      publicKey: () => 'k', subscribe: subscribed, unsubscribe: vi.fn(), test: vi.fn(),
      when: (id) => ({ when: devices.pushWhen(id), choices: ['away', 'always', 'never'] }),
      setWhen: (id, w) => void devices.setPushWhen(id, w)
    },
    helloTimeoutMs: 200,
    revokeGraceMs: 20,
    heartbeatMs: 40
  }
  bridgeOpts.apps = { currentVersion: () => 1, port: () => null }
  bridgeOpts.machineState = async () => ({ v: 1, app: '1', busy: false, items: [], names: {} })
  bridge = await startBridge(bridgeOpts)
  const ep = await startEdge(bridge.publicPort!)
  tailnet = `http://127.0.0.1:${bridge.port}`
  pub = `http://127.0.0.1:${ep}`
  ORIGIN = `https://203.0.113.7:47843`
  origins = [ORIGIN]
})

afterEach(async () => {
  await bridge.close()
  await new Promise<void>((r) => edge.close(() => r()))
  edgeIp = '198.51.100.7'
  fs.rmSync(tmp, { recursive: true, force: true })
})

const json = (o: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) })
/** What the edge adds, for calls straight to the public listener (WebSockets skip the stand-in edge). */
const FROM = { 'x-nisso-client-ip': '198.51.100.7' }
const TS = { 'tailscale-user-login': OWNER }

/** POST with any headers (fetch drops a custom Host). */
function post(base: string, p: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json(): Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base)
    const data = JSON.stringify(body)
    const req = http.request({ host: u.hostname, port: u.port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function sessionFor(base: string, id: string, key: MacDeviceKey, origin = ORIGIN, headers: Record<string, string> = {}): Promise<{ status: number; json(): Promise<unknown> }> {
  const ch = (await (await post(base, '/api/auth/challenge', { deviceId: id }, headers)).json()) as { nonce: string }
  return post(base, '/api/auth/session', { deviceId: id, nonce: ch.nonce, origin, sig: signWithMacKey(key.privateKey, signedText(origin, id, ch.nonce)) }, headers)
}

async function macSession(): Promise<{ id: string; token: string; key: MacDeviceKey; machineId: string }> {
  const key = newMacDeviceKey()
  const machineId = randomUUID()
  const d = devices.addKeyDevice({ name: 'Mac', kind: 'mac', machineId, alg: 'ed25519', publicKey: key.publicKey })
  const r = await sessionFor(pub, d.id, key)
  expect(r.status).toBe(200)
  return { id: d.id, token: ((await r.json()) as { token: string }).token, key, machineId }
}

/** A phone pairs with a code over the public listener (an Ed25519 key here; the P-256 path is in the core tests). */
async function phoneSession(): Promise<{ id: string; token: string }> {
  const key = newMacDeviceKey()
  const { code } = devices.startPairing()
  const p = await fetch(`${pub}/api/auth/pair`, json({ code, name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey }))
  expect(p.status).toBe(200)
  const { deviceId } = (await p.json()) as { deviceId: string }
  const r = await sessionFor(pub, deviceId, key)
  return { id: deviceId, token: ((await r.json()) as { token: string }).token }
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
const rpc = (base: string, headers: Record<string, string>) => fetch(`${base}/api/rpc/inbox`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"args":[]}' })

describe('public listener: no key, nothing gets in', () => {
  it('only /api/ping, /api/auth/{challenge,session,pair} and the static shell answer without a session', async () => {
    const ping = await fetch(`${pub}/api/ping`)
    expect(await ping.json()).toEqual({ nisso: true, id: VPS_ID, api: 2 })
    expect((await fetch(`${pub}/`)).status).toBe(200)
    for (const [p, init] of [
      ['/api/rpc/inbox', { method: 'POST', body: '{"args":[]}' }],
      ['/api/home', {}],
      ['/api/widget', {}],
      ['/api/push/key', {}],
      ['/api/sync/hello', { method: 'POST', body: '{}' }],
      ['/api/auth/devices', {}],
      ['/api/auth/log', {}],
      ['/api/auth/machine', {}],
      ['/api/auth/pairing/start', { method: 'POST' }],
      ['/api/auth/devices/revoke', { method: 'POST', body: '{"id":"x"}' }],
      ['/api/pair', { method: 'POST', body: '{"code":"x"}' }],
      ['/api/anything', {}]
    ] as const) {
      const r = await fetch(`${pub}${p}`, init as RequestInit)
      expect([401, 404], p).toContain(r.status)
      if (p !== '/api/anything' && p !== '/api/pair') expect(r.status, p).toBe(401)
    }
    expect(handlers[IPC.inbox]).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
  })

  it('a forged Tailscale-User-Login on the public listener is never honoured (directly, past the edge)', async () => {
    const direct = `http://127.0.0.1:${bridge.publicPort}`
    expect((await rpc(direct, { ...TS, ...FROM })).status).toBe(401)
    expect((await rpc(pub, TS)).status).toBe(401)
    expect((await fetch(`${direct}/api/sync/hello`, { method: 'POST', headers: { ...TS, ...FROM }, body: '{}' })).status).toBe(401)
    expect(sync).not.toHaveBeenCalled()
  })

  it('a 0.3.0 legacy token is refused on the public listener and still works on the tailnet listener (D30)', async () => {
    const { code } = devices.startPairing()
    const { token } = devices.exchange(code, 'old phone')!
    expect((await rpc(pub, bearer(token))).status).toBe(401)
    expect((await rpc(tailnet, { ...TS, ...bearer(token) })).status).toBe(200)
    // Legacy /api/pair does not exist on the public listener.
    const { code: c2 } = devices.startPairing()
    expect((await fetch(`${pub}/api/pair`, json({ code: c2, name: 'x' }))).status).toBe(401)
  })

  it('a session works on the public path; a wrong origin, a replayed challenge or an expired one is refused with one answer', async () => {
    const m = await macSession()
    expect((await rpc(pub, bearer(m.token))).status).toBe(200)
    const other = await sessionFor(pub, m.id, m.key, 'https://evil.example')
    expect(other.status).toBe(401)
    expect(await other.json()).toEqual({ error: 'auth.refused' })
    const ch = (await (await fetch(`${pub}/api/auth/challenge`, json({ deviceId: m.id }))).json()) as { nonce: string }
    const body = { deviceId: m.id, nonce: ch.nonce, origin: ORIGIN, sig: signWithMacKey(m.key.privateKey, signedText(ORIGIN, m.id, ch.nonce)) }
    expect((await fetch(`${pub}/api/auth/session`, json(body))).status).toBe(200)
    const replay = await fetch(`${pub}/api/auth/session`, json(body))
    expect(replay.status).toBe(401)
    expect(await replay.json()).toEqual({ error: 'auth.refused' })
    const unknown = await fetch(`${pub}/api/auth/session`, json({ ...body, deviceId: 'ffffffffffffffff' }))
    expect(await unknown.json()).toEqual({ error: 'auth.refused' })
  })

  it('scopes: a phone session cannot reach /api/sync, make a pairing code, list devices or read the log', async () => {
    const p = await phoneSession()
    expect((await rpc(pub, bearer(p.token))).status).toBe(200)
    expect(await (await fetch(`${pub}/api/widget`, { headers: bearer(p.token) })).json()).toEqual({ v: 1, at: expect.any(Number), count: 0, items: [] })
    expect((await fetch(`${pub}/api/sync/hello`, { method: 'POST', headers: bearer(p.token), body: '{}' })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/pairing/start`, { method: 'POST', headers: bearer(p.token) })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/devices`, { headers: bearer(p.token) })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/log`, { headers: bearer(p.token) })).status).toBe(403)
    expect(sync).not.toHaveBeenCalled()
  })

  it('what the server says of itself is for the Mac only, not for a phone', async () => {
    const [p, m] = [await phoneSession(), await macSession()]
    expect((await fetch(`${pub}/api/auth/machine`, { headers: bearer(p.token) })).status).toBe(403)
    expect(await (await fetch(`${pub}/api/auth/machine`, { headers: bearer(m.token) })).json()).toEqual({ v: 1, app: '1', busy: false, items: [], names: {} })
  })

  it('a Mac session reaches the sync hub with its principal (the hub then checks the sync token, §6.7)', async () => {
    const m = await macSession()
    const r = await fetch(`${pub}/api/sync/hello`, { method: 'POST', headers: bearer(m.token), body: '{}' })
    expect(r.status).toBe(200)
    expect(sync.mock.calls[0][3]).toMatchObject({ deviceId: m.id, machineId: m.machineId, via: 'public' })
  })

  it('pairing: a Mac makes a code, a phone pairs once with it; the code dies after use; the Mac hears of it on its socket', async () => {
    const m = await macSession()
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: FROM })
    const msgs: { type?: string; name?: string; ip?: string }[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: m.token }))
    await vi.waitFor(() => expect(msgs.some((x) => x.type === 'ready')).toBe(true))
    const start = (await (await fetch(`${pub}/api/auth/pairing/start`, { method: 'POST', headers: bearer(m.token) })).json()) as { code: string }
    expect(start.code).toMatch(/^[0-9A-Z]{8}$/)
    const key = newMacDeviceKey()
    const body = { code: start.code, name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey }
    expect((await fetch(`${pub}/api/auth/pair`, json(body))).status).toBe(200)
    expect((await fetch(`${pub}/api/auth/pair`, json(body))).status).toBe(400)
    await vi.waitFor(() => expect(msgs.find((x) => x.type === 'pairing.done')).toMatchObject({ name: 'iPhone', ip: edgeIp }))
    // A code never makes a Mac (D27).
    const again = (await (await fetch(`${pub}/api/auth/pairing/start`, { method: 'POST', headers: bearer(m.token) })).json()) as { code: string }
    expect((await fetch(`${pub}/api/auth/pair`, json({ ...body, code: again.code, kind: 'mac' }))).status).toBe(400)
    ws.close()
    const log = fs.readFileSync(path.join(tmp, 'auth-log.jsonl'), 'utf8')
    expect(log).toContain('"event":"pair"')
    expect(log).not.toContain(start.code)
  })

  it('a revoked device: its socket closes with 4401 and its session stops at once', async () => {
    const m = await macSession()
    const p = await phoneSession()
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: FROM })
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: p.token }))
    await new Promise((r) => ws.once('message', r))
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)))
    const rv = await fetch(`${pub}/api/auth/devices/revoke`, { ...json({ id: p.id }), headers: { 'content-type': 'application/json', ...bearer(m.token) } })
    expect(rv.status).toBe(200)
    expect(await closed).toBe(4401)
    expect((await rpc(pub, bearer(p.token))).status).toBe(401)
  })

  it('a phone may unpair itself but not another device', async () => {
    const a = await phoneSession()
    const b = await phoneSession()
    const other = await fetch(`${pub}/api/auth/devices/revoke`, { ...json({ id: b.id }), headers: { 'content-type': 'application/json', ...bearer(a.token) } })
    expect(other.status).toBe(403)
    const self = await fetch(`${pub}/api/auth/devices/revoke`, { ...json({ id: a.id }), headers: { 'content-type': 'application/json', ...bearer(a.token) } })
    expect(self.status).toBe(200)
    expect(devices.get(a.id)).toBeNull()
    expect(devices.get(b.id)).not.toBeNull()
  })

  it('a revoke made by the CLI (another process writing the file) takes effect in the running brain', async () => {
    const p = await phoneSession()
    const cli = new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json')))
    // A distinct mtime on coarse file systems.
    await new Promise((r) => setTimeout(r, 15))
    cli.revoke(p.id)
    expect((await rpc(pub, bearer(p.token))).status).toBe(401)
  })

  it('WebSocket on the public listener: a foreign Origin is refused; a legacy token in the hello gets 4401', async () => {
    const bad = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: { ...FROM, origin: 'https://evil.example' } })
    await expect(new Promise((_, rej) => bad.once('error', rej))).rejects.toThrow(/403/)
    const { code } = devices.startPairing()
    const { token } = devices.exchange(code, 'old')!
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: { ...FROM, origin: ORIGIN } })
    await new Promise((r) => ws.once('open', r))
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
    ws.send(JSON.stringify({ type: 'hello', token }))
    expect(await closed).toBe(4401)
  })
})

describe('a device that is revoked while it asks', () => {
  /** Sends the head and a part of the body; `rest` sends what is left and gives the answer's status, or 'cut'. */
  async function begin(base: string, method: string, p: string, headers: Record<string, string>, body: string) {
    // The server says 100 in the same step in which it begins with the request.
    const req = http.request(`${base}${p}`, { method, agent: false, headers: { ...headers, 'content-length': body.length, expect: '100-continue' } })
    const status = new Promise<number | 'cut'>((r) => (req.on('response', (res) => (res.resume(), r(res.statusCode!))), req.on('error', () => r('cut'))))
    const begun = new Promise((r) => req.once('continue', r))
    req.write(body.slice(0, 5))
    await begun
    return { status, rest: () => (req.end(body.slice(5)), status) }
  }
  const SUB = JSON.stringify({ endpoint: 'https://push.example/1', keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } })
  const listeners = () => {
    const legacy = devices.exchange(devices.startPairing().code, 'old phone')!
    return [
      ['public', `http://127.0.0.1:${bridge.publicPort}`, FROM, null],
      ['tailnet', tailnet, TS, null],
      ['tailnet, old token', tailnet, TS, { id: legacy.deviceId, token: legacy.token }]
    ] as const
  }

  it('what it still sends does nothing, on either listener', async () => {
    for (const [name, base, headers, old] of listeners()) {
      const d = old ?? (await phoneSession())
      const calls = [await begin(base, 'POST', '/api/rpc/inbox', { ...headers, ...bearer(d.token) }, '{"args":[]}'), await begin(base, 'PUT', '/api/push/subscription', { ...headers, ...bearer(d.token) }, SUB)]
      devices.revoke(d.id)
      for (const c of calls) expect(await c.rest(), name).toBe('cut')
    }
    expect(handlers[IPC.inbox]).not.toHaveBeenCalled()
    expect(subscribed).not.toHaveBeenCalled()
  })

  it('nor does its choice of when it is told', async () => {
    const set = vi.spyOn(devices, 'setPushWhen')
    for (const [name, base, headers, old] of listeners()) {
      const d = old ?? (await phoneSession())
      const c = await begin(base, 'PUT', '/api/push/when', { ...headers, ...bearer(d.token) }, '{"when":"never"}')
      devices.revoke(d.id)
      expect(await c.rest(), name).toBe('cut')
    }
    expect(set).not.toHaveBeenCalled()
  })

  it('nor when another process revoked it, which nobody here was told', async () => {
    for (const [name, base, headers, old] of listeners()) {
      const d = old ?? (await phoneSession())
      const c = await begin(base, 'POST', '/api/rpc/inbox', { ...headers, ...bearer(d.token) }, '{"args":[]}')
      new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json'))).revoke(d.id)
      expect([401, 'cut'], name).toContain(await c.rest())
    }
    expect(handlers[IPC.inbox]).not.toHaveBeenCalled()
  })

  it('while it is paired, each device has its own choice on every listener', async () => {
    const ids: string[] = []
    for (const [name, base, headers, old] of listeners()) {
      const d = old ?? (await phoneSession())
      ids.push(d.id)
      const call = async (init: RequestInit = {}) => {
        const r = await fetch(`${base}/api/push/when`, { ...init, headers: { ...headers, ...bearer(d.token), 'content-type': 'application/json' } })
        return [r.status, await r.json()]
      }
      expect(await call(), name).toEqual([200, { when: 'away', choices: ['away', 'always', 'never'] }])
      const when = ids.length === 2 ? 'always' : 'never'
      expect(await call({ method: 'PUT', body: JSON.stringify({ when }) }), name).toEqual([200, { when, choices: ['away', 'always', 'never'] }])
      expect((await fetch(`${base}/api/push/when`, { headers })).status, name).toBe(401)
    }
    expect(ids.map((id) => devices.pushWhen(id))).toEqual(['never', 'always', 'never'])
  })

  it('the sync hub can ask after its body whether the Mac is still paired', async () => {
    const gone: boolean[] = []
    sync.mockImplementation(async (req: http.IncomingMessage, res: http.ServerResponse, _p: string, who: { gone(): boolean }) => {
      gone.push(who.gone())
      for await (const _ of req);
      gone.push(who.gone())
      res.end()
      return true
    })
    const byTheCli = (id: string) => void new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json'))).revoke(id)
    for (const end of [() => undefined, byTheCli, () => void bridge.closePublic()]) {
      const m = await macSession()
      const c = await begin(`http://127.0.0.1:${bridge.publicPort}`, 'POST', '/api/sync/push', { ...FROM, ...bearer(m.token) }, '{"files":[]}')
      end(m.id)
      await c.rest()
    }
    expect(gone.slice(0, 4)).toEqual([false, false, false, true])
    // A body cut off by the closing may end in an error instead.
    expect(gone.slice(4)).not.toEqual([false, false])
  })

  it('a Mac that is revoked cannot revoke the others any more', async () => {
    const m = await macSession()
    const p = await phoneSession()
    const c = await begin(`http://127.0.0.1:${bridge.publicPort}`, 'POST', '/api/auth/devices/revoke', { ...FROM, ...bearer(m.token) }, JSON.stringify({ id: p.id }))
    devices.revoke(m.id)
    expect([401, 'cut']).toContain(await c.rest())
    expect(devices.get(p.id)).not.toBeNull()
  })

  it('its transcription ends, and that of another device goes on', async () => {
    const signals: AbortSignal[] = []
    handlers[IPC.dictationTranscribe] = vi.fn((_pcm: Uint8Array, gone: AbortSignal) => (signals.push(gone), new Promise((_, no) => gone.addEventListener('abort', () => no(gone.reason)))))
    const [a, b] = [await phoneSession(), await phoneSession()]
    for (const d of [a, b]) {
      const c = await begin(`http://127.0.0.1:${bridge.publicPort}`, 'POST', '/api/rpc/dictationTranscribe', { ...FROM, ...bearer(d.token) }, '{"args":[{"$bytes":"AAA="}]}')
      void c.rest()
    }
    await until(() => expect(signals).toHaveLength(2))
    devices.revoke(a.id)
    await until(() => expect(signals[0].aborted).toBe(true))
    expect(signals[1].aborted).toBe(false)
  })
})

describe('an error on this machine', () => {
  it.each(['edge', 'funnel'] as const)('%s: says nothing about it to whoever asks, and a guess counts all the same', async (clientIpFrom) => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const file = new StateFile(path.join(tmp, 'other-devices.json'))
    const store = new DeviceStore(file)
    const own = createBridgeAuth({ id: VPS_ID, devices: store, origins: () => [ORIGIN] })
    const b = await startBridge({ handlers, devices: store, broadcaster, chat: {} as BridgeOpts['chat'], snapshot: () => ({ conn: {}, inbox: [] }), staticDir: tmp, ownerLogin: () => OWNER, devMode: false, port: 0, publicPort: 0, auth: own, clientIpFrom })
    try {
      const { code } = store.startPairing()
      const secret = `EACCES: permission denied, open '${file.path}'`
      vi.spyOn(file, 'write').mockImplementation(() => {
        throw new Error(secret)
      })
      const pair = async (c: string) => {
        const r = await post(`http://127.0.0.1:${b.publicPort}`, '/api/auth/pair', { code: c, name: 'x', kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey }, { [clientIpFrom === 'edge' ? 'x-nisso-client-ip' : 'x-forwarded-for']: '192.0.2.1' })
        return [r.status, await r.json()]
      }
      for (const c of ['WRONG000', 'WRONG000', 'WRONG000', 'WRONG000', code]) expect(await pair(c)).toEqual([500, { error: '⟦mobile.genericError⟧{}' }])
      expect((await pair('WRONG000'))[0]).toBe(429)
      const log = said.mock.calls.flat().map(String).join()
      expect(log).toContain(secret)
      expect(log).not.toContain(code)
    } finally {
      said.mockRestore()
      await b.close()
      own.dispose()
    }
  })

  it('somebody who hangs up is no error', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const s = net.connect(bridge.publicPort!, '127.0.0.1')
    s.write('POST /api/auth/pair HTTP/1.1\r\nHost: x\r\nX-Nisso-Client-IP: 192.0.2.1\r\nExpect: 100-continue\r\nContent-Length: 50\r\n\r\n{')
    await new Promise((r) => s.once('data', r))
    s.destroy()
    // Two round trips: by then the server has heard of it.
    for (let i = 0; i < 2; i++) await fetch(`${tailnet}/api/ping`, { headers: TS })
    expect(said).not.toHaveBeenCalled()
    said.mockRestore()
  })
})

describe("the page's files", () => {
  const JS = 'const a = "some text that comes again"\n'.repeat(2000)
  /** As it is on the wire. */
  const get = (base: string, p: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET') =>
    new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((done, fail) => {
      http.request(`${base}${p}`, { method, headers, agent: false }, (r) => {
        const all: Buffer[] = []
        r.on('data', (d: Buffer) => all.push(d)).on('end', () => done({ headers: r.headers, body: Buffer.concat(all) })).on('error', fail)
      }).on('error', fail).end()
    })
  beforeEach(() => fs.writeFileSync(path.join(tmp, 'www', 'a.js'), JS))

  it('text is compressed as the browser takes it, on every listener', async () => {
    for (const [base, from] of [[`http://127.0.0.1:${bridge.publicPort}`, FROM], [tailnet, TS]] as const) {
      for (const [accept, encoding, read] of [
        ['gzip, deflate, br', 'br', brotliDecompressSync],
        ['gzip, br;q=0', 'gzip', gunzipSync],
        ['GZIP;q=0.5', 'gzip', gunzipSync],
        ['deflate', undefined, (b: Buffer) => b],
        [undefined, undefined, (b: Buffer) => b]
      ] as const) {
        const ask = { ...from, ...(accept ? { 'accept-encoding': accept } : {}) }
        const r = await get(base, '/a.js', ask)
        expect(r.headers['content-encoding'], accept).toBe(encoding)
        expect(read(r.body).toString()).toBe(JS)
        expect(r.headers['content-length']).toBe(String(r.body.length))
        if (encoding) expect(r.body.length).toBeLessThan(JS.length / 10)
        // A cache in between must not give one browser what was made for another.
        expect(r.headers.vary).toBe('Accept-Encoding')
        expect(r.headers['content-type']).toBe('text/javascript; charset=utf-8')
        expect(r.headers['content-security-policy']).toContain("default-src 'self'")
        const h = await get(base, '/a.js', ask, 'HEAD')
        expect([h.headers['content-length'], h.headers['content-encoding'], h.body.length]).toEqual([r.headers['content-length'], encoding, 0])
      }
      const page = await get(base, '/', { ...from, 'accept-encoding': 'br' })
      expect([page.headers['content-encoding'], page.headers['cache-control']]).toEqual(['br', 'no-cache'])
    }
  })

  it('a picture goes as it is', async () => {
    fs.writeFileSync(path.join(tmp, 'www', 'a.png'), 'png')
    const r = await get(tailnet, '/a.png', { ...TS, 'accept-encoding': 'br' })
    expect([r.headers['content-encoding'], r.headers.vary, r.body.toString()]).toEqual([undefined, undefined, 'png'])
  })

  it('it is compressed once, and again when the file has changed', async () => {
    const work = vi.spyOn(zlib, 'brotliCompress')
    const ask = { ...TS, 'accept-encoding': 'br' }
    await Promise.all([1, 2, 3].map(() => get(tailnet, '/a.js', ask)))
    await get(tailnet, '/a.js', ask)
    expect(work).toHaveBeenCalledTimes(1)
    fs.writeFileSync(path.join(tmp, 'www', 'a.js'), 'new')
    expect(brotliDecompressSync((await get(tailnet, '/a.js', ask)).body).toString()).toBe('new')
    work.mockRestore()
  })
})

describe('public listener: rate limits (§6.8)', () => {
  const wrongPair = (code = 'WRONG000') => fetch(`${pub}/api/auth/pair`, json({ code, kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey }))
  const badSession = async (deviceId: string) => {
    const ch = (await (await fetch(`${pub}/api/auth/challenge`, json({ deviceId }))).json()) as { nonce: string }
    return fetch(`${pub}/api/auth/session`, json({ deviceId, nonce: ch.nonce, origin: ORIGIN, sig: 'A'.repeat(86) }))
  }

  it('pair: five wrong codes stop that address only; the owner\'s code still works from another one', async () => {
    const { code } = devices.startPairing()
    // At once: parallel tries do not slip past the limit.
    const all = await Promise.all(Array.from({ length: 12 }, () => wrongPair()))
    expect(all.filter((r) => r.status === 400)).toHaveLength(5)
    const no = all.find((r) => r.status === 429)!
    expect(Number(no.headers.get('retry-after'))).toBeGreaterThan(0)
    // Even the right code is refused there now.
    expect((await wrongPair(code)).status).toBe(429)
    // Many other strangers change nothing for the owner: 200 more wrong tries (20 sources once burned the code at 100).
    for (let i = 1; i <= 40; i++) {
      edgeIp = `192.0.2.${i}`
      for (let k = 0; k < 5; k++) await wrongPair()
    }
    edgeIp = '198.51.100.50'
    expect((await wrongPair(code)).status).toBe(200)
    const log = fs.readFileSync(path.join(tmp, 'auth-log.jsonl'), 'utf8')
    expect(log).toContain('"event":"pair.fail"')
    // One line for the limited address, not one per request.
    expect(log.match(/"event":"ratelimit"/g)).toHaveLength(1)
  })

  it('pair: an IPv6 /64 is one address', async () => {
    devices.startPairing()
    for (let i = 1; i <= 5; i++) {
      edgeIp = `2001:db8:1:2::${i}`
      expect((await wrongPair()).status).toBe(400)
    }
    edgeIp = '2001:db8:1:2:aaaa::1'
    expect((await wrongPair()).status).toBe(429)
    edgeIp = '2001:db8:1:3::1'
    expect((await wrongPair()).status).toBe(400)
  })

  it('a flood from many addresses never stops a paired device from signing in', async () => {
    const m = await macSession()
    for (let i = 1; i <= 40; i++) {
      edgeIp = `192.0.2.${i}`
      for (let k = 0; k < 4; k++) await badSession(k % 2 ? m.id : 'ffffffffffffffff')
    }
    edgeIp = '198.51.100.60'
    expect((await sessionFor(pub, m.id, m.key)).status).toBe(200)
  })

  it('an attacker who knows a device id cannot lock it out from another address; known and unknown ids look the same', async () => {
    const m = await macSession()
    edgeIp = '192.0.2.200'
    const known = []
    for (let i = 0; i < 14; i++) known.push((await badSession(m.id)).status)
    edgeIp = '192.0.2.201'
    const unknown = []
    for (let i = 0; i < 14; i++) unknown.push((await badSession('ffffffffffffffff')).status)
    expect(known).toEqual([...Array(10).fill(401), ...Array(4).fill(429)])
    expect(unknown).toEqual(known)
    edgeIp = '198.51.100.61'
    expect((await sessionFor(pub, m.id, m.key)).status).toBe(200)
  })

  it('30 401s in 10 minutes: 429 for strangers there, while a paired device behind the same address signs in and works', async () => {
    const m = await macSession()
    for (let i = 0; i < 30; i++) await fetch(`${pub}/api/home`)
    expect((await fetch(`${pub}/api/ping`)).status).toBe(429)
    expect((await fetch(`${pub}/api/home`)).status).toBe(429)
    expect((await badSession('ffffffffffffffff')).status).toBe(429)
    const r = await sessionFor(pub, m.id, m.key)
    expect(r.status).toBe(200)
    const { token } = (await r.json()) as { token: string }
    expect((await rpc(pub, bearer(token))).status).toBe(200)
    expect(await hello(token)).toBe('ready')
    edgeIp = '198.51.100.99'
    expect((await fetch(`${pub}/api/ping`)).status).toBe(200)
  })
})

/** Says hello on the public listener: 'ready', or the close code. */
async function hello(token: string): Promise<string> {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: FROM })
  return new Promise((done, fail) => {
    ws.on('error', fail)
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token })))
    ws.on('message', () => (done('ready'), ws.close()))
    ws.on('close', (c) => done(String(c)))
  })
}

describe('public listener: the edge names the client', () => {
  it('a request without exactly one valid X-Nisso-Client-IP is refused, whatever it asks for', async () => {
    const direct = `http://127.0.0.1:${bridge.publicPort}`
    for (const headers of [{}, { 'x-nisso-client-ip': '' }, { 'x-nisso-client-ip': 'localhost' }, { 'x-nisso-client-ip': '1.2.3.4, 5.6.7.8' }, { 'x-nisso-client-ip': '1.2.3' }]) {
      for (const p of ['/', '/api/ping', '/api/home']) expect((await fetch(`${direct}${p}`, { headers })).status, p).toBe(400)
      const ws = new WebSocket(`${direct.replace('http', 'ws')}/api/events`, { headers })
      await expect(new Promise((_, rej) => ws.once('error', rej))).rejects.toThrow(/400/)
    }
    // Sent twice: Node joins them, so it is not one address.
    const twice = await new Promise<number>((done, fail) => {
      http.get({ host: '127.0.0.1', port: bridge.publicPort!, path: '/api/ping', headers: ['Host', 'x', 'X-Nisso-Client-IP', '1.2.3.4', 'X-Nisso-Client-IP', '5.6.7.8'] as never }, (r) => (r.resume(), done(r.statusCode ?? 0))).on('error', fail)
    })
    expect(twice).toBe(400)
    expect((await fetch(`${direct}/api/ping`, { headers: FROM })).status).toBe(200)
    // The tailnet listener does not use it.
    expect((await fetch(`${tailnet}/api/ping`)).status).toBe(200)
  })
})

describe('sockets', () => {
  const open = (ip: string) => new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: { 'x-nisso-client-ip': ip } })
  const up = (ws: WebSocket) => new Promise<void>((r, rej) => (ws.once('open', () => r()), ws.once('error', rej)))

  it('at most 8 sockets of one source may wait without a hello; signed-in ones do not count', async () => {
    const m = await macSession()
    const mine = await Promise.all(Array.from({ length: 3 }, async () => {
      const ws = open('2001:db8:1:2::9')
      await up(ws)
      ws.send(JSON.stringify({ type: 'hello', token: m.token }))
      await new Promise((r) => ws.once('message', r))
      return ws
    }))
    const waiting = Array.from({ length: MAX_PENDING_WS }, (_, i) => open(`2001:db8:1:2::${i + 1}`))
    await Promise.all(waiting.map(up))
    await expect(up(open('2001:db8:1:2:5::1'))).rejects.toThrow(/429/)
    const other = open('2001:db8:1:3::1')
    await up(other)
    // Their time runs out: the next one gets in.
    await Promise.all(waiting.map((w) => new Promise((r) => w.once('close', r))))
    const next = open('2001:db8:1:2:5::1')
    await up(next)
    for (const w of [...mine, other, next]) w.terminate()
  })

  it('a revoke by the CLI ends the socket with no request in between', async () => {
    const p = await phoneSession()
    const ws = open('198.51.100.7')
    await up(ws)
    ws.send(JSON.stringify({ type: 'hello', token: p.token }))
    await new Promise((r) => ws.once('message', r))
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
    await new Promise((r) => setTimeout(r, 15))
    new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json'))).revoke(p.id)
    expect(await closed).toBe(4401)
  })

  it('a session that ran out ends its socket; one renewed on the same socket goes on', async () => {
    const m = await macSession()
    const sockets: WebSocket[] = []
    const closed: Promise<number>[] = []
    for (let i = 0; i < 2; i++) {
      const w = open('198.51.100.7')
      sockets.push(w)
      closed.push(new Promise((r) => w.once('close', (c) => r(c))))
      await up(w)
      w.send(JSON.stringify({ type: 'hello', token: m.token }))
      await new Promise((r) => w.once('message', r))
    }
    clock = 14 * 60_000
    const fresh = ((await (await sessionFor(pub, m.id, m.key)).json()) as { token: string }).token
    sockets[1].send(JSON.stringify({ type: 'hello', token: fresh }))
    await new Promise((r) => setTimeout(r, 60))
    clock = 15 * 60_000 + 1000
    expect(await closed[0]).toBe(4401)
    await new Promise((r) => setTimeout(r, 120))
    expect(sockets[1].readyState).toBe(WebSocket.OPEN)
    sockets[1].terminate()
  })
})

describe('tailnet listener (0.3.0 behaviour)', () => {
  it('gate 1 still runs first; /api/ping answers; a device session works beside the legacy token', async () => {
    expect((await rpc(tailnet, {})).status).toBe(403)
    expect((await fetch(`${tailnet}/api/ping`)).status).toBe(200)
    const key = newMacDeviceKey()
    const d = devices.addKeyDevice({ name: 'Mac', kind: 'mac', machineId: randomUUID(), alg: 'ed25519', publicKey: key.publicKey })
    // The tailnet origin comes from tailscale serve's Host (only after gate 1).
    const r = await sessionFor(tailnet, d.id, key, 'https://vps.tail1234.ts.net', { ...TS, host: 'vps.tail1234.ts.net' })
    expect(r.status).toBe(200)
    const { token } = (await r.json()) as { token: string }
    expect((await rpc(tailnet, { ...TS, ...bearer(token) })).status).toBe(200)
    // The same session works on the public path (sessions are not bound to the listener, only to the device).
    expect((await rpc(pub, bearer(token))).status).toBe(200)
  })

  it('after the cutover (phase 5) a legacy token is refused on the tailnet too; a device session still works', async () => {
    const { token: legacy } = devices.exchange(devices.startPairing().code, 'Old phone')!
    expect((await rpc(tailnet, { ...TS, ...bearer(legacy) })).status).toBe(200)
    const m = await macSession()
    const cut = await startBridge({
      handlers, devices, broadcaster: { send: () => undefined, addSink: () => () => undefined },
      chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
      snapshot: () => ({ conn: {}, inbox: [] }), staticDir: tmp, ownerLogin: () => OWNER, devMode: false, port: 0, auth, legacyTokens: false, helloTimeoutMs: 200
    })
    try {
      const base = `http://127.0.0.1:${cut.port}`
      expect((await rpc(base, { ...TS, ...bearer(legacy) })).status).toBe(401)
      expect((await rpc(base, { ...TS, ...bearer(m.token) })).status).toBe(200)
      const hello = async (token: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${cut.port}/api/events`, { headers: TS })
        return new Promise<string>((done) => {
          ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token })))
          ws.on('message', () => (done('in'), ws.close()))
          ws.on('close', (c) => done(String(c)))
        })
      }
      expect(await hello(legacy)).toBe('4401')
      expect(await hello(m.token)).toBe('in')
    } finally {
      await cut.close()
    }
  })

  it('/api/sync on the tailnet listener needs no device session (gate 1 + the sync token, as before)', async () => {
    expect((await fetch(`${tailnet}/api/sync/hello`, { method: 'POST', headers: TS, body: '{}' })).status).toBe(200)
    expect(sync.mock.calls[0][3]).toBeUndefined()
  })
})

/** The Mac's public door: Tailscale Funnel says who asks in X-Forwarded-For, and there is no Caddy in front. */
describe('public listener behind Funnel', () => {
  let mac: Bridge
  let door: string
  const XFF = { 'x-forwarded-for': '198.51.100.7' }
  const start = (over: Partial<BridgeOpts> = {}) =>
    startBridge({
      handlers, devices, broadcaster,
      chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
      snapshot: () => ({ conn: {}, inbox: [] }), staticDir: path.join(tmp, 'www'), ownerLogin: () => OWNER, devMode: false, port: 0, auth, clientIpFrom: 'funnel', helloTimeoutMs: 60_000,
      // The Mac that the tests run on has no say in them.
      netstat: async () => ({ stdout: '1000 KB allocated to network (1% in use)' }), ...over
    })
  /** A GET with exactly these headers; an array is sent as that many header lines. */
  const status = (p: string, headers: http.OutgoingHttpHeaders) =>
    new Promise<number>((done, fail) => {
      http.get(`${door}${p}`, { headers, agent: false }, (r) => (r.resume(), done(r.statusCode ?? 0))).on('error', fail)
    })
  /** What a WebSocket upgrade is answered: 101, or the status of its refusal. */
  const upgrade = (p: string, headers: http.OutgoingHttpHeaders) =>
    new Promise<number>((done, fail) => {
      const req = http.get(`${door}${p}`, { agent: false, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } }, (r) => (r.resume(), done(r.statusCode ?? 0)))
      req.on('upgrade', (_r, socket) => (socket.destroy(), done(101)))
      req.on('error', fail)
    })
  const pairKey = (code: string, ip: string, key = newMacDeviceKey()) =>
    post(door, '/api/auth/pair', { code, name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey }, { 'x-forwarded-for': ip })

  beforeEach(async () => {
    mac = await start()
    door = `http://127.0.0.1:${await mac.openPublic(0)}`
  })
  afterEach(() => mac.close())

  it('funnel: the widget signs in by itself; a stranger gets no list, and the ping says the API number', async () => {
    const { token } = await (await phoneOn()).session()
    expect(await status('/api/widget', { ...XFF, ...bearer(token) })).toBe(200)
    expect(await status('/api/widget', XFF)).toBe(401)
    expect(await status('/api/widget', { ...XFF, 'tailscale-user-login': OWNER })).toBe(401)
    expect(await (await fetch(`${door}/api/ping`, { headers: XFF })).json()).toEqual({ nisso: true, id: VPS_ID, api: 2 })
  })

  it('funnel: a request with no, two or a malformed X-Forwarded-For is 400', async () => {
    const bad = [
      undefined, '', 'localhost', 'unknown', '1.2.3', '01.2.3.4', '1.2.3.4, 5.6.7.8', '1.2.3.4,', ',1.2.3.4', ['1.2.3.4', '5.6.7.8'], ['1.2.3.4', '1.2.3.4'], ['1.2.3.4', ''],
      '1.2.3.4:5678', '[2001:db8::1]', '[2001:db8::1]:443', 'fe80::1%en0', '2001:db8::1%1', '2001:db8::1, 1.2.3.4', 'for=1.2.3.4', '1.2.3.4 x'
    ]
    const { token } = await (await phoneOn()).session()
    for (const v of bad) {
      const headers = { ...TS, ...bearer(token), ...(v === undefined ? {} : { 'x-forwarded-for': v }) }
      for (const p of ['/', '/nothing', '/api/ping', '/api/home', '/api/events']) expect(await status(p, headers), `${p} ${v}`).toBe(400)
      for (const p of ['/api/events', '/nothing']) expect(await upgrade(p, headers), `upgrade ${p} ${v}`).toBe(400)
    }
    for (const ip of ['1.2.3.4', '2001:db8::1', '::ffff:1.2.3.4']) {
      expect(await status('/api/ping', { 'x-forwarded-for': ip }), ip).toBe(200)
      expect(await upgrade('/api/events', { 'x-forwarded-for': ip }), ip).toBe(101)
    }
  })

  it('funnel: a refused address never reaches the pairing code or the limits', async () => {
    const { code } = devices.startPairing()
    for (let i = 0; i < 40; i++) expect((await pairKey(i % 2 ? code : 'WRONG000', '1.2.3.4, 5.6.7.8')).status).toBe(400)
    expect(devices.list()).toHaveLength(0)
    expect(auth.limiter.size()).toBe(0)
    expect((await pairKey(code, '1.2.3.4')).status).toBe(200)
  })

  it("only the door's own name is answered: anything else is 404 before all else, upgrades too", async () => {
    await mac.close()
    let origin: string | null = 'https://mac.tail1234.ts.net:10000'
    mac = await start({ publicOrigin: () => origin, funnelLimits: { strangers: 1 } })
    door = `http://127.0.0.1:${await mac.openPublic(0)}`
    const ours = 'mac.tail1234.ts.net:10000'
    const { code } = devices.startPairing()
    for (const host of [undefined, 'mac.tail1234.ts.net', 'mac.tail1234.ts.net:19535', 'evil.example', `x@${ours}`, `${ours}.evil.example`, '127.0.0.1']) {
      const named: http.OutgoingHttpHeaders = host === undefined ? {} : { host }
      // Not even that the address it came from is missing or used up is told.
      for (const p of ['/', '/api/ping', '/api/home', '/nothing']) for (const from of [XFF, {}]) expect(await status(p, { ...named, ...from }), `${p} ${host}`).toBe(404)
      for (const from of [XFF, {}]) expect(await upgrade('/api/events', { ...named, ...from }), `upgrade ${host}`).toBe(404)
      expect((await post(door, '/api/auth/pair', { code: 'WRONG000' }, { ...XFF, ...(host ? { host } : {}) })).status).toBe(404)
    }
    expect(auth.limiter.size()).toBe(0)
    expect(await status('/api/ping', { host: ours })).toBe(400)
    expect(await status('/api/ping', { host: ours, ...XFF })).toBe(200)
    expect(await status('/api/ping', { host: ours.toUpperCase(), ...XFF })).toBe(200)
    expect(await upgrade('/api/events', { host: ours, ...XFF })).toBe(101)
    // Another name, and no door any more.
    origin = 'https://renamed.tail1234.ts.net'
    expect(await status('/api/ping', { host: ours, ...XFF })).toBe(404)
    expect(await status('/api/ping', { host: 'renamed.tail1234.ts.net', ...XFF })).toBe(200)
    origin = null
    expect(await status('/api/ping', { host: 'renamed.tail1234.ts.net', ...XFF })).toBe(404)
    expect(await upgrade('/api/events', { host: 'renamed.tail1234.ts.net', ...XFF })).toBe(404)
    // The tailnet listener does not ask for it.
    expect((await post(`http://127.0.0.1:${mac.port}`, '/api/auth/pair', { code, name: 'x', kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey }, TS)).status).toBe(200)
  })

  it('whoever asks for another name does not hold the connection with a body that never ends', async () => {
    await mac.close()
    mac = await start({ publicOrigin: () => 'https://mac.tail1234.ts.net' })
    door = `http://127.0.0.1:${await mac.openPublic(0)}`
    const s = net.connect(Number(new URL(door).port), '127.0.0.1')
    let got = ''
    s.on('data', (d) => (got += d)).on('error', () => undefined)
    const ended = new Promise((r) => s.once('close', r))
    s.write('POST /api/auth/pair HTTP/1.1\r\nHost: evil.example\r\nX-Forwarded-For: 1.2.3.4\r\nContent-Length: 50000\r\n\r\n{')
    await ended
    expect(got).toContain(' 404 ')
  })

  it('funnel: X-Nisso-Client-IP is not read', async () => {
    expect(await status('/api/ping', FROM)).toBe(400)
    expect(await upgrade('/api/events', FROM)).toBe(400)
    // Beside the true one it changes nothing: the 30 count for the address Tailscale gave.
    for (let i = 0; i < 30; i++) expect(await status('/api/home', { ...XFF, 'x-nisso-client-ip': `192.0.2.${i}` })).toBe(401)
    expect(await status('/api/ping', { ...XFF, 'x-nisso-client-ip': '192.0.2.99' })).toBe(429)
    expect(await status('/api/ping', { 'x-forwarded-for': '192.0.2.1' })).toBe(200)
  })

  it('edge: X-Forwarded-For is not read', async () => {
    // The VPS's listener of the other tests, which says nothing about where the address comes from.
    door = `http://127.0.0.1:${bridge.publicPort}`
    expect(await status('/api/ping', XFF)).toBe(400)
    expect(await upgrade('/api/events', XFF)).toBe(400)
    expect(await status('/api/ping', { ...FROM, 'x-forwarded-for': 'junk' })).toBe(200)
  })

  it("public: a legacy token is 401, /api/pair is 401 and makes no device, also with the owner's Tailscale-User-Login", async () => {
    const { token } = devices.exchange(devices.startPairing().code, 'old phone')!
    const { code } = devices.startPairing()
    for (const more of [{}, TS, { ...TS, host: 'mac.tail1234.ts.net', 'tailscale-user-name': 'Owner' }]) {
      const from = { ...XFF, ...more }
      expect((await post(door, '/api/rpc/inbox', { args: [] }, { ...from, ...bearer(token) })).status).toBe(401)
      expect((await post(door, '/api/rpc/inbox', { args: [] }, from)).status).toBe(401)
      expect((await post(door, '/api/pair', { code, name: 'x' }, from)).status).toBe(401)
      expect((await post(door, '/api/pair', { code, name: 'x' }, { ...from, ...bearer(token) })).status).toBe(401)
      const ws = new WebSocket(`${door.replace('http', 'ws')}/api/events`, { headers: from })
      const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
      await new Promise((r) => ws.once('open', r))
      ws.send(JSON.stringify({ type: 'hello', token }))
      expect(await closed).toBe(4401)
    }
    expect(devices.list()).toHaveLength(1)
    expect(handlers[IPC.inbox]).not.toHaveBeenCalled()
    // It is this listener that refuses them: the tailnet one takes both, and the code was not used up.
    const own = `http://127.0.0.1:${mac.port}`
    expect((await post(own, '/api/rpc/inbox', { args: [] }, { ...TS, ...bearer(token) })).status).toBe(200)
    expect((await post(own, '/api/pair', { code, name: 'x' }, TS)).status).toBe(200)
  })

  async function phoneOn(ip = '203.0.113.20') {
    const key = newMacDeviceKey()
    const paired = await pairKey(devices.startPairing().code, ip, key)
    expect(paired.status).toBe(200)
    const { deviceId } = (await paired.json()) as { deviceId: string }
    return { deviceId, session: async () => (await (await sessionFor(door, deviceId, key, ORIGIN, { 'x-forwarded-for': ip })).json()) as { token: string } }
  }

  it('public: a phone pairs with a key, opens a session, calls inbox', async () => {
    const phone = await phoneOn()
    const { token } = await phone.session()
    const r = await post(door, '/api/rpc/inbox', { args: [] }, { ...XFF, ...bearer(token) })
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true, value: [{ id: 1 }] })
    expect(devices.get(phone.deviceId)?.lastSeenIp).toBe(XFF['x-forwarded-for'])
    // What a paired phone may do is the same as over Tailscale.
    expect((await post(door, '/api/rpc/vaultRemove', { args: ['x'] }, { ...XFF, ...bearer(token) })).status).toBe(403)
    expect((await post(door, '/api/auth/pairing/start', {}, { ...XFF, ...bearer(token) })).status).toBe(403)
  })

  it('public: 20 wrong codes from one address, then the right one from another', async () => {
    const { code } = devices.startPairing()
    const wrong = []
    for (let i = 0; i < 20; i++) wrong.push((await pairKey('WRONG000', '192.0.2.1')).status)
    expect(wrong).toEqual([...Array(5).fill(400), ...Array(15).fill(429)])
    expect((await pairKey(code, '192.0.2.1')).status).toBe(429)
    expect((await pairKey(code, '198.51.100.50')).status).toBe(200)
    const log = fs.readFileSync(path.join(tmp, 'auth-log.jsonl'), 'utf8')
    expect(log).not.toContain(code)
    expect(log).not.toContain('WRONG000')
  })

  it('what an address used up stays used up when the door closes and opens', async () => {
    const { code } = devices.startPairing()
    for (let i = 0; i < 5; i++) await pairKey('WRONG000', '192.0.2.1')
    await mac.closePublic()
    door = `http://127.0.0.1:${await mac.openPublic(0)}`
    expect((await pairKey(code, '192.0.2.1')).status).toBe(429)
    expect((await pairKey(code, '192.0.2.2')).status).toBe(200)
  })

  describe('slow and many clients', () => {
    let raws: net.Socket[] = []
    afterEach(() => {
      for (const r of raws) r.destroy()
      raws = []
    })
    const reopen = async (funnelLimits: BridgeOpts['funnelLimits'], over: Partial<BridgeOpts> = {}) => {
      await mac.close()
      // Time ends nobody here, unless a test is about that.
      mac = await start({ funnelLimits: { strangerBodyMs: 60_000, headersMs: 60_000, ...funnelLimits }, ...over })
      door = `http://127.0.0.1:${await mac.openPublic(0)}`
    }
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    /** A connection by hand: what it was answered so far, and whether it was cut. */
    function raw(text: string) {
      const s = net.connect(Number(new URL(door).port), '127.0.0.1')
      raws.push(s)
      const c = { s, got: '', cut: false }
      s.on('error', () => undefined)
      s.on('data', (d) => (c.got += d))
      s.on('close', () => (c.cut = true))
      s.write(text)
      return c
    }
    const connected = (...cs: { s: net.Socket }[]) => Promise.all(cs.map(({ s }) => s.connecting && new Promise((r) => s.once('connect', r))))
    /** The server has begun with it, so it has its place: 100 and 101 are said in that same step. */
    const inside = async <C extends { got: string }>(c: C): Promise<C> => (await until(() => expect(c.got).toMatch(/^HTTP\/1.1 10[01] /)), c)
    /** What the server did until now has arrived: a round trip that takes no place. */
    const settled = async () => void (await fetch(`http://127.0.0.1:${mac.port}/api/ping`))
    const head = (p: string, ip: string, length: number, token = '') =>
      `POST ${p} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${ip}\r\n${token ? `Authorization: Bearer ${token}\r\n` : ''}Expect: 100-continue\r\nContent-Length: ${length}\r\n\r\n`
    /** A stranger's request whose body never comes. */
    const slow = (ip: string) => inside(raw(head('/api/auth/pair', ip, 50)))
    const inbox = (token: string, ip = '198.51.100.7') => post(door, '/api/rpc/inbox', { args: [] }, { 'x-forwarded-for': ip, ...bearer(token) })
    const events = async (ip: string) => {
      const ws = new WebSocket(`${door.replace('http', 'ws')}/api/events`, { headers: { 'x-forwarded-for': ip } })
      const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
      ws.on('error', () => undefined)
      await new Promise((r, no) => (ws.once('open', r), ws.once('error', no)))
      return { ws, closed, hello: (token: string) => new Promise<void>((r) => (ws.once('message', () => r()), ws.send(JSON.stringify({ type: 'hello', token })))) }
    }

    it('headers that do not come are not waited for', async () => {
      await reopen({ headersMs: 60 })
      const c = raw('GET / HTTP/1.1\r\nHost: x\r\n')
      await until(() => expect(c.cut).toBe(true))
    })

    it("a stranger's body has a time limit, also one that was refused already; a paired phone's goes on", async () => {
      const { token } = await (await phoneOn()).session()
      await reopen({ strangerBodyMs: 80 })
      const pair = await slow('192.0.2.1')
      const refused = raw(head('/api/rpc/inbox', '192.0.2.2', 20_000_000) + '{')
      const page = raw(head('/', '192.0.2.3', 20_000_000) + '{')
      const mine = raw(head('/api/rpc/inbox', '192.0.2.4', 11, token) + '{"args"')
      await until(() => expect([pair.cut, refused.cut, page.cut]).toEqual([true, true, true]))
      expect(refused.got).toContain(' 401 ')
      expect(mine.cut).toBe(false)
      mine.s.write(':[]}')
      await until(() => expect(mine.got).toContain(' 200 '))
    })

    it('one address has so many requests without a session at once; others, and a paired phone there, are not held up', async () => {
      await reopen({ strangersEach: 3 })
      const phone = await phoneOn('192.0.2.1')
      const { token } = await phone.session()
      const elsewhere = await slow('192.0.2.9')
      const held = [await slow('192.0.2.1'), await slow('192.0.2.1'), await slow('192.0.2.1')]
      await settled()
      expect(held.some((h) => h.cut)).toBe(false)
      // Somebody else there, or the owner, who comes to sign in: whoever takes longest makes room.
      expect((await post(door, '/api/auth/challenge', {}, { 'x-forwarded-for': '192.0.2.2' })).status).toBe(200)
      await settled()
      expect(held.some((h) => h.cut)).toBe(false)
      expect((await post(door, '/api/auth/challenge', {}, { 'x-forwarded-for': '192.0.2.1' })).status).toBe(200)
      await settled()
      expect(held.map((h) => h.cut)).toEqual([true, false, false])
      expect((await inbox(token, '192.0.2.1')).status).toBe(200)
      // The page itself is counted apart.
      await slow('192.0.2.1')
      expect(await status('/', { 'x-forwarded-for': '192.0.2.1' })).toBe(200)
      await settled()
      expect(held.map((h) => h.cut)).toEqual([true, false, false])
      expect(elsewhere.cut).toBe(false)
    })

    it('strangers from everywhere: the oldest goes, so a phone can always sign in, and one that is in does not notice', async () => {
      await reopen({ strangers: 10 })
      const phone = await phoneOn()
      const { token } = await phone.session()
      const mine = await inside(raw(head('/api/rpc/inbox', '192.0.2.4', 11, token) + '{"args"'))
      const ws = await events('203.0.113.20')
      await ws.hello(token)
      const held: Awaited<ReturnType<typeof slow>>[] = []
      for (let i = 0; i < 10; i++) held.push(await slow(`192.0.2.${100 + i}`))
      await settled()
      expect(held.some((h) => h.cut)).toBe(false)
      const again = await phone.session()
      expect((await inbox(again.token)).status).toBe(200)
      await settled()
      expect(held.map((h) => h.cut)).toEqual([true, ...Array(9).fill(false)])
      for (let i = 0; i < 30; i++) await slow(`198.51.100.${i}`)
      await until(() => expect(held.every((h) => h.cut)).toBe(true))
      expect(mine.cut).toBe(false)
      mine.s.write(':[]}')
      await until(() => expect(mine.got).toContain(' 200 '))
      expect(ws.ws.readyState).toBe(WebSocket.OPEN)
      ws.ws.terminate()
    })

    it('what is answered gives its place back, on one connection and on many', async () => {
      await reopen({ strangers: 2, strangersEach: 2, files: 2, requests: 2 })
      const { token } = await (await phoneOn()).session()
      const one = raw('')
      for (let i = 0; i < 12; i++) {
        one.got = ''
        one.s.write(['GET /api/ping', 'GET /', 'GET /api/home', 'HEAD /', 'GET /none'][i % 5] + ' HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 192.0.2.1\r\n\r\n')
        await vi.waitFor(() => expect(one.got).toMatch(/^HTTP\/1.1 (200|401|404)/), { interval: 2, timeout: 30_000 })
        expect((await inbox(token)).status).toBe(200)
        expect((await post(door, '/api/auth/challenge', {}, { 'x-forwarded-for': '192.0.2.1' })).status).toBe(200)
      }
      expect(one.cut).toBe(false)
    })

    it('a connection that ends gives back the places of all that was asked on it', async () => {
      handlers[IPC.boards] = vi.fn(() => new Promise<unknown>(() => undefined))
      await reopen({ requests: 2 })
      const { token } = await (await phoneOn()).session()
      const both = raw((head('/api/rpc/boards', '192.0.2.1', 11, token) + '{"args":[]}').repeat(2))
      await until(() => expect(handlers[IPC.boards]).toHaveBeenCalledTimes(2))
      expect((await inbox(token)).status).toBe(429)
      both.s.destroy()
      await until(async () => expect((await inbox(token)).status).toBe(200))
    })

    it('a paired phone has its own limit, of requests and of sockets', async () => {
      const held: (() => void)[] = []
      handlers[IPC.boards] = vi.fn(() => new Promise<unknown>((r) => held.push(() => r([]))))
      await reopen({ requests: 3, sockets: 2 })
      const a = await (await phoneOn()).session()
      const b = await (await phoneOn()).session()
      const going = [1, 2, 3].map(() => post(door, '/api/rpc/boards', { args: [] }, { ...XFF, ...bearer(a.token) }))
      await until(() => expect(held).toHaveLength(3))
      expect((await inbox(a.token)).status).toBe(429)
      expect((await inbox(b.token)).status).toBe(200)
      held.forEach((h) => h())
      expect((await Promise.all(going)).map((r) => r.status)).toEqual([200, 200, 200])
      expect((await inbox(a.token)).status).toBe(200)

      const mine = []
      for (let i = 0; i < 3; i++) {
        mine.push(await events('198.51.100.7'))
        await mine[i].hello(a.token)
      }
      const other = await events('198.51.100.7')
      await other.hello(b.token)
      expect(await mine[0].closed).toBe(1008)
      expect([mine[1], mine[2], other].map((x) => x.ws.readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN, WebSocket.OPEN])
      for (const x of [...mine, other]) x.ws.terminate()
    })

    it('sockets that do not say who they are: the oldest goes when there are too many', async () => {
      await reopen({ strangers: 3 })
      const { token } = await (await phoneOn()).session()
      const waiting: Awaited<ReturnType<typeof events>>[] = []
      for (let i = 0; i < 3; i++) waiting.push(await events(`192.0.2.${i}`))
      // Many in one go: each takes a place of its own.
      const more = [10, 11, 12].map(() => raw(''))
      await connected(...more)
      more.forEach((c, i) => c.s.write(`GET /api/events HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 192.0.2.${i + 10}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`))
      await until(() => expect(waiting.map((w) => w.ws.readyState)).toEqual(Array(3).fill(WebSocket.CLOSED)))
      for (const c of more) await inside(c)
      await settled()
      expect(more.map((c) => [c.got.slice(0, 12), c.cut])).toEqual(Array(3).fill(['HTTP/1.1 101', false]))
      const mine = await events('203.0.113.20')
      await mine.hello(token)
      for (let i = 20; i < 26; i++) await events(`192.0.2.${i}`)
      await settled()
      expect(mine.ws.readyState).toBe(WebSocket.OPEN)
      await mac.closePublic()
    })

    it('an answer that nobody reads is given up; a long answer that is still being made is not', async () => {
      fs.writeFileSync(path.join(tmp, 'www', 'big.js'), Buffer.alloc(30 * 1024 * 1024, 32))
      handlers[IPC.boards] = vi.fn(async () => (await wait(400), []))
      await reopen({ idleMs: 100 })
      const { token } = await (await phoneOn()).session()
      const c = net.connect(Number(new URL(door).port), '127.0.0.1')
      raws.push(c)
      c.on('error', () => undefined)
      const made = vi.spyOn(fs, 'createReadStream')
      c.pause()
      c.write('GET /big.js HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 192.0.2.1\r\n\r\n')
      expect((await post(door, '/api/rpc/boards', { args: [] }, { ...XFF, ...bearer(token) })).status).toBe(200)
      const file = made.mock.results[0].value as fs.ReadStream
      made.mockRestore()
      await until(() => expect(file.closed).toBe(true))
    })

    it('so many connections in all', async () => {
      await reopen({ connections: 4 })
      const all = [1, 2, 3, 4].map(() => raw(''))
      await connected(...all)
      const fifth = raw('')
      await until(() => expect(fifth.cut).toBe(true))
      expect(all.some((c) => c.cut)).toBe(false)
      // The tailnet listener has none of this.
      expect((await fetch(`http://127.0.0.1:${mac.port}/api/ping`)).status).toBe(200)
    })

    it('as they are set, strangers and the page leave room for paired phones', () => {
      const l = FUNNEL_LIMITS
      const phone = l.requests + l.sockets
      // API requests, sockets and files have two rooms each.
      expect(l.connections - 4 * l.strangers - 2 * l.files).toBeGreaterThanOrEqual(2 * phone)
      // The longest a phone waits for a transcription, the sound's way here included.
      expect(l.requestMs).toBeGreaterThanOrEqual(transcribeLimitMs(MAX_PCM))
    })

    /** Each from a network of its own. */
    const anywhere = (i: number) => `2001:db8:${(i >> 12).toString(16)}:${(i & 0xfff).toString(16)}::1`
    const silent = (ip: string) =>
      raw(`GET /api/events HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${ip}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
    /** A download that nobody reads further than its beginning, which is here: it has its place. */
    async function download(ip: string): Promise<net.Socket> {
      const c = net.connect(Number(new URL(door).port), '127.0.0.1')
      raws.push(c)
      c.on('error', () => undefined).on('readable', () => undefined)
      c.write(`GET /big.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Forwarded-For: ${ip}\r\n\r\n`)
      await until(() => expect(c.readableLength).toBeGreaterThan(0))
      return c
    }

    // From everywhere: the phone has just got a new address, so it is a stranger there until it says hello.
    const places = [
      ['from everywhere', anywhere, '203.0.113.77'],
      ["at the phone's own address", () => '192.0.2.1', '192.0.2.1']
    ] as const

    it.each(places)('silent sockets %s: the phone gets in and stays, whoever was silent for longest goes', async (_where, from, at) => {
      // More than the pending sockets that one address may have behind Caddy.
      const room = MAX_PENDING_WS + 4
      await reopen(from === anywhere ? { strangers: room } : { strangersEach: room })
      const { token } = await (await phoneOn('192.0.2.1')).session()
      let n = 0
      const come = () => inside(silent(from(n++)))
      const full = []
      for (let i = 0; i < room; i++) full.push(await come())
      for (let round = 1; round <= 2; round++) {
        const phone = await events(at)
        // As many come as there are other places, before it says hello.
        for (let i = 1; i < room; i++) full.push(await come())
        await settled()
        expect(full.map((c) => c.cut)).toEqual(full.map((_, i) => i < full.length - room + 1))
        await phone.hello(token)
        // Now it has no place to lose, and its own is free again.
        full.push(await come())
        await settled()
        expect(full.filter((c) => !c.cut)).toHaveLength(room)
        for (let i = 0; i < 2 * room; i++) full.push(await come())
        await settled()
        expect(full.map((c) => c.cut)).toEqual(full.map((_, i) => i < full.length - room))
        expect(phone.ws.readyState).toBe(WebSocket.OPEN)
        phone.ws.terminate()
      }
    })

    it('a socket whose time is up and that does not answer the close keeps nobody out', async () => {
      // This clock goes on when the test says so.
      const HELLO_MS = 54_321
      const due: (() => void)[] = []
      const real = globalThis.setTimeout
      const clock = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => {
        if (ms === HELLO_MS) due.push(fn)
        return real(fn, ms, ...(a as []))
      }) as typeof setTimeout)
      try {
        const room = MAX_PENDING_WS + 4
        await reopen({ strangersEach: room }, { helloTimeoutMs: HELLO_MS })
        const { token } = await (await phoneOn('192.0.2.1')).session()
        const late: ReturnType<typeof raw>[] = []
        for (let i = 0; i < room; i++) late.push(await inside(silent('192.0.2.1')))
        expect(due).toHaveLength(room)
        for (const up of due) up()
        await until(() => expect(late.every((c) => c.got.includes('hello timeout'))).toBe(true))
        const phone = await events('192.0.2.1')
        await phone.hello(token)
        expect(phone.ws.readyState).toBe(WebSocket.OPEN)
        phone.ws.terminate()
      } finally {
        clock.mockRestore()
      }
    })

    it.each(places)('downloads that nobody reads %s: the one that gets on stays until it is through', async (_where, from, at) => {
      // Never more than 20 unread at once, here and below: each fills the buffers of the whole system.
      const files = 6
      const MB = 1024 * 1024
      // What the system takes unread counts as getting on: each step reads more than that.
      const size = 14 * MB
      fs.writeFileSync(path.join(tmp, 'www', 'big.js'), Buffer.alloc(size, 32))
      await reopen({ files })
      const asked: net.Socket[] = []
      const come = async (i: number) => {
        asked.push(await download(from(i)))
        if (asked.length > files) asked.shift()!.destroy()
      }
      await phoneOn('192.0.2.1')
      for (let i = 0; i < files; i++) await come(i)
      const page = net.connect(Number(new URL(door).port), '127.0.0.1')
      raws.push(page)
      page.write(`GET /big.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Forwarded-For: ${at}\r\n\r\n`)
      const parts = page[Symbol.asyncIterator]() as AsyncIterator<Buffer>
      let got = 0
      // Rejects when it was cut off.
      const read = async (to: number) => {
        while (got < to) {
          const part = await parts.next()
          if (part.done) return
          got += part.value.length
        }
      }
      for (let i = 1; i <= 2 * files; i++) {
        await read(i * MB)
        await come(files + i)
      }
      await read(Infinity)
      expect(got).toBeGreaterThan(size)
    })

    it('where a paired phone was last seen nobody from elsewhere takes its place, however many come', async () => {
      await reopen({ strangers: 3, strangersEach: 2, files: 3 })
      fs.writeFileSync(path.join(tmp, 'www', 'big.js'), Buffer.alloc(8 * 1024 * 1024, 32))
      const phone = await phoneOn('2001:db8:1:2::1')
      const { token } = await phone.session()
      // The same network, as a phone changes its address there.
      const file = await download('2001:db8:1:2::9')
      const sign = await inside(raw(head('/api/auth/challenge', '2001:db8:1:2::9', 2) + '{'))
      const ws = await events('2001:db8:1:2::9')
      const others = []
      for (let i = 0; i < 8; i++) {
        others.push(await inside(silent(`192.0.2.${i}`)), await slow(`192.0.2.${i}`))
        await download(`192.0.2.${i}`)
      }
      await settled()
      expect(others.map((x) => x.cut)).toEqual(others.map((_, i) => i < others.length - 6))
      await ws.hello(token)
      ws.ws.terminate()
      sign.s.write('}')
      await until(() => expect(sign.got).toContain(' 200 '))
      let size = 0
      file.removeAllListeners('readable').on('data', (d) => (size += d.length)).resume()
      await until(() => expect(size).toBeGreaterThan(8 * 1024 * 1024))
    })

    it('a socket that is refused takes nobody\'s place', async () => {
      await reopen({ strangers: 2 })
      const waiting = [silent('192.0.2.1'), silent('192.0.2.2')]
      await until(() => expect(waiting.every((w) => w.got.includes(' 101 '))).toBe(true))
      expect(await upgrade('/api/events', { ...XFF, origin: 'https://evil.example' })).toBe(403)
      expect(await upgrade('/api/events', { ...XFF, 'Sec-WebSocket-Key': 'bad' })).toBe(400)
      await settled()
      expect(waiting.map((w) => w.cut)).toEqual([false, false])
    })

    it('the files whose name changes with what is in them are kept by the phone; the page is asked for anew', async () => {
      fs.mkdirSync(path.join(tmp, 'www', 'assets'))
      for (const f of ['app-CNGAkqBS.js', 'app.js']) fs.writeFileSync(path.join(tmp, 'www', 'assets', f), '1')
      const kept = async (base: string, p: string, headers: Record<string, string>) => (await fetch(`${base}${p}`, { headers })).headers.get('cache-control')
      expect(await kept(door, '/assets/app-CNGAkqBS.js', XFF)).toBe('public, max-age=31536000, immutable')
      expect(await kept(door, '/assets/app.js', XFF)).toBeNull()
      expect(await kept(door, '/', XFF)).toBe('no-cache')
      // On every listener.
      expect(await kept(pub, '/assets/app-CNGAkqBS.js', {})).toBe('public, max-age=31536000, immutable')
      expect(await kept(tailnet, '/assets/app-CNGAkqBS.js', TS)).toBe('public, max-age=31536000, immutable')
    })

    it('whoever is cut off is reset, so that what was still to be sent is dropped at once', async () => {
      await reopen({ strangers: 1 })
      const first = await slow('192.0.2.1')
      const why = new Promise<string | undefined>((done) => (first.s.once('error', (e: NodeJS.ErrnoException) => done(e.code)), first.s.once('end', () => done('end'))))
      await slow('192.0.2.2')
      expect(await why).toBe('ECONNRESET')
    })

    it('what is large goes out piece by piece, to strangers and to paired phones', async () => {
      const size = 8 * 1024 * 1024
      const bytes = randomBytes(size)
      fs.writeFileSync(path.join(tmp, 'www', 'big.png'), bytes)
      handlers[IPC.inbox] = vi.fn(async () => bytes.toString('latin1').replace(/[^a-z]/g, 'x'))
      const { token } = await (await phoneOn()).session()
      const warned: Error[] = []
      const onWarning = (w: Error): void => void warned.push(w)
      process.on('warning', onWarning)
      // 128 pieces, 5 ms apart.
      let t0 = Date.now()
      const file = Buffer.from(await (await fetch(`${door}/big.png`, { headers: XFF })).arrayBuffer())
      expect(Date.now() - t0).toBeGreaterThan(500)
      expect(file.equals(bytes)).toBe(true)
      t0 = Date.now()
      const answer = (await (await inbox(token)).json()) as { ok: boolean; value: string }
      expect(Date.now() - t0).toBeGreaterThan(500)
      expect(answer.value).toHaveLength(size)
      process.off('warning', onWarning)
      expect(warned).toEqual([]) // of too many listeners on one answer
    })

    describe("when much of the Mac's network memory is in use", () => {
      let inUse = 0
      const netstat = vi.fn(async (file: string) => ({ stdout: file.endsWith('sysctl') ? '262144' : `1000000 KB allocated to network (${inUse}% in use)` }))
      const file = (ip: string, p = '/large.png', method = 'GET') => fetch(`${door}${p}`, { method, headers: { 'x-forwarded-for': ip } }).then(async (r) => (await r.arrayBuffer(), r))
      beforeEach(() => {
        inUse = 0
        netstat.mockClear()
        fs.writeFileSync(path.join(tmp, 'www', 'large.png'), Buffer.alloc(20_000, 32))
      })

      it("strangers' files get 503; where a paired phone was last seen they come, and signing in, calls and pairing go on", async () => {
        await reopen({}, { netstat })
        const phone = await phoneOn('192.0.2.1')
        const { token } = await phone.session()
        inUse = 40
        expect((await file('192.0.2.1')).status).toBe(200)
        expect((await file('192.0.2.1', '/')).status).toBe(200)
        expect((await inbox((await phone.session()).token, '192.0.2.3')).status).toBe(200)
        expect((await inbox(token)).status).toBe(200)
        expect(await status('/api/ping', { 'x-forwarded-for': '192.0.2.2' })).toBe(200)
        expect((await pairKey(devices.startPairing().code, '192.0.2.2')).status).toBe(200)
        expect(netstat).not.toHaveBeenCalled()
        for (const p of ['/', '/large.png']) {
          const no = await file('192.0.2.9', p)
          expect([no.status, Number(no.headers.get('retry-after')) > 0, no.headers.get('connection')]).toEqual([503, true, 'close'])
        }
      })

      it('files that are read count for nothing, however many', async () => {
        await reopen({}, { netstat })
        for (let i = 0; i < 400; i++) expect((await file('192.0.2.9')).status).toBe(200)
      })

      it('whoever hangs up while it is looked at gets no file opened', async () => {
        let done!: () => void
        const slowly = vi.fn((f: string) => (f.endsWith('sysctl') ? netstat(f) : new Promise<{ stdout: string }>((r) => (done = () => void netstat(f).then(r)))))
        await reopen({}, { netstat: slowly })
        const opened = vi.spyOn(fs, 'createReadStream')
        const c = raw('GET /large.png HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 192.0.2.9\r\n\r\n')
        await until(() => expect(done).toBeDefined())
        c.s.destroy()
        await settled()
        await settled()
        done()
        await settled()
        await settled()
        expect(opened).not.toHaveBeenCalled()
        opened.mockRestore()
      })

      it('those who hung up while it is looked at leave their places to whoever comes next', async () => {
        const looks: (() => void)[] = []
        const slowly = vi.fn((f: string) => (f.endsWith('sysctl') ? netstat(f) : new Promise<{ stdout: string }>((r) => looks.push(() => void netstat(f).then(r)))))
        await reopen({}, { netstat: slowly })
        const left = Array.from({ length: 130 }, (_, i) => raw(`GET /large.png HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.100.${i}\r\n\r\n`))
        await until(() => expect(looks).toHaveLength(1))
        await wait(100)
        for (const c of left) c.s.destroy()
        await wait(100)
        const next = file('192.0.2.9')
        await wait(50)
        looks[0]()
        expect((await next).status).toBe(200)
        expect(looks).toHaveLength(1)
      })

      it('behind Caddy nobody looks, and nobody is refused', async () => {
        inUse = 40
        await reopen({}, { netstat, clientIpFrom: 'edge' })
        expect((await fetch(`${door}/large.png`, { headers: FROM })).status).toBe(200)
        expect(netstat).not.toHaveBeenCalled()
      })

      it('a download that is cut off is reset, so that what was still to be sent is dropped at once', async () => {
        fs.writeFileSync(path.join(tmp, 'www', 'big.js'), Buffer.alloc(8 * 1024 * 1024, 32))
        await reopen({ files: 1 }, { netstat })
        const first = await download('192.0.2.1')
        const why = new Promise<string | undefined>((end) => (first.once('error', (e: NodeJS.ErrnoException) => end(e.code)), first.once('end', () => end('end'))))
        await download('192.0.2.2')
        first.removeAllListeners('readable').resume()
        expect(await why).toBe('ECONNRESET')
      })
    })

    it('behind Caddy none of it applies', async () => {
      await reopen({ connections: 1, strangers: 1, strangersEach: 1, files: 1, strangerBodyMs: 20, headersMs: 20, requests: 1, sockets: 1 }, { clientIpFrom: 'edge' })
      const held = [1, 2, 3].map(() => raw(head('/api/auth/pair', 'x', 50).replace('X-Forwarded-For: x', 'X-Nisso-Client-IP: 192.0.2.1')))
      await wait(80)
      expect(held.some((h) => h.cut)).toBe(false)
      expect(await status('/api/ping', { 'x-nisso-client-ip': '192.0.2.1' })).toBe(200)
    })
  })

  it('without device auth there is no public listener', async () => {
    const bare = await start({ auth: null })
    await expect(bare.openPublic(0)).rejects.toThrow(/device auth/)
    expect(bare.publicPort).toBeNull()
    await bare.closePublic()
    await bare.close()
  })
})

describe('the Mac\'s own view of a server', () => {
  const pairWith = async (code: string, kind: 'phone' | 'view') => {
    const key = newMacDeviceKey()
    const r = devices.exchangeKey(code, { name: 'x', kind, alg: 'ed25519', publicKey: key.publicKey })
    if (!r.ok) return null
    return { id: r.device.id, token: ((await (await sessionFor(pub, r.device.id, key)).json()) as { token: string }).token }
  }
  const rpc = (token: string, name: string, args: unknown[] = []) => fetch(`${pub}/api/rpc/${name}`, { ...json({ args }), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } })

  it('only a view that the paired Mac asked for does what a phone may not, and only on a server without a window', async () => {
    const mac = await macSession()
    const start = async (body: unknown) => ((await (await fetch(`${pub}/api/auth/pairing/start`, { ...json(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${mac.token}` } })).json()) as { code: string }).code
    for (const headless of [true, false]) {
      ;(bridgeOpts as { headless?: boolean }).headless = headless
      const code = await start({ view: true })
      expect(await pairWith(code, 'phone')).toBeNull()
      const desk = (await pairWith(code, 'view'))!
      const saysView = (await pairWith(await start({}), 'view'))!
      const phone = (await pairWith(await start({}), 'phone'))!
      expect((await rpc(desk.token, 'adminSetEnvKey', ['A', 'b'])).status).toBe(headless ? 200 : 403)
      expect((await rpc(desk.token, 'engineRestart')).status).toBe(403)
      for (const [who, d] of [['desk', desk], ['phone', phone]] as const) {
        const { value } = (await (await rpc(d.token, 'appTicket', ['alpha'])).json()) as { value: { path: string } }
        const csp = (await fetch(`${pub}${value.path}`)).headers.get('content-security-policy')
        // A tab of the desk's page shows the app in a frame; a phone opens it by itself.
        expect(csp).toContain(`frame-ancestors ${headless && who === 'desk' ? "'self'" : "'none'"}`)
      }
      for (const other of [saysView, phone]) expect((await rpc(other.token, 'adminSetEnvKey', ['A', 'b'])).status).toBe(403)
      // The same call, from the table that is each one's.
      expect(((await (await rpc(desk.token, 'inbox')).json()) as { value: unknown }).value).toEqual(headless ? 'desk' : [{ id: 1 }])
      expect(((await (await rpc(phone.token, 'inbox')).json()) as { value: unknown }).value).toEqual([{ id: 1 }])
    }
    expect(deskEnv).toHaveBeenCalledTimes(1)
  })

  it('it keeps its open chats while another window covers it; a phone does not, and neither does after it is closed', async () => {
    ;(bridgeOpts as { headless?: boolean }).headless = true
    const mac = await macSession()
    const start = async (body: unknown) => ((await (await fetch(`${pub}/api/auth/pairing/start`, { ...json(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${mac.token}` } })).json()) as { code: string }).code
    const desk = (await pairWith(await start({ view: true }), 'view'))!
    const phone = (await pairWith(await start({}), 'phone'))!
    const gone = vi.mocked(bridgeOpts.chat.clientGone)
    gone.mockClear()
    const socks: WebSocket[] = []
    for (const token of [desk.token, phone.token]) {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.publicPort}/api/events`, { headers: FROM })
      socks.push(ws)
      await new Promise<void>((done) => {
        ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, visible: true })))
        ws.once('message', () => done())
      })
      ws.send(JSON.stringify({ type: 'visibility', visible: false }))
    }
    await vi.waitFor(() => expect(gone.mock.calls).toEqual([[`device:${phone.id}`]]))
    socks[0].close()
    await vi.waitFor(() => expect(gone).toHaveBeenLastCalledWith(`device:${desk.id}`))
    socks[1].close()
  })
})
