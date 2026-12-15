// @vitest-environment node
// A guest at a public door: the real connections, against the real server with its key gate, with a line between them
// that can be bad. The guest's clock moves when told to; the host's is hours ahead.
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyIdOf, newMacDeviceKey } from '../../../core/auth/keys'
import { decodeError } from '../../../shared/i18n/errors'
import type { Share, ShareRules } from '../../../shared/sharing'
import { makeInvite, parseInvite } from '../../../shared/sharing-protocol'
import { startGuestServer, type GuestServer, type GuestServerOptions } from '../guest-server'
import { GuestSessions } from '../guest-sessions'
import { GuestBook, GuestStore, type GuestShares } from '../guests'
import { createKeyGate, type KeyGate } from '../key-gate'
import { Connections } from './connections'
import { FakeClock, FakeHost, settle, until } from './fake-host'
import { KeyLogin } from './key-login'

const MIN = 60_000
const HOUR = 60 * MIN
const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 }

let dir: string
let clock: FakeClock
let rows: Share[]
let book: GuestBook
let gate: KeyGate
let server: GuestServer | null
let hostPort = 0
let line: http.Server
let url: string
let asked: string[]
/** The host gets the next request to this path; its answer is lost. */
let lose: string | null
let conns: Connections
let canSeal: boolean
const sockets = new Set<net.Socket>()
const began = Date.now()
/** Also moves by itself: a nonce of the same millisecond in which a guest was stopped is no good. */
const hostNow = () => clock.now() + 6 * HOUR + Date.now() - began
const guestFile = () => join(dir, 'guest', 'guest-connections.json')
const codeOf = (p: Promise<unknown>) => p.then(() => 'done', (e) => decodeError(e)?.code)
const times = (path: string) => asked.filter((a) => a === path).length

