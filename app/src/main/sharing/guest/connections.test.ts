// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../../../shared/ipc'
import { decodeError } from '../../../shared/i18n/errors'
import { makeInvite } from '../../../shared/sharing-protocol'
import type { ConnectionState, ConnectionView } from '../../../shared/sharing-guest'
import { remoteBot } from '../../../shared/sharing-guest'
import { freezeStateFiles } from '../../state-file'
import { Connections, type ConnectionsDeps } from './connections'
import { FakeClock, FakeHost, fakeBot, settle, until } from './fake-host'
import { sharingGuestHandlers } from './ipc'

// Sealing that can be undone by hand, and shows that the file holds no token as it is.
const box = { seal: (s: string) => Buffer.from([...s].reverse().join('')), open: (b: Buffer) => [...b.toString()].reverse().join('') }
const DAY = 24 * 60 * 60 * 1000

let dir: string
let clock: FakeClock
let host: FakeHost
let cs: Connections[]
let hosts: FakeHost[]
let wake: (() => void)[]
let sent: ConnectionView[][]
let logged: string[]

const file = (): string => path.join(dir, 'guest-connections.json')
const onDisk = (): string => (fs.existsSync(file()) ? fs.readFileSync(file(), 'utf8') : '')
function make(o: Partial<ConnectionsDeps> = {}): Connections {
  const c = new Connections({
    userData: dir, secretBox: box, dev: true, clock,
    send: (ch, ...a) => void (ch === IPC.guestChanged && sent.push(a[0] as ConnectionView[])),
    saveFile: async () => null,
    onWake: (cb) => void wake.push(cb),
    ...o
  })
  cs.push(c)
  return c
}
async function start(): Promise<FakeHost> {
  const h = await FakeHost.start()
  hosts.push(h)
  return h
}
const view = async (c: Connections, i = 0): Promise<ConnectionView> => (await c.guestConnections())[i]
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => p.then(() => undefined, (e) => decodeError(e)?.code)
async function reaches(c: Connections, state: ConnectionState, i = 0): Promise<void> {
  let now: ConnectionState | undefined
  const end = Date.now() + 4000
  while ((now = (await view(c, i))?.state) !== state) {
    if (Date.now() > end) throw new Error(`${now}, not ${state}`)
    await settle(5)
  }
}
/** Joined and approved. */
async function live(c = make(), h = host): Promise<Connections> {
  const i = (await c.guestConnections()).length
  await c.guestJoin(h.invite())
  h.answer(true)
  clock.advance(3000)
  await reaches(c, 'live', i)
  return c
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-'))
  clock = new FakeClock()
  cs = []
  hosts = []
  wake = []
  sent = []
  logged = []
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(inspect(a, { depth: 9 })))
  host = await start()
})
afterEach(async () => {
  for (const c of cs) c.close()
  for (const h of hosts) await h.stop()
  fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('before the first join', () => {
  it('nothing runs and no file exists', async () => {
    const c = make()
    expect(await c.guestConnections()).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
    expect(clock.waiting).toBe(0)
    expect(wake).toEqual([])
  })

  it('what is no invite is refused, and leaves nothing behind', async () => {
    const c = make()
    for (const t of ['', 'x', 'nisso1.xxx', makeInvite('https://evil.com', 'c'), makeInvite('http://x.ts.net', 'c')]) {
      expect(await codeOf(c.guestJoin(t))).toBe('guest.badInvite')
    }
    expect(await codeOf(make({ dev: false }).guestJoin(host.invite()))).toBe('guest.badInvite')
    expect(await codeOf(c.guestJoin(makeInvite(host.url, 'guessed')))).toBe('guest.inviteRefused')
    await host.stop()
    expect(await codeOf(c.guestJoin(host.invite()))).toBe('guest.unreachable')
    expect(fs.readdirSync(dir)).toEqual([])
    expect(clock.waiting).toBe(0)
  })

  it('a machine that cannot keep secrets uses up no invite', async () => {
    const c = make({ secretBox: { ...box, seal: () => { throw new Error('no keychain') } } })
    expect(await codeOf(c.guestJoin(host.invite()))).toBe('guest.cannotStore')
    expect(host.seen).toEqual([])
  })

  it('a home that is moving joins nothing', async () => {
    const thaw = freezeStateFiles([file()])
    try {
      expect(await codeOf(make().guestJoin(host.invite()))).toBe('sharing.moving')
      expect(host.seen).toEqual([])
    } finally {
      thaw()
    }
  })
})

describe('joining', () => {
  it('asks every 3 s, keeps the token sealed, and is live', async () => {
    const c = make()
    const v = await c.guestJoin(host.invite())
    expect(v).toMatchObject({ state: 'joining', number: '012345', url: host.url, hostName: null, bots: [] })
    expect(v.id).toMatch(/^[0-9a-f]{16}$/)
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    clock.advance(2900)
    await settle()
    expect(host.routes('POST /guest/claim')).toBe(1)
    clock.advance(100)
    await until(() => host.routes('POST /guest/claim') === 2)
    await settle()
    host.answer(true)
    clock.advance(3000)
    await reaches(c, 'live')
    expect(await view(c)).toMatchObject({ hostName: 'Oscar', guestName: 'Anna', number: null, expiresAt: null, bots: [fakeBot()], lastSeenAt: expect.any(Number) })
    expect(host.firsts).toEqual([{ token: host.token, protocol: 1 }])
    const secret = [...host.requests.values()][0].secret
    for (const s of [host.token, secret]) expect(onDisk()).not.toContain(s)
    expect(onDisk()).toContain(box.seal(host.token).toString('base64'))
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    expect(sent.at(-1)).toEqual(await c.guestConnections())
    expect(new Set(sent.map((l) => l[0]?.state))).toEqual(new Set(['joining', 'connecting', 'live']))
  })

  it('is written down before the host is asked, and gone when the host refuses', async () => {
    const c = make()
    let during: string | undefined
    host.raw.set('POST /guest/join', (_q, r) => {
      during = onDisk()
      r.writeHead(401).end('{"ok":false,"error":"refused"}')
    })
    expect(await codeOf(c.guestJoin(host.invite()))).toBe('guest.inviteRefused')
    expect(JSON.parse(during!).connections).toMatchObject([{ url: host.url, phase: 'joining' }])
    expect(fs.readdirSync(dir)).toEqual([])
    expect(sent.at(-1)).toEqual([])
  })

  it('a wake while the host is asked does not end it', async () => {
    ;(await live()).close()
    const c = make()
    host.raw.set('POST /guest/join', (q, r) => {
      q.resume()
      wake.at(-1)!()
      setTimeout(() => r.end('{"request":"r","secret":"s","number":"123456"}'), 20)
    })
    const states: (string | undefined)[] = []
    c.onState((x) => void states.push(x.state))
    await c.guestJoin(host.invite())
    expect((await view(c, 1)).state).toBe('joining')
    expect(states).not.toContain('ended')
  })

  it('an invite is not asked for when it cannot be written down', async () => {
    fs.chmodSync(dir, 0o500)
    try {
      expect(await codeOf(make().guestJoin(host.invite()))).toBe('guest.cannotStore')
      expect(host.seen).toEqual([])
    } finally {
      fs.chmodSync(dir, 0o700)
    }
  })

  it("the host's answer is not lost when it cannot be written down", async () => {
    const c = make()
    host.raw.set('POST /guest/join', (_q, r) => {
      fs.chmodSync(dir, 0o500)
      host.requests.set('r', { secret: 's', device: '', state: 'waiting' })
      r.end('{"request":"r","secret":"s","number":"123456"}')
    })
    try {
      expect(await c.guestJoin(host.invite())).toMatchObject({ state: 'joining', number: '123456' })
    } finally {
      fs.chmodSync(dir, 0o700)
    }
    await settle()
    clock.advance(30_000)
    expect(JSON.parse(onDisk()).connections).toMatchObject([{ request: 'r', phase: 'joining' }])
    await settle()
    host.answer(true)
    clock.advance(3000)
    await reaches(c, 'live')
  })

  it('one that was cut off before the host answered has ended after a restart', async () => {
    const a = make()
    host.raw.set('POST /guest/join', () => {})
    void codeOf(a.guestJoin(host.invite()))
    await until(() => host.routes('POST /guest/join') === 1)
    a.close()
    const c = make()
    expect((await view(c)).state).toBe('ended')
    await c.guestForget((await view(c)).id)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('a token that cannot be sealed now is sealed later, or ends with the app', async () => {
    let locked = false
    const seal = (s: string): Buffer => {
      if (locked && s !== 'x') throw new Error('locked')
      return box.seal(s)
    }
    const c = make({ secretBox: { ...box, seal } })
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    locked = true
    host.answer(true)
    clock.advance(3000)
    await reaches(c, 'live')
    const without = onDisk()
    locked = false
    clock.advance(30_000)
    expect(onDisk()).toContain(box.seal(host.token).toString('base64'))
    c.close()
    fs.writeFileSync(file(), without)
    const d = make()
    expect((await view(d)).state).toBe('ended')
    expect(JSON.parse(onDisk()).connections).toMatchObject([{ phase: 'ended' }])
  })

  it('nothing is claimed while a secret could not be sealed', async () => {
    let locked = false
    const c = make({ secretBox: { ...box, seal: (s) => { if (locked) throw new Error('locked'); return box.seal(s) } } })
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    locked = true
    host.answer(true)
    clock.advance(9000)
    await settle()
    expect(host.routes('POST /guest/claim')).toBe(1)
    locked = false
    clock.advance(3000)
    await reaches(c, 'live')
  })

  it.each([[403, 'refused'], [200, 'refused'], [503, 'busy']])('only a 401 ends it, not a %i that says %s', async (status, error) => {
    const c = make()
    host.raw.set('POST /guest/claim', (_q, r) => void r.writeHead(status).end(JSON.stringify({ ok: false, error })))
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    expect((await view(c)).state).toBe('joining')
    host.raw.delete('POST /guest/claim')
    host.answer(true)
    clock.advance(3000)
    await reaches(c, 'live')
  })

  it('refused: it ends', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    host.answer(false)
    clock.advance(3000)
    await reaches(c, 'ended')
    expect((await view(c)).number).toBeNull()
    expect(clock.waiting).toBe(0)
  })

  it('24 h old: it ends', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    clock.advance(DAY)
    await settle()
    clock.advance(3000)
    await reaches(c, 'ended')
  })

  it('a restart goes on with it, and one that is too old by then ends', async () => {
    const a = make()
    await a.guestJoin(host.invite())
    a.close()
    const b = make()
    expect(await view(b)).toMatchObject({ state: 'joining', number: '012345' })
    host.answer(true)
    clock.advance(3000)
    await reaches(b, 'live')
    await b.guestJoin(host.invite())
    b.close()
    clock.advance(DAY)
    const c = make()
    await reaches(c, 'ended', 1)
    await reaches(c, 'live', 0)
  })

  it('a host that is away meanwhile, or answers nonsense, does not end it', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await host.stop()
    await settle()
    clock.advance(3000)
    await settle()
    expect((await view(c)).state).toBe('joining')
    await host.listen()
    for (const body of ['null', '{}', '{"state":"approved"}', '{"state":"approved","token":"a\\r\\nX: y"}', '{"state":"approved","token":7}', '<html>']) {
      let got = false
      host.raw.set('POST /guest/claim', (_q, r) => { got = true; r.end(body) })
      clock.advance(3000)
      await until(() => got)
      await settle(20)
      expect((await view(c)).state, body).toBe('joining')
    }
    host.raw.clear()
    host.answer(true)
    clock.advance(3000)
    await reaches(c, 'live')
  })

  it('a join answer that is not one is an error', async () => {
    const c = make()
    for (const body of ['[]', '{"request":"r","secret":"s","number":"12"}', '{"request":"r","secret":5,"number":"123456"}', '<html>', '']) {
      host.raw.set('POST /guest/join', (_q, r) => void r.end(body))
      expect(await codeOf(c.guestJoin(host.invite())), body).toBe('guest.badAnswer')
    }
    expect(await c.guestConnections()).toEqual([])
  })

  it('is not asked for while the app could not keep the token', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    host.answer(true)
    const thaw = freezeStateFiles([file()])
    try {
      clock.advance(9000)
      await settle()
      expect(host.routes('POST /guest/claim')).toBe(1)
    } finally {
      thaw()
    }
    clock.advance(3000)
    await reaches(c, 'live')
  })

  it('joining a host again takes the place of what has ended there, and of nothing else', async () => {
    const c = await live()
    const first = (await view(c)).id
    const other = await start()
    await c.guestJoin(other.invite())
    other.answer(false)
    clock.advance(3000)
    await reaches(c, 'ended', 1)
    // One that goes on stays.
    await c.guestJoin(host.invite())
    expect((await c.guestConnections()).map((x) => x.id)).toHaveLength(3)
    await c.guestForget((await view(c, 2)).id)
    host.set('revoked')
    await reaches(c, 'ended')
    const gone: string[] = []
    c.onGone((id) => void gone.push(id))
    expect(await codeOf(c.guestJoin(makeInvite(host.url, 'guessed')))).toBe('guest.inviteRefused')
    expect(gone).toEqual([]) // nothing came of it
    const again = await c.guestJoin(host.invite())
    expect(gone).toEqual([first])
    expect((await c.guestConnections()).map((x) => x.url)).toEqual([other.url, host.url])
    expect(JSON.parse(onDisk()).connections.map((x: { id: string }) => x.id)).toContain(again.id)
    expect(JSON.parse(onDisk()).connections).toHaveLength(2)
  })

  it('forgetting it stops asking', async () => {
    const c = make()
    const v = await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await c.guestForget(v.id)
    clock.advance(30_000)
    await settle()
    expect(host.routes('POST /guest/claim')).toBe(1)
    expect(await c.guestConnections()).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
    expect(sent.at(-1)).toEqual([])
  })
})

