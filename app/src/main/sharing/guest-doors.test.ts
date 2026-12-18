// @vitest-environment node
// The public door with its key gate, beside the one on the tailnet: one real server, a real guest book.
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { keyIdOf, newMacDeviceKey, signedText, signWithMacKey, type MacDeviceKey } from '../../core/auth/keys'
import type { Share, ShareRules } from '../../shared/sharing'
import { GUEST_CLOSE, GUEST_PROTOCOL } from '../../shared/sharing-protocol'
import { startGuestServer, type GuestServer, type GuestServerOptions } from './guest-server'
import { GuestSessions } from './guest-sessions'
import { GuestBook, GuestStore, type GuestShares } from './guests'
import { createKeyGate, sourceOf, type KeyGate } from './key-gate'

const ORIGIN = 'https://mac.tail.ts.net'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 }

let dir: string
let t: number
let rows: Share[]
let book: GuestBook
let gate: KeyGate
let server: GuestServer
let port: number
let log: { guest: string; kind: string }[]
let said: ReturnType<typeof vi.spyOn>[]
let sockets: (WebSocket | net.Socket)[]
const file = () => join(dir, 'sharing-guests.json')

const shares = {
  list: () => rows,
  get: (id: string) => rows.find((s) => s.id === id) ?? null,
  onChange: () => () => undefined,
  recover: async () => undefined,
  create: async (g: { id: string; name: string }, sourceProfile: string, rules: ShareRules, id = 'x') => {
    const s = { ...rules, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, promptRevision: 1, state: 'ready', reason: null } as Share
    rows = [...rows, s]
    return s
  },
  start: async (id: string) => set(id, 'ready'),
  stop: async (id: string) => (set(id, 'stopped'), { stopped: true }),
  end: async (id: string) => ((rows = rows.filter((s) => s.id !== id)), { stopped: true }),
  update: async (id: string) => rows.find((s) => s.id === id)!
}
function set(id: string, state: Share['state']): Share {
  rows = rows.map((s) => (s.id === id ? { ...s, state } : s))
  return rows.find((s) => s.id === id)!
}

type Answer = { status: number; body: any; text: string }
/** Null: cut. */
function ask(path: string, o: { port?: number; method?: string; headers?: http.OutgoingHttpHeaders; body?: unknown } = {}): Promise<Answer | null> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: o.port ?? port, path, method: o.method ?? 'POST', headers: o.headers, agent: false }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('error', () => resolve(null))
      res.on('end', () => resolve({ status: res.statusCode!, text, body: text.startsWith('{') ? JSON.parse(text) : null }))
    })
    req.on('error', () => resolve(null))
    req.end(o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body))
  })
}

const IP = '203.0.113.5'
const ELSEWHERE = '198.51.100.9'
interface Them { key: MacDeviceKey; id: string; ip: string }
const person = (ip = IP): Them => {
  const key = newMacDeviceKey()
  return { key, id: keyIdOf(key.publicKey), ip }
}
const from = (p: Them, named = true): http.OutgoingHttpHeaders => ({ 'X-Forwarded-For': p.ip, ...(named ? { 'X-Nisso-Key': p.id } : {}) })
const nonceOf = async (p: Them, id = p.id): Promise<string> => (await ask('/guest/challenge', { headers: from(p), body: { key: id } }))!.body.nonce
const signed = (p: Them, nonce: string, origin = ORIGIN, key = p.key) => ({ nonce, origin, sig: signWithMacKey(key.privateKey, signedText(origin, p.id, nonce)) })
const joinAs = async (p: Them, code: string, o: object = {}) =>
  ask('/guest/join', { headers: from(p), body: { code, device: 'MacBook', publicKey: p.key.publicKey, ...signed(p, await nonceOf(p)), ...o } })
