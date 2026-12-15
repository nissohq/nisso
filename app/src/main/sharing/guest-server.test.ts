// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import type { OpenedSession, StoredRow } from '../../shared/chat'
import { encodeError } from '../../shared/i18n/errors'
import { UNLIMITED, type Share, type ShareRules } from '../../shared/sharing'
import { GUEST_EVENTS, GUEST_METHODS, GUEST_PROTOCOL, UPLOAD_LIMIT, type GuestPush } from '../../shared/sharing-protocol'
import { MEDIA_NOTE } from '../../shared/media'
import { freezeStateFiles } from '../state-file'
import { loginOf, startGuestServer, type GuestServer, type GuestServerOptions } from './guest-server'
import { GuestSessions } from './guest-sessions'
import { GuestBook, GuestStore, type GuestShares } from './guests'

const REFUSED = { status: 401, body: { ok: false, error: 'refused' } }
const ok = (value: unknown) => ({ status: 200, body: { ok: true, value } })
const no = (error: string, status = 200) => ({ status, body: { ok: false, error } })
const wait = (ms = 60) => new Promise<void>((r) => setTimeout(r, ms))

let dir: string
let t: number
let shares: FakeShares
let chat: FakeChat
let book: GuestBook
let sessions: GuestSessions
let server: GuestServer
let log: { guest: string; kind: string; detail: string }[]
let sockets: WebSocket[]

class FakeShares implements GuestShares {
  rows: Share[] = []
  listeners: ((id: string) => void)[] = []
  list = () => this.rows
  get = (id: string) => this.rows.find((s) => s.id === id) ?? null
  onChange = (cb: (id: string) => void) => {
    this.listeners.push(cb)
    return () => void (this.listeners = this.listeners.filter((x) => x !== cb))
  }
  set(id: string, o: Partial<Share> | null): Share {
    this.rows = this.rows.flatMap((s) => (s.id !== id ? [s] : o ? [{ ...s, ...o }] : []))
    for (const cb of this.listeners) cb(id)
    return this.get(id)!
  }
  recover = async () => undefined
  create = async (g: { id: string; name: string }, sourceProfile: string, rules: ShareRules, id = 'x'): Promise<Share> => {
    this.rows = [...this.rows, { ...rules, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, promptRevision: 1, state: 'preparing', reason: null }]
    return this.set(id, { state: 'ready' })
  }
  start = async (id: string) => this.set(id, { state: 'ready' })
  stop = async (id: string) => (this.set(id, { state: 'stopped' }), { stopped: true })
  end = async (id: string) => (this.set(id, null), { stopped: true })
  update = async (id: string, rules: ShareRules) => this.set(id, rules)
}

const row = (o: Partial<StoredRow> = {}): StoredRow => ({ id: 1, role: 'user', content: 'x', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1, ...o })

class FakeChat extends EventEmitter {
  records = new Map<string, OpenedSession>()
  pending = new Map<string, string>()
  n = 0
  open = vi.fn(async (id: string, profile: string): Promise<OpenedSession> => {
    const s = this.records.get(id)
    if (!s) throw new Error(encodeError('chat.sessionNotFound'))
    this.known.add(id)
    return { ...s, profile }
  })
  known = new Set<string>()
  create = vi.fn(async (profile: string, ..._: unknown[]) => {
    const s: OpenedSession = { storedId: `s${++this.n}`, profile, title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: [] }
    this.records.set(s.storedId, s)
    this.known.add(s.storedId)
    return s
  })
  close = vi.fn()
  guestGoesOn: ((id: string) => boolean) | null = null
  older = vi.fn(async () => ({ rows: [row()], hasOlder: true }))
  list: unknown[] = []
  sessions = vi.fn(async (q: { offset?: number }): Promise<any[]> => this.list.slice(q.offset ?? 0, (q.offset ?? 0) + 50))
  submit = vi.fn(async (..._: unknown[]) => ({ status: 'streaming' }))
  steer = vi.fn(async (..._: unknown[]) => ({ status: 'queued' }))
  interrupt = vi.fn(async () => ({ status: 'interrupted' }))
  respond = vi.fn((id: string) => void this.pending.delete(id))
  clientGone = vi.fn()
  profileOf = (id: string) => (this.known.has(id) ? this.records.get(id)?.profile : undefined)
  pendingMethod = (id: string) => this.pending.get(id)
  working = new Set<string>()
  isRunning = (id: string) => this.working.has(id)
  start(session: string, turn_id?: string) {
    this.working.add(session)
    this.emit('event', { storedId: session, type: 'message.start', payload: turn_id ? { turn_id } : undefined })
  }
  end(session: string) {
    this.working.delete(session)
    this.emit('event', { storedId: session, type: 'message.complete', payload: { text: 'done' } })
  }
}

const rules = (o: Partial<ShareRules> = {}): ShareRules => ({ memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5, ...o })

interface Them {
  id: string
  login: string
  token: string
  shares: string[]
}

async function joined(login: string, ...offers: Partial<ShareRules>[]): Promise<Them> {
  const { code } = book.invite({ guestName: login, accessUntil: null, shares: (offers.length ? offers : [{}]).map((r, i) => ({ sourceProfile: `bot${i}`, rules: rules(r) })) })
  const j = book.join(login, code, 'Mac')!
  await book.answer(j.request, true)
  const c = book.claim(login, j.request, j.secret)
  if (c.state !== 'approved') throw new Error(c.state)
  const { id } = book.guests().at(-1)!
  return { id, login, token: c.token, shares: shares.rows.filter((s) => s.guestId === id).map((s) => s.id) }
}

type Sent = { method?: string; headers?: http.OutgoingHttpHeaders | string[]; body?: string | Buffer; port?: number }

/** Also the headers, as text. */
function raw(path: string, o: Sent = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: o.port ?? server.port, path, method: o.method ?? 'POST', headers: o.headers as http.OutgoingHttpHeaders, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString(), headers: res.headers, bytes: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end(o.body)
  })
}
async function ask(path: string, o: Sent = {}): Promise<{ status: number; body: any }> {
  const { status, text } = await raw(path, o)
  return { status, body: JSON.parse(text) }
}
const as = (g: { login?: string; token?: string }) => ({
  ...(g.login === undefined ? {} : { 'Tailscale-User-Login': g.login }),
  ...(g.token === undefined ? {} : { Authorization: `Bearer ${g.token}` })
})
const rpc = (g: { login?: string; token?: string }, method: string, ...args: unknown[]) =>
  ask(`/guest/rpc/${method}`, { headers: as(g), body: JSON.stringify({ args }) })
const upload = (g: Them, name: string, body: string | Buffer = 'x', share = g.shares[0]) =>
  ask(`/guest/upload?share=${share}&name=${encodeURIComponent(name)}`, { headers: as(g), body })
const download = (g: Them, path: string, share = g.shares[0]) =>
  raw(`/guest/download?share=${share}&path=${encodeURIComponent(path)}`, { method: 'GET', headers: as(g) })

