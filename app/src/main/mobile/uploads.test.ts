// @vitest-environment node
// Files in pieces through every door of the bridge: the tailnet, the public address (Caddy and Funnel), and a guest machine.
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { newMacDeviceKey, signedText, signWithMacKey } from '../../core/auth/keys'
import { encodeError } from '../../shared/i18n/errors'
import { createBridgeClient } from '../../shared/bridge/client'
import { IPC } from '../../shared/ipc'
import { UPLOAD_PIECE } from '../../shared/mobile'
import { originalName, setStagingDir, stageFile, STAGING_DIR } from '../chat/staging'
import { keepUploads, type KeptUploads } from '../chat/uploads'
import { StateFile } from '../state-file'
import { createBridgeAuth } from './auth'
import { DeviceStore } from './devices'
import { createGuestProxy } from './proxy'
import { startBridge, type Bridge, type BridgeOpts } from './server'

vi.setConfig({ testTimeout: 60_000 })
const until = <T>(look: () => T | Promise<T>) => vi.waitFor(look, { timeout: 30_000, interval: 5 })
const OWNER = 'owner@example.com'
const ORIGIN = 'https://203.0.113.7:47843'
const TS = { 'tailscale-user-login': OWNER }

let tmp: string
let staging: string
let devices: DeviceStore
let uploads: KeptUploads
let handlers: BridgeOpts['handlers']
let auth: ReturnType<typeof createBridgeAuth>
const bridges: Bridge[] = []
/** Where the phone calls, and what stands in front of it says about the caller. */
let doors: Record<'tailnet' | 'edge' | 'funnel' | 'guest', { base: string; headers: Record<string, string> }>