function openBook(): void {
  const set = (id: string, state: Share['state']) => {
    rows = rows.map((s) => (s.id === id ? { ...s, state } : s))
    return rows.find((s) => s.id === id)!
  }
  const shares = {
    list: () => rows, get: (id: string) => rows.find((s) => s.id === id) ?? null, onChange: () => () => undefined, recover: async () => undefined,
    create: async (g: { id: string; name: string }, sourceProfile: string, rules: ShareRules, id = 'x') => {
      rows = [...rows, { ...rules, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, state: 'ready', reason: null } as Share]
      return rows.at(-1)!
    },
    start: async (id: string) => set(id, 'ready'), stop: async (id: string) => (set(id, 'stopped'), { stopped: true }),
    end: async (id: string) => ((rows = rows.filter((s) => s.id !== id)), { stopped: true }), update: async (id: string) => rows.find((s) => s.id === id)!
  }
  book = new GuestBook(new GuestStore(dir), shares as unknown as GuestShares, hostNow)
}
async function startHost(): Promise<void> {
  gate = createKeyGate({ book, log: { add: () => undefined }, origin: () => url, now: hostNow })
  const chat = Object.assign(new EventEmitter(), { clientGone: () => undefined, close: () => undefined, guestGoesOn: null })
  server = await startGuestServer({
    port: 0, publicGate: gate, book, shares: { get: (id: string) => rows.find((s) => s.id === id) ?? null, onChange: () => () => undefined, list: () => rows } as unknown as GuestServerOptions['shares'],
    chat: chat as unknown as GuestServerOptions['chat'], sessions: new GuestSessions(dir, hostNow), log: { add: () => undefined }, hostName: () => 'Owner',
    bot: async (p) => ({ name: p, description: '', avatar: null }), now: hostNow, limits: { graceMs: 50, refusedMs: 50, watchMs: 20, heartbeatMs: HOUR }
  })
  hostPort = await server.openPublic(0)
}
async function stopHost(): Promise<void> {
  hostPort = 0
  gate.close()
  await server?.close()
  server = null
}
/** As Funnel: it says which address asks. */
async function startLine(): Promise<void> {
  line = http.createServer((req, res) => {
    asked.push(req.url!)
    const lost = req.url === lose
    if (lost) lose = null
    if (!hostPort) return void res.writeHead(502).end('<html>')
    const up = http.request({ host: '127.0.0.1', port: hostPort, method: req.method, path: req.url, headers: { ...req.headers, 'x-forwarded-for': '203.0.113.5' } }, (r) => {
      if (lost) return void r.resume().on('end', () => req.socket.destroy())
      res.writeHead(r.statusCode!, r.headers)
      r.pipe(res)
    })
    up.on('error', () => req.socket.destroy())
    req.pipe(up)
  })
  line.on('upgrade', (req, socket, head) => {
    asked.push(req.url!)
    sockets.add(socket as net.Socket)
    if (!hostPort) return void socket.destroy()
    const up = net.connect(hostPort, '127.0.0.1', () => {
      up.write(`GET ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}x-forwarded-for: 203.0.113.5\r\n\r\n`)
      up.write(head)
      socket.pipe(up).pipe(socket)
    })
    for (const [a, b] of [[socket, up], [up, socket]]) a.on('error', () => b.destroy()).on('close', () => b.destroy())
  })
  await new Promise<void>((r) => line.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(line.address() as AddressInfo).port}`
}
function openGuest(): void {
  const box = {
    seal: (s: string) => {
      if (!canSeal) throw new Error('no keychain')
      return Buffer.from(`sealed:${s}`).reverse()
    },
    open: (b: Buffer) => Buffer.from(b).reverse().toString().slice(7)
  }
  conns = new Connections({ userData: join(dir, 'guest'), secretBox: box, dev: true, send: () => undefined, saveFile: async () => null, onWake: () => undefined, clock })
}
const restartGuest = () => {
  conns.close()
  openGuest()
}
const invite = () => makeInvite(url, book.invite({ door: 'public', guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: RULES }] }).code, 'public')
const stored = () => JSON.parse(fs.readFileSync(guestFile(), 'utf8')).connections[0]
const only = () => conns.all()[0]
const approve = () => book.answer(book.requests()[0].id, true)
/** Moves the guest's time bit by bit until it is so. */
async function soon(is: () => unknown, step = 500): Promise<void> {
  for (let i = 0; i < 400 && !is(); i++) {
    clock.advance(step)
    await settle(8)
  }
  expect(is()).toBeTruthy()
}
async function live(): Promise<string> {
  await conns.guestJoin(invite())
  const id = (await approve())!
  await soon(() => only().state === 'live')
  return id
}

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'key-connection-')))
  fs.mkdirSync(join(dir, 'guest'))
  clock = new FakeClock()
  rows = []
  asked = []
  lose = null
  canSeal = true
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  openBook()
  await book.setOn(true)
  await startLine()
  await startHost()
  openGuest()
})
afterEach(async () => {
  conns.close()
  await stopHost()
  for (const s of sockets) s.destroy()
  line.closeAllConnections()
  await new Promise((r) => line.close(r))
  book.close()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the invite to a public door', () => {
  it('holds an address Funnel can have', () => {
    const at = (u: string, dev = false) => parseInvite(makeInvite(u, 'c', 'public'), dev)
    for (const u of ['https://mac.tail.ts.net', 'https://mac.tail.ts.net:8443', 'https://mac.tail.ts.net:10000']) expect(at(u)).toEqual({ url: u, code: 'c', door: 'public' })
    for (const u of ['https://mac.tail.ts.net:19530', 'https://example.com', 'http://mac.tail.ts.net', 'https://ts.net', 'http://127.0.0.1:1']) expect(at(u)).toBeNull()
    expect(at('http://127.0.0.1:1', true)?.door).toBe('public')
    expect(makeInvite('https://mac.tail.ts.net', 'c', 'public')).toMatch(/^nisso2\./)
    expect(parseInvite(makeInvite('https://mac.tail.ts.net:19530', 'c'))).toEqual({ url: 'https://mac.tail.ts.net:19530', code: 'c' })
  })
})

describe('joining', () => {
  it('shows the number of the request, waits, and comes in; also after a restart on either side', async () => {
    const v = await conns.guestJoin(invite())
    expect(v).toMatchObject({ state: 'joining', door: 'public', number: book.requests()[0].number })
    expect(stored()).toMatchObject({ door: 'public', number: v.number, secret: null, token: null })
    restartGuest()
    await stopHost()
    await soon(() => times('/guest/challenge') > 3)
    await startHost()
    expect(only().view().number).toBe(v.number)
    await approve()
    await soon(() => only().state === 'live')
    expect(stored()).toMatchObject({ phase: 'joined', token: null, number: null })
    expect(only().view().hostName).toBe('Owner')
    expect(times('/guest/claim')).toBe(0)
  })

  it('sends nothing when the key could not be kept', async () => {
    const i = invite()
    canSeal = false
    expect(await codeOf(conns.guestJoin(i))).toBe('guest.cannotStore')
    expect(asked).toEqual([])
    canSeal = true
    expect((await conns.guestJoin(i)).state).toBe('joining')
  })

  it('keeps the key, sealed, before it asks; cut off there, it asks again with the same one', async () => {
    const i = invite()
    lose = '/guest/join'
    const p = conns.guestJoin(i).catch(() => null)
    const file = fs.readFileSync(guestFile(), 'utf8')
    expect(JSON.parse(file).version).toBe(2) // an app of before would drop the key, so it must not touch this
    expect(asked).toEqual([])
    expect(file).not.toContain(parseInvite(i, true)!.code)
    const { id, key, keyId } = stored()
    await until(() => book.requests().length)
    conns.close() // the app quits before the answer
    await p
    fs.writeFileSync(guestFile(), file)
    openGuest()
    await soon(() => only().view().number)
    expect(book.requests()).toHaveLength(1)
    expect(only().view().number).toBe(book.requests()[0].number)
    expect(stored()).toMatchObject({ id, key, keyId, secret: null })
  })

  it('an answer that was lost: the same invite again gives the same number, and there is one request', async () => {
    const i = invite()
    lose = '/guest/join'
    expect(await codeOf(conns.guestJoin(i))).toBe('guest.unreachable')
    expect(conns.all()).toEqual([])
    const { number } = book.requests()[0]
    expect((await conns.guestJoin(i)).number).toBe(number)
    expect(book.requests()).toHaveLength(1)
  })

  it('a used invite, and a refusal, are the end', async () => {
    const i = invite()
    await conns.guestJoin(i)
    expect(await codeOf(conns.guestJoin(i))).toBe('guest.inviteRefused')
    await book.answer(book.requests()[0].id, false)
    await soon(() => only().state === 'ended')
    expect(stored()).toMatchObject({ phase: 'ended', key: null, secret: null })
  })
})

describe('the session', () => {
  it('many calls at once on one that ended cause one sign-in', async () => {
    await live()
    gate.dropAll()
    const before = times('/guest/session')
    const all = await Promise.all(Array.from({ length: 8 }, () => only().call('hello', 1)))
    expect(all).toHaveLength(8)
    expect(times('/guest/session') - before).toBe(1)
    expect(only().state).toBe('live')
  })

  it("is renewed at 80 % of its time, by this machine's clock", async () => {
    let n = 0
    const key = newMacDeviceKey()
    const login = new KeyLogin({
      origin: url, keyId: keyIdOf(key.publicKey), privateKey: key.privateKey, clock,
      send: async (path) => (path === '/guest/challenge' ? { nonce: 'n' } : { state: 'in', token: `t${++n}`, ttlMs: 15 * MIN })
    })
    expect(await Promise.all([login.token(), login.token()])).toEqual(['t1', 't1'])
    clock.advance(12 * MIN - 1)
    await settle(5)
    expect(n).toBe(1)
    clock.advance(1)
    expect(await login.token()).toBe('t1') // good until the new one is there
    await settle(5)
    expect(await login.token()).toBe('t2')
    login.stale('t1')
    expect(await login.token()).toBe('t2')
    login.stale('t2')
    expect(await login.token()).toBe('t3')
    login.close()
    clock.advance(HOUR)
    await settle(5)
    expect(n).toBe(3)
  })

  it('a host that starts again, or wakes after the session ended, is joined again without a click', async () => {
    await live()
    await stopHost()
    await soon(() => only().state === 'unreachable')
    await startHost() // knows no session any more
    await soon(() => only().state === 'live')
    expect(await codeOf(only().call('hello', 1))).toBe('done')
    for (const s of sockets) s.destroy() // both slept
    clock.advance(3 * HOUR)
    await soon(() => only().state === 'live')
    expect(await codeOf(only().call('hello', 1))).toBe('done')
  })

  it('suspended and expired are shown, and pass', async () => {
    const id = await live()
    await book.suspend(id)
    await until(() => only().state === 'suspended')
    expect(await codeOf(only().call('hello', 1))).toBe('guest.suspended')
    await book.resume(id)
    await soon(() => only().state === 'live', 10_000)
    await book.setGuest(id, { expiresAt: hostNow() - 1 })
    await until(() => only().state === 'expired')
    await book.setGuest(id, { expiresAt: null })
    await soon(() => only().state === 'live', 10_000)
  })

  it('revoked is the end: while connected, and when it was not there', async () => {
    const id = await live()
    await book.revoke(id, { deleteProfile: true })
    await until(() => only().state === 'ended')
    await conns.guestForget(only().id)
    const other = await live()
    conns.close()
    await book.revoke(other, { deleteProfile: true })
    openGuest()
    await soon(() => only().state === 'ended')
  })

  it('a host that does not know it is asked again, slowly, and it may come back', async () => {
    await live()
    const good = fs.readFileSync(join(dir, 'sharing-guests.json'))
    fs.writeFileSync(join(dir, 'sharing-guests.json'), JSON.stringify({ ...JSON.parse(good.toString()), guests: [] }))
    gate.dropAll()
    await stopHost()
    await startHost()
    await soon(() => only().state === 'stranger')
    const before = times('/guest/session')
    clock.advance(50_000)
    await settle()
    expect(times('/guest/session')).toBe(before)
    expect(stored().phase).toBe('joined')
    fs.writeFileSync(join(dir, 'sharing-guests.json'), good)
    await soon(() => only().state === 'live', 10_000)
  })

  it('nothing else ends it: no page of a gateway, and no cut line', async () => {
    await live()
    await stopHost()
    await soon(() => only().state === 'unreachable')
    clock.advance(HOUR)
    await settle()
    expect(stored().phase).toBe('joined')
  })
})

describe('a connection of before', () => {
  it('over Tailscale is read as it was, and comes in', async () => {
    const host = await FakeHost.start()
    const old = {
      id: 'ab'.repeat(8), url: host.url, phase: 'joined', createdAt: clock.now(), number: null, request: null, secret: null,
      token: Buffer.from(`sealed:${host.token}`).reverse().toString('base64'), hostName: 'Oscar', guestName: 'Anna', expiresAt: null, lastSeenAt: null
    }
    conns.close()
    fs.writeFileSync(guestFile(), JSON.stringify({ version: 1, connections: [old] }))
    openGuest()
    await until(() => only().state === 'live')
    expect(only().view().door).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(guestFile(), 'utf8')).version).toBe(1)
    expect(host.seen.every((s) => !/challenge|session$/.test(s.url))).toBe(true)
    conns.close()
    await host.stop()
  })
})