describe('a connection', () => {
  it('revoked: ended, and the token is gone for good', async () => {
    const c = await live()
    host.set('revoked')
    await reaches(c, 'ended')
    expect(onDisk()).not.toContain(box.seal(host.token).toString('base64'))
    expect(clock.waiting).toBe(0)
    const before = host.seen.length
    await c.guestRetry((await view(c)).id)
    wake[0]()
    clock.advance(DAY)
    c.close()
    expect((await view(make())).state).toBe('ended')
    await settle()
    expect(host.seen.length).toBe(before)
  })

  it('a 4401 from a host that takes the token (it was busy, or going away) ends nothing', async () => {
    const c = await live()
    host.closeSockets(4401)
    await until(() => host.sockets.size === 0)
    await settle()
    clock.advance(500)
    await reaches(c, 'live')
  })

  it.each(['suspended', 'expired'] as const)('%s: tried again every minute', async (state) => {
    const c = await live()
    host.set(state)
    await reaches(c, state)
    expect(await codeOf(c.find((await view(c)).id)!.call('sessions', 'x', 0))).toBe(`guest.${state}`)
    const tries = host.routes('WS /guest/events')
    clock.advance(59_000)
    await settle()
    expect(host.routes('WS /guest/events')).toBe(tries)
    clock.advance(1000)
    await until(() => host.routes('WS /guest/events') === tries + 1)
    await reaches(c, state)
    expect(sent.map((l) => l[0].state).slice(-1)).toEqual([state])
    await settle()
    host.set('active')
    clock.advance(60_000)
    await reaches(c, 'live')
  })

  it('suspended stays so while the host cannot be reached', async () => {
    const c = await live()
    host.set('suspended')
    await reaches(c, 'suspended')
    await host.stop()
    sent.length = 0
    for (let i = 0; i < 2; i++) {
      clock.advance(60_000)
      await settle()
      expect((await view(c)).state).toBe('suspended')
    }
    expect(sent).toEqual([])
    host.guest = 'active'
    await host.listen()
    clock.advance(60_000)
    await reaches(c, 'live')
  })

  it('a call that is refused asks how things stand', async () => {
    const c = await live()
    host.guest = 'suspended'
    expect(await codeOf(c.find((await view(c)).id)!.call('sessions', 'x', 0))).toBe('guest.suspended')
    await reaches(c, 'suspended')
  })

  it('network gone: unreachable, tried for ever, slower up to 10 s, and what was there stays', async () => {
    const c = await live()
    await host.stop()
    await reaches(c, 'connecting')
    for (const ms of [500, 1000, 2000, 5000, 10_000, 10_000, 10_000]) {
      const waiting = clock.waiting
      expect(waiting).toBeGreaterThan(0)
      clock.advance(ms - 1)
      await settle(20)
      clock.advance(1)
      await reaches(c, 'unreachable')
      await settle(40)
    }
    expect(await view(c)).toMatchObject({ hostName: 'Oscar', bots: [fakeBot()] })
    expect(await codeOf(c.find((await view(c)).id)!.call('sessions', 'x', 0))).toBe('guest.unreachable')
    await host.listen()
    clock.advance(10_000)
    await reaches(c, 'live')
  })

  it('tries at once when the Mac wakes, and when asked to', async () => {
    const c = await live()
    await host.stop()
    await reaches(c, 'connecting')
    clock.advance(500)
    await reaches(c, 'unreachable')
    await host.listen()
    wake[0]()
    await reaches(c, 'live')
    await host.stop()
    await reaches(c, 'connecting')
    await host.listen()
    await c.guestRetry((await view(c)).id)
    await reaches(c, 'live')
    expect(wake).toHaveLength(1)
  })

  it('a wake opens a new socket even when the old one looks fine', async () => {
    const c = await live()
    wake[0]()
    await reaches(c, 'live')
    await until(() => host.firsts.length === 2)
    await until(() => host.sockets.size === 1)
  })

  it('45 s of silence: a new socket; a ping is not silence', async () => {
    const c = await live()
    for (let i = 0; i < 3; i++) {
      clock.advance(30_000)
      host.push({ type: 'ping' })
      await settle()
    }
    expect(host.firsts).toHaveLength(1)
    clock.advance(45_000)
    await until(() => host.firsts.length === 2)
    await reaches(c, 'live')
  })

  it('a host that takes it and hangs up at once is not asked without pause', async () => {
    const c = await live()
    let tries = 0
    host.raw.set('WS /guest/events', (q) => { tries++; q.socket.destroy() })
    host.closeSockets(1011)
    for (const ms of [500, 1000, 2000, 5000]) {
      await settle()
      clock.advance(ms)
    }
    await until(() => tries === 4)
    expect((await view(c)).state).toBe('unreachable')
  })

  it.each([2, 0, '1', null])('another protocol (%j): too old', async (protocol) => {
    const c = await live()
    const hello = host.rpc.hello
    host.rpc.hello = () => ({ protocol, something: 'else' }) as never
    host.closeSockets(1001)
    await reaches(c, 'connecting')
    clock.advance(500)
    await reaches(c, 'tooOld')
    host.rpc.hello = hello
    clock.advance(60_000)
    await reaches(c, 'live')
  })

  it('a host that itself says so: too old', async () => {
    const c = await live()
    host.protocol = 2
    host.closeSockets(4409)
    await reaches(c, 'tooOld')
  })

  it('takes the new rules when the host says that something changed, once for many', async () => {
    const c = await live()
    host.hello = { ...host.hello, bots: [fakeBot({ remaining: 3 }), fakeBot({ share: 'bbbb000000000002', name: 'Kate' })] }
    const before = host.routes('POST /guest/rpc/hello')
    for (let i = 0; i < 50; i++) host.push({ type: 'changed' })
    await settle(100)
    clock.advance(5000)
    await settle(100)
    expect((await view(c)).bots.map((b) => [b.name, b.remaining])).toEqual([['Rob', 3], ['Kate', 50]])
    expect(sent.at(-1)![0].bots).toHaveLength(2)
    expect(host.routes('POST /guest/rpc/hello') - before).toBeLessThanOrEqual(3)
  })

  it('survives a restart', async () => {
    ;(await live()).close()
    const c = make()
    expect(await view(c)).toMatchObject({ state: 'connecting', hostName: 'Oscar', guestName: 'Anna' })
    await reaches(c, 'live')
  })

  it('a token that cannot be opened ends nothing on the disk', async () => {
    ;(await live()).close()
    const before = onDisk()
    const c = make({ secretBox: { ...box, open: () => { throw new Error('locked') } } })
    expect((await view(c)).state).toBe('ended')
    expect(onDisk()).toBe(before)
  })

  it('forgetting one: its socket closes and it is gone from the disk', async () => {
    const c = await live()
    const { id } = await view(c)
    await c.guestForget(id)
    await until(() => host.sockets.size === 0)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(clock.waiting).toBe(0)
    expect(await codeOf(c.guestForget(id))).toBe('guest.unknown')
    expect(await codeOf(c.guestRetry(id))).toBe('guest.unknown')
  })
})