interface Socket {
  ws: WebSocket
  got: GuestPush[]
  closed: Promise<number>
}
function socket(login: string | undefined, hello: unknown): Socket {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/guest/events`, { headers: as({ login }) })
  sockets.push(ws)
  const got: GuestPush[] = []
  ws.on('message', (d) => got.push(JSON.parse(String(d))))
  ws.on('error', () => undefined)
  if (hello !== undefined) ws.on('open', () => ws.send(typeof hello === 'string' ? hello : JSON.stringify(hello)))
  return { ws, got, closed: new Promise((r) => ws.on('close', (code) => r(code))) }
}
/** Connected, without the pings among what it got. */
async function connect(g: Them): Promise<Socket> {
  const s = socket(g.login, { token: g.token, protocol: GUEST_PROTOCOL })
  await vi.waitFor(() => expect(s.got).toContainEqual({ type: 'ping' }))
  s.got.splice(0)
  return s
}
const begin = async (g: Them, share = g.shares[0]): Promise<string> => (await rpc(g, 'create', share)).body.value.id
const join2 = (p: string) => join(dir, 'lent', p)
let keys = 0
const notSent = () => Object.assign(new Error('x'), { notSent: true })
const submit = (g: Them, session: string, text: unknown = 'hello', files: unknown = [], key: unknown = `k${++keys}`) => rpc(g, 'submit', session, text, files, key)

async function start(o: Partial<GuestServerOptions> = {}): Promise<GuestServer> {
  return startGuestServer({
    port: 0, book, shares, chat: chat as unknown as GuestServerOptions['chat'], sessions, log: { add: (r) => void log.push(r) }, hostName: () => 'Owner',
    bot: async (p) => ({ name: `A ${p}`, description: 'd', avatar: null }), now: () => t, ...o,
    limits: { pushMs: 5, graceMs: 100, heartbeatMs: 60_000, viewMs: 50, drainMs: 300, ...o.limits }
  })
}

let anna: Them
let bela: Them

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'guest-server-')))
  t = new Date(2026, 5, 10, 12).getTime()
  log = []
  sockets = []
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  shares = new FakeShares()
  chat = new FakeChat()
  book = new GuestBook(new GuestStore(dir), shares, () => t)
  sessions = new GuestSessions(dir, () => t)
  await book.setOn(true)
  fs.mkdirSync(join(dir, 'lent'))
  anna = await joined('anna@x', { folder: { path: join(dir, 'lent'), write: true } }, { guestMcp: true })
  bela = await joined('bela@x')
  server = await start()
})
afterEach(async () => {
  for (const s of sockets) s.terminate()
  await server.close()
  book.close()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---- the gates

const DOORS: [string, string, string][] = [
  ...GUEST_METHODS.map((m): [string, string, string] => [m, 'POST', `/guest/rpc/${m}`]),
  ['upload', 'POST', '/guest/upload?share=SHARE&name=a.txt'],
  ['download', 'GET', '/guest/download?share=SHARE&path=a.txt']
]

describe.each(DOORS)('the gates of %s', (_name, method, path) => {
  const go = (headers: http.OutgoingHttpHeaders | string[]) => ask(path.replace('SHARE', anna.shares[0]), { method, headers, body: method === 'POST' ? JSON.stringify({ args: [anna.shares[0]] }) : undefined })
  const untouched = () => {
    for (const f of [chat.open, chat.create, chat.close, chat.older, chat.sessions, chat.submit, chat.steer, chat.interrupt, chat.respond]) expect(f).not.toHaveBeenCalled()
    expect(fs.readdirSync(join(dir, 'lent'))).toEqual([])
  }

  it('let in with both', async () => {
    expect((await go(as(anna))).status).not.toBe(401)
  })
  it.each([
    ['no login', () => as({ token: anna.token })],
    ['an empty login', () => as({ login: '', token: anna.token })],
    ['another login', () => as({ login: 'mallory@x', token: anna.token })],
    ["another guest's login", () => as({ login: bela.login, token: anna.token })],
    ["another guest's token", () => as({ login: anna.login, token: bela.token })],
    ['no token', () => as({ login: anna.login })],
    ['a wrong token', () => as({ login: anna.login, token: 'x'.repeat(64) })],
    ['the hash of the token', () => as({ login: anna.login, token: JSON.parse(fs.readFileSync(join(dir, 'sharing-guests.json'), 'utf8')).guests[0].tokenHash })],
    ['the login sent twice', () => ['Host', '127.0.0.1', 'Tailscale-User-Login', anna.login, 'tailscale-user-login', anna.login, 'Authorization', `Bearer ${anna.token}`]],
    ['an empty token', () => as({ login: anna.login, token: '' })]
  ])('refused: %s', async (_, headers) => {
    expect(await go(headers())).toEqual(REFUSED)
    untouched()
  })
  it('suspended', async () => {
    await book.suspend(anna.id)
    expect(await go(as(anna))).toEqual(no('suspended', 403))
    expect(await go(as({ login: 'mallory@x', token: anna.token }))).toEqual(REFUSED)
    untouched()
  })
  it('expired', async () => {
    await book.setGuest(anna.id, { expiresAt: t + 1000 })
    t += 1000
    expect(await go(as(anna))).toEqual(no('expired', 403))
    untouched()
  })
  it('revoked', async () => {
    await book.revoke(anna.id, { deleteProfile: false })
    expect(await go(as(anna))).toEqual(REFUSED)
    untouched()
  })
  it('sharing turned off: no answer, so that no guest throws their token away', async () => {
    vi.spyOn(book, 'isOn').mockReturnValue(false) // before the server heard of it
    await expect(go(as(anna))).rejects.toThrow()
    vi.mocked(book.isOn).mockRestore()
    await book.setOn(false)
    await expect(go(as(anna))).rejects.toThrow()
    untouched()
  })
  it('a guest list that cannot be read: nobody comes in, and no answer either', async () => {
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    await expect(go(as(anna))).rejects.toThrow()
    untouched()
  })
})

describe('refusing', () => {
  it('is the same whatever the reason', async () => {
    const all = await Promise.all([
      raw('/guest/rpc/hello', { headers: as({ login: anna.login }), body: '{}' }),
      raw('/guest/rpc/hello', { headers: as({ login: anna.login, token: bela.token }), body: '{"args":[1]}' }),
      raw('/guest/rpc/open', { headers: as({ token: anna.token }), body: 'x' }),
      raw('/guest/rpc/nope', { headers: as(anna), body: '{}' }),
      raw('/guest/upload', { headers: as({}), body: 'x' }),
      raw('/guest/download', { method: 'GET' }),
      raw('/', { method: 'GET' }),
      raw('/guest/join', { headers: as({ login: 'x' }), body: '{}' }),
      raw('/guest/claim', { body: '{}' })
    ])
    const seen = all.map(({ status, text, headers }) => JSON.stringify([status, text, { ...headers, date: 0 }]))
    expect(new Set(seen).size).toBe(1)
    expect(all[0]).toMatchObject({ status: 401, text: '{"ok":false,"error":"refused"}' })
  })
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'HELLO', 'hello/', 'hello%20', 'hello.x', 'join', 'inboxAct', ''])('a method that is not one: %j', async (m) => {
    expect(await rpc(anna, m)).toEqual(REFUSED)
  })
  it.each([
    ['GET', '/guest/rpc/hello'], ['PUT', '/guest/rpc/hello'], ['OPTIONS', '/guest/rpc/hello'], ['POST', '/guest/download'], ['GET', '/guest/upload'], ['GET', '/guest/join'],
    ['GET', '/guest/events'], ['GET', '/mobile.html'], ['POST', '/api/rpc/chatOpen'], ['POST', '/guest/../guest/rpc/nope'], ['GET', '//']
  ])('%s %s', async (method, path) => {
    expect(await ask(path, { method, headers: as(anna) })).toEqual(REFUSED)
  })
  it('a login counts only from this machine, and only once', () => {
    const of = (remoteAddress: string | undefined, ...rawHeaders: string[]) => loginOf({ rawHeaders, socket: { remoteAddress } })
    expect(of('127.0.0.1', 'Host', '127.0.0.1', 'tailscale-USER-login', 'a@x')).toBe('a@x')
    expect([of('::1', 'Tailscale-User-Login', 'a@x'), of('::ffff:127.0.0.1', 'Tailscale-User-Login', 'a@x')]).toEqual(['a@x', 'a@x'])
    for (const ip of ['100.64.0.1', '192.168.0.2', '::ffff:10.0.0.1', undefined]) expect(of(ip, 'Tailscale-User-Login', 'a@x')).toBeNull()
    expect(of('127.0.0.1', 'Tailscale-User-Login', 'a@x', 'Tailscale-User-Login', 'a@x')).toBeNull()
    expect(of('127.0.0.1', 'X', 'Tailscale-User-Login', 'a@x', 'y')).toBeNull()
  })
  it('it listens on this machine only', async () => {
    const other = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')
    if (!other) return
    await expect(new Promise((res, rej) => net.connect(server.port, other.address).on('connect', res).on('error', rej))).rejects.toThrow()
  })
  it('the body is not waited for before the gates are passed', async () => {
    const answered = (headers: string) =>
      new Promise<string>((resolve) => {
        const c = net.connect(server.port, '127.0.0.1')
        c.write(`POST /guest/rpc/submit HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000000\r\n${headers}\r\n`)
        c.on('data', (d) => (c.destroy(), resolve(String(d).split('\r\n')[0])))
        c.on('error', () => undefined)
        setTimeout(() => (c.destroy(), resolve('waits')), 150)
      })
    expect(await answered(`Tailscale-User-Login: ${anna.login}\r\n`)).toBe('HTTP/1.1 401 Unauthorized')
    expect(await answered(`Tailscale-User-Login: ${anna.login}\r\nAuthorization: Bearer ${anna.token}\r\n`)).toBe('waits')
  })
  it('who is suspended while the body comes is not let in', async () => {
    const c = http.request({ host: '127.0.0.1', port: server.port, path: '/guest/rpc/create', method: 'POST', headers: as(anna), agent: false })
    const status = new Promise<number>((r) => c.on('response', (res) => (res.resume(), r(res.statusCode!))))
    c.write('{"args":')
    await wait()
    await book.suspend(anna.id)
    c.end(`[${JSON.stringify(anna.shares[0])}]}`)
    expect(await status).toBe(403)
    expect(chat.create).not.toHaveBeenCalled()
  })
})

describe('what is bounded', () => {
  const restart = async (limits: GuestServerOptions['limits']) => {
    await server.close()
    server = await start({ limits })
  }
  const open = (text: string) => {
    const c = net.connect(server.port, '127.0.0.1')
    c.on('error', () => undefined)
    c.write(text)
    return new Promise<number>((r) => {
      const at = Date.now()
      c.on('close', () => r(Date.now() - at))
      c.resume()
    })
  }
  it('headers and bodies that do not come', async () => {
    await restart({ headersMs: 100, bodyMs: 100, joinMs: 100 })
    const head = `Host: 127.0.0.1\r\nTailscale-User-Login: ${anna.login}\r\nContent-Length: 50\r\n`
    expect(await open('POST /guest/rpc/hello HTTP/1.1\r\nHost: 127.0.0.1\r\n')).toBeLessThan(2000)
    expect(await open(`POST /guest/rpc/hello HTTP/1.1\r\n${head}Authorization: Bearer ${anna.token}\r\n\r\n{`)).toBeLessThan(2000)
    expect(await open(`POST /guest/join HTTP/1.1\r\n${head}\r\n{`)).toBeLessThan(2000)
  })
  it('the rest of a body after a refusal', async () => {
    expect(await open('POST /guest/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 50\r\n\r\n{')).toBeLessThan(2000)
  })
  it('the size of a body', async () => {
    expect(await ask('/guest/rpc/hello', { headers: as(anna), body: JSON.stringify({ args: ['x'.repeat(2_000_000)] }) })).toEqual(no('tooBig'))
    expect(await ask('/guest/join', { headers: as(anna), body: JSON.stringify({ code: 'x'.repeat(10_000), device: 'x' }) })).toEqual(REFUSED)
  })
  it('a body that is not what it should be', async () => {
    for (const body of ['', 'x', '[]', 'null', '{}', '{"args":{}}', '{"args":"x"}']) expect(await ask('/guest/rpc/hello', { headers: as(anna), body })).toEqual(no('failed'))
  })
  it("a guest's requests at once, each guest's for themselves", async () => {
    let go!: () => void
    chat.sessions.mockImplementation(() => new Promise((r) => (go = () => r([]))))
    await restart({ requests: 2 })
    const two = [rpc(anna, 'sessions', anna.shares[0], 0), rpc(anna, 'sessions', anna.shares[0], 0)]
    for (const r of two) r.catch(() => undefined)
    await vi.waitFor(() => expect(chat.sessions).toHaveBeenCalledTimes(2))
    expect(await rpc(anna, 'hello', 1)).toEqual(no('busy'))
    expect((await rpc(bela, 'hello', 1)).status).toBe(200)
    expect((await rpc(bela, 'hello', 1)).body.ok).toBe(true)
    chat.sessions.mockImplementation(async () => [])
    go()
    await two[1]
    expect((await rpc(anna, 'hello', 1)).body.ok).toBe(true)
  })
  it("a guest's sockets: the oldest goes, and not as refused", async () => {
    await restart({ sockets: 2 })
    const [a, b] = [await connect(anna), await connect(anna)]
    const other = await connect(bela)
    const c = await connect(anna)
    expect(await a.closed).toBe(1008)
    expect([b, c, other].map((s) => s.ws.readyState)).toEqual([1, 1, 1])
  })
  it('sockets that do not say who they are: told nothing, and not as refused', async () => {
    await restart({ helloMs: 100, strangers: 2 })
    const two = [socket(anna.login, undefined), socket(anna.login, undefined)]
    await Promise.all(two.map((s) => new Promise((r) => s.ws.on('open', r))))
    expect(await socket(anna.login, undefined).closed).toBe(1006)
    expect(await Promise.all(two.map((s) => s.closed))).toEqual([1008, 1008])
    await connect(anna)
  })
  /** A request whose body does not come. */
  const halfJoin = (login: string, path = '/guest/join') => {
    const c = http.request({ host: '127.0.0.1', port: server.port, path, method: 'POST', headers: { ...as({ login }), 'Content-Length': 100 }, agent: false })
    c.on('error', () => undefined)
    c.write('{')
    return c
  }
  const join = (login: string, path = '/guest/join') => ask(path, { headers: as({ login }), body: JSON.stringify({ code: 'x', device: 'x', request: 'x', secret: 'x' }) })
  it('those who join, all and each: one more is not told that it is refused', async () => {
    await restart({ joins: 3, joinsEach: 2 })
    const held = [halfJoin('m@x'), halfJoin('m@x', '/guest/claim')]
    await wait()
    await expect(join('m@x')).rejects.toThrow()
    await expect(join('m@x', '/guest/claim')).rejects.toThrow()
    expect(await join('celia@x')).toEqual(REFUSED)
    held.push(halfJoin('n@x'))
    await wait()
    await expect(join('celia@x')).rejects.toThrow()
    for (const c of held) c.destroy()
    await vi.waitFor(async () => expect(await join('m@x')).toEqual(REFUSED))
  })
  it('who passes no gate takes the place of nobody who does', async () => {
    await restart({ outside: 1, drainMs: 60_000 })
    const held = halfJoin('m@x')
    await wait()
    await expect(join('n@x')).rejects.toThrow()
    await expect(rpc({ login: 'n@x', token: 'x' }, 'hello', 1)).rejects.toThrow()
    expect((await rpc(anna, 'hello', 1)).body.ok).toBe(true)
    held.destroy()
    await restart({ outside: 10, outsideEach: 1 })
    const other = halfJoin('m@x')
    await wait()
    await expect(rpc({ login: 'm@x', token: 'x' }, 'hello', 1)).rejects.toThrow()
    expect(await join('n@x')).toEqual(REFUSED)
    other.destroy()
  })
  it('a stranger is not waited for', async () => {
    await restart({ drainMs: 60_000 })
    const head = `Host: 127.0.0.1\r\nTailscale-User-Login: m@x\r\nContent-Length: 1000000\r\n\r\n{`
    expect(await open(`POST /guest/rpc/hello HTTP/1.1\r\n${head}`)).toBeLessThan(2000)
    expect(await open(`POST /guest/upload HTTP/1.1\r\n${head}`)).toBeLessThan(2000)
  })
  it('a guest’s files leave room for calls', async () => {
    await restart({ files: 1, requests: 3 })
    const c = http.request({ host: '127.0.0.1', port: server.port, path: `/guest/upload?share=${anna.shares[0]}&name=x`, method: 'POST', headers: { ...as(anna), 'Content-Length': 100 }, agent: false })
    c.on('error', () => undefined)
    c.write('x')
    await wait()
    fs.writeFileSync(join2('a.txt'), 'A')
    expect(await upload(anna, 'b')).toEqual(no('busy'))
    expect((await download(anna, 'a.txt')).status).toBe(404)
    expect((await rpc(anna, 'hello', 1)).body.ok).toBe(true)
    c.destroy()
    await vi.waitFor(async () => expect((await download(anna, 'a.txt')).status).toBe(200))
  })
  it('a socket that reads slowly stays', async () => {
    await restart({ stuckMs: 800, watchMs: 50, buffered: 100_000_000 })
    const a = await connect(anna)
    const own = await begin(anna)
    const s = (a.ws as any)._socket
    s.pause()
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'x'.repeat(60_000_000) } })
    const some = setInterval(() => {
      s.once('data', () => s.pause())
      s.resume()
    }, 20)
    await wait(2500)
    clearInterval(some)
    expect(server.connected(anna.id)).toBe(true)
    expect(a.got).toEqual([])
    a.ws.terminate()
  })
  it('joining that fails here is not told as refused', async () => {
    vi.spyOn(book, 'join').mockImplementation(() => { throw new Error('x') })
    vi.spyOn(book, 'claim').mockImplementation(() => { throw new Error('x') })
    await expect(join('m@x')).rejects.toThrow()
    await expect(join('m@x', '/guest/claim')).rejects.toThrow()
  })

  /** Asks for a long answer, and does not read it. */
  const unread = async () => {
    const own = await begin(anna)
    chat.older.mockImplementation(async () => ({ rows: [row({ content: 'x'.repeat(40_000_000) })], hasOlder: false }))
    const c = net.connect(server.port, '127.0.0.1')
    const closed = new Promise<void>((r) => c.on('close', () => r()))
    c.on('error', () => undefined)
    c.pause()
    const body = JSON.stringify({ args: [own, 0] })
    c.write(`POST /guest/rpc/older HTTP/1.1\r\nHost: 127.0.0.1\r\nTailscale-User-Login: ${anna.login}\r\nAuthorization: Bearer ${anna.token}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    await vi.waitFor(() => expect(chat.older).toHaveBeenCalled())
    await wait(300)
    return { c, closed, own }
  }
  it('an answer that nobody reads keeps its place, for a while', async () => {
    await restart({ requests: 1, idleMs: 1500, answers: 100_000_000 })
    const { c } = await unread()
    expect(await rpc(anna, 'hello', 1)).toEqual(no('busy'))
    expect((await rpc(bela, 'hello', 1)).body.ok).toBe(true)
    await vi.waitFor(async () => expect((await rpc(anna, 'hello', 1)).body.ok).toBe(true), 5000)
    c.destroy()
  })
  it('an answer that nobody reads is gone when access ends', async () => {
    await restart({ answers: 100_000_000 })
    const { c, closed } = await unread()
    await book.suspend(anna.id)
    c.resume()
    await closed
    expect(c.bytesRead).toBeLessThan(40_000_000)
  })
  it('what waits to be read by one guest', async () => {
    await restart({ answers: 60_000_000 })
    const { c, own } = await unread()
    await expect(rpc(anna, 'older', own, 0)).rejects.toThrow()
    expect((await rpc(anna, 'hello', 1)).body.ok).toBe(true)
    c.destroy()
  })
  it('sockets of strangers take no place of a guest', async () => {
    await restart({ strangers: 4, strangersEach: 2 })
    for (let i = 0; i < 6; i++) expect(await socket('mallory@x', { token: 'x', protocol: 1 }).closed).toBe(4401)
    const two = [socket(anna.login, undefined), socket(anna.login, undefined)]
    await Promise.all(two.map((s) => new Promise((r) => s.ws.on('open', r))))
    expect(await socket(anna.login, undefined).closed).toBe(1006)
    await connect(bela)
  })
  it('a socket that does not read, though it answers the pings', async () => {
    await restart({ stuckMs: 1000, watchMs: 50, buffered: 100_000_000 })
    const a = await connect(anna)
    const b = await connect(anna)
    const own = await begin(anna)
    ;(a.ws as any)._socket.pause()
    const pongs = setInterval(() => a.ws.pong(), 20)
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'x'.repeat(40_000_000) } })
    await vi.waitFor(() => expect(b.got.length).toBeGreaterThan(0), 5000)
    await wait(1500)
    clearInterval(pongs)
    expect(b.ws.readyState).toBe(1)
    ;(a.ws as any)._socket.resume()
    await a.closed
    expect(a.got).toEqual([])
  })
  it.runIf(process.platform === 'darwin')('what a guest uploads has the Mac’s mark of what came from elsewhere', async () => {
    expect((await upload(anna, 'a.command')).body.ok).toBe(true)
    const mark = execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', join2('feltoltes/a.command')], { encoding: 'utf8' })
    expect(mark).toMatch(/^0081;[0-9a-f]{8};Nisso;/)
  })
  it('uploads of a guest on one day', async () => {
    await restart({ uploads: 10 })
    expect((await upload(anna, 'a', 'x'.repeat(6))).body.ok).toBe(true)
    expect(await upload(anna, 'b', 'x'.repeat(5))).toEqual(no('limit'))
    expect((await upload(anna, 'c', 'x'.repeat(4))).body.ok).toBe(true)
    sessions = new GuestSessions(dir, () => t)
    await restart({ uploads: 10 })
    expect(await upload(anna, 'd', 'x')).toEqual(no('limit'))
    expect(fs.readdirSync(join2('feltoltes')).sort()).toEqual(['a', 'c'])
    t += 24 * 3600_000
    expect((await upload(anna, 'e', 'x')).body.ok).toBe(true)
  })
  it('also those that came to nothing, and how many', async () => {
    await restart({ uploads: 100, uploadFiles: 4 })
    const chunked = (body: string) => ask(`/guest/upload?share=${anna.shares[0]}&name=x`, { headers: { ...as(anna), 'Transfer-Encoding': 'chunked' }, body })
    expect((await upload(anna, 'a', '')).body.ok).toBe(true)
    fs.renameSync(join2(''), `${dir}/away`)
    expect(await chunked('x'.repeat(80))).toEqual(no('notFound'))
    fs.renameSync(`${dir}/away`, join2(''))
    expect(await upload(anna, 'b', 'x'.repeat(30))).toEqual(no('limit'))
    for (const n of ['c', 'd']) expect((await upload(anna, n, 'x')).body.ok).toBe(true)
    expect(await upload(anna, 'e', '')).toEqual(no('limit'))
    expect(await upload(bela, 'e', '')).toEqual(no('readOnlyFolder'))
  })
  it('a guest who reads slowly is not taken for gone by the heartbeat', async () => {
    // As 20 s and 45 s: the answer to a ping comes only after all that waits before it.
    await restart({ heartbeatMs: 400, stuckMs: 900, watchMs: 50, buffered: 100_000_000 })
    const a = await connect(anna)
    const own = await begin(anna)
    const s = (a.ws as any)._socket
    s.pause()
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'x'.repeat(60_000_000) } })
    const some = setInterval(() => {
      s.once('data', () => s.pause())
      s.resume()
    }, 20)
    await wait(3000)
    expect([server.connected(anna.id), a.got]).toEqual([true, []])
    clearInterval(some) // now it does not read at all
    s.removeAllListeners('data')
    s.pause()
    await vi.waitFor(() => expect(server.connected(anna.id)).toBe(false), 2000)
    a.ws.terminate()
  })
  it('a socket whose other end is gone', async () => {
    await restart({ heartbeatMs: 50 })
    const s = socket(anna.login, { token: anna.token, protocol: 1 })
    await vi.waitFor(() => expect(server.connected(anna.id)).toBe(true))
    await wait(200)
    expect(server.connected(anna.id)).toBe(true)
    s.ws.pong = () => undefined
    ;(s.ws as any)._socket.pause()
    await vi.waitFor(() => expect(server.connected(anna.id)).toBe(false))
  })
})