const signIn = async (p: Them, o: object = {}) => ask('/guest/session', { headers: from(p), body: { key: p.id, ...signed(p, await nonceOf(p)), ...o } })
const rpc = (p: Them, token: string, method = 'hello', o: object = {}) =>
  ask(`/guest/rpc/${method}`, { headers: { ...from(p), Authorization: `Bearer ${token}` }, body: { args: [GUEST_PROTOCOL] }, ...o })
const invite = (door: 'public' | 'tailnet' = 'public') => book.invite({ door, guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: { ...RULES, folder: { path: join(dir, 'lent'), write: true } } }] }).code
/** Approved, and signed in. */
async function guest(p = person()): Promise<Them & { token: string; guest: string }> {
  expect((await joinAs(p, invite()))!.status).toBe(200)
  const guest = (await book.answer(book.requests().at(-1)!.id, true))!
  const a = (await signIn(p))!
  expect(a.body.state).toBe('in')
  return { ...p, token: a.body.token, guest }
}
async function tailnetGuest(): Promise<{ login: string; token: string }> {
  const login = 'bela@x'
  const j = book.join(login, invite('tailnet'), 'Mac')!
  await book.answer(j.request, true)
  return { login, token: (book.claim(login, j.request, j.secret) as { token: string }).token }
}
function socket(headers: http.OutgoingHttpHeaders, token: string, at = port) {
  const ws = new WebSocket(`ws://127.0.0.1:${at}/guest/events`, { headers })
  sockets.push(ws)
  const got: string[] = []
  ws.on('message', (d) => got.push(String(d)))
  ws.on('error', () => undefined)
  ws.on('open', () => ws.send(JSON.stringify({ token, protocol: GUEST_PROTOCOL })))
  return { ws, got, closed: new Promise<number>((r) => ws.on('close', (c) => r(c))), isIn: () => vi.waitFor(() => expect(got.join()).toContain('ping')) }
}
const REFUSED = { ok: false, error: 'refused' }
const STRANGER = { ok: false, error: 'stranger' }
const SESSION = { ok: false, error: 'session' }