describe('several hosts', () => {
  it('a slow, a broken and a revoking one leave the good one alone', async () => {
    const good = host
    const c = await live()
    const slow = await start()
    const broken = await start()
    const revoking = await start()
    for (const h of [slow, broken, revoking]) await live(c, h)
    slow.raw.set('POST /guest/rpc/hello', () => {})
    slow.raw.set('POST /guest/rpc/sessions', () => {})
    broken.raw.set('POST /guest/rpc/hello', (_q, r) => void r.end('<html>'))
    for (const h of [slow, broken]) h.closeSockets(1001)
    revoking.set('revoked')
    await reaches(c, 'ended', 3)
    clock.advance(500)
    await reaches(c, 'unreachable', 2)
    expect((await view(c)).state).toBe('live')
    await c.find((await view(c)).id)!.call('sessions', 'x', 0)
    good.push({ type: 'ping' })
    expect(new Set([good, slow, broken, revoking].map((h) => h.token)).size).toBe(4)
    for (const h of [good, slow, broken, revoking]) {
      const others = [good, slow, broken, revoking].filter((x) => x !== h).map((x) => x.token)
      for (const t of others) expect(JSON.stringify([h.seen, h.firsts])).not.toContain(t)
    }
  })

  it('one cut off after another keeps its own', async () => {
    const c = await live()
    const b = await start()
    await live(c, b)
    const [first] = await c.guestConnections()
    await c.guestForget(first.id)
    expect(await c.guestConnections()).toHaveLength(1)
    expect(await view(c)).toMatchObject({ url: b.url, state: 'live' })
    expect(JSON.parse(onDisk()).connections).toHaveLength(1)
  })
})