describe('joining', () => {
  const post = (path: string, login: string | undefined, body: unknown) => ask(path, { headers: as({ login }), body: JSON.stringify(body) })

  it('with a code, then the token once; that is logged', async () => {
    const { code } = book.invite({ guestName: 'Celia', accessUntil: null, shares: [{ sourceProfile: 'bot', rules: rules() }] })
    const j = await post('/guest/join', 'celia@x', { code, device: 'Mac' })
    expect(j).toMatchObject({ status: 200, body: { number: expect.stringMatching(/^\d{6}$/) } })
    const { request, secret } = j.body
    expect(await post('/guest/claim', 'celia@x', { request, secret })).toEqual({ status: 200, body: { state: 'waiting' } })
    expect(await post('/guest/claim', 'anna@x', { request, secret })).toEqual({ status: 200, body: { state: 'refused' } })
    expect(await post('/guest/claim', undefined, { request, secret })).toEqual(REFUSED)
    await book.answer(request, true)
    const c = await post('/guest/claim', 'celia@x', { request, secret })
    expect(c.body).toEqual({ state: 'approved', token: expect.any(String) })
    expect(log).toEqual([{ guest: book.guests().at(-1)!.id, share: null, kind: 'join', detail: '' }])
    expect((await rpc({ login: 'celia@x', token: c.body.token }, 'hello', 1)).body.ok).toBe(true)
    expect((await post('/guest/claim', 'celia@x', { request, secret })).body).toEqual({ state: 'refused' })
  })
  it('refused: no login, a wrong code, no code, not JSON', async () => {
    const { code } = book.invite({ guestName: 'Celia', accessUntil: null, shares: [{ sourceProfile: 'bot', rules: rules() }] })
    expect(await post('/guest/join', undefined, { code, device: 'Mac' })).toEqual(REFUSED)
    for (const body of [{ code: `${code}x`, device: 'M' }, { code }, { code: 1, device: 'M' }, null, []]) expect(await post('/guest/join', 'celia@x', body)).toEqual(REFUSED)
    expect(await ask('/guest/join', { headers: as({ login: 'celia@x' }), body: '{' })).toEqual(REFUSED)
    expect(book.requests()).toEqual([])
  })
  it('sharing turned off: no answer', async () => {
    vi.spyOn(book, 'isOn').mockReturnValue(false)
    await expect(ask('/guest/join', { headers: { ...as({ login: 'celia@x' }), 'Content-Length': 100 }, body: undefined })).rejects.toThrow()
    await expect(post('/guest/join', 'celia@x', { code: 'x', device: 'M' })).rejects.toThrow()
  })
})

describe('the socket', () => {
  it.each([
    ['another login', () => ['mallory@x', { token: anna.token, protocol: 1 }], 4401],
    ["another guest's tokens", () => [anna.login, { token: bela.token, protocol: 1 }], 4401],
    ['no tokens', () => [anna.login, { protocol: 1 }], 4401],
    ['not JSON', () => [anna.login, 'x'], 4401],
    ['another protocol', () => [anna.login, { token: anna.token, protocol: 2 }], 4409],
    ['a refused one of another protocol', () => [anna.login, { token: 'x', protocol: 2 }], 4401]
  ] as [string, () => [string, unknown], number][])('%s', async (_, how, code) => {
    const s = socket(...how())
    expect(await s.closed).toBe(code)
    expect(s.got).toEqual([])
    expect(server.connected(anna.id)).toBe(false)
  })
  it('without a login, or elsewhere, there is none', async () => {
    const statusOf = (path: string, login?: string) =>
      new Promise((r) => new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers: as({ login }) }).on('unexpected-response', (_q, res) => r(res.statusCode)).on('open', () => r('open')).on('error', () => undefined))
    expect([await statusOf('/guest/events'), await statusOf('/guest/rpc/hello', anna.login), await statusOf('/api/events', anna.login)]).toEqual([401, 401, 401])
  })
  it('suspended and expired', async () => {
    await book.suspend(anna.id)
    expect(await socket(anna.login, { token: anna.token, protocol: 1 }).closed).toBe(4403)
    await book.resume(anna.id)
    await book.setGuest(anna.id, { expiresAt: t })
    expect(await socket(anna.login, { token: anna.token, protocol: 1 }).closed).toBe(4403)
  })
  it('a hello while sharing is turned off, or cannot be told, is not refused', async () => {
    for (const how of [() => false, () => { throw new Error('x') }]) {
      const s = socket(anna.login, undefined)
      await new Promise((r) => s.ws.on('open', r))
      const spy = vi.spyOn(book, 'isOn').mockImplementation(how)
      s.ws.send(JSON.stringify({ token: anna.token, protocol: 1 }))
      expect(await s.closed).toBe(1001)
      spy.mockRestore()
    }
    const s = socket(anna.login, undefined)
    await new Promise((r) => s.ws.on('open', r))
    vi.spyOn(book, 'verify').mockImplementation(() => { throw new Error('x') })
    s.ws.send(JSON.stringify({ token: anna.token, protocol: 1 }))
    expect(await s.closed).toBe(1001)
    await expect(rpc(anna, 'hello', 1)).rejects.toThrow()
  })
  it('a guest list that cannot be read does not say refused', async () => {
    const s = await connect(anna)
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    chat.emit('event', { storedId: 'x' })
    expect([await socket(anna.login, { token: anna.token, protocol: 1 }).closed]).not.toContain(4401)
    s.ws.close()
  })
  it('tells who is connected', async () => {
    const onConnected = vi.fn()
    await server.close()
    server = await start({ onConnected })
    const s = await connect(anna)
    expect([server.connected(anna.id), server.connected(bela.id)]).toEqual([true, false])
    s.ws.close()
    await vi.waitFor(() => expect(server.connected(anna.id)).toBe(false))
    expect(onConnected.mock.calls).toEqual([[anna.id], [anna.id]])
  })
})

// ---- whose a conversation is

describe('hello', () => {
  it('gives the own bots, and nothing of the rest', async () => {
    const r = await rpc(anna, 'hello', 1)
    expect(r.body.value).toEqual({
      protocol: 1, hostName: 'Owner', guestName: 'anna@x', expiresAt: null,
      bots: [
        { share: anna.shares[0], name: 'A bot0', description: 'd', avatar: null, state: 'ready', dailyLimit: 5, remaining: 5, rules: { memory: 'own', folder: { name: 'lent', write: true }, terminal: false, webSearch: false, mcp: [], guestMcp: false } },
        { share: anna.shares[1], name: 'A bot1', description: 'd', avatar: null, state: 'ready', dailyLimit: 5, remaining: 5, rules: { memory: 'own', folder: null, terminal: false, webSearch: false, mcp: [], guestMcp: true } }
      ]
    })
    expect(JSON.stringify(r.body)).not.toContain(dir)
  })
  it('says that one is stopped, not why; one that ends is gone', async () => {
    shares.set(anna.shares[0], { state: 'stopped', reason: 'sharing.jailBroken' })
    shares.set(anna.shares[1], { state: 'ending' })
    const r = await rpc(anna, 'hello', 1)
    expect(r.body.value.bots).toMatchObject([{ share: anna.shares[0], state: 'stopped' }])
    expect(JSON.stringify(r.body)).not.toContain('jailBroken')
  })
  it('another protocol', async () => {
    expect(await rpc(anna, 'hello', 2)).toEqual(no('protocol'))
  })
})

