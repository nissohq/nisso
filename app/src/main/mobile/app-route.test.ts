// @vitest-environment node
// A paired phone opens a published app: `appTicket` and `/api/app/<ticket>/…`, against the real apps server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Broadcaster } from '../broadcast'
import { StateFile } from '../state-file'
import { IPC } from '../../shared/ipc'
import { encodeError } from '../../shared/i18n/errors'
import { decodeArgs } from '../../shared/remote'
import { DeviceStore } from './devices'
import { startBridge, type Bridge, type BridgeOpts } from './server'
import { createBridgeAuth, type BridgeAuth } from './auth'
import { newMacDeviceKey, signedText, signWithMacKey } from '../../core/auth/keys'
import { startAppsServer, type AppsServer } from '../apps/server'
import { createDeadTicketMemory } from './dead-tickets'

vi.setConfig({ testTimeout: 30_000 })

const OWNER = 'owner@example.com'
const ORIGIN = 'https://203.0.113.7:47843'
/** The page's policy; `connect` is this ticket's own address (an opaque origin matches no `'self'` in WebKit), or `'none'`. */
const SANDBOX_CSP = (connect: string) =>
  `sandbox allow-scripts allow-forms allow-popups; default-src 'self' 'unsafe-inline' data: blob:; connect-src ${connect}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
const connectOf = (r: { headers: http.IncomingHttpHeaders }): string | undefined => /connect-src ([^;]*);/.exec(String(r.headers['content-security-policy']))?.[1]
/** What the edge adds, for calls straight to the public listener. */
const FROM = { 'x-nisso-client-ip': '198.51.100.7' }
const TS = { 'tailscale-user-login': OWNER }

const broadcaster: Broadcaster = { send: () => undefined, addSink: () => () => undefined }

interface AppState {
  current: number
  versions: number[]
  service?: number
}

let tmp: string
let devices: DeviceStore
let auth: BridgeAuth
let bridge: Bridge | null
let appsServer: AppsServer
let echo: http.Server
let heard: { url: string; method: string; headers: http.IncomingHttpHeaders; body: string }[]
let apps: Record<string, AppState>
let clock = 0
let tailnet: string
let pub: string

async function startBridgeWith(over: Partial<BridgeOpts> = {}): Promise<void> {
  bridge = await startBridge({
    handlers: { [IPC.inbox]: vi.fn(async () => []) },
    devices,
    broadcaster,
    chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: {}, inbox: [] }),
    staticDir: path.join(tmp, 'www'),
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    publicPort: 0,
    auth,
    apps: { currentVersion: (slug) => apps[slug]?.current ?? null, port: () => appsServer.port },
    ...over
  })
  tailnet = `http://127.0.0.1:${bridge.port}`
  pub = `http://127.0.0.1:${bridge.publicPort}`
}

beforeEach(async () => {
  clock = 0
  heard = []
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'approute-'))
  fs.mkdirSync(path.join(tmp, 'www'))
  fs.writeFileSync(path.join(tmp, 'www', 'mobile.html'), '<!doctype html><title>m</title>')
  const write = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(tmp, 'apps', rel)), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'apps', rel), body)
  }
  write('alpha/v2/index.html', 'alpha two')
  write('alpha/v3/index.html', 'alpha three')
  write('alpha/v3/sub/x.js', 'console.log(3)')
  write('beta/v1/index.html', 'beta one')
  write('beta/v1/secret.txt', 'beta secret')
  // The bot's service behind alpha v3's live data: says what reached it.
  echo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      heard.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'a=b', 'content-security-policy': "default-src *" })
      res.end(JSON.stringify({ live: true }))
    })
  })
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()))
  apps = {
    alpha: { current: 3, versions: [2, 3], service: (echo.address() as { port: number }).port },
    beta: { current: 1, versions: [1] }
  }
  appsServer = await startAppsServer({
    port0: true,
    resolve: (slug, v) => {
      const a = apps[slug]
      const n = v ?? a?.current
      return a && n !== undefined && a.versions.includes(n) ? path.join(tmp, 'apps', slug, `v${n}`) : null
    },
    service: (slug, v) => {
      const a = apps[slug]
      return a && (v ?? a.current) === 3 ? (a.service ?? null) : null
    }
  })
  devices = new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json')))
  auth = createBridgeAuth({ id: randomUUID(), devices, origins: () => [ORIGIN], now: () => Date.now() + clock })
  await startBridgeWith()
})