describe('the token', () => {
  it('is in no log, error, view or inspection', async () => {
    const c = await live()
    const one = c.find((await view(c)).id)!
    const errors: unknown[] = []
    host.raw.set('POST /guest/rpc/sessions', (q, r) => void r.end(q.headers.authorization))
    errors.push(await one.call('sessions', 'x', 0).catch((e) => e))
    host.raw.set('POST /guest/rpc/sessions', (q, r) => void r.end(JSON.stringify({ ok: false, error: q.headers.authorization })))
    errors.push(await one.call('sessions', 'x', 0).catch((e) => e))
    await host.stop()
    errors.push(await one.call('sessions', 'x', 0).catch((e) => e))
    await reaches(c, 'connecting')
    expect(errors.every((e) => e instanceof Error)).toBe(true)
    const all = [inspect(errors, { depth: 9, showHidden: true }), inspect(one, { depth: 9, showHidden: true }), JSON.stringify(sent), JSON.stringify(one), ...logged].join('\n')
    expect(all).not.toContain(host.token)
  })

  it('goes out in a header of its own host, never in an address', async () => {
    const c = await live()
    await c.find((await view(c)).id)!.call('sessions', 'x', 0)
    for (const s of host.seen) {
      expect(s.url).not.toContain(host.token)
      const gated = s.route.startsWith('POST /guest/rpc')
      expect(s.authorization, s.route).toBe(gated ? `Bearer ${host.token}` : null)
    }
  })

  it('does not go to an address without https that an altered file holds', async () => {
    ;(await live()).close()
    const before = host.seen.length
    const c = make({ dev: false })
    expect((await view(c)).state).toBe('ended')
    await c.guestRetry((await view(c)).id)
    await settle()
    expect(host.seen.length).toBe(before)
  })

  it('is not lost when the disk is full for a while', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    fs.chmodSync(dir, 0o500)
    try {
      host.answer(true)
      clock.advance(3000)
      await reaches(c, 'live')
      expect(onDisk()).not.toContain(box.seal(host.token).toString('base64'))
    } finally {
      fs.chmodSync(dir, 0o700)
    }
    clock.advance(30_000)
    expect(onDisk()).toContain(box.seal(host.token).toString('base64'))
  })

  it('is written at last when the app quits', async () => {
    const c = make()
    await c.guestJoin(host.invite())
    await until(() => host.routes('POST /guest/claim') === 1)
    await settle()
    fs.chmodSync(dir, 0o500)
    try {
      host.answer(true)
      clock.advance(3000)
      await reaches(c, 'live')
    } finally {
      fs.chmodSync(dir, 0o700)
    }
    c.close()
    expect(onDisk()).toContain(box.seal(host.token).toString('base64'))
  })
})

