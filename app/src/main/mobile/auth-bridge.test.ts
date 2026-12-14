// @vitest-environment node
// Spec https pairing §12 "Bridge integration": both listeners on loopback, a fake edge in front of the public one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { Broadcaster } from '../broadcast'
import { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { DeviceStore } from './devices'
import { MAX_PENDING_WS, startBridge, type Bridge, type BridgeOpts } from './server'
import { createBridgeAuth, type BridgeAuth } from './auth'
import { newMacDeviceKey, signedText, signWithMacKey, type MacDeviceKey } from '../../core/auth/keys'
import { authLog } from '../../core/auth/audit'

const OWNER = 'owner@example.com'
const VPS_ID = randomUUID()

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

beforeEach(async () => {
  clock = 0
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'authbridge-'))
  const www = path.join(tmp, 'www')
  fs.mkdirSync(www)
  fs.writeFileSync(path.join(www, 'mobile.html'), '<!doctype html><title>m</title>')
  devices = new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json')))
  handlers = { [IPC.inbox]: vi.fn(async () => [{ id: 1 }]) }
  sync = vi.fn(async (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
    return true
  })
  let origins: string[] = []
  auth = createBridgeAuth({ id: VPS_ID, devices, origins: () => origins, log: authLog(path.join(tmp, 'auth-log.jsonl')), now: () => Date.now() + clock })
  bridge = await startBridge({
    handlers,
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
    helloTimeoutMs: 200,
    revokeGraceMs: 20,
    heartbeatMs: 40
  })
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
    expect(await ping.json()).toEqual({ nisso: true, id: VPS_ID })
    expect((await fetch(`${pub}/`)).status).toBe(200)
    for (const [p, init] of [
      ['/api/rpc/inbox', { method: 'POST', body: '{"args":[]}' }],
      ['/api/home', {}],
      ['/api/push/key', {}],
      ['/api/sync/hello', { method: 'POST', body: '{}' }],
      ['/api/auth/devices', {}],
      ['/api/auth/log', {}],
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
    expect((await fetch(`${pub}/api/sync/hello`, { method: 'POST', headers: bearer(p.token), body: '{}' })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/pairing/start`, { method: 'POST', headers: bearer(p.token) })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/devices`, { headers: bearer(p.token) })).status).toBe(403)
    expect((await fetch(`${pub}/api/auth/log`, { headers: bearer(p.token) })).status).toBe(403)
    expect(sync).not.toHaveBeenCalled()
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