async function start(over: Partial<BridgeOpts> = {}): Promise<Bridge> {
  const b = await startBridge({
    handlers,
    devices,
    broadcaster: { send: () => undefined, addSink: () => () => undefined },
    chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'],
    snapshot: () => ({ conn: {}, inbox: [] }),
    staticDir: tmp,
    ownerLogin: () => OWNER,
    devMode: false,
    port: 0,
    auth,
    uploads,
    ...over
  })
  bridges.push(b)
  return b
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-uploads-'))
  staging = path.join(tmp, 'staging')
  setStagingDir(staging)
  devices = new DeviceStore(new StateFile(path.join(tmp, 'mobile-devices.json')))
  uploads = keepUploads(devices, { freeBytes: () => 1024 ** 4 })
  handlers = { [IPC.chatSubmit]: vi.fn(async () => ({ status: 'streaming' })), [IPC.inboxSay]: vi.fn(async () => ({ storedId: 's', profile: 'p' })) }
  auth = createBridgeAuth({ id: randomUUID(), devices, origins: () => [ORIGIN] })
  const edge = await start({ publicPort: 0 })
  const funnel = await start({ publicPort: 0, clientIpFrom: 'funnel' })
  // The home trusts what comes over the tailnet; here the guest's call has no Tailscale in front of it.
  const home = await start({ devMode: true })
  const guest = await start({
    uploads: undefined,
    auth: null,
    devices: new DeviceStore(new StateFile(path.join(tmp, 'guest-devices.json'))),
    proxy: createGuestProxy({ homeUrl: () => `http://127.0.0.1:${home.port}`, fetch, wsConnect: (url) => new WebSocket(url) })
  })
  doors = {
    tailnet: { base: `http://127.0.0.1:${edge.port}`, headers: TS },
    edge: { base: `http://127.0.0.1:${edge.publicPort}`, headers: { 'x-nisso-client-ip': '198.51.100.7' } },
    funnel: { base: `http://127.0.0.1:${funnel.publicPort}`, headers: { 'x-forwarded-for': '198.51.100.7' } },
    guest: { base: `http://127.0.0.1:${guest.port}`, headers: TS }
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const b of bridges.splice(0)) await b.close()
  uploads.stop()
  auth.dispose()
  setStagingDir(STAGING_DIR)
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A paired phone with a session. */
function phone(): { id: string; token: string } {
  const key = newMacDeviceKey()
  const r = devices.exchangeKey(devices.startPairing().code, { name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey })
  if (!r.ok) throw new Error('not paired')
  const { id } = r.device
  const { nonce } = auth.sessions.challenge(id)
  const g = auth.sessions.session({ deviceId: id, nonce, origin: ORIGIN, sig: signWithMacKey(key.privateKey, signedText(ORIGIN, id, nonce)), alsoOrigin: null })
  return { id, token: g!.token }
}

type Door = keyof typeof doors
const DOORS = ['tailnet', 'edge', 'funnel', 'guest'] as const
async function ask(door: Door, token: string | null, method: string, p: string, body?: string | Uint8Array): Promise<{ status: number; body: any }> {
  const r = await fetch(`${doors[door].base}/api/upload${p}`, { method, headers: { ...doors[door].headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body as string })
  return { status: r.status, body: await r.json() }
}
const begin = async (door: Door, token: string, size: number, name = 'a.mov'): Promise<string> => (await ask(door, token, 'POST', '', JSON.stringify({ name, size }))).body.id
/** A PUT whose body comes as the test sends it. */
function put(door: Door, token: string, p: string, length: number | null) {
  const { base, headers } = doors[door]
  const req = http.request(`${base}/api/upload${p}`, { method: 'PUT', agent: false, headers: { ...headers, authorization: `Bearer ${token}`, ...(length === null ? {} : { 'content-length': length }) } })
  const answer = new Promise<number | 'cut'>((done) => {
    req.on('response', (res) => (res.resume(), done(res.statusCode!)))
    req.on('error', () => done('cut'))
  })
  return { req, answer }
}
const files = (): string[] => (fs.existsSync(staging) ? (fs.readdirSync(staging, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(staging, f)).isFile()) : [])

describe.each(DOORS)('%s', (door) => {
  it('a file of several pieces arrives byte for byte', async () => {
    const { token } = phone()
    const data = randomBytes(UPLOAD_PIECE + 1000)
    expect(await ask(door, token, 'POST', '', JSON.stringify({ name: 'Žebřik.mov', size: data.length }))).toEqual({ status: 200, body: { id: expect.stringMatching(/^[0-9a-f]{32}$/), at: 0 } })
    const id = await begin(door, token, data.length, 'Žebřik.mov')
    expect(await ask(door, token, 'PUT', `/${id}?at=0`, data.subarray(0, UPLOAD_PIECE))).toEqual({ status: 200, body: { at: UPLOAD_PIECE } })
    expect(await ask(door, token, 'GET', `/${id}`)).toEqual({ status: 200, body: { at: UPLOAD_PIECE } })
    const last = await ask(door, token, 'PUT', `/${id}?at=${UPLOAD_PIECE}`, data.subarray(UPLOAD_PIECE))
    expect(last).toEqual({ status: 200, body: { at: data.length, path: expect.stringMatching(/-Žebřik\.mov$/) } })
    expect(fs.readFileSync(last.body.path).equals(data)).toBe(true)
  })

  it('nobody without a session, and no other device', async () => {
    const { token } = phone()
    const other = phone()
    const id = await begin(door, token, 3)
    for (const [method, p, body] of [['POST', '', '{"name":"a","size":1}'], ['GET', `/${id}`], ['PUT', `/${id}?at=0`, 'abc'], ['DELETE', `/${id}`]] as const) {
      for (const none of [null, 'nope']) expect((await ask(door, none, method, p, body)).status, `${method} ${none}`).toBe(401)
      if (p) expect((await ask(door, other.token, method, p, body)).status, method).toBe(404)
    }
    expect(await ask(door, token, 'GET', `/${id}`)).toEqual({ status: 200, body: { at: 0 } })
  })

  it('a device without the remote scope is refused', async () => {
    const { token } = phone()
    const id = await begin(door, token, 3)
    const real = auth.sessions.verify.bind(auth.sessions)
    vi.spyOn(auth.sessions, 'verify').mockImplementation((t) => {
      const s = real(t)
      return s && { ...s, scopes: ['sync'] }
    })
    for (const [method, p, body] of [['POST', '', '{"name":"a","size":1}'], ['GET', `/${id}`], ['PUT', `/${id}?at=0`, 'abc'], ['DELETE', `/${id}`]] as const) expect((await ask(door, token, method, p, body)).status, method).toBe(403)
  })

  it('breaks off in the middle of a piece, and goes on from where the machine says', async () => {
    const { token } = phone()
    const data = randomBytes(300_000)
    const id = await begin(door, token, data.length)
    const { req, answer } = put(door, token, `/${id}?at=0`, data.length)
    req.write(data.subarray(0, 100_000))
    await until(async () => expect((await ask(door, token, 'GET', `/${id}`)).body.at).toBe(100_000))
    req.destroy()
    expect(await answer).toBe('cut')
    // The same piece again is told the truth; until the break is noticed here as well.
    expect(await ask(door, token, 'PUT', `/${id}?at=0`, data)).toEqual({ status: 409, body: { at: 100_000 } })
    const last = await until(async () => {
      const r = await ask(door, token, 'PUT', `/${id}?at=100000`, data.subarray(100_000))
      expect(r.status).toBe(200)
      return r
    })
    expect(fs.readFileSync(last.body.path).equals(data)).toBe(true)
  })

  it('the same piece twice at once: one is taken, the other gets 409', async () => {
    const { token } = phone()
    const id = await begin(door, token, 200_000)
    const bodies = ['A', 'B'].map((c) => c.repeat(200_000))
    const rs = await Promise.all(bodies.map((b) => ask(door, token, 'PUT', `/${id}?at=0`, b)))
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    expect(bodies).toContain(fs.readFileSync(rs.find((r) => r.status === 200)!.body.path, 'utf8'))
  })

  it('more than a piece is refused, also when its size is not said', async () => {
    const { token } = phone()
    const id = await begin(door, token, 3 * UPLOAD_PIECE)
    expect((await ask(door, token, 'PUT', `/${id}?at=0`, new Uint8Array(UPLOAD_PIECE + 1)).catch(() => ({ status: 413 }))).status).toBe(413)
    const { req, answer } = put(door, token, `/${id}?at=0`, null)
    for (let i = 0; i < 5; i++) req.write(Buffer.alloc(1024 * 1024))
    expect(await answer).toBe(413)
    req.destroy()
    expect((await ask(door, token, 'GET', `/${id}`)).body).toEqual({ at: 0 })
  })

  it('the disk fills in the middle of a piece: the phone hears why, though it is still sending', async () => {
    const { token } = phone()
    const id = await begin(door, token, UPLOAD_PIECE)
    const probe = await fs.promises.open(path.join(staging, files()[0]), 'r')
    const full = vi.spyOn(Object.getPrototypeOf(probe) as { write(): Promise<unknown> }, 'write').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
    await probe.close()
    const r = await ask(door, token, 'PUT', `/${id}?at=0`, new Uint8Array(UPLOAD_PIECE))
    full.mockRestore()
    expect(r).toEqual({ status: 507, body: { error: encodeError('chat.noRoomSmallFile', { mb: 200 }) } })
    expect((await ask(door, token, 'GET', `/${id}`)).body).toEqual({ at: 0 })
  })

  it.each([
    ['a refusal', 'ENOSPC', 507],
    ['an error of the disk', 'EIO', 500]
  ])('after %s in the middle of a piece the same connection takes the next request', async (_what, code, status) => {
    const { token } = phone()
    const id = await begin(door, token, UPLOAD_PIECE)
    const probe = await fs.promises.open(path.join(staging, files()[0]), 'r')
    vi.spyOn(Object.getPrototypeOf(probe) as { write(): Promise<unknown> }, 'write').mockRejectedValue(Object.assign(new Error(code), { code }))
    await probe.close()
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const sockets = new Set<unknown>()
    const { base, headers } = doors[door]
    const send = (method: string, p: string, data?: Uint8Array) =>
      new Promise<number>((done, fail) => {
        const req = http.request(`${base}/api/upload${p}`, { method, agent, headers: { ...headers, authorization: `Bearer ${token}`, ...(data ? { 'content-length': data.length } : {}) } }, (res) => {
          res.resume().on('end', () => done(res.statusCode!))
        })
        req.on('socket', (s) => sockets.add(s)).on('error', fail)
        // The rest comes after the refusal.
        if (data) {
          req.write(data.subarray(0, 100_000))
          setTimeout(() => req.end(data.subarray(100_000)), 100)
        } else req.end()
      })
    expect(await send('PUT', `/${id}?at=0`, new Uint8Array(UPLOAD_PIECE))).toBe(status)
    expect(await send('GET', `/${id}`)).toBe(200)
    expect(sockets.size).toBe(1)
    agent.destroy()
  })

  it('removed: the pieces are gone', async () => {
    const { token } = phone()
    const id = await begin(door, token, 10)
    await ask(door, token, 'PUT', `/${id}?at=0`, 'abc')
    expect(files()).toHaveLength(1)
    expect((await ask(door, token, 'DELETE', `/${id}`)).status).toBe(200)
    expect([(await ask(door, token, 'GET', `/${id}`)).status, files()]).toEqual([404, []])
  })

  it('revoked in the middle of a piece: it is cut, and everything of that device goes', async () => {
    const { id: device, token } = phone()
    const other = phone()
    await begin(door, other.token, 10)
    const id = await begin(door, token, 10)
    const { req, answer } = put(door, token, `/${id}?at=0`, 10)
    req.write('abc')
    await until(async () => expect((await ask(door, token, 'GET', `/${id}`)).body.at).toBe(3))
    devices.revoke(device)
    expect(['cut', 503]).toContain(await answer)
    await until(() => expect(files()).toHaveLength(1))
  })

  it('what is refused says why, in a code the page translates', async () => {
    const { token } = phone()
    expect(await ask(door, token, 'POST', '', JSON.stringify({ name: 'a', size: 3 * 1024 ** 3 }))).toEqual({ status: 413, body: { error: encodeError('chat.fileOver', { gb: 2 }) } })
    for (let i = 0; i < 3; i++) await begin(door, token, 1)
    expect(await ask(door, token, 'POST', '', JSON.stringify({ name: 'a', size: 1 }))).toEqual({ status: 429, body: { error: encodeError('chat.tooManyFiles') } })
    expect((await ask(door, token, 'POST', '', 'null')).status).toBe(400)
    expect((await ask(door, token, 'PUT', '/' + '0'.repeat(32), 'a')).status).toBe(400)
    expect((await ask(door, token, 'GET', '/..%2f..')).status).toBe(404)
    expect((await ask(door, token, 'PATCH', '/' + '0'.repeat(32))).status).toBe(405)
  })
})

it('the phone’s own client sends a file through a break, byte for byte, and takes it back', async () => {
  const { token } = phone()
  const data = randomBytes(UPLOAD_PIECE + 1000)
  let cuts = 0
  const client = createBridgeClient({
    base: doors.tailnet.base,
    storage: { getItem: () => token, setItem: () => undefined, removeItem: () => undefined },
    fetch: (async (url: string, init: RequestInit) => {
      if (init.method === 'PUT' && cuts++ === 0) {
        // Half a piece, then the connection is gone.
        const { req } = put('tailnet', token, url.split('/api/upload')[1], UPLOAD_PIECE)
        req.write(data.subarray(0, UPLOAD_PIECE / 2))
        await until(() => expect(fs.statSync(path.join(staging, files()[0])).size).toBe(UPLOAD_PIECE / 2))
        req.destroy()
        throw new TypeError('Load failed')
      }
      return fetch(url, { ...init, headers: { ...TS, ...(init.headers as Record<string, string>) } })
    }) as unknown as typeof fetch,
    WebSocket: class {} as never,
    client: {
      openExternal: async () => undefined,
      copyText: async () => undefined,
      readFile: () => ({ name: 'film.mov', size: data.length, slice: async (from, to) => new Uint8Array(data.subarray(from, to)) })
    },
    onUnauthorized: () => undefined
  })
  const shares: number[] = []
  const r = await client.api.chatUploadFile({} as File, 'default', { onProgress: (s) => shares.push(s), onStop: () => undefined })
  expect(fs.readFileSync(r.path).equals(data)).toBe(true)
  expect(shares).toContain(UPLOAD_PIECE / 2 / data.length)
  await client.api.chatForgetFile(r.path)
  expect(files()).toEqual([])
})

it('only a phone’s own finished files go with its message, and those that came as bytes', async () => {
  const mine = phone()
  const other = phone()
  const done = async (token: string) => (await ask('tailnet', token, 'PUT', `/${await begin('tailnet', token, 1)}?at=0`, 'a')).body.path as string
  const own = await done(mine.token)
  const theirs = await done(other.token)
  const bytes = (await stageFile(new Uint8Array([1]), 'a.txt')).path
  await begin('tailnet', mine.token, 5)
  const open = path.join(staging, files().find((f) => f.endsWith('.part'))!)
  const call = (key: string, attachments: unknown) =>
    fetch(`${doors.tailnet.base}/api/rpc/${key}`, { method: 'POST', headers: { ...TS, authorization: `Bearer ${mine.token}` }, body: JSON.stringify({ args: ['s1', 'Look', attachments] }) })
  for (const key of ['chatSubmit', 'inboxSay'] as const) {
    const handler = handlers[IPC[key]]
    for (const bad of [theirs, open, '/etc/passwd', ['/etc/passwd'], 7]) {
      const r = await call(key, [own, bad])
      const name = String(bad).split('/').pop()!
      const error = typeof bad === 'string' ? encodeError('chat.attachedGone', { name: originalName(bad), file: name }) : encodeError('chat.fileGone')
      expect([r.status, await r.json()], String(bad)).toEqual([403, { error }])
    }
    expect(handler).not.toHaveBeenCalled()
    expect((await call(key, [own, bytes])).status).toBe(200)
    expect(handler).toHaveBeenCalledExactlyOnceWith('s1', 'Look', [own, bytes])
  }
})

it('a file stays until the message that takes it along is out, however long that needs', async () => {
  const { token } = phone()
  const id = await begin('tailnet', token, 1)
  const own = (await ask('tailnet', token, 'PUT', `/${id}?at=0`, 'a')).body.path as string
  let go = (): void => undefined
  // Such as opening the conversation first.
  handlers[IPC.inboxSay] = vi.fn(() => new Promise<void>((r) => (go = r)))
  const said = fetch(`${doors.tailnet.base}/api/rpc/inboxSay`, { method: 'POST', headers: { ...TS, authorization: `Bearer ${token}` }, body: JSON.stringify({ args: ['k', 'Look', [own]] }) })
  await until(() => expect(handlers[IPC.inboxSay]).toHaveBeenCalled())
  expect(await ask('tailnet', token, 'DELETE', `/${id}`)).toEqual({ status: 409, body: { error: encodeError('chat.fileSending') } })
  go()
  expect((await said).status).toBe(200)
  expect((await ask('tailnet', token, 'DELETE', `/${id}`)).status).toBe(200)
  expect(files()).toEqual([])
})

it('a machine that takes no files in pieces says 404', async () => {
  const b = await start({ uploads: undefined, devMode: true })
  const r = await fetch(`http://127.0.0.1:${b.port}/api/upload`, { method: 'POST', headers: { authorization: `Bearer ${phone().token}` }, body: '{"name":"a","size":1}' })
  expect(r.status).toBe(404)
})

it('a piece passes through a guest machine as it comes, and may take as long as slow mobile data needs', async () => {
  const { token } = phone()
  const id = await begin('guest', token, 10)
  const limit = vi.spyOn(AbortSignal, 'timeout')
  const { req, answer } = put('guest', token, `/${id}?at=0`, 10)
  req.write('abc')
  // At the home before the piece is complete: nothing is kept back here.
  await until(() => expect(uploads.at(devices.list()[0].id, id)).toEqual({ at: 3 }))
  expect(limit).toHaveBeenCalledWith(300_000)
  limit.mockRestore()
  req.end('defghij')
  expect(await answer).toBe(200)
})

it('a guest machine whose home is not there says so', async () => {
  const guest = await start({ uploads: undefined, auth: null, proxy: createGuestProxy({ homeUrl: () => 'http://127.0.0.1:9', fetch, wsConnect: (url) => new WebSocket(url) }) })
  const r = await fetch(`http://127.0.0.1:${guest.port}/api/upload/${'0'.repeat(32)}?at=0`, { method: 'PUT', headers: TS, body: 'abc' })
  expect([r.status, await r.json()]).toEqual([503, { error: encodeError('homebase.homeUnreachable') }])
})