describe('whose a conversation is', () => {
  it('create gives the engine nothing but the profile', async () => {
    const r = await rpc(anna, 'create', anna.shares[0], 'title', 'model', '/etc')
    const profile = `share-${anna.shares[0]}`
    expect(chat.create.mock.calls).toEqual([[profile, undefined, undefined, undefined, `guest:${anna.id}`, { guest: profile }]])
    expect(r).toEqual(ok({ id: 's1', share: anna.shares[0], title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: [], waiting: false, guestTools: false }))
  })

  const CALLS: [string, (session: unknown) => unknown[]][] = [
    ['open', (s) => [s]], ['older', (s) => [s, 0]], ['close', (s) => [s]], ['interrupt', (s) => [s]],
    ['submit', (s) => [s, 'hello', [], 'k']], ['steer', (s) => [s, 'hello', 'k']], ['respond', (s) => [s, 'q', {}]]
  ]
  it.each(CALLS)('%s: what is another’s, or ended, or made up, is as if there were none', async (method, args) => {
    const own = await begin(anna)
    const belas = await begin(bela)
    await submit(bela, belas)
    chat.records.set('owners', { ...chat.records.get(own)!, storedId: 'owners', profile: 'default' })
    chat.records.set('unlisted', { ...chat.records.get(own)!, storedId: 'unlisted' }) // the owner's, in the share's profile
    const ended = await begin(anna, anna.shares[1])
    await shares.end(anna.shares[1])
    vi.clearAllMocks()
    for (const s of [belas, 'owners', 'unlisted', ended, 'madeup', '', '__proto__', '../x', null, 5, {}, [own], undefined]) {
      expect([s, await rpc(anna, method, ...args(s))]).toEqual([s, no('notFound')])
    }
    for (const f of [chat.open, chat.older, chat.close, chat.submit, chat.steer, chat.interrupt, chat.respond]) expect(f).not.toHaveBeenCalled()
  })
  it.each([['sessions', (s: unknown) => [s, 0]], ['create', (s: unknown) => [s]]] as [string, (s: unknown) => unknown[]][])('%s: the same for a share', async (method, args) => {
    const ending = shares.set(anna.shares[1], { state: 'ending' }).id
    for (const s of [bela.shares[0], ending, 'default', 'bot0', `share-${anna.shares[0]}`, '', '__proto__', null, 5, {}, [anna.shares[0]]]) {
      expect([s, await rpc(anna, method, ...args(s))]).toEqual([s, no('notFound')])
    }
    expect(chat.sessions).not.toHaveBeenCalled()
    expect(chat.create).not.toHaveBeenCalled()
  })
  it('the list has only what is on record as theirs, also when it is in the profile', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    const profile = `share-${anna.shares[0]}`
    const item = (id: string, o = {}) => ({ id, title: `T ${id}`, preview: 'p', lastActive: 3, source: 'gui', profile, pinned: true, ...o })
    chat.list = [item('stranger'), item(own), item(own, { profile: 'default' }), item('other', { lineage: ['other', 'x'] })]
    expect(await rpc(anna, 'sessions', anna.shares[0], 0)).toEqual(ok([{ id: own, title: `T ${own}`, preview: 'p', lastActive: 3 }]))
    expect(chat.sessions).toHaveBeenCalledWith({ profile, offset: 0 })
    chat.list = [item(own, { profile: `share-${anna.shares[1]}` })]
    expect(await rpc(anna, 'sessions', anna.shares[1], 0)).toEqual(ok([]))
  })
  it('the pages go by what the guest was given', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    const profile = `share-${anna.shares[0]}`
    chat.list = Array.from({ length: 130 }, (_, i) => ({ id: `x${i}`, title: null, preview: null, lastActive: i, profile, ...(i % 2 ? { lineage: [own] } : {}) }))
    const ids = async (n: number) => (await rpc(anna, 'sessions', anna.shares[0], n)).body.value.map((x: any) => x.lastActive)
    const first = await ids(0)
    expect(first).toEqual(Array.from({ length: 50 }, (_, i) => 2 * i + 1))
    expect(await ids(50)).toEqual(Array.from({ length: 15 }, (_, i) => 101 + 2 * i))
    expect(await ids(65)).toEqual([])
  })
  it('a compressed one goes on under its new id', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    chat.records.set('tip', { ...chat.records.get(own)!, storedId: 'tip' })
    expect(await rpc(anna, 'open', 'tip')).toEqual(no('notFound'))
    chat.list = [{ id: 'tip', title: null, preview: null, lastActive: 1, profile: `share-${anna.shares[0]}`, lineage: [own, 'tip'] }]
    expect((await rpc(anna, 'sessions', anna.shares[0], 0)).body.value).toHaveLength(1)
    expect((await rpc(anna, 'open', 'tip')).body.ok).toBe(true)
    expect((await submit(anna, 'tip')).body.ok).toBe(true)
    expect(await rpc(bela, 'open', 'tip')).toEqual(no('notFound'))
    expect(new GuestSessions(dir).find('tip')?.share).toBe(anna.shares[0])
  })
  it('one begun under an old prompt is only read', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    shares.set(anna.shares[0], { promptRevision: 2 })
    vi.clearAllMocks()
    expect((await rpc(anna, 'open', own)).body.value.readOnly).toBe(true)
    expect((await rpc(anna, 'older', own, 0)).body.ok).toBe(true)
    expect(await submit(anna, own)).toEqual(no('oldConversation'))
    expect(await rpc(anna, 'steer', own, 'hello', 'k')).toEqual(no('oldConversation'))
    chat.start(own) // the engine goes on with it by itself
    expect(chat.interrupt).toHaveBeenCalledWith(own)
    expect([chat.submit.mock.calls, chat.steer.mock.calls]).toEqual([[], []])
    expect(shares.get(anna.shares[0])!.promptRevision).toBe(2)
    expect((await rpc(anna, 'open', await begin(anna))).body.value.readOnly).toBe(false)
  })
  it('the chat service is told which may go on', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    expect([chat.guestGoesOn!(own), chat.guestGoesOn!('owners')]).toEqual([true, true])
    shares.set(anna.shares[0], { promptRevision: 2 })
    expect(chat.guestGoesOn!(own)).toBe(false)
    await server.close()
    expect(chat.guestGoesOn).toBeNull()
  })
  it('its older rows are to be had only while the share is ready', async () => {
    const own = await begin(anna)
    shares.set(anna.shares[0], { state: 'stopped' })
    expect(await rpc(anna, 'older', own, 0)).toEqual(no('notReady'))
    expect(chat.older).not.toHaveBeenCalled()
  })
  it('nothing is told of a turn that may not run', async () => {
    const own = await begin(anna)
    await submit(anna, own)
    chat.start(own, 't1')
    chat.end(own)
    shares.set(anna.shares[0], { promptRevision: 2 })
    const a = await connect(anna)
    const say = (type: string, payload: object = {}) => chat.emit('event', { storedId: own, type, payload })
    chat.start(own, 't2')
    for (const type of ['message.delta', 'reasoning.delta', 'tool.start', 'message.interim', 'error']) say(type, { text: 'SECRET' })
    chat.emit('guestRequest', own, { id: 'q', method: 'clarify', params: { question: 'SECRET' } })
    chat.end(own)
    await wait()
    expect(a.got).toEqual([])
    shares.set(anna.shares[0], { promptRevision: 1 })
    await wait()
    a.got.splice(0)
    chat.start(own, 't3')
    say('message.delta', { text: 'x' })
    await vi.waitFor(() => expect(a.got.length).toBeGreaterThan(1))
  })

  describe('making one', () => {
    beforeEach(() => void shares.set(anna.shares[0], { dailyLimit: 1000 }))
    const used = async () => {
      const id = await begin(anna)
      await submit(anna, id)
      chat.start(id, `t ${id}`)
      chat.end(id)
      return id
    }
    it('gives the empty one that there is', async () => {
      const ids = await Promise.all([begin(anna), begin(anna), begin(anna)])
      expect(new Set([...ids, await begin(anna)]).size).toBe(1)
      expect(chat.create).toHaveBeenCalledTimes(1)
      expect(await begin(anna, anna.shares[1])).not.toBe(ids[0])
      await submit(anna, ids[0])
      const next = await begin(anna)
      expect(next).not.toBe(ids[0])
      chat.known.delete(next) // the engine let go of it
      expect(await begin(anna)).not.toBe(next)
      const last = await begin(anna)
      shares.set(anna.shares[0], { promptRevision: 2 })
      expect(await begin(anna)).not.toBe(last)
    })
    it('not too many in an hour', async () => {
      for (let i = 0; i < 30; i++) await used()
      expect(await rpc(anna, 'create', anna.shares[0])).toEqual(no('busy'))
      expect(await rpc(anna, 'create', anna.shares[1])).toEqual(no('busy'))
      await begin(bela)
      t += 3600_000
      await begin(anna)
    })
    it('only a few are at work at the same time', async () => {
      const ids: string[] = []
      for (let i = 0; i < 4; i++) {
        ids.push(await begin(anna))
        expect((await submit(anna, ids[i])).body.ok).toBe(true)
        chat.start(ids[i], `t${i}`)
      }
      const fifth = await begin(anna)
      expect(await submit(anna, fifth)).toEqual(no('busy'))
      expect((await submit(anna, ids[0])).body.ok).toBe(true)
      expect((await submit(bela, await begin(bela))).body.ok).toBe(true)
      chat.end(ids[1])
      expect((await submit(anna, fifth)).body.ok).toBe(true)
    })
    it('only so many are open at the same time: the one longest unused goes', async () => {
      const ids: string[] = []
      for (let i = 0; i < 8; i++) ids.push(await used())
      chat.start(ids[0], 't') // at work
      await rpc(anna, 'open', ids[1])
      expect(chat.close).not.toHaveBeenCalled()
      await begin(anna)
      expect(chat.close.mock.calls).toEqual([[ids[2], `guest:${anna.id}`]])
    })
    it('a new one, when the empty one is not to be had', async () => {
      const first = await begin(anna)
      chat.open.mockRejectedValueOnce(new Error(encodeError('chat.sessionNotFound')))
      const second = await rpc(anna, 'create', anna.shares[0])
      expect(second.body).toMatchObject({ ok: true, value: { share: anna.shares[0] } })
      expect(second.body.value.id).not.toBe(first)
      chat.open.mockRejectedValueOnce(new Error(encodeError('sessions.tryAgain')))
      expect(await rpc(anna, 'create', anna.shares[0])).toEqual(no('busy'))
    })
  })
  it('open takes a share’s guest along, and closes what they may not see any more', async () => {
    const own = await begin(anna)
    const profile = `share-${anna.shares[0]}`
    await rpc(anna, 'open', own)
    expect(chat.open).toHaveBeenCalledWith(own, profile, `guest:${anna.id}`, { guest: profile })
    chat.open.mockImplementationOnce(async () => {
      await book.suspend(anna.id)
      return chat.records.get(own)!
    })
    vi.clearAllMocks()
    expect(await rpc(anna, 'open', own)).toEqual(no('suspended', 403))
    expect(chat.close).toHaveBeenCalledWith(own, `guest:${anna.id}`)
  })
  it('one that the chat service let go of is opened again; one that the engine lost is not there', async () => {
    const own = await begin(anna)
    chat.known.clear()
    expect((await submit(anna, own)).body.ok).toBe(true)
    expect(chat.open).toHaveBeenCalledTimes(1)
    chat.known.clear()
    chat.records.clear()
    expect(await submit(anna, own)).toEqual(no('notFound'))
    expect(chat.submit).toHaveBeenCalledTimes(1)
  })
  it('an engine’s error says nothing', async () => {
    const own = await begin(anna)
    chat.open.mockRejectedValueOnce(new Error('/Users/owner/secret'))
    expect(await rpc(anna, 'open', own)).toEqual(no('failed'))
    chat.open.mockRejectedValueOnce(new Error(encodeError('sessions.tryAgain')))
    expect(await rpc(anna, 'open', own)).toEqual(no('busy'))
  })
  it('rows are only what a chat shows', async () => {
    const own = await begin(anna)
    const rows = [
      row({ id: 1, role: 'system', content: 'SECRET prompt' }),
      row({ id: 2, content: `hello\n\n${MEDIA_NOTE}`, model: 'SECRET', cost: 1 } as object),
      row({ id: 3, role: 'assistant', content: 'SECRET raw', display_content: 'visible', reasoning_content: 'because', reasoning_details: 'SECRET', tool_calls: JSON.stringify([{ id: 'c', function: { name: 'f', arguments: '{}' }, extra: 'SECRET' }]) }),
      row({ id: 4, role: 'tool', content: 'r', tool_name: 'f', tool_call_id: 'c' }),
      row({ id: 5, content: 'SECRET note', display_kind: 'hidden' }),
      row({ id: 6, content: [{ type: 'text', text: 'image' }, { type: 'image_url', image_path: '/SECRET' }] as any })
    ]
    chat.records.set(own, { ...chat.records.get(own)!, rows })
    const got = (await rpc(anna, 'open', own)).body.value.rows
    expect(JSON.stringify(got)).not.toContain('SECRET')
    const empty = { role: 'user', content: '', display_kind: 'hidden', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }
    const plain = { tool_calls: null, tool_name: null, tool_call_id: null, reasoning: null, timestamp: 1 }
    expect(got).toEqual([
      { ...empty, id: 1 },
      { ...plain, id: 2, role: 'user', content: 'hello' },
      { ...plain, id: 3, role: 'assistant', content: 'visible', reasoning: 'because', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{}' } }] },
      { ...plain, id: 4, role: 'tool', content: 'r', tool_name: 'f', tool_call_id: 'c' },
      { ...empty, id: 5 },
      { ...plain, id: 6, role: 'user', content: 'image' }
    ])
    chat.older.mockResolvedValueOnce({ rows, hasOlder: false })
    expect((await rpc(anna, 'older', own, 6)).body.value).toEqual({ rows: got, hasOlder: false })
    expect(chat.older).toHaveBeenCalledWith(own, 6)
  })
  it('what they look at is closed when they are gone, unless they come back', async () => {
    const s = await connect(anna)
    await begin(anna)
    s.ws.close()
    await wait(20)
    const again = await connect(anna)
    await wait(100)
    expect(chat.clientGone).not.toHaveBeenCalled()
    again.ws.close()
    await vi.waitFor(() => expect(chat.clientGone.mock.calls).toEqual([[`guest:${anna.id}`]]))
    await begin(anna) // without a connection
    await vi.waitFor(() => expect(chat.clientGone).toHaveBeenCalledTimes(2))
  })
})

// ---- what they are told

describe('what is pushed', () => {
  const event = (storedId: string, type: string, payload: unknown = {}, seq?: number) => chat.emit('event', { storedId, type, payload, seq })
  const told = async (s: Socket) => (await wait(), s.got.splice(0))

  it('goes only to whose it is, and only in the listed kinds', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    const own = await begin(anna)
    for (const type of [...GUEST_EVENTS, 'approval.cancelled', 'sudo', 'usage', 'guest.waiting', 'toString']) event(own, type, { text: 'x', id: 'r' })
    event('owners', 'message.delta', { text: 'owner' })
    const got = await told(a)
    const expected = [...GUEST_EVENTS].filter((x) => x !== 'request.cancel')
    expect(got.flatMap((p) => (p.type === 'chat' ? [p.event.type] : []))).toEqual(expected)
    expect(got.every((p) => p.type !== 'chat' || p.session === own)).toBe(true)
    expect(await told(b)).toEqual([])
  })
  it('is cut to what a chat shows', async () => {
    const a = await connect(anna)
    const own = await begin(anna)
    event(own, 'message.delta', { text: 'x', offset: 1, segment: 2, turn_id: 'SECRET' }, 7)
    event(own, 'message.complete', { text: 'done', reasoning: 'r', status: 'complete', usage: { cost_usd: 'SECRET' }, model: 'SECRET', error_surface: 'SECRET' })
    event(own, 'message.complete', { text: 'SECRET', status: 'error', error: 'SECRET' })
    event(own, 'error', { message: 'SECRET' })
    event(own, 'tool.complete', { tool_id: 't', name: 'f', result: 'r', image_path: '/SECRET', labels: 'SECRET' })
    event(own, 'readonly', { owner: 'SECRET' })
    const got = await told(a)
    expect(JSON.stringify(got)).not.toContain('SECRET')
    expect(got.map((p) => (p as any).event)).toEqual([
      { type: 'message.delta', payload: { text: 'x', offset: 1, segment: 2 }, seq: 7 },
      { type: 'message.complete', payload: { text: 'done', reasoning: 'r', status: 'complete' } },
      { type: 'message.complete', payload: { text: '', status: 'error' } },
      { type: 'error', payload: { message: 'failed' } },
      { type: 'tool.complete', payload: { tool_id: 't', name: 'f', result: 'r' } },
      { type: 'readonly', payload: { readOnly: 'elsewhere' } }
    ])
  })
  it('an approval is only a wait', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    const own = await begin(anna)
    chat.emit('request', own, { id: 'r1', method: 'approval', params: { command: 'rm -rf SECRET' } })
    chat.emit('request', own, { id: 'r2', method: 'approval', params: {} })
    chat.emit('request', own, { id: 'r4', method: 'sudo', params: {} })
    chat.emit('request', 'owners', { id: 'r3', method: 'approval', params: {} })
    expect(await told(a)).toEqual([{ type: 'waiting', session: own, on: true }])
    chat.emit('settled', own, 'r1')
    chat.emit('settled', 'owners', 'r3')
    expect(await told(a)).toEqual([])
    chat.emit('settled', own, 'r2')
    chat.emit('settled', own, 'r4')
    expect(await told(a)).toEqual([{ type: 'waiting', session: own, on: false }])
    expect(await told(b)).toEqual([])
    expect(log.filter((r) => r.kind === 'approval')).toHaveLength(2)
    expect(JSON.stringify(log)).not.toContain('SECRET')
  })
  it('final review, Minor 5: message.start carries the turn\'s id, and only that, so the guest tells the engine\'s own turns apart', async () => {
    const a = await connect(anna)
    const own = await begin(anna)
    event(own, 'message.start', undefined)
    event(own, 'message.start', { turn_id: 't1', session_id: 'SECRET' })
    expect((await told(a)).filter((p) => p.type === 'chat')).toEqual([
      { type: 'chat', session: own, event: { type: 'message.start', payload: {} } },
      { type: 'chat', session: own, event: { type: 'message.start', payload: { turn_id: 't1' } } }
    ])
  })
  it('an approval that nobody answered in time is told', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    const own = await begin(anna)
    for (const [id, reason] of [['r1', 'resolved'], ['r2', 'interrupted'], ['r3', 'timeout']]) {
      chat.emit('request', own, { id, method: 'approval', params: {} })
      chat.emit('settled', own, id)
      event(own, 'request.cancel', { id, method: 'approval', reason })
    }
    event(own, 'request.cancel', { id: 'q', method: 'clarify', reason: 'timeout' })
    expect(await told(a)).toEqual([
      ...[1, 2, 3].flatMap(() => [true, false].map((on) => ({ type: 'waiting', session: own, on }))),
      { type: 'waiting', session: own, on: false, unanswered: true }
    ])
    expect(await told(b)).toEqual([])
  })
  it('a question, and when it is settled; no other request', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    const own = await begin(anna)
    chat.emit('guestRequest', own, { id: 'q', method: 'clarify', params: { session_id: 'SECRET', questions: [{ qid: '1', question: 'Which one?', choices: ['a', 'b'], x: 'SECRET' }] } })
    chat.emit('guestRequest', own, { id: 'p', method: 'sudo', params: {} })
    event(own, 'request.cancel', { id: 'r9' })
    expect(await told(a)).toEqual([{ type: 'question', session: own, question: { id: 'q', params: { questions: [{ qid: '1', question: 'Which one?', choices: ['a', 'b'] }] } } }])
    chat.emit('settled', own, 'q')
    chat.emit('settled', own, 'p')
    expect(await told(a)).toEqual([{ type: 'chat', session: own, event: { type: 'request.cancel', payload: { id: 'q' } } }])
    expect(await told(b)).toEqual([])
  })
  it('open gives the open question and that an approval waits', async () => {
    const own = await begin(anna)
    chat.records.set(own, { ...chat.records.get(own)!, pending: [{ id: 'r', method: 'approval', params: { command: 'SECRET' } }, { id: 'q', method: 'clarify', params: { question: 'Mi?' } }, { id: 's', method: 'sudo', params: 'SECRET' }] })
    const o = (await rpc(anna, 'open', own)).body.value
    expect(o).toMatchObject({ waiting: true, pending: [{ id: 'q', params: { questions: [{ qid: 'q1', question: 'Mi?', choices: [] }] } }] })
    expect(JSON.stringify(o)).not.toContain('SECRET')
  })
  it('a change only to whom it concerns', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    shares.set(anna.shares[0], { webSearch: true })
    expect(await told(a)).toEqual([{ type: 'changed' }])
    shares.set(anna.shares[0], { webSearch: true, revision: 9 }) // nothing they are shown
    book.invite({ guestName: 'Celia', accessUntil: null, shares: [{ sourceProfile: 'b', rules: rules() }] })
    expect(await told(a)).toEqual([])
    await book.setGuest(anna.id, { name: 'Annus' })
    expect(await told(a)).toEqual([{ type: 'changed' }])
    expect(await told(b)).toEqual([])
  })
  it('nothing of a share that they lost', async () => {
    const a = await connect(anna)
    const own = await begin(anna)
    await submit(anna, own)
    event(own, 'message.delta', { text: 'x' })
    await shares.end(anna.shares[0])
    event(own, 'message.delta', { text: 'y' })
    expect(await told(a)).toEqual([{ type: 'changed' }])
    expect(sessions.find(own)).toBeNull()
  })
  it('a broken file does not keep the other listeners from an event', () => {
    fs.writeFileSync(join(dir, 'sharing-sessions.json'), '{')
    const other = vi.fn()
    chat.on('event', other)
    event('x', 'message.start')
    expect(other).toHaveBeenCalled()
  })
})