afterEach(async () => {
  await bridge?.close()
  bridge = null
  await appsServer.stop()
  await new Promise<void>((r) => echo.close(() => r()))
  fs.rmSync(tmp, { recursive: true, force: true })
})

interface Answer {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

/** Any method, path and headers, as they are (fetch would tidy up a path with `..` and drop a Host). */
function call(base: string, p: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const u = new URL(base)
    const headers = { ...(o.body !== undefined ? { 'content-length': String(Buffer.byteLength(o.body)) } : {}), ...o.headers }
    const req = http.request({ host: u.hostname, port: u.port, path: p, method: o.method ?? 'GET', headers }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end(o.body)
  })
}

const post = async (base: string, p: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json: unknown }> => {
  const r = await call(base, p, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })
  return { status: r.status, json: r.body ? JSON.parse(r.body) : null }
}

/** A new session for a paired device, as the phone signs in again every few minutes. */
async function signIn(id: string, key: ReturnType<typeof newMacDeviceKey>): Promise<string> {
  const ch = (await post(pub, '/api/auth/challenge', { deviceId: id }, FROM)).json as { nonce: string }
  const r = await post(pub, '/api/auth/session', { deviceId: id, nonce: ch.nonce, origin: ORIGIN, sig: signWithMacKey(key.privateKey, signedText(ORIGIN, id, ch.nonce)) }, FROM)
  expect(r.status).toBe(200)
  return (r.json as { token: string }).token
}

async function phoneSession(): Promise<{ id: string; token: string; key: ReturnType<typeof newMacDeviceKey> }> {
  const key = newMacDeviceKey()
  const d = devices.addKeyDevice({ name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey })
  return { id: d.id, token: await signIn(d.id, key), key }
}

async function askTicket(slug: unknown, base = pub, headers: Record<string, string>): Promise<{ ok: boolean; value?: { path: string; expiresAt: number }; error?: string }> {
  const r = await post(base, '/api/rpc/appTicket', { args: [slug] }, headers)
  expect(r.status).toBe(200)
  const j = r.json as { ok: boolean; value?: unknown; error?: string }
  return { ...j, value: j.value === undefined ? undefined : (decodeArgs(j.value) as { path: string; expiresAt: number }) }
}

/** A phone with a session and a ticket for `slug`: its path, and what to send it with. */
async function opened(slug = 'alpha'): Promise<{ id: string; token: string; key: ReturnType<typeof newMacDeviceKey>; path: string }> {
  const s = await phoneSession()
  const t = await askTicket(slug, pub, { ...FROM, authorization: `Bearer ${s.token}` })
  expect(t.ok).toBe(true)
  return { ...s, path: t.value!.path }
}

function expectSandboxed(r: Answer, what: string): void {
  const csp = String(r.headers['content-security-policy'])
  const connect = connectOf(r) ?? ''
  expect(connect === "'none'" || /^https?:\/\/[A-Za-z0-9.:[\]-]+\/api\/app\/[A-Za-z0-9_-]{43}\/$/.test(connect), `${what}: ${connect}`).toBe(true)
  expect(csp, what).toBe(SANDBOX_CSP(connect))
  expect(csp, what).not.toContain('allow-same-origin')
  expect(csp, what).not.toContain('allow-popups-to-escape-sandbox')
  expect(r.headers['referrer-policy'], what).toBe('no-referrer')
  expect(r.headers['x-content-type-options'], what).toBe('nosniff')
  expect(r.headers['cache-control'], what).toBe('no-store')
  expect(r.headers['access-control-allow-origin'], what).toBe('*')
  expect(r.headers['set-cookie'], what).toBeUndefined()
  expect(r.headers['access-control-allow-credentials'], what).toBeUndefined()
  // An opaque origin may not load what says `same-origin`: the apps server's own header never comes through.
  expect(r.headers['cross-origin-resource-policy'], what).toBeUndefined()
}

const fakeTicket = () => randomBytes(32).toString('base64url')