function openBook(): void {
  book = new GuestBook(new GuestStore(dir), shares as unknown as GuestShares, () => t)
}
async function start(limits: GuestServerOptions['limits'] = {}): Promise<void> {
  gate = createKeyGate({ book, log: { add: (r) => void log.push(r) }, origin: () => ORIGIN, now: () => t })
  const chat = Object.assign(new EventEmitter(), { clientGone: () => undefined, close: () => undefined, guestGoesOn: null })
  server = await startGuestServer({
    port: 0, publicGate: gate, book, shares: shares as unknown as GuestServerOptions['shares'], chat: chat as unknown as GuestServerOptions['chat'],
    sessions: new GuestSessions(dir, () => t), log: { add: (r) => void log.push(r) }, hostName: () => 'Owner',
    bot: async (p) => ({ name: p, description: '', avatar: null }), now: () => t, limits: { graceMs: 100, refusedMs: 50, watchMs: 20, heartbeatMs: MIN, ...limits }
  })
  port = await server.openPublic(0)
}
const stop = async (): Promise<void> => {
  await server.close()
  gate.close()
}

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'guest-doors-')))
  fs.mkdirSync(join(dir, 'lent'))
  t = 1_000 * DAY
  rows = []
  log = []
  sockets = []
  said = (['error', 'warn', 'log', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined))
  openBook()
  await book.setOn(true)
  await start()
})
afterEach(async () => {
  for (const s of sockets) s instanceof WebSocket ? s.terminate() : s.destroy()
  await stop()
  book.close()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('two doors', () => {
  it("each listener has its own gate, and takes nothing of the other's", async () => {
    const pub = await guest()
    const tail = await tailnetGuest()
    const login = { 'Tailscale-User-Login': tail.login, Authorization: `Bearer ${tail.token}` }
    const me = { body: { args: [GUEST_PROTOCOL] } }
    expect((await ask('/guest/rpc/hello', { ...me, port: server.port, headers: login }))!.status).toBe(200)
    expect((await rpc(pub, pub.token))!.status).toBe(200)
    expect((await ask('/guest/rpc/hello', { ...me, headers: login }))!.body).toEqual(SESSION)
    expect((await ask('/guest/rpc/hello', { ...me, port: server.port, headers: { 'Tailscale-User-Login': `key:${pub.id}`, Authorization: `Bearer ${pub.token}` } }))!.body).toEqual(REFUSED)
    expect((await ask('/guest/claim', { headers: login, body: { request: 'x', secret: 'y' } }))!.status).toBe(401)
    expect((await ask('/guest/session', { port: server.port, headers: login, body: {} }))!.body).toEqual(REFUSED)
    expect((await ask('/guest/ping', { port: server.port, method: 'GET', headers: { 'X-Nisso-Ping': 'a'.repeat(32) } }))!.status).toBe(401)
  })

  it('an invite is good only at its own door', async () => {
    const p = person()
    const pub = invite()
    const tail = invite('tailnet')
    expect((await joinAs(p, tail))!.body).toEqual(REFUSED)
    const at = (code: string, login = 'bela@x') => ask('/guest/join', { port: server.port, headers: { 'Tailscale-User-Login': login }, body: { code, device: 'Mac' } })
    expect((await at(pub))!.body).toEqual(REFUSED)
    expect((await at(tail, `key:${p.id}`))!.body).toEqual(REFUSED)
    expect((await at(tail))!.status).toBe(200)
    expect((await joinAs(p, pub))!.status).toBe(200)
  })

  it('is closed until it is opened, and ends only what came in there', async () => {
    const pub = await guest()
    const tail = await tailnetGuest()
    const a = socket(from(pub), pub.token)
    const b = socket({ 'Tailscale-User-Login': tail.login }, tail.token, server.port)
    await Promise.all([a.isIn(), b.isIn()])
    await server.closePublic()
    expect(await a.closed).toBe(1001)
    expect(await rpc(pub, pub.token)).toBeNull()
    expect(b.ws.readyState).toBe(WebSocket.OPEN)
    port = await server.openPublic(0)
    expect((await rpc(pub, pub.token))!.status).toBe(200)
    await server.closePublic()
    await server.closePublic()
  })

  describe('closed while it opens', { timeout: 60_000 }, () => {
    const answers = () => new Promise<boolean>((r) => {
      const s = net.connect(port, '127.0.0.1')
      s.on('connect', () => (s.destroy(), r(true)))
      s.on('error', () => r(false))
    })
    /** What became of the opening; `open` is wrong. One that never ends runs into the test's time limit. */
    const outcome = (opening: Promise<number>) => opening.then(() => 'open', (e: Error) => e.message)
    beforeEach(() => server.closePublic())

    it.each([0, 1, 2, 3])('closePublic %i moments later: nothing listens, and it opens again', async (moments) => {
      const opening = outcome(server.openPublic(port))
      for (let i = 0; i < moments; i++) await Promise.resolve()
      await server.closePublic()
      expect(await opening).toMatch(/closed while it opened/)
      expect(await answers()).toBe(false)
      expect(await server.openPublic(port)).toBe(port)
      expect(await answers()).toBe(true)
    })

    it('also while it waits for the last one to end', async () => {
      await server.openPublic(port)
      void server.closePublic()
      const opening = outcome(server.openPublic(port))
      await server.closePublic()
      expect(await opening).toMatch(/closed while it opened/)
      expect(await answers()).toBe(false)
    })

    it.each([0, 1, 2])('close %i moments later: nothing listens', async (moments) => {
      const opening = outcome(server.openPublic(port))
      for (let i = 0; i < moments; i++) await Promise.resolve()
      await server.close()
      expect(await answers()).toBe(false)
      expect(await opening).toMatch(/closed/)
      expect(await answers()).toBe(false)
    })
  })

  it('strangers who fill the public door do not hold up the other', async () => {
    const tail = await tailnetGuest()
    for (let i = 0; i < 300; i++) {
      const s = net.connect(port, '127.0.0.1').on('error', () => undefined)
      sockets.push(s)
    }
    await new Promise((r) => setTimeout(r, 100))
    const t0 = Date.now()
    await socket({ 'Tailscale-User-Login': tail.login }, tail.token, server.port).isIn()
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})

describe('joining with a key', () => {
  it('goes from the code to a session, through the approval', async () => {
    const p = person()
    const code = invite()
    const j = (await joinAs(p, code))!
    expect(j.body).toEqual({ number: book.requests()[0].number })
    expect(book.requests()[0]).toMatchObject({ door: 'public', guestName: 'Anna', device: 'MacBook' })
    // The answer may have been lost: the same again, and no second request.
    expect((await joinAs(p, code))!.body).toEqual(j.body)
    expect((await joinAs(person(), code))!.body).toEqual(REFUSED)
    expect(book.requests()).toHaveLength(1)
    expect((await signIn(p))!.body).toEqual({ state: 'waiting' })
    await book.answer(book.requests()[0].id, true)
    const a = (await signIn(p))!.body
    expect(a).toEqual({ state: 'in', token: expect.any(String), ttlMs: 15 * MIN })
    expect((await signIn(p))!.body.state).toBe('in')
    expect(log.filter((r) => r.kind === 'join')).toHaveLength(1)
    expect((await rpc(p, a.token))!.body.ok).toBe(true)
  })

  it('a wrong signature neither uses the invite up nor counts against it', async () => {
    const p = person()
    const code = invite()
    for (let i = 0; i < 7; i++) expect((await joinAs(p, code, { sig: 'A'.repeat(86) }))!.body).toEqual(STRANGER)
    expect(book.invites()).toHaveLength(1)
    expect((await joinAs(p, code))!.status).toBe(200)
  })

  it('five wrong codes end the invite, and their address has to wait', async () => {
    const code = invite()
    const wrong = `${code.split('.')[0]}.${'0'.repeat(64)}`
    for (let i = 0; i < 5; i++) expect((await joinAs(person(), wrong))!.body).toEqual(REFUSED)
    expect(book.invites()).toEqual([])
    const other = invite()
    expect(await joinAs(person(), other)).toBeNull()
    expect((await joinAs(person(ELSEWHERE), other))!.status).toBe(200)
  })
})

describe('signing in', () => {
  it('an unknown key and a bad signature hear the very same', async () => {
    const p = await guest()
    const other = person()
    const unknown = (await signIn(other))!
    const bad = (await signIn(p, { sig: signWithMacKey(other.key.privateKey, 'x') }))!
    expect([unknown.status, unknown.text]).toEqual([bad.status, bad.text])
    expect(unknown.body).toEqual(STRANGER)
    const known = (await ask('/guest/challenge', { headers: from(p), body: { key: p.id } }))!
    const not = (await ask('/guest/challenge', { headers: from(other), body: { key: other.id } }))!
    expect([known.status, Object.keys(known.body), known.body.nonce.length]).toEqual([not.status, Object.keys(not.body), not.body.nonce.length])
  })

  it.each([
    ['suspended', 403, (g: string) => book.suspend(g)],
    ['expired', 403, (g: string) => book.setGuest(g, { expiresAt: t })],
    ['refused', 401, (g: string) => book.revoke(g, { deleteProfile: true })]
  ])('%s is told only to a proven key', async (error, status, how) => {
    const p = await guest()
    await how(p.guest)
    t += 1
    expect(await signIn(p)).toMatchObject({ status, body: { ok: false, error } })
    expect((await signIn(p, { sig: 'A'.repeat(86) }))!.body).toEqual(STRANGER)
    // And the session is over at once.
    expect((await rpc(p, p.token))!.body).toEqual(SESSION)
  })

  it('who was declined, or revoked, hears it for 30 days; then they are unknown', async () => {
    const p = person()
    await joinAs(p, invite())
    await book.answer(book.requests()[0].id, false)
    const g = await guest(person(ELSEWHERE))
    await book.revoke(g.guest, { deleteProfile: true })
    expect(book.guests()).toEqual([])
    t += 30 * DAY - 1
    for (const x of [p, g]) expect((await signIn(x))!.body).toEqual(REFUSED)
    expect((await joinAs(p, invite()))!.body).toEqual(REFUSED)
    t += 1
    for (const x of [p, g]) expect((await signIn(x))!.body).toEqual(STRANGER)
  })

  it('a nonce that was used, is too old, or is of an earlier start: again, with a new one', async () => {
    const p = await guest()
    const body = async () => ({ key: p.id, ...signed(p, await nonceOf(p)) })
    const go = (b: object) => ask('/guest/session', { headers: from(p), body: b })
    const used = await body()
    expect((await go(used))!.body.state).toBe('in')
    expect((await go(used))!.body).toEqual(SESSION)
    const old = await body()
    t += MIN + 1
    expect((await go(old))!.body).toEqual(SESSION)
    const before = await body()
    await stop()
    await start()
    expect((await go(before))!.body).toEqual(SESSION)
    expect((await rpc(p, p.token))!.body).toEqual(SESSION)
    expect((await signIn(p))!.body.state).toBe('in')
  })

  it('what was signed for another address is worth nothing', async () => {
    const p = await guest()
    const evil = 'https://evil.tail.ts.net'
    expect((await signIn(p, signed(p, await nonceOf(p), evil)))!.body).toEqual(STRANGER)
    expect((await signIn(p, { ...signed(p, await nonceOf(p), evil), origin: ORIGIN }))!.body).toEqual(STRANGER)
  })

  it('a guest gets in though others failed from their address; those have to wait', async () => {
    const p = await guest()
    for (let i = 0; i < 10; i++) expect((await signIn(person()))!.body).toEqual(STRANGER)
    expect(await signIn(person())).toBeNull()
    expect((await signIn(p))!.body.state).toBe('in')
    t += MIN
    expect((await signIn(person()))!.body).toEqual(STRANGER)
  })

  it('bad signatures for a known key hold it up only at that address', async () => {
    const p = await guest()
    for (let i = 0; i < 10; i++) await signIn(p, { sig: 'A'.repeat(86) })
    expect(await signIn(p)).toBeNull()
    expect((await signIn({ ...p, ip: ELSEWHERE }))!.body.state).toBe('in')
  })

  it('places are kept for guests while strangers ask slowly', async () => {
    await stop()
    await start({ joins: 4, joinsEach: 4 })
    gate.quota!.joins = 2
    const p = await guest()
    for (const ip of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) {
      const s = net.connect(port, '127.0.0.1').on('error', () => undefined)
      sockets.push(s)
      s.write(`POST /guest/session HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Forwarded-For: ${ip}\r\nContent-Length: 100\r\n\r\n{`)
    }
    await new Promise((r) => setTimeout(r, 50))
    expect(await ask('/guest/challenge', { headers: { 'X-Forwarded-For': ELSEWHERE }, body: { key: 'x' } })).toBeNull()
    expect((await signIn(p))!.body.state).toBe('in')
    gate.quota!.joins = 24
  })
})

describe('a session', () => {
  it('ends after 15 minutes, but not what began before', async () => {
    const p = await guest()
    const s = socket(from(p), p.token)
    await s.isIn()
    t += 15 * MIN
    expect((await rpc(p, p.token))!.body).toEqual(SESSION)
    await new Promise((r) => setTimeout(r, 60))
    expect(s.ws.readyState).toBe(WebSocket.OPEN)
    expect(await socket(from(p), p.token).closed).toBe(GUEST_CLOSE.session)
    await book.suspend(p.guest)
    expect(await s.closed).toBe(GUEST_CLOSE.stopped)
  })

  it('a download goes on over its end, and is cut when the guest is suspended', async () => {
    const p = await guest()
    fs.writeFileSync(join(dir, 'lent', 'big.bin'), Buffer.alloc(24 * 1024 * 1024, 1))
    const download = () => new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, agent: false, path: `/guest/download?share=${rows[0].id}&path=big.bin`, headers: { ...from(p), Authorization: `Bearer ${p.token}` } }, resolve).on('error', reject)
    })
    const size = (res: http.IncomingMessage) => new Promise<number | 'cut'>((resolve) => {
      let n = 0
      res.on('data', (d) => (n += d.length)).on('end', () => resolve(n)).on('error', () => resolve('cut'))
    })
    const cut = await download()
    const whole = await download()
    expect(whole.statusCode).toBe(200)
    t += 16 * MIN
    expect(await size(whole)).toBe(24 * 1024 * 1024)
    await book.suspend(p.guest)
    expect(await size(cut)).toBe('cut')
  })

  it('whoever is revoked while connected hears it on the socket', async () => {
    const p = await guest()
    const s = socket(from(p), p.token)
    await s.isIn()
    await book.revoke(p.guest, { deleteProfile: true })
    expect(await s.closed).toBe(GUEST_CLOSE.refused)
  })

  it('when the book cannot be read, or sharing is off, nothing is answered', async () => {
    const p = await guest()
    const good = fs.readFileSync(file())
    fs.writeFileSync(file(), '{')
    for (const a of [await rpc(p, p.token), await signIn(p).catch(() => null)]) expect(a).toBeNull()
    fs.writeFileSync(file(), good)
    expect((await rpc(p, p.token))!.status).toBe(200)
    await book.setOn(false)
    expect(await rpc(p, p.token)).toBeNull()
  })
})