// ---- messages

describe('a message', () => {
  let own: string
  beforeEach(async () => {
    own = await begin(anna)
  })
  const steer = (text: unknown = 'hello', key: unknown = `k${++keys}`) => rpc(anna, 'steer', own, text, key)

  it('goes out as it is, without attachments, under the share’s name', async () => {
    expect(await submit(anna, own, 'write to anna@pelda.hu, 1/2')).toEqual(ok({ status: 'streaming', remaining: 4 }))
    const guest = `share-${anna.shares[0]}`
    expect(chat.submit.mock.calls).toEqual([[own, 'write to anna@pelda.hu, 1/2', undefined, { guest }]])
    chat.start(own, 't1') // one more may wait in the engine's queued slot only once the first began
    chat.submit.mockResolvedValueOnce({ status: 'queued' })
    expect(await submit(anna, own)).toEqual(ok({ status: 'queued', remaining: 3 }))
    expect(await steer('and')).toEqual(ok({ status: 'queued', remaining: 2 }))
    expect(chat.steer.mock.calls).toEqual([[own, 'and', { guest }]])
  })
  it.each(['preparing', 'stopped'] as const)('not while the share is %s', async (state) => {
    chat.pending.set('q', 'clarify')
    chat.emit('guestRequest', own, { id: 'q', method: 'clarify', params: { question: '?' } })
    shares.set(anna.shares[0], { state })
    for (const r of [await submit(anna, own), await steer(), await rpc(anna, 'respond', own, 'q', {}), await rpc(anna, 'create', anna.shares[0])]) expect(r).toEqual(no('notReady'))
    expect([chat.submit.mock.calls, chat.steer.mock.calls, chat.respond.mock.calls]).toEqual([[], [], []])
    expect(await rpc(anna, 'open', own)).toEqual(no('notReady'))
    expect(await rpc(anna, 'older', own, 0)).toEqual(no('notReady'))
  })
  it.each(['/model x', '  /help', 'look at @file:x', '@diff', '\x1b[200~/new', 5, null, {}, ['x'], ' \n'])('not %j', async (text) => {
    for (const r of [await submit(anna, own, text), await steer(text)]) expect(r).toEqual(no('badText'))
    expect([chat.submit.mock.calls, chat.steer.mock.calls]).toEqual([[], []])
    expect(sessions.used(anna.shares[0])).toBe(0)
  })
  it('not one that is too long', async () => {
    for (const r of [await submit(anna, own, 'x'.repeat(100_001)), await steer('x'.repeat(100_001))]) expect(r).toEqual(no('tooBig'))
    expect((await submit(anna, own, 'ű'.repeat(100_000))).body.ok).toBe(true)
  })
  it('once for each key, while it is sent and after; a new key is another', async () => {
    let go!: () => void
    chat.submit.mockImplementationOnce(() => new Promise((r) => (go = () => r({ status: 'queued' }))))
    const two = [submit(anna, own, 'a', [], 'key'), submit(anna, own, 'a', [], 'key')]
    await vi.waitFor(() => expect(go).toBeDefined())
    await wait()
    go()
    const same = ok({ status: 'queued', remaining: 4 })
    expect(await Promise.all(two)).toEqual([same, same])
    t += 59 * 60_000
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(same)
    expect(chat.submit).toHaveBeenCalledTimes(1)
    t += 60_000
    await submit(anna, own, 'a', [], 'key')
    chat.start(own, 't1')
    await submit(anna, own, 'a', [], 'key2')
    expect(chat.submit).toHaveBeenCalledTimes(3)
    expect((await steer('a', 'key')).body.ok).toBe(true)
    expect((await submit(bela, await begin(bela), 'a', [], 'key')).body.ok).toBe(true)
    for (const key of ['', null, 5, {}, 'x'.repeat(300)]) expect(await submit(anna, own, 'a', [], key)).toEqual(no('failed'))
  })
  it('the same key again after what surely did not go out, not after what may have', async () => {
    shares.set(anna.shares[0], { state: 'stopped' })
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(no('notReady'))
    shares.set(anna.shares[0], { state: 'ready' })
    chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(no('busy'))
    chat.submit.mockRejectedValueOnce(new Error('cut off'))
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(no('failed'))
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(no('failed'))
    expect(chat.submit).toHaveBeenCalledTimes(2)
    expect(sessions.used(anna.shares[0])).toBe(1)
    chat.start(own, 't1') // it had arrived: its turn
    chat.submit.mockRejectedValueOnce(notSent())
    expect(await submit(anna, own, 'a', [], 'key3')).toEqual(no('failed'))
    expect(sessions.used(anna.shares[0])).toBe(1)
    expect((await submit(anna, own, 'a', [], 'key3')).body.ok).toBe(true)
    chat.steer.mockResolvedValueOnce({ status: 'rejected' })
    expect(await steer('a', 'key')).toEqual(ok({ status: 'rejected', remaining: 3 }))
    expect((await steer('a', 'key')).body.value.status).toBe('queued')
  })
  it('once for each key also after the server was closed, or the app restarted', async () => {
    const again = async () => {
      await server.close()
      sessions = new GuestSessions(dir, () => t)
      server = await start()
    }
    const turn = (id: string) => (chat.start(own, id), chat.end(own)) // each runs before the next is sent
    await submit(anna, own, 'a', [], 'key')
    turn('t1')
    chat.submit.mockRejectedValueOnce(new Error('cut off'))
    await submit(anna, own, 'a', [], 'cut')
    turn('t2')
    chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    await submit(anna, own, 'a', [], 'not')
    await steer('a', 'key')
    await again()
    expect(await submit(anna, own, 'a', [], 'key')).toEqual(ok({ status: 'queued', remaining: 2 }))
    expect((await steer('a', 'key')).body.ok).toBe(true)
    expect(await submit(anna, own, 'a', [], 'cut')).toEqual(no('failed'))
    expect([chat.submit.mock.calls.length, chat.steer.mock.calls.length]).toEqual([3, 1])
    expect((await submit(anna, own, 'a', [], 'not')).body.ok).toBe(true)
    expect(await submit(bela, own, 'a', [], 'key')).toEqual(no('notFound'))
    expect(fs.readFileSync(join(dir, 'sharing-sessions.json'), 'utf8')).not.toContain('"key"')
    t += 3600_000
    await again()
    chat.submit.mockClear()
    await submit(anna, own, 'a', [], 'key')
    expect(chat.submit).toHaveBeenCalledTimes(1)
  })
  it('that was on its way when access ended is stopped', async () => {
    chat.submit.mockImplementationOnce(async () => {
      await book.suspend(anna.id)
      return { status: 'streaming' }
    })
    expect(await submit(anna, own)).toEqual(no('suspended', 403))
    expect(chat.interrupt).toHaveBeenCalledWith(own)
  })
  it('that waits for the conversation to open is checked again', async () => {
    chat.known.clear()
    chat.open.mockImplementationOnce(async () => (shares.set(anna.shares[0], { state: 'stopped' }), chat.records.get(own)!))
    expect(await submit(anna, own)).toEqual(no('notReady'))
    expect(chat.submit).not.toHaveBeenCalled()
  })

  describe('with files', () => {
    it('that were uploaded: their names, below the text', async () => {
      const name = (await upload(anna, 'név.pdf')).body.value.name
      expect(name).toBe('feltoltes/név.pdf')
      await submit(anna, own, 'look at it', [name])
      chat.start(own, 't1')
      await submit(anna, own, '', [name])
      expect(chat.submit.mock.calls.map((c) => c[1])).toEqual(['look at it\n\nfeltoltes/név.pdf', '\n\nfeltoltes/név.pdf'])
    })
    it('not any other', async () => {
      fs.writeFileSync(join(dir, 'lent', 'a.txt'), 'x')
      const files = ['a.txt', 'feltoltes/nope', '../secret', join(dir, 'lent/a.txt'), '/etc/hosts', 'feltoltes/@file:x', 5, null]
      for (const f of files) expect([f, await submit(anna, own, 'x', [f])]).toEqual([f, no('notFound')])
      expect(await submit(anna, own, 'x', 'a')).toEqual(no('failed'))
      expect(await submit(anna, own, 'x', Array(21).fill('a'))).toEqual(no('failed'))
      expect(await submit(anna, await begin(anna, anna.shares[1]), 'x', ['feltoltes/a'])).toEqual(no('notFound'))
      expect(chat.submit).not.toHaveBeenCalled()
      expect(sessions.used(anna.shares[0])).toBe(0)
    })
  })
})