describe('the file', () => {
  it.each(['', '{', '[]', '{"version":3,"connections":[]}'])('one that cannot be read is an error, and stays as it is: %j', async (text) => {
    fs.writeFileSync(file(), text)
    const c = make()
    expect(await codeOf(c.guestConnections())).toBe('guest.storeBroken')
    expect(await codeOf(c.guestJoin(host.invite()))).toBe('guest.storeBroken')
    expect(await codeOf(c.guestForget('x'))).toBe('guest.storeBroken')
    expect(onDisk()).toBe(text)
    expect(host.seen).toEqual([])
  })
})

describe('an entry that cannot be read', () => {
  it('takes no other one away, stays in the file, and is in the log without what it holds', async () => {
    ;(await live()).close()
    const data = JSON.parse(onDisk())
    const good = data.connections[0]
    const strange = [{ id: 'x', token: 'secret' }, 'secret', { ...good, hostName: 'secret' }]
    fs.writeFileSync(file(), JSON.stringify({ ...data, connections: [strange[0], good, strange[1], strange[2]] }))
    const c = make()
    expect(await c.guestConnections()).toHaveLength(1)
    await reaches(c, 'live')
    expect(JSON.parse(onDisk()).connections).toEqual([expect.objectContaining({ id: good.id, hostName: 'Oscar' }), ...strange])
    expect(logged.join()).toContain('guest-connections.json')
    expect(logged.join()).not.toContain('secret')
    await c.guestForget(good.id)
    // The second of the two with that id went too: it would be back at the next start.
    expect(JSON.parse(onDisk()).connections).toEqual(strange.slice(0, 2))
    expect(await make().guestConnections()).toHaveLength(0)
  })
})