describe('appTicket', () => {
  it('gives a path under /api/app/ for an app the apps service knows', async () => {
    const s = await phoneSession()
    const t = await askTicket('alpha', pub, { ...FROM, authorization: `Bearer ${s.token}` })
    expect(t.ok).toBe(true)
    expect(t.value!.path).toMatch(/^\/api\/app\/[A-Za-z0-9_-]{43}\/$/)
    expect(t.value!.expiresAt).toBeGreaterThan(Date.now())
    // The ticket's own expiry: 10 minutes idle.
    expect(t.value!.expiresAt).toBeGreaterThan(Date.now() + 9 * 60_000)
    expect(t.value!.expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
    // The path is all there is: no host, no port.
    expect(JSON.stringify(t.value)).not.toContain(String(appsServer.port))
  })

  it('appTicket for an unknown slug → error', async () => {
    const s = await phoneSession()
    for (const slug of ['nope', '', '../alpha', 7, null]) {
      const t = await askTicket(slug, pub, { ...FROM, authorization: `Bearer ${s.token}` })
      expect(t, String(slug)).toEqual({ ok: false, error: encodeError('apps.gone') })
    }
  })

  it('needs a session like every call', async () => {
    const r = await post(pub, '/api/rpc/appTicket', { args: ['alpha'] }, FROM)
    expect(r.status).toBe(401)
  })

  it('without the apps service (a VPS) both calls say apps.macOnly, and there is no route', async () => {
    await bridge!.close()
    await startBridgeWith({ apps: null, headless: true })
    const s = await phoneSession()
    for (const key of ['appTicket', 'appsList']) {
      const r = await post(pub, `/api/rpc/${key}`, { args: key === 'appTicket' ? ['alpha'] : [] }, { ...FROM, authorization: `Bearer ${s.token}` })
      expect([r.status, r.json], key).toEqual([403, { error: '⟦apps.macOnly⟧{}' }])
      expect(encodeError('apps.macOnly')).toBe('⟦apps.macOnly⟧{}')
    }
    const page = await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })
    expect(page.status).toBe(404)
    expectSandboxed(page, 'no apps')
  })
})

it('on the Mac appsList and appTicket answer as before', async () => {
  await bridge!.close()
  await startBridgeWith({ handlers: { [IPC.inbox]: vi.fn(async () => []), [IPC.appsList]: vi.fn(async () => [{ slug: 'alpha', url: 'http://127.0.0.1:1/apps/alpha/' }]) } })
  const s = await phoneSession()
  const list = await post(pub, '/api/rpc/appsList', { args: [] }, { ...FROM, authorization: `Bearer ${s.token}` })
  expect([list.status, list.json]).toEqual([200, { ok: true, value: [{ slug: 'alpha', url: null }] }])
  expect((await askTicket('alpha', pub, { ...FROM, authorization: `Bearer ${s.token}` })).ok).toBe(true)
})