describe('the daily limit', () => {
  let own: string
  const steer = () => rpc(anna, 'steer', own, 'x', `k${++keys}`)
  beforeEach(async () => {
    own = await begin(anna)
    shares.set(anna.shares[0], { dailyLimit: 2 })
  })

  it('counts submit and steer, per share, and begins again at midnight', async () => {
    expect((await submit(anna, own)).body.value.remaining).toBe(1)
    expect((await steer()).body.value.remaining).toBe(0)
    for (const r of [await submit(anna, own), await steer()]) expect(r).toEqual(no('limit'))
    expect(chat.submit).toHaveBeenCalledTimes(1)
    expect((await submit(anna, await begin(anna, anna.shares[1]))).body.ok).toBe(true)
    expect((await rpc(anna, 'hello', 1)).body.value.bots.map((b: any) => b.remaining)).toEqual([0, 4])
    t = new Date(2026, 5, 11).getTime()
    expect((await submit(anna, own)).body.value.remaining).toBe(1)
  })
  it('unlimited: nothing is refused, use is still counted, and a limit holds again once it is set', async () => {
    shares.set(anna.shares[0], { dailyLimit: UNLIMITED })
    for (let n = 1; n <= 3; n++) expect((await steer()).body.value.remaining).toBe(UNLIMITED - n)
    vi.spyOn(sessions, 'used').mockReturnValue(UNLIMITED + 5)
    expect((await steer()).body.value.remaining).toBe(1)
    vi.mocked(sessions.used).mockRestore()
    shares.set(anna.shares[0], { dailyLimit: 2 })
    expect(await steer()).toEqual(no('limit'))
  })
  it('holds also for messages sent all at once', async () => {
    await submit(anna, own)
    chat.start(own, 't0') // into its turn: the engine's queued slot does not limit them, the daily limit does
    const all = await Promise.all(Array.from({ length: 6 }, () => steer()))
    expect(all.filter((r) => r.body.ok)).toHaveLength(1)
    expect(chat.steer).toHaveBeenCalledTimes(1)
    expect(sessions.used(anna.shares[0])).toBe(2)
  })
  it('survives a restart of the app: it is on the disk before the message goes out', async () => {
    chat.submit.mockImplementationOnce(() => new Promise(() => undefined))
    void submit(anna, own).catch(() => undefined)
    await vi.waitFor(() => expect(chat.submit).toHaveBeenCalled())
    expect(new GuestSessions(dir, () => t).used(anna.shares[0])).toBe(1)
  })
  it('nothing goes out that cannot be counted', async () => {
    const thaw = freezeStateFiles([`${dir}/`])
    try {
      expect(await submit(anna, own)).toEqual(no('failed'))
    } finally {
      thaw()
    }
    expect(chat.submit).not.toHaveBeenCalled()
  })
  it('a message that failed is given back, unless a turn began', async () => {
    chat.submit.mockRejectedValueOnce(notSent())
    await submit(anna, own)
    expect(sessions.used(anna.shares[0])).toBe(0)
    chat.submit.mockImplementationOnce(async () => {
      chat.start(own, 't1')
      throw notSent()
    })
    await submit(anna, own)
    expect(sessions.used(anna.shares[0])).toBe(1)
  })
  it('one that may have arrived is not, and pays for its turn', async () => {
    chat.submit.mockRejectedValueOnce(new Error('x'))
    await submit(anna, own)
    chat.start(own, 't1')
    expect(sessions.used(anna.shares[0])).toBe(1)
  })
  // Ruling R15: a guest's message goes queued. The engine keeps one queued slot and merges text into it, and an interrupt
  // drops what waits there (test_share_chain.py).
  it('a second message while one waits behind a running turn is refused: the engine would merge the two', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    chat.start(own, 't1')
    await submit(anna, own) // waits behind t1
    expect(await submit(anna, own)).toEqual(no('busy'))
    expect(sessions.used(anna.shares[0])).toBe(2)
    chat.end(own)
    chat.start(own, 't2')
    chat.end(own)
    t += 60_000
    chat.start(own) // a background job's turn: counted on its own
    chat.start(own, 'tb')
    expect(sessions.used(anna.shares[0])).toBe(3)
  })
  it('final review, Minor 11: while nothing runs, the first is about to begin, and it waits in the queued slot: no other may', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    expect(await submit(anna, own)).toEqual(no('busy'))
  })
  it('final review, Minor 11: in the gap after a turn ends, before the engine starts the one queued, no other may wait', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    chat.start(own, 't1')
    await submit(anna, own) // waits behind t1
    chat.end(own)
    expect(await submit(anna, own)).toEqual(no('busy'))
    chat.start(own, 't2')
    expect((await submit(anna, own)).body.ok).toBe(true)
  })
  it('final review, Minor 10: an interrupt gives back what waited, not what was steered into the turn', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    chat.start(own, 't1')
    await steer()
    expect(sessions.used(anna.shares[0])).toBe(2)
    expect((await rpc(anna, 'interrupt', own)).body.ok).toBe(true)
    expect(sessions.used(anna.shares[0])).toBe(2)
  })
  it('one that never began, long ago, is given back, and pays for no later turn', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own) // its turn never came
    t += 120_000
    expect((await submit(anna, own)).body.ok).toBe(true)
    expect(sessions.used(anna.shares[0])).toBe(1)
    chat.start(own, 't1')
    chat.end(own)
    t += 60_000
    chat.start(own, 't2') // nobody's message: counted now
    expect(sessions.used(anna.shares[0])).toBe(2)
  })
  it('an interrupt gives back what waited behind the turn, and it pays for no later one', async () => {
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    chat.start(own, 't1')
    await submit(anna, own) // waits
    expect(sessions.used(anna.shares[0])).toBe(2)
    expect((await rpc(anna, 'interrupt', own)).body.ok).toBe(true)
    expect(sessions.used(anna.shares[0])).toBe(1)
    chat.end(own)
    expect((await submit(anna, own)).body.ok).toBe(true) // not busy
    chat.start(own, 't2')
    chat.end(own)
    t += 60_000
    chat.start(own, 't3') // nobody's: counted now, not by the dropped one
    expect(sessions.used(anna.shares[0])).toBe(3)
  })
  it('a message is one write', async () => {
    const write = vi.spyOn(fs, 'renameSync')
    await submit(anna, own)
    expect(write.mock.calls.filter(([, to]) => String(to).includes('sharing-sessions'))).toHaveLength(1)
  })
  it('a turn of a message is not counted again', async () => {
    await submit(anna, own)
    chat.start(own, 't1')
    chat.start(own, 't1')
    chat.end(own)
    expect(sessions.used(anna.shares[0])).toBe(1)
    expect(chat.interrupt).not.toHaveBeenCalled()
  })
  it('a turn that nobody asked for counts once, and is stopped at the limit', async () => {
    const a = await connect(anna)
    const background = (id: string) => {
      chat.start(own) // as the engine does
      chat.start(own, id)
      chat.end(own)
    }
    await submit(anna, own)
    chat.start(own, 't0')
    chat.end(own)
    background('t1')
    expect(sessions.used(anna.shares[0])).toBe(2)
    expect(chat.interrupt).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(a.got).toContainEqual({ type: 'changed' }))
    background('t2')
    expect(sessions.used(anna.shares[0])).toBe(2)
    expect(chat.interrupt.mock.calls).toEqual([[own], [own]])
    expect(log.filter((r) => r.kind === 'limit')).toHaveLength(1)
  })
  it('what was steered into a turn pays for the next only if it came too late', async () => {
    const turn = (id: string) => (chat.start(own, id), chat.end(own))
    shares.set(anna.shares[0], { dailyLimit: 9 })
    await submit(anna, own)
    chat.start(own, 't1')
    await steer()
    chat.end(own)
    t += 1000
    turn('t2')
    expect(sessions.used(anna.shares[0])).toBe(2)
    chat.start(own, 't3')
    await steer()
    chat.end(own)
    t += 60_000
    turn('t4')
    expect(sessions.used(anna.shares[0])).toBe(5)
  })
  it('neither does a message pay for two turns, nor does an error hide one', async () => {
    await submit(anna, own)
    chat.start(own, 't1')
    chat.emit('event', { storedId: own, type: 'error' }) // and no end
    chat.start(own, 't2')
    expect(sessions.used(anna.shares[0])).toBe(2)
    chat.start(own, 't3')
    expect(chat.interrupt).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['of a share that is not ready', () => void shares.set(anna.shares[0], { state: 'stopped' })],
    ['of a guest who is out', () => book.suspend(anna.id).then(() => void shares.set(anna.shares[0], { state: 'ready' }))]
  ])('a turn %s is stopped, also one that was paid for', async (_, how) => {
    await submit(anna, own)
    await how()
    chat.start(own, 't1')
    expect(chat.interrupt).toHaveBeenCalledWith(own)
  })
  it('a turn in a conversation that is nobody’s is left alone', () => {
    chat.start('owners', 't1')
    expect(chat.interrupt).not.toHaveBeenCalled()
  })
})

describe('an answer', () => {
  let own: string
  const ASKED = { id: 'q', method: 'clarify', params: { questions: [{ qid: 'a', question: '?' }, { qid: 'b', question: '?' }] } }
  const ask = (session: string, r: object, method = 'clarify') => {
    chat.pending.set((r as { id: string }).id, method)
    chat.emit(method === 'approval' ? 'request' : 'guestRequest', session, { ...r, method })
  }
  beforeEach(async () => {
    own = await begin(anna)
  })

  it('to an open question, and only what was asked', async () => {
    ask(own, ASKED)
    expect(await rpc(anna, 'respond', own, 'q', { answers: { a: 'yes', b: 5, c: 'x', __proto__: 'y' }, outcome: 'x', choice: 'once', all: true })).toEqual(ok(null))
    expect(chat.respond.mock.calls).toEqual([['q', { answers: { a: 'yes' }, outcome: 'submitted' }, { guest: `share-${anna.shares[0]}` }]])
    expect(await rpc(anna, 'respond', own, 'q', {})).toEqual(no('notFound'))
  })
  it('that skips it, or is nonsense', async () => {
    for (const answer of [{}, null, 5, 'x', [], { answers: 5 }, { answers: {} }]) {
      ask(own, ASKED)
      expect(await rpc(anna, 'respond', own, 'q', answer)).toEqual(ok(null))
      expect(chat.respond).toHaveBeenLastCalledWith('q', {}, expect.anything())
    }
  })
  it('to anything else: there is no such question', async () => {
    const belas = await begin(bela)
    const second = await begin(anna, anna.shares[1])
    ask(belas, { ...ASKED, id: 'belas' })
    ask(second, { ...ASKED, id: 'second' })
    ask('owners', { ...ASKED, id: 'owners' })
    ask(own, { id: 'approval', params: {} }, 'approval')
    ask(own, { id: 'sudo', params: {} }, 'sudo')
    ask(own, { ...ASKED, id: 'settled' })
    chat.emit('settled', own, 'settled')
    ask(own, { ...ASKED, id: 'gone' })
    chat.pending.delete('gone')
    for (const id of ['belas', 'second', 'owners', 'approval', 'sudo', 'settled', 'gone', 'madeup', '__proto__', null, 5, ['belas']]) {
      expect([id, await rpc(anna, 'respond', own, id, { answers: { a: 'x' }, choice: 'once' })]).toEqual([id, no('notFound')])
    }
    expect(chat.respond).not.toHaveBeenCalled()
  })
  it('too long', async () => {
    ask(own, ASKED)
    expect(await rpc(anna, 'respond', own, 'q', { answers: { a: 'x'.repeat(100_001) } })).toEqual(no('tooBig'))
  })
})

// ---- files

describe.runIf(process.platform === 'darwin')('files', () => {
  const lent = (...p: string[]) => join(dir, 'lent', ...p)

  it('up and down again', async () => {
    const bytes = Buffer.from([0, 255, 13, 10, 0])
    expect(await upload(anna, '../kép (a).png', bytes)).toEqual(ok({ name: 'feltoltes/kép (a).png' }))
    expect(await upload(anna, 'kép (a).png', bytes)).toEqual(ok({ name: 'feltoltes/kép (a) (2).png' }))
    const r = await download(anna, 'feltoltes/kép (a).png')
    expect([r.status, r.bytes]).toEqual([200, bytes])
    expect(r.headers).toMatchObject({
      'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''k%C3%A9p%20%28a%29.png", 'x-content-type-options': 'nosniff'
    })
    expect((await download(anna, lent('feltoltes/kép (a).png'))).bytes).toEqual(bytes)
  })
  it('an empty one', async () => {
    expect(await upload(anna, '0', '')).toEqual(ok({ name: 'feltoltes/0' }))
    expect(await download(anna, 'feltoltes/0')).toMatchObject({ status: 200, text: '' })
  })
  it('25 MB and not a byte more, whatever the header says', async () => {
    expect(await upload(anna, 'big', Buffer.alloc(UPLOAD_LIMIT))).toEqual(ok({ name: 'feltoltes/big' }))
    expect(await ask(`/guest/upload?share=${anna.shares[0]}&name=b`, { headers: { ...as(anna), 'Transfer-Encoding': 'chunked' }, body: Buffer.alloc(UPLOAD_LIMIT + 1) })).toEqual(no('tooBig'))
    expect(await ask(`/guest/upload?share=${anna.shares[0]}&name=b`, { headers: { ...as(anna), 'Content-Length': UPLOAD_LIMIT + 1 }, body: Buffer.alloc(UPLOAD_LIMIT + 1) })).toEqual(no('tooBig'))
    expect(fs.readdirSync(lent('feltoltes'))).toEqual(['big'])
  })
  it('only where it may be written, and only of a share that is ready and theirs', async () => {
    expect(await upload(anna, 'x', 'x', anna.shares[1])).toEqual(no('readOnlyFolder'))
    expect(await upload(bela, 'x', 'x', anna.shares[0])).toEqual(no('notFound'))
    shares.set(anna.shares[0], { folder: { path: lent(), write: false } })
    expect(await upload(anna, 'x')).toEqual(no('readOnlyFolder'))
    shares.set(anna.shares[0], { folder: { path: lent(), write: true }, state: 'stopped' })
    expect(await upload(anna, 'x')).toEqual(no('notReady'))
    expect(fs.readdirSync(lent())).toEqual([])
  })
  it('down: an error is a 404', async () => {
    fs.writeFileSync(lent('a.txt'), 'A')
    fs.writeFileSync(join(dir, 'secret'), 'SECRET')
    fs.symlinkSync(join(dir, 'secret'), lent('link'))
    const of = async (...a: Parameters<typeof download>) => {
      const { status, text } = await download(...a)
      return { status, body: JSON.parse(text) }
    }
    for (const p of ['', 'nope', 'link', '../secret', join(dir, 'secret'), '/etc/hosts', '.', `/${'x'.repeat(lent().length)}a.txt`]) expect([p, await of(anna, p)]).toEqual([p, no('notFound', 404)])
    expect(await of(bela, 'a.txt', anna.shares[0])).toEqual(no('notFound', 404))
    expect(await of(anna, 'a.txt', anna.shares[1])).toEqual(no('notFound', 404))
    shares.set(anna.shares[0], { state: 'stopped' })
    expect(await of(anna, 'a.txt')).toEqual(no('notReady', 404))
  })
  it('a folder that is gone', async () => {
    fs.rmSync(lent(), { recursive: true })
    expect(await upload(anna, 'x')).toEqual(no('notFound'))
    expect((await download(anna, 'a.txt')).status).toBe(404)
  })

  /** An upload that is half done. */
  const half = async () => {
    const c = http.request({ host: '127.0.0.1', port: server.port, path: `/guest/upload?share=${anna.shares[0]}&name=x`, method: 'POST', headers: { ...as(anna), 'Content-Length': 100 }, agent: false })
    const ended = new Promise<string>((r) => c.on('error', () => r('cut')).on('response', (res) => (res.resume(), r(String(res.statusCode)))))
    c.write('x'.repeat(50))
    await wait()
    return { c, ended }
  }
  it.each([
    ['the guest is suspended', () => book.suspend(anna.id)],
    ['the guest is revoked', () => book.revoke(anna.id, { deleteProfile: false })],
    ['sharing is turned off', () => book.setOn(false)],
    ['the share ends', () => shares.end(anna.shares[0])],
    ['the folder may not be written any more', async () => shares.set(anna.shares[0], { folder: { path: lent(), write: false } })],
    ['another folder is lent', async () => shares.set(anna.shares[0], { folder: { path: dir, write: true } })],
    ['the server closes', () => server.close()],
    ['the guest is dropped', async () => server.drop(anna.id)]
  ])('one on its way up is dropped when %s', async (_, how) => {
    const { c, ended } = await half()
    await how()
    expect(await ended).toBe('cut')
    c.destroy()
    expect(fs.existsSync(lent('feltoltes'))).toBe(false)
  })
  it('one that breaks off leaves nothing', async () => {
    const { c } = await half()
    c.destroy()
    await wait()
    expect(fs.readdirSync(lent())).toEqual([])
  })
  it('one on its way down is dropped when access ends', async () => {
    fs.writeFileSync(lent('big'), Buffer.alloc(30_000_000))
    const ended = new Promise<string>((r) => {
      const c = http.request({ host: '127.0.0.1', port: server.port, path: `/guest/download?share=${anna.shares[0]}&path=big`, method: 'GET', headers: as(anna), agent: false }, (res) => {
        res.on('error', () => r('cut')).on('end', () => r('whole'))
        setTimeout(() => void book.suspend(anna.id).then(() => res.resume()), 30)
      })
      c.end()
    })
    expect(await ended).toBe('cut')
  })
})