describe('numbers that are none', () => {
  it('from a host: a date is a date or nothing, a count is a count', async () => {
    const c = await live()
    for (const [sent, got] of [[1e300, null], [-5, null], [8.7e15, null], [1_900_000_000_000, 1_900_000_000_000]] as const) {
      host.hello = { ...host.hello, expiresAt: sent, bots: [fakeBot({ dailyLimit: 1e300, remaining: -1e300 })] }
      host.push({ type: 'changed' })
      await settle()
      clock.advance(1000)
      await settle()
      expect(await view(c)).toMatchObject({ expiresAt: got, bots: [{ dailyLimit: 1_000_000, remaining: 0 }] })
    }
  })

  it('from the file: it opens, and can be left', async () => {
    const c = await live()
    const { id } = await view(c)
    c.close()
    const stored = JSON.parse(onDisk())
    Object.assign(stored.connections[0], { expiresAt: 1e300, lastSeenAt: -1e300, createdAt: 1e300, hostName: 'x'.repeat(100_000), url: 'not an address' })
    fs.writeFileSync(file(), JSON.stringify(stored))
    const again = make()
    const v = await view(again)
    expect(v).toMatchObject({ id, expiresAt: null, lastSeenAt: null })
    expect(v.hostName!.length).toBeLessThan(500)
    await again.guestForget(id)
    expect(await again.guestConnections()).toEqual([])
    expect(onDisk()).toBe('')
  })
})