describe('what is kept, and said', () => {
  it('the file is of version 2 from the first public invite on', async () => {
    const read = () => JSON.parse(fs.readFileSync(file(), 'utf8'))
    const old = z.object({ version: z.literal(1), on: z.boolean(), guests: z.array(z.object({ login: z.string(), tokenHash: z.string().nullable() })) }) // as 0.1.0 reads it
    await tailnetGuest()
    expect(old.safeParse(read()).success).toBe(true)
    const code = invite()
    book.cancelInvite(code.split('.')[0])
    expect(read().version).toBe(2)
    expect(old.safeParse(read()).success).toBe(false)
    openBook()
    expect(book.guests()).toMatchObject([{ login: 'bela@x' }])
    expect(book.guests()[0].door).toBeUndefined()
  })

  it('no code, token, nonce or signature is written down', async () => {
    const p = person()
    const code = invite()
    const proof = signed(p, await nonceOf(p))
    await ask('/guest/join', { headers: from(p), body: { code, device: 'MacBook', publicKey: p.key.publicKey, ...proof } })
    await book.answer(book.requests()[0].id, true)
    const { token } = (await signIn(p))!.body
    await signIn(p, { sig: 'A'.repeat(86) })
    const all = [fs.readFileSync(file(), 'utf8'), JSON.stringify(log), JSON.stringify(said.flatMap((s) => s.mock.calls))].join()
    for (const secret of [code, code.split('.')[1], proof.nonce, proof.sig, token, p.key.privateKey]) expect(all).not.toContain(secret)
  })

  it('a ping is given back, if it is one', async () => {
    const ping = 'ab'.repeat(16)
    const go = (v: string) => ask('/guest/ping', { method: 'GET', headers: { 'X-Nisso-Ping': v } })
    expect((await go(ping))!.body).toEqual({ ping })
    expect((await go('<script>'))!.body).toEqual(REFUSED)
  })

  it('tells sources apart by what Tailscale says', () => {
    const s = (ip?: string) => sourceOf({ headers: { 'x-forwarded-for': ip } })
    expect(s('203.0.113.5')).toBe('203.0.113.5')
    expect(s('2001:db8:1:2:3::4')).toBe('2001:db8:1:2::/64')
    for (const odd of [undefined, '', '203.0.113.5, 198.51.100.7', 'x']) expect(s(odd)).toBe('unknown')
  })
})