describe('/api/app/<ticket>/', () => {
  it('valid ticket serves /apps/<slug>/index.html with APP_CSP and no-store', async () => {
    const { path: p } = await opened()
    const r = await call(pub, p, { headers: FROM })
    expect(r.status).toBe(200)
    expect(r.body).toBe('alpha three')
    expect(r.headers['content-type']).toBe('text/html; charset=utf-8')
    // The listener's own scheme (https: tailscale serve, Funnel and Caddy end TLS before it) and the Host it was asked by.
    expect(r.headers['content-security-policy']).toBe(SANDBOX_CSP(`https://127.0.0.1:${bridge!.publicPort}${p}`))
    expectSandboxed(r, 'index')
    const js = await call(pub, `${p}sub/x.js`, { headers: FROM })
    expect(js.status).toBe(200)
    expect(js.body).toBe('console.log(3)')
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    const head = await call(pub, `${p}sub/x.js`, { method: 'HEAD', headers: FROM })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    // The same on the tailnet listener (through tailscale serve).
    const t = await call(tailnet, p, { headers: TS })
    expect(t.status).toBe(200)
    expect(t.body).toBe('alpha three')
  })

  it('every response, 404 included, has the sandbox CSP, no-referrer, nosniff, no-store', async () => {
    const { path: p } = await opened()
    const cases: [string, string, Record<string, string>, string?][] = [
      ['file', p, FROM],
      ['live', `${p}_live/now`, FROM],
      ['missing file', `${p}nope.html`, FROM],
      ['unknown ticket', `/api/app/${fakeTicket()}/`, FROM],
      ['malformed ticket', '/api/app/abc/', FROM],
      ['no ticket', '/api/app/', FROM],
      ['no slash after the ticket', p.slice(0, -1), FROM],
      ['bad method', p, FROM, 'PUT'],
      ['no client ip', p, {}],
      ['tailnet without the Tailscale login', p, {}]
    ]
    for (const [what, url, headers, method] of cases) {
      const base = what.startsWith('tailnet') ? tailnet : pub
      const r = await call(base, url, { headers, method })
      expectSandboxed(r, what)
    }
    const unknown = await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })
    expect(unknown.status).toBe(404)
    expect(unknown.body).toBe('')
  })

  it('live data reaches the one service the apps service names; Authorization and Cookie are not passed on', async () => {
    const { path: p, token } = await opened()
    const r = await call(pub, `${p}_live/data?x=1`, {
      method: 'POST',
      body: '{"q":1}',
      headers: {
        ...FROM,
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        cookie: 'sid=1',
        'x-forwarded-for': '127.0.0.1',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
        'tailscale-user-login': OWNER
      }
    })
    expect(r.status).toBe(200)
    expect(JSON.parse(r.body)).toEqual({ live: true })
    expectSandboxed(r, 'live')
    expect(heard).toHaveLength(1)
    expect(heard[0].url).toBe('/data?x=1')
    expect(heard[0].method).toBe('POST')
    expect(heard[0].body).toBe('{"q":1}')
    const sent = Object.keys(heard[0].headers)
    for (const h of ['authorization', 'cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-nisso-client-ip', 'tailscale-user-login', 'origin', 'sec-fetch-site'])
      expect(sent, h).not.toContain(h)
    expect(heard[0].headers['content-type']).toBe('application/json')
    expect(JSON.stringify(heard[0].headers)).not.toContain(token)
  })

  it('on the tailnet the page may post its live data cross-site (its origin is opaque), but never by a foreign Host', async () => {
    const { path: p } = await opened()
    const live = `${p}_live/refresh`
    const r = await call(tailnet, live, { method: 'POST', body: '', headers: { ...TS, origin: 'null', 'sec-fetch-site': 'cross-site' } })
    expect(r.status).toBe(200)
    expect(heard.map((h) => h.url)).toEqual(['/refresh'])
    const rebound = await call(tailnet, live, { method: 'POST', body: '', headers: { ...TS, host: 'evil.example:47801' } })
    expect(rebound.status).toBe(403)
    expectSandboxed(rebound, 'rebound')
    expect(heard).toHaveLength(1)
  })

  it('a loopback or X-Forwarded-For: 127.0.0.1 request with a bad ticket → 404', async () => {
    await opened()
    for (const t of [fakeTicket(), 'A'.repeat(43), 'x']) {
      for (const [base, headers] of [
        [tailnet, { ...TS, 'x-forwarded-for': '127.0.0.1' }],
        [tailnet, { ...TS, 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1', host: '127.0.0.1' }],
        [pub, { 'x-nisso-client-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1', ...TS }],
        [pub, { 'x-nisso-client-ip': '::1' }]
      ] as const) {
        const r = await call(base, `/api/app/${t}/`, { headers })
        expect(r.status, `${base} ${JSON.stringify(headers)}`).toBe(404)
        expect(r.body).toBe('')
      }
      // Straight to the loopback port, with nothing to say who it is: not in either.
      expect((await call(tailnet, `/api/app/${t}/`)).status).not.toBe(200)
    }
  })

  it('path traversal /api/app/<t>/../../api/rpc/x → 404', async () => {
    const { path: p } = await opened()
    for (const rest of [
      '../../api/rpc/x',
      '../../beta/index.html',
      '../../../apps/beta/v1/index.html',
      '%2e%2e/%2e%2e/beta/index.html',
      '%2E%2E/%2E%2E/beta/v1/secret.txt',
      '..%2f..%2fbeta%2findex.html',
      '..%5c..%5cbeta%5cindex.html',
      './index.html',
      'sub//x.js',
      'sub/%00',
      '%zz'
    ]) {
      const r = await call(pub, `${p}${rest}`, { headers: FROM })
      expect(r.status, rest).toBe(404)
      expect(r.body, rest).toBe('')
      expectSandboxed(r, rest)
    }
    expect(heard).toHaveLength(0)
  })

  it('ticket of another slug cannot reach a second app\'s files', async () => {
    const alpha = await opened('alpha')
    for (const rest of ['secret.txt', '../beta/secret.txt', '../../beta/v1/secret.txt']) {
      const r = await call(pub, `${alpha.path}${rest}`, { headers: FROM })
      expect(r.status, rest).toBe(404)
      expect(r.body, rest).not.toContain('beta')
    }
    const beta = await opened('beta')
    expect((await call(pub, beta.path, { headers: FROM })).body).toBe('beta one')
    expect((await call(pub, `${beta.path}secret.txt`, { headers: FROM })).body).toBe('beta secret')
    // beta has no live data: its ticket reaches no service.
    expect((await call(pub, `${beta.path}_live/data`, { headers: FROM })).status).toBe(404)
    expect(heard).toHaveLength(0)
  })

  it('ticket of version 3 cannot reach version 2', async () => {
    const { path: p } = await opened('alpha')
    for (const rest of ['v2/index.html', '../v2/index.html', '%2e%2e/v2/index.html']) {
      const r = await call(pub, `${p}${rest}`, { headers: FROM })
      expect(r.status, rest).toBe(404)
      expect(r.body, rest).not.toContain('two')
    }
    // The owner makes version 2 the live one: the ticket still opens what it was given, and only that.
    apps.alpha.current = 2
    expect((await call(pub, p, { headers: FROM })).body).toBe('alpha three')
  })

  it('revoked device → 404', async () => {
    const { id, path: p } = await opened()
    expect((await call(pub, p, { headers: FROM })).status).toBe(200)
    expect(devices.revoke(id)).toBe(true)
    const r = await call(pub, p, { headers: FROM })
    expect(r.status).toBe(404)
    expect(r.body).toBe('')
    expectSandboxed(r, 'revoked')
    expect(connectOf(r)).toBe("'none'")
  })

  it('a renewed session keeps the ticket working', async () => {
    const { id, key, path: p } = await opened()
    expect((await call(pub, p, { headers: FROM })).status).toBe(200)
    // The session it was asked with (15 minutes) runs out, and the phone signs in again: the ticket is the device's.
    clock = 16 * 60_000
    expect((await call(pub, p, { headers: FROM })).body).toBe('alpha three')
    const token = await signIn(id, key)
    expect((await post(pub, '/api/rpc/inbox', { args: [] }, { ...FROM, authorization: `Bearer ${token}` })).status).toBe(200)
    expect((await call(pub, p, { headers: FROM })).body).toBe('alpha three')
  })

  it("a revoked device's ticket → 404 even without an end event", async () => {
    const { id, path: p } = await opened()
    expect((await call(pub, p, { headers: FROM })).status).toBe(200)
    // Nobody hears of it (as if the event were lost): the ticket asks for its device each time.
    devices.removeAllListeners('revoked')
    expect(devices.revoke(id)).toBe(true)
    const r = await call(pub, p, { headers: FROM })
    expect(r.status).toBe(404)
    expect(r.body).toBe('')
  })

  it('a CORS preflight with a valid ticket is answered here, never by the apps server', async () => {
    const { path: p } = await opened()
    const r = await call(pub, `${p}_live/data`, { method: 'OPTIONS', headers: { ...FROM, origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
    expect(r.status).toBe(204)
    expect(r.body).toBe('')
    expectSandboxed(r, 'preflight')
    expect(r.headers['access-control-allow-methods']).toBe('GET, HEAD, POST')
    expect(r.headers['access-control-allow-headers']).toBe('Content-Type')
    expect(r.headers['access-control-max-age']).toBe('600')
    // 204 has no body, and says no length.
    expect(r.headers['content-length']).toBeUndefined()
    expect(heard).toHaveLength(0)
  })

  it('a CORS preflight with a bad ticket → 404 with no body', async () => {
    await opened()
    for (const t of [fakeTicket(), 'x']) {
      const r = await call(pub, `/api/app/${t}/_live/data`, { method: 'OPTIONS', headers: { ...FROM, origin: 'null', 'access-control-request-method': 'POST' } })
      expect(r.status).toBe(404)
      expect(r.body).toBe('')
      expectSandboxed(r, 'bad preflight')
      expect(r.headers['access-control-allow-methods']).toBeUndefined()
    }
    expect(heard).toHaveLength(0)
  })

  it('a 0.3.0 phone on the tailnet gets a ticket too, until it is unpaired', async () => {
    const { code } = devices.startPairing()
    const { deviceId, token } = devices.exchange(code, 'old phone')!
    const t = await askTicket('alpha', tailnet, { ...TS, authorization: `Bearer ${token}` })
    expect(t.ok).toBe(true)
    expect((await call(tailnet, t.value!.path, { headers: TS })).body).toBe('alpha three')
    devices.revoke(deviceId)
    expect((await call(tailnet, t.value!.path, { headers: TS })).status).toBe(404)
  })

  it('bad tickets on the public listener count as failures of their source', async () => {
    for (let i = 0; i < 30; i++) expect((await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })).status).toBe(404)
    const r = await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })
    expect(r.status).toBe(429)
    expectSandboxed(r, 'limited')
  })

  it('an expired ticket used 31 times does not block the source', async () => {
    await bridge!.close()
    let now = Date.now()
    await startBridgeWith({ appTicketClock: () => now })
    const { path: p } = await opened()
    expect((await call(pub, p, { headers: FROM })).status).toBe(200)
    now += 10 * 60_000 + 1
    for (let i = 0; i < 31; i++) {
      const r = await call(pub, i % 2 ? `${p}_live/data` : p, { headers: FROM })
      expect(r.status, String(i)).toBe(404)
      expect(r.body).toBe('')
      // A ticket that really was issued, now dead: its page may connect nowhere.
      expect(connectOf(r)).toBe("'none'")
    }
    // Not even the ticket's address without its slash counts.
    for (let i = 0; i < 5; i++) expect((await call(pub, p.slice(0, -1), { headers: FROM })).status).toBe(404)
    // A new ticket opens at once: the source is not blocked.
    const fresh = await opened()
    expect((await call(pub, fresh.path, { headers: FROM })).body).toBe('alpha three')
  })

  it("a revoked device's ticket is never served again, and its uses are not counted", async () => {
    const { id, path: p } = await opened()
    devices.revoke(id)
    for (let i = 0; i < 31; i++) expect((await call(pub, p, { headers: FROM })).status).toBe(404)
    const fresh = await opened()
    expect((await call(pub, fresh.path, { headers: FROM })).status).toBe(200)
  })

  it('one dead ticket that this bridge never knew (outlived even its tombstone) counts once, however often it comes', async () => {
    const dead = fakeTicket()
    for (let i = 0; i < 60; i++) expect((await call(pub, `/api/app/${dead}/${i % 2 ? '_live/data' : ''}`, { headers: FROM })).status, String(i)).toBe(404)
    // The source is not blocked: a fresh ticket opens.
    const fresh = await opened()
    expect((await call(pub, fresh.path, { headers: FROM })).body).toBe('alpha three')
    // 29 more different ones (30 with the first) still block it.
    for (let i = 0; i < 29; i++) expect((await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })).status).toBe(404)
    expect((await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })).status).toBe(429)
  })

  it('the bridge keeps its dead tickets in the bounded memory (test-only size)', async () => {
    await bridge!.close()
    const memory = createDeadTicketMemory({})
    await startBridgeWith({ deadTickets: memory })
    const dead = fakeTicket()
    for (let i = 0; i < 5; i++) await call(pub, `/api/app/${dead}/`, { headers: FROM })
    for (let i = 0; i < 3; i++) await call(pub, `/api/app/${fakeTicket()}/`, { headers: FROM })
    expect(memory.size()).toBe(4)
  })

  it('after a restart of the bridge (same auth) an open page with its old ticket does not block its phone', async () => {
    const { path: p } = await opened()
    await bridge!.close()
    await startBridgeWith()
    for (let i = 0; i < 31; i++) {
      const r = await call(pub, i % 2 ? `${p}_live/data` : p, { headers: FROM })
      expect(r.status, String(i)).toBe(404)
      expect(connectOf(r)).toBe("'none'")
    }
    const fresh = await opened()
    expect((await call(pub, fresh.path, { headers: FROM })).status).toBe(200)
  })

  it('a valid ticket without the slash after it is a 404 that does not count', async () => {
    const { path: p } = await opened()
    for (let i = 0; i < 31; i++) expect((await call(pub, p.slice(0, -1), { headers: FROM })).status).toBe(404)
    expect((await call(pub, p, { headers: FROM })).status).toBe(200)
  })

  it("connect-src carries the request's origin and this ticket's path, and nothing for a refused ticket", async () => {
    const { path: p } = await opened()
    const pubR = await call(pub, `${p}_live/data`, { headers: { ...FROM, host: 'vps.example.com' } })
    expect(pubR.status).toBe(200)
    expect(connectOf(pubR)).toBe(`https://vps.example.com${p}`)
    const tail = await call(tailnet, p, { headers: { ...TS, host: 'mac.tail1.ts.net:8443' } })
    expect(tail.status).toBe(200)
    expect(connectOf(tail)).toBe(`https://mac.tail1.ts.net:8443${p}`)
    const v6 = await call(pub, p, { headers: { ...FROM, host: '[::1]:47805' } })
    expect(connectOf(v6)).toBe(`https://[::1]:47805${p}`)
    // A preflight answers for its page too.
    const pre = await call(pub, `${p}_live/data`, { method: 'OPTIONS', headers: { ...FROM, host: 'vps.example.com' } })
    expect(connectOf(pre)).toBe(`https://vps.example.com${p}`)
    // A ticket that is refused is never written back.
    const t = fakeTicket()
    for (const url of [`/api/app/${t}/`, `/api/app/${t}`, '/api/app/']) {
      const r = await call(pub, url, { headers: FROM })
      expect(connectOf(r), url).toBe("'none'")
      expect(String(r.headers['content-security-policy'])).not.toContain(t)
    }
  })

  it('on a plain-http listener (the local test one) the scheme is http', async () => {
    await bridge!.close()
    await startBridgeWith({ appScheme: 'http' })
    const { path: p } = await opened()
    expect(connectOf(await call(pub, p, { headers: FROM }))).toBe(`http://127.0.0.1:${bridge!.publicPort}${p}`)
  })

  it('a forged or invalid Host never appears in the header', async () => {
    const { path: p } = await opened()
    for (const host of ["evil.example; script-src *", "a.example 'unsafe-eval'", 'a.example/x', 'a"b.example', 'user@a.example', 'a.example,b.example', 'x'.repeat(300)]) {
      const r = await call(pub, p, { headers: { ...FROM, host } })
      expect(r.status, host).toBe(200)
      expect(connectOf(r), host).toBe("'none'")
      expectSandboxed(r, host)
      expect(String(r.headers['content-security-policy'])).not.toContain(host)
    }
    // On the tailnet the guard already refuses a foreign Host; whatever it answers says no Host back.
    const r = await call(tailnet, p, { headers: { ...TS, host: 'evil.example' } })
    expect(r.status).toBe(403)
    expect(String(r.headers['content-security-policy'])).not.toContain('evil')
  })

  it('the sandbox lets links open a window, but never escape the sandbox or share an origin', async () => {
    const { path: p } = await opened()
    const csp = String((await call(pub, p, { headers: FROM })).headers['content-security-policy'])
    const sandbox = csp.split(';')[0].trim().split(' ')
    expect(sandbox).toEqual(['sandbox', 'allow-scripts', 'allow-forms', 'allow-popups'])
    expect(csp).not.toContain('allow-popups-to-escape-sandbox')
    expect(csp).not.toContain('allow-same-origin')
  })

  it('the apps server down: 503 while it has no port, 502 when it refuses', async () => {
    await bridge!.close()
    let port: number | null = null
    await startBridgeWith({ apps: { currentVersion: (slug) => apps[slug]?.current ?? null, port: () => port } })
    const { path: p } = await opened()
    const down = await call(pub, p, { headers: FROM })
    expect(down.status).toBe(503)
    expect(down.body).toBe('')
    expectSandboxed(down, '503')
    // A port nobody listens on any more.
    const gone = http.createServer()
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', () => r()))
    port = (gone.address() as { port: number }).port
    await new Promise<void>((r) => gone.close(() => r()))
    const refused = await call(pub, p, { headers: FROM })
    expect(refused.status).toBe(502)
    expect(refused.body).toBe('')
    expectSandboxed(refused, '502')
  })

  it('a WebSocket under _live is not passed on', async () => {
    const { path: p } = await opened()
    const r = await call(pub, `${p}_live/ws`, { headers: { ...FROM, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') } }).catch(() => null)
    expect(r?.status).not.toBe(101)
    expect(heard.filter((h) => h.headers.upgrade)).toHaveLength(0)
  })
})