describe('a live one that is asked to try', () => {
  it('learns what is new without a break', async () => {
    const c = await live()
    const { id } = await view(c)
    host.hello = { ...host.hello, bots: [fakeBot({ remaining: 7 })] }
    const sockets = host.firsts.length
    sent.length = 0
    await c.guestRetry(id)
    await until(() => sent.some((l) => l[0].bots[0]?.remaining === 7))
    expect(sent.flat().every((x) => x.state === 'live')).toBe(true)
    expect(host.firsts.length).toBe(sockets)
  })
})

describe('download', () => {

  const bot = async (c: Connections): Promise<string> => remoteBot((await view(c)).id, fakeBot().share)

  it.runIf(process.platform === 'darwin')("carries the Mac's mark of what came from elsewhere", async () => {
    const target = path.join(dir, 'ártatlan.command')
    const c = await live(make({ saveFile: async () => target }))
    host.files.set(`${fakeBot().share}/a.command`, Buffer.from('#!/bin/sh'))
    await c.guestDownload(await bot(c), 'a.command')
    const mark = execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', target], { encoding: 'utf8' }).trim()
    expect(mark).toMatch(/^0081;[0-9a-f]{8};[^;]+;[0-9A-F-]{36}$/)
    expect(fs.statSync(target).mode & 0o111).toBe(0)
  })

  it('saves the file where the dialog says', async () => {
    const target = path.join(dir, 'saved.pdf')
    const saveFile = vi.fn(async (_name: string): Promise<string | null> => target)
    const c = await live(make({ saveFile }))
    const bytes = Buffer.alloc(300_000, 7)
    host.files.set(`${fakeBot().share}/al/j ö.pdf`, bytes)
    expect(await c.guestDownload(await bot(c), 'al/j ö.pdf')).toBe(target)
    expect(saveFile).toHaveBeenCalledWith('j ö.pdf')
    expect(fs.readFileSync(target).equals(bytes)).toBe(true)
    expect(fs.readdirSync(dir).sort()).toEqual(['guest-connections.json', 'saved.pdf'])
    saveFile.mockResolvedValue(null)
    expect(await c.guestDownload(await bot(c), 'al/j ö.pdf')).toBeNull()
  })

  it('the name it offers is only a name', async () => {
    const saveFile = vi.fn(async (_name: string): Promise<string | null> => null)
    const c = await live(make({ saveFile }))
    for (const p of ['../../.ssh/..', '/etc/a\u0000b\u202e.txt', 'x/', '.zshrc']) await c.guestDownload(await bot(c), p)
    expect(saveFile.mock.calls.map((x) => x[0])).toEqual(['ssh', 'ab.txt', 'x', 'zshrc'])
  })

  it('a failed one leaves what was there, and no half of it', async () => {
    const target = path.join(dir, 'saved.pdf')
    fs.writeFileSync(target, 'old')
    const c = await live(make({ saveFile: async () => target }))
    expect(await codeOf(c.guestDownload(await bot(c), 'missing'))).toBe('guest.notFound')
    const route = 'GET /guest/download'
    host.raw.set(route, (_q, r) => void r.writeHead(302, { location: `${host.url}/guest/else` }).end())
    expect(await codeOf(c.guestDownload(await bot(c), 'a'))).toBe('guest.badAnswer')
    host.raw.set(route, (_q, r) => void r.writeHead(200, { 'content-type': 'text/html' }).end('<html>'))
    expect(await codeOf(c.guestDownload(await bot(c), 'a'))).toBe('guest.badAnswer')
    host.raw.set(route, (_q, r) => {
      r.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1000' })
      r.write('half', () => r.destroy())
    })
    expect(await codeOf(c.guestDownload(await bot(c), 'a'))).toBe('guest.unreachable')
    expect(host.routes('GET /guest/else')).toBe(0)
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
    expect(fs.readdirSync(dir).sort()).toEqual(['guest-connections.json', 'saved.pdf'])
  })

  it('one that drips without end is given up, and one that is cut off by quitting leaves nothing', async () => {
    const target = path.join(dir, 'saved.pdf')
    const c = await live(make({ saveFile: async () => target }))
    const part = (): string | undefined => fs.readdirSync(dir).find((f) => f.endsWith('.part'))
    let drip = (): void => {}
    host.raw.set('GET /guest/download', (_q, r) => {
      r.writeHead(200, { 'content-type': 'application/octet-stream' })
      r.on('error', () => {})
      r.write('x')
      drip = () => void r.write('x')
    })
    let code: string | undefined
    void codeOf(c.guestDownload(await bot(c), 'a')).then((x) => (code = x))
    await until(part)
    for (let i = 0; i < 62 && !code; i++) {
      drip()
      await settle(15)
      clock.advance(30_000)
    }
    expect(code).toBe('guest.unreachable')
    await until(() => !part())
    await reaches(c, 'live')
    void codeOf(c.guestDownload(await bot(c), 'a'))
    await until(part)
    await settle()
    c.close()
    expect(part()).toBeUndefined() // at once: the app is gone in a moment
  })

  it('a place that cannot be written says so; a local or unknown bot is refused', async () => {
    const c = await live(make({ saveFile: async () => path.join(dir, 'missing', 'x') }))
    host.files.set(`${fakeBot().share}/a`, Buffer.from('a'))
    expect(await codeOf(c.guestDownload(await bot(c), 'a'))).toBe('guest.cannotSave')
    for (const b of ['rob', 'remote:x', 'remote:0000000000000000:y']) expect(await codeOf(c.guestDownload(b, 'a'))).toBe('guest.unknown')
  })
})