// ---- ending

describe('ending access', () => {
  it.each([
    ['suspending', () => book.suspend(anna.id), 4403, no('suspended', 403)],
    ['revoking', () => book.revoke(anna.id, { deleteProfile: false }), 4401, REFUSED],
    ['expiring', async () => { await book.setGuest(anna.id, { expiresAt: t }) }, 4403, no('expired', 403)]
  ])('%s closes the socket at once, and nothing is sent any more', async (_, how, code, answer) => {
    const [a, b] = [await connect(anna), await connect(bela)]
    const own = await begin(anna)
    await submit(anna, own)
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'x' } }) // waits to be sent
    const done = how()
    expect(server.connected(anna.id)).toBe(false) // before anything is waited for
    await done
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'y' } })
    expect(await a.closed).toBe(code)
    await wait()
    expect(a.got).toEqual([])
    expect(await rpc(anna, 'hello', 1)).toEqual(answer)
    expect([b.ws.readyState, server.connected(bela.id)]).toEqual([1, true])
  })
  it('expiry is seen also before anybody tells of it', async () => {
    const a = await connect(anna)
    const own = await begin(anna)
    await book.setGuest(anna.id, { expiresAt: t + 1000 })
    await wait()
    a.got.splice(0)
    t += 1000
    chat.emit('event', { storedId: own, type: 'message.delta', payload: { text: 'x' } })
    expect(await a.closed).toBe(4403)
    expect(a.got).toEqual([])
  })
  it('expiry cuts a socket on which nothing happens, too', async () => {
    await server.close()
    server = await start({ limits: { watchMs: 50 } })
    const a = await connect(anna)
    await book.setGuest(anna.id, { expiresAt: t + 1000 })
    t += 1000
    expect(await a.closed).toBe(4403)
  })
  it('an error of the server after it began does not bring the app down', async () => {
    const make = vi.spyOn(http, 'createServer')
    const other = await start()
    expect(() => (make.mock.results[0].value as http.Server).emit('error', new Error('late'))).not.toThrow()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('the server for guests'), 'late')
    await other.close()
  })
  it('calls that fail again and again are not printed each time', async () => {
    const own = await begin(anna)
    vi.mocked(console.error).mockClear()
    chat.open.mockImplementation(async () => { throw new Error('x') })
    for (let i = 0; i < 20; i++) await rpc(anna, 'open', own)
    expect(vi.mocked(console.error).mock.calls.length).toBeLessThan(3)
  })
  it('a call under way when it ends gets nothing', async () => {
    let go!: () => void
    chat.sessions.mockImplementationOnce(() => new Promise((r) => (go = () => r([]))))
    const r = rpc(anna, 'sessions', anna.shares[0], 0)
    await vi.waitFor(() => expect(go).toBeDefined())
    await book.suspend(anna.id)
    go()
    expect(await r).toEqual(no('suspended', 403))
  })
  it('turning sharing off closes everything, and nobody is refused', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    let answered = false
    chat.sessions.mockImplementationOnce(() => new Promise(() => undefined))
    const under = rpc(anna, 'sessions', anna.shares[0], 0).then(() => (answered = true), () => undefined)
    await vi.waitFor(() => expect(chat.sessions).toHaveBeenCalled())
    await book.setOn(false)
    expect(await Promise.all([a.closed, b.closed])).toEqual([1001, 1001])
    await under
    expect(answered).toBe(false)
    await expect(rpc(anna, 'hello', 1)).rejects.toThrow('ECONNREFUSED')
    expect(chat.clientGone.mock.calls.flat().sort()).toEqual([`guest:${anna.id}`, `guest:${bela.id}`].sort())
    expect(chat.listenerCount('event')).toBe(0)
    expect(shares.listeners).toEqual([])
  })
  it('a guest list that cannot be read: out, but not refused', async () => {
    const a = await connect(anna)
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    shares.set(anna.shares[0], { webSearch: true })
    expect(await a.closed).toBe(1001)
  })
  it('drop closes one guest’s sockets; who still may comes back', async () => {
    const [a, b] = [await connect(anna), await connect(bela)]
    server.drop(anna.id)
    expect(await a.closed).toBe(1001)
    expect(b.ws.readyState).toBe(1)
    await connect(anna)
  })
  it('what is refused is logged, but not again and again, and without the text', async () => {
    const own = await begin(anna)
    for (let i = 0; i < 5; i++) await submit(anna, own, '/model SECRET')
    await rpc(anna, 'open', 'SECRET')
    expect(log).toEqual([{ guest: anna.id, share: null, kind: 'refused', detail: 'badText' }])
    t += 60_000
    await rpc(anna, 'nope')
    expect(log.at(-1)).toMatchObject({ kind: 'refused', detail: 'refused' })
    chat.emit('event', { storedId: own, type: 'tool.start', payload: { tool_id: 't', name: 'terminal', args: { command: 'SECRET' } } })
    expect(log.at(-1)).toEqual({ guest: anna.id, share: anna.shares[0], kind: 'tool', detail: 'terminal' })
    expect(JSON.stringify(log)).not.toContain('SECRET')
  })
  it('a port that is taken is an error', async () => {
    await expect(start({ port: server.port })).rejects.toThrow('EADDRINUSE')
  })
})