describe('over IPC', () => {
  it('every call goes through, and only with strings', async () => {
    const h = sharingGuestHandlers(make())
    expect(await h[IPC.guestConnections]()).toEqual([])
    expect(await codeOf(Promise.resolve(h[IPC.guestJoin]({ toString: 1 })))).toBe('guest.badInvite')
    for (const a of [undefined, null, 5, {}, '__proto__']) expect(await codeOf(Promise.resolve(h[IPC.guestRetry](a)))).toBe('guest.unknown')
    expect(await codeOf(Promise.resolve(h[IPC.guestDownload](null, null)))).toBe('guest.unknown')
  })

  it("the guest's own MCP servers are not there yet", async () => {
    const c = make()
    const lend = vi.spyOn(c, 'guestLendMcp')
    const h = sharingGuestHandlers(c)
    for (const ch of [IPC.guestOwnMcp, IPC.guestLendMcp, IPC.guestForgetAlways, IPC.guestAnswerTool]) expect(await codeOf(Promise.resolve(h[ch]('a', 'b', true))), ch).toBe('sharing.notYet')
    await codeOf(Promise.resolve(h[IPC.guestLendMcp]('a', 'b', 'yes')))
    expect(lend.mock.calls).toEqual([['a', 'b', true], ['a', 'b', false]])
  })

  it('pushes of a live connection reach those who listen, with its id', async () => {
    const c = make()
    const got: unknown[] = []
    c.onPush((one, p) => void got.push([one.id, p]))
    c.onPush(() => { throw new Error('a broken listener') })
    await live(c)
    const { id } = await view(c)
    host.push({ type: 'waiting', session: 's1', on: true })
    await until(() => got.length)
    expect(got).toEqual([[id, { type: 'waiting', session: 's1', on: true }]])
    expect((await view(c)).state).toBe('live')
  })
})