describe("the guest's own tools", () => {
  const CAL = { name: 'cal', tools: [{ name: 'read', description: 'Reads the calendar.', inputSchema: { type: 'object' }, readOnly: true }] }
  let tools: { setOffer: ReturnType<typeof vi.fn<(share: string, servers: unknown[]) => number>>; clear: ReturnType<typeof vi.fn<(share: string) => void>> }
  let markedOnes: Set<string>
  let recorded: Map<string, string>
  /** The turns that nisso_jail recorded as ended. */
  let endedTurns: Set<string>
  let broken: boolean
  let turnReads: [string, string][]
  let unreadable: boolean
  let marks: [string, string][]
  let lends: string
  const told = async (s: Socket) => (await wait(), s.got.splice(0).filter((p) => p.type !== 'ping' && p.type !== 'changed'))
  const call = (session: string, key: string, id = 'c1') => ({ id, session, key, server: 'cal', tool: 'read', args: { day: 'SECRET-ARG' } })

  beforeEach(async () => {
    tools = { setOffer: vi.fn((_share: string, servers: unknown[]) => (servers as typeof CAL[]).reduce((n, s) => n + s.tools.length, 0)), clear: vi.fn() }
    markedOnes = new Set()
    recorded = new Map()
    endedTurns = new Set()
    broken = false
    turnReads = []
    unreadable = false
    marks = []
    await server.close()
    server = await start({
      tools, marked: (profile, session) => (marks.push([profile, session]), unreadable ? null : markedOnes.has(session)),
      turnOf: (profile, session) => {
        turnReads.push([profile, session])
        if (broken) throw new Error('unreadable')
        const turn = recorded.get(session)
        return turn === undefined ? null : { turn, ended: endedTurns.has(turn) }
      }
    })
    lends = anna.shares[1]
  })

  /** A conversation of Anna's in the share that lends, with a turn that her message `key` started. */
  async function turn(key = 'kA', turnId = 't1'): Promise<string> {
    const own = await begin(anna, lends)
    await submit(anna, own, 'hello', [], key)
    chat.start(own, turnId)
    return own
  }

  describe('an offer', () => {
    it('goes to the endpoint, checked', async () => {
      expect(await rpc(anna, 'mcpOffer', lends, [CAL, CAL, { ...CAL, extra: 'x' }])).toEqual(ok({ tools: 1 }))
      expect(tools.setOffer).toHaveBeenCalledWith(lends, [CAL])
      expect(await rpc(anna, 'mcpOffer', lends, [])).toEqual(ok({ tools: 0 }))
    })
    it('of a share that does not allow them, or is not ready: notReady', async () => {
      expect(await rpc(anna, 'mcpOffer', anna.shares[0], [CAL])).toEqual(no('notReady'))
      shares.set(lends, { state: 'stopped' })
      expect(await rpc(anna, 'mcpOffer', lends, [CAL])).toEqual(no('notReady'))
      expect(tools.setOffer).not.toHaveBeenCalled()
    })
    it('without an endpoint: notReady', async () => {
      await server.close()
      server = await start()
      expect(await rpc(anna, 'mcpOffer', lends, [CAL])).toEqual(no('notReady'))
    })
    it('that is none: protocol', async () => {
      for (const bad of [null, {}, 'x', [{ name: 'a b', tools: [] }], [{ name: 'cal', tools: [{ name: 'read' }] }], Array.from({ length: 17 }, (_, i) => ({ name: `s${i}`, tools: [] }))]) {
        expect([bad, await rpc(anna, 'mcpOffer', lends, bad)]).toEqual([bad, no('protocol')])
      }
      expect(tools.setOffer).not.toHaveBeenCalled()
    })
    it("for another guest's share, or one that is not: notFound", async () => {
      for (const s of [lends, 'madeup', null, '__proto__']) expect(await rpc(bela, 'mcpOffer', s, [CAL])).toEqual(no('notFound'))
      expect(tools.setOffer).not.toHaveBeenCalled()
    })
  })

  describe('a turn', () => {
    /** The engine's id of a turn, as its hook stamps it: `<session>:<task>:<8 hex>` at the pin. */
    const H = (own: string, x: string) => `${own}:task:${x}`
    // At the pin message.start gives the gateway's id of a turn, the hook stamps the engine's own; nisso_jail records the
    // latter for each turn as it begins, before the model is asked (Ruling R9). A call passes only with the id recorded
    // now, recorded after the host's turn began.
    it('has the key of the message that started it, while it runs, for the turn recorded now, and only for its share', async () => {
      const own = await turn('kA', 't1')
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull() // not recorded yet
      recorded.set(own, H(own, '1'))
      expect(server.turnKey(anna.shares[0], own, H(own, '1'))).toBeNull() // another share's endpoint
      expect(server.turnKey(bela.shares[0], own, H(own, '1'))).toBeNull()
      expect(server.turnKey(lends, 'madeup', H(own, '1'))).toBeNull()
      expect(server.turnKey(lends, own, H(own, '0'))).toBeNull() // another stamp in the same turn: a subagent's, say
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      expect(turnReads).toContainEqual([`share-${lends}`, own])
      chat.end(own)
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull()
    })
    it("a call of the turn before, left over, never gets the next turn's key", async () => {
      const own = await turn('kA', 't1')
      recorded.set(own, H(own, 'N'))
      expect(server.turnKey(lends, own, H(own, 'N'))).toBe('kA')
      chat.end(own) // interrupted, say
      t += 60_000
      await submit(anna, own, 'more', [], 'kB')
      chat.start(own, 't2')
      expect(server.turnKey(lends, own, H(own, 'N'))).toBeNull() // the engine has not recorded the new turn yet
      recorded.set(own, H(own, 'N1'))
      expect(server.turnKey(lends, own, H(own, 'N'))).toBeNull()
      expect(server.turnKey(lends, own, H(own, 'N1'))).toBe('kB')
    })
    it('a record that cannot be read lets no call pass', async () => {
      const own = await turn('kA', 't1')
      recorded.set(own, H(own, '1'))
      broken = true
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull()
      broken = false
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      chat.end(own)
      t += 60_000
      broken = true // as the message is counted: what was recorded before its turn cannot be told
      await submit(anna, own, 'more', [], 'kB')
      broken = false
      chat.start(own, 't2')
      recorded.set(own, H(own, '2'))
      expect(server.turnKey(lends, own, H(own, '2'))).toBeNull()
    })
    it('what was recorded before it is read as the message is counted, before it is sent', async () => {
      const own = await begin(anna, lends)
      recorded.set(own, H(own, '0'))
      const read: number[] = []
      chat.submit.mockImplementationOnce(async () => (read.push(turnReads.length), { status: 'streaming' }))
      await submit(anna, own, 'hello', [], 'kA')
      expect(read[0]).toBeGreaterThan(0)
      // A busy host hears of the turn only after the engine recorded it: its calls still pass.
      recorded.set(own, H(own, '1'))
      chat.start(own, 't1')
      expect(server.turnKey(lends, own, H(own, '0'))).toBeNull()
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
    })
    it('of a message that waited behind another turn: no call of that one gets its key', async () => {
      const own = await turn('kA', 't1')
      await submit(anna, own, 'more', [], 'kB') // counted before the engine recorded the turn that runs
      recorded.set(own, H(own, 'N'))
      expect(server.turnKey(lends, own, H(own, 'N'))).toBe('kA')
      chat.end(own)
      chat.start(own, 't2')
      expect(server.turnKey(lends, own, H(own, 'N'))).toBeNull() // left over, and the new turn not recorded yet
      recorded.set(own, H(own, 'N1'))
      expect(server.turnKey(lends, own, H(own, 'N1'))).toBe('kB')
    })
    it('that made no call: one of it, left over, does not pass for the next turn, nor tie that turn to it', async () => {
      const own = await turn('kA', 't1')
      await submit(anna, own, 'more', [], 'kB') // counted before the engine recorded the turn that runs
      recorded.set(own, H(own, 'N')) // and that turn calls nothing of the guest's
      endedTurns.add(H(own, 'N')) // nisso_jail notes its end before message.complete
      chat.end(own)
      chat.start(own, 't2') // the waiting message's, at once
      expect(server.turnKey(lends, own, H(own, 'N'))).toBeNull() // after the new turn began, before it was recorded
      recorded.set(own, H(own, 'N1'))
      expect(server.turnKey(lends, own, H(own, 'N1'))).toBe('kB')
    })
    it('that the gateway no longer runs under this conversation has none', async () => {
      const own = await turn('kA', 't1')
      recorded.set(own, H(own, '1'))
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      chat.working.delete(own) // ended where the host did not hear of it
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull()
    })
    it('a message redirected into the turn that runs pays for no later turn, nor gives it its key', async () => {
      const own = await turn('kA', 't1')
      chat.submit.mockResolvedValueOnce({ status: 'redirected' }) // the engine's default for a text sent while a turn runs
      await submit(anna, own, 'and this', [], 'kB')
      recorded.set(own, H(own, '1'))
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      chat.end(own)
      t += 60_000
      chat.start(own) // a background job's turn comes next
      chat.start(own, 'tb')
      chat.end(own)
      t += 60_000
      await submit(anna, own, 'more', [], 'kC')
      chat.start(own, 't2')
      recorded.set(own, H(own, '2'))
      expect(server.turnKey(lends, own, H(own, '2'))).toBe('kC')
      expect(sessions.used(lends)).toBe(4) // kA, kB, the background turn, kC
    })
    it('a turn whose record says it ended gets no call', async () => {
      const own = await turn('kA', 't1')
      recorded.set(own, H(own, '1'))
      endedTurns.add(H(own, '1')) // before the host heard of its end
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull()
    })
    it('the next turn, at once after the one before ended, passes when the host hears of it only after the engine recorded it', async () => {
      const own = await turn('kA', 't1')
      await submit(anna, own, 'more', [], 'kB') // waits behind t1
      recorded.set(own, H(own, 'N'))
      endedTurns.add(H(own, 'N'))
      recorded.set(own, H(own, 'N1')) // a busy host: the next turn began and was recorded before it heard of either
      chat.end(own)
      chat.start(own, 't2')
      expect(server.turnKey(lends, own, H(own, 'N'))).toBeNull()
      expect(server.turnKey(lends, own, H(own, 'N1'))).toBe('kB')
    })
    it('has one id: once a call of it passed, no other stamp does', async () => {
      const own = await turn('kA', 't1')
      recorded.set(own, H(own, '1'))
      expect(server.turnKey(lends, own, H(own, '1'))).toBe('kA')
      recorded.set(own, H(own, '2'))
      expect(server.turnKey(lends, own, H(own, '2'))).toBeNull()
    })
    it("passes only a stamp of this conversation's", async () => {
      const own = await turn('kA', 't1')
      for (const stamp of ['other:task:1', `${own}x:task:1`, 'task:1']) {
        recorded.set(own, stamp)
        expect([stamp, server.turnKey(lends, own, stamp)]).toEqual([stamp, null])
      }
    })
    it("that the engine starts while a message waits does not take the message's key", async () => {
      const own = await turn('kA', 't1')
      chat.end(own)
      t += 60_000
      await submit(anna, own, 'more', [], 'kB') // not started yet
      chat.start(own) // a finished background job's turn comes first, announced first without an id
      chat.start(own, 'tb')
      recorded.set(own, H(own, 'B'))
      expect(server.turnKey(lends, own, H(own, 'B'))).toBeNull()
      chat.end(own)
      chat.start(own, 't2') // the message's own
      recorded.set(own, H(own, '2'))
      expect(server.turnKey(lends, own, H(own, '2'))).toBe('kB')
      expect(sessions.used(lends)).toBe(3)
    })
    it('that a finished background job started has none', async () => {
      const own = await turn()
      chat.end(own)
      t += 60_000
      chat.start(own) // announced first without an id
      chat.start(own, 't2')
      recorded.set(own, H(own, '2'))
      expect(server.turnKey(lends, own, H(own, '2'))).toBeNull()
    })
    it('that may not run has none', async () => {
      const own = await turn()
      recorded.set(own, H(own, '1'))
      await book.suspend(anna.id)
      expect(server.turnKey(lends, own, H(own, '1'))).toBeNull()
    })
  })

  describe('a call', () => {
    it('goes only to the guest of the share, and comes back once', async () => {
      const [a, b] = [await connect(anna), await connect(bela)]
      const own = await turn()
      await told(a)
      const stop = new AbortController()
      const out = server.relay(lends, call(own, 'kA'), stop.signal)
      expect(await told(a)).toEqual([{ type: 'mcpCall', share: lends, call: call(own, 'kA') }])
      expect(await told(b)).toEqual([])
      expect(await rpc(bela, 'mcpResult', 'c1', { ok: true, text: 'nope', isError: false, dropped: 0 })).toEqual(no('notFound'))
      expect(await rpc(anna, 'mcpResult', 'c2', { ok: true, text: 'nope', isError: false, dropped: 0 })).toEqual(no('notFound'))
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'tuesday', isError: false, dropped: 1 })).toEqual(ok(null))
      expect(await out).toEqual({ ok: true, text: 'tuesday', isError: false, dropped: 1 })
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'again', isError: false, dropped: 0 })).toEqual(no('notFound'))
    })
    it('a reason comes back as it is', async () => {
      await connect(anna)
      const own = await turn()
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: false, reason: 'refused' })).toEqual(ok(null))
      expect(await out).toEqual({ ok: false, reason: 'refused' })
    })
    it('a result over 1 MB: tooBig, and the call fails', async () => {
      await connect(anna)
      const own = await turn()
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'é'.repeat(1_000_001), isError: false, dropped: 0 })).toEqual(no('tooBig'))
      expect(await out).toEqual({ ok: false, reason: 'failed' })
    })
    it('a big answer is taken only from a guest with a call waiting', async () => {
      const big = { ok: true, text: 'x'.repeat(2_000_000), isError: false, dropped: 0 }
      expect(await rpc(anna, 'mcpResult', 'c1', big)).toEqual(no('tooBig')) // the body: nothing waits
      await connect(anna)
      const own = await turn()
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      expect(await rpc(bela, 'mcpResult', 'c1', big)).toEqual(no('tooBig')) // nothing waits for Bea
      expect(await rpc(anna, 'mcpResult', 'c1', big)).toEqual(no('tooBig')) // the text, past the body
      expect(await out).toEqual({ ok: false, reason: 'failed' })
    })
    it("an answer for a share that is no longer the guest's: notFound", async () => {
      await connect(anna)
      const own = await turn()
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      shares.rows = shares.rows.map((s) => (s.id === lends ? { ...s, guestId: bela.id } : s)) // nobody told yet
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'x', isError: false, dropped: 0 })).toEqual(no('notFound'))
      shares.set(lends, {})
      expect(await out).toEqual({ ok: false, reason: 'gone' })
    })
    it('an answer that is none: protocol, and the call fails', async () => {
      await connect(anna)
      const own = await turn()
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 5 })).toEqual(no('protocol'))
      expect(await out).toEqual({ ok: false, reason: 'failed' })
    })
    it('of a conversation of another share, or of a share that does not allow them: gone, nothing sent', async () => {
      const a = await connect(anna)
      const own = await turn()
      const other = await begin(anna)
      expect(await server.relay(anna.shares[0], call(other, 'kA'), new AbortController().signal)).toEqual({ ok: false, reason: 'gone' })
      expect(await server.relay(anna.shares[0], call(own, 'kA'), new AbortController().signal)).toEqual({ ok: false, reason: 'gone' })
      expect((await told(a)).filter((p) => p.type === 'mcpCall')).toEqual([])
    })
    it('the engine gives up: the guest is told to stop', async () => {
      const a = await connect(anna)
      const own = await turn()
      const stop = new AbortController()
      const out = server.relay(lends, call(own, 'kA'), stop.signal)
      await told(a)
      stop.abort('timeout')
      expect(await out).toEqual({ ok: false, reason: 'gone' })
      expect(await told(a)).toEqual([{ type: 'mcpCancel', call: 'c1' }])
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'late', isError: false, dropped: 0 })).toEqual(no('notFound'))
    })
    it('is logged as <server>/<tool>, with nothing of what went in or came out', async () => {
      await connect(anna)
      const own = await turn()
      chat.emit('event', { storedId: own, type: 'tool.start', payload: { name: 'mcp__nisso_guest__cal_read', args: 'SECRET-ARG' } })
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'SECRET-RESULT', isError: false, dropped: 0 })
      await out
      chat.emit('event', { storedId: own, type: 'tool.start', payload: { name: 'web_search' } })
      expect(log.filter((r) => r.kind === 'tool')).toEqual([
        { guest: anna.id, share: lends, kind: 'tool', detail: 'cal/read' },
        { guest: anna.id, share: lends, kind: 'tool', detail: 'web_search' }
      ])
      expect(JSON.stringify(log)).not.toContain('SECRET')
    })
  })

  describe('the mark', () => {
    it('is read as each turn begins and ends; the first time it holds the conversation the guest is told, once', async () => {
      const a = await connect(anna)
      const own = await turn()
      expect(marks).toContainEqual([`share-${lends}`, own])
      expect((await rpc(anna, 'open', own)).body.value.guestTools).toBe(false)
      await told(a)
      markedOnes.add(own) // a turn with the tools on offer, and no call
      chat.end(own)
      expect(await told(a)).toContainEqual({ type: 'guestTools', session: own })
      chat.start(own, 't2')
      chat.end(own)
      expect((await told(a)).filter((p) => p.type === 'guestTools')).toEqual([])
      markedOnes.clear() // it is on record
      expect((await rpc(anna, 'open', own)).body.value.guestTools).toBe(true)
    })
    it('that cannot be read shows as used, but is not kept, nor told', async () => {
      const a = await connect(anna)
      const own = await turn()
      await told(a)
      unreadable = true
      chat.end(own)
      expect((await rpc(anna, 'open', own)).body.value.guestTools).toBe(true)
      expect((await told(a)).filter((p) => p.type === 'guestTools')).toEqual([])
      unreadable = false
      expect((await rpc(anna, 'open', own)).body.value.guestTools).toBe(false)
    })
    it('is read before a call goes out', async () => {
      const a = await connect(anna)
      const own = await turn()
      await told(a)
      markedOnes.add(own)
      void server.relay(lends, call(own, 'kA'), new AbortController().signal)
      expect((await told(a)).map((p) => p.type)).toEqual(['guestTools', 'mcpCall'])
    })
    it('stays with the conversation when the engine goes on with it under another id', async () => {
      const own = await turn()
      markedOnes.add(own)
      chat.end(own)
      markedOnes.clear()
      chat.records.set('renamed', { ...chat.records.get(own)!, storedId: 'renamed' })
      chat.list = [{ id: 'renamed', profile: `share-${lends}`, lineage: [own], title: null, preview: null, lastActive: 1 }]
      expect((await rpc(anna, 'sessions', lends, 0)).body.value.map((r: { id: string }) => r.id)).toEqual(['renamed'])
      expect((await rpc(anna, 'open', 'renamed')).body.value.guestTools).toBe(true)
    })
  })

  describe('what ends them', () => {
    async function waiting(): Promise<{ a: Socket; out: Promise<unknown> }> {
      const a = await connect(anna)
      await connect(bela)
      const own = await turn()
      expect(await rpc(anna, 'mcpOffer', lends, [CAL])).toEqual(ok({ tools: 1 }))
      const out = server.relay(lends, call(own, 'kA'), new AbortController().signal)
      await told(a)
      return { a, out }
    }
    it('a share list that cannot be read leaves no call waiting when the socket closes', async () => {
      const { a, out } = await waiting()
      vi.spyOn(shares, 'get').mockImplementation(() => { throw new Error('unreadable') })
      a.ws.close()
      expect(await out).toEqual({ ok: false, reason: 'gone' })
    })
    it("the guest's socket closes: the offer goes, the call is gone", async () => {
      const { a, out } = await waiting()
      a.ws.close()
      expect(await out).toEqual({ ok: false, reason: 'gone' })
      expect(tools.clear).toHaveBeenCalledWith(lends)
      expect(tools.clear).not.toHaveBeenCalledWith(bela.shares[0])
    })
    it.each([
      ['suspended', () => book.suspend(anna.id), false],
      ['revoked', () => book.revoke(anna.id, { deleteProfile: false }), false],
      ['the share stops', () => shares.stop(lends), true],
      ['guestMcp is turned off', () => shares.update(lends, rules({ guestMcp: false })), true],
      ['the share ends', () => shares.end(lends), true]
    ])('%s: the offer goes, the call is gone, and a guest who is still there is told to stop it', async (_, how, stillThere) => {
      const { a, out } = await waiting()
      await how()
      expect(await out).toEqual({ ok: false, reason: 'gone' })
      expect(tools.clear).toHaveBeenCalledWith(lends)
      if (stillThere) expect(await told(a)).toContainEqual({ type: 'mcpCancel', call: 'c1' })
      expect(await rpc(anna, 'mcpResult', 'c1', { ok: true, text: 'late', isError: false, dropped: 0 })).not.toEqual(ok(null))
    })
  })
})

describe('a web page is no guest', () => {
  const host = 'mac.tail1234.ts.net:8782'
  const asked = (headers: http.OutgoingHttpHeaders) => raw('/guest/rpc/shares', { headers: { ...as(anna), ...headers }, body: '{"args":[]}' }).then((r) => r.status, () => 'hung up')
  it('a rebound Host and a cross-site request get no answer; a guest over tailscale serve does', async () => {
    const real = await asked({ host })
    expect(real).not.toBe('hung up')
    expect(await asked({})).toBe(real)
    for (const h of [{ host: 'evil.example:9785' }, { host, origin: 'https://evil.example' }, { host, 'sec-fetch-site': 'cross-site' }]) expect(await asked(h), JSON.stringify(h)).toBe('hung up')
  })
  it('nor may it open a socket', async () => {
    const open = (headers: Record<string, string>) =>
      new Promise<boolean>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/guest/events`, { headers: { ...as({ login: anna.login }), ...headers } })
        sockets.push(ws)
        ws.on('open', () => done(true))
        ws.on('error', () => done(false))
      })
    expect(await open({ host })).toBe(true)
    expect(await open({ host: 'evil.example' })).toBe(false)
    expect(await open({ host, origin: 'https://evil.example' })).toBe(false)
  })
})
