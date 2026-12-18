// @vitest-environment node
// Phone access as the app puts it together: the real bridge, door and files, with a stand-in for the Tailscale CLI and for the internet.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { newMacDeviceKey, signedText, signWithMacKey } from '../../core/auth/keys'
import { writeHomeState } from '../../core/homebase/state'
import { machineId } from '../../core/homebase/machine-id'
import { APP_PORTS } from '../../shared/coexist'
import { BRAIN_FILES } from '../../core/move/brain-archive'
import { IPC } from '../../shared/ipc'
import type { MobileStatus } from '../../shared/mobile'
import { Prefs } from '../prefs'
import { freezeStateFiles, StateFile } from '../state-file'
import { DeviceStore } from './devices'
import { FakeTailscaleCli } from './fake-funnel'
import { createFunnel, createLoopbackFunnel } from './funnel'
import { guestOfAnother } from './home-route'
import { bridgeId, createPhoneAccess, macStamp, PhoneDoorRecord, type PhoneAccess, type PhoneAccessDeps } from './phone-access'
import type { BridgeOpts } from './server'
import { createTailscale, type Exec } from './tailscale'
import { reachable } from '../sharing/reach'

const NAME = 'mac.tail.ts.net'
const OWNER = { 'tailscale-user-login': 'g@x' }
const XFF = { 'x-forwarded-for': '203.0.113.9' }
const RECORD = 'mobile-public-door.json'

let dir: string
let cli: FakeTailscaleCli
let devices: DeviceStore
let pref: { mobileEnabled: boolean; mobilePublic: boolean }
let ports: { bridge: number; door: number }
let running: PhoneAccess[]
let told: MobileStatus[]
/** While it is there, every call of the CLI waits for it. */
let hold: Promise<void> | null
const HW = '01234567-89AB-CDEF-0123-456789ABCDEF'

const freePort = () =>
  new Promise<number>((done) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => done(port))
    })
  })

interface Answer { status: number; body: string }
function ask(port: number, path: string, headers: http.OutgoingHttpHeaders, body?: unknown): Promise<Answer> {
  return new Promise((done, fail) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', agent: false, headers: { ...headers, ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) } }, (r) => {
      let text = ''
      r.on('data', (d) => (text += d)).on('end', () => done({ status: r.statusCode ?? 0, body: text })).on('error', fail)
    })
    req.on('error', fail)
    req.end(data)
  })
}
/** What somebody on the internet gets at an address: tailscaled takes them where the configuration leads, and says who asks. */
async function fromOutside(origin: string, path: string, headers: http.OutgoingHttpHeaders = {}, body?: unknown): Promise<Answer> {
  const u = new URL(origin)
  const key = `${u.hostname}:${u.port || 443}`
  const proxy = cli.funnel[key] ? cli.web[key]?.Handlers['/']?.Proxy : undefined
  if (!proxy) return { status: 0, body: '' }
  return ask(Number(new URL(proxy).port), path, { host: u.host, ...headers, ...XFF }, body).catch(() => ({ status: 0, body: '' }))
}

const handlers: Record<string, () => Promise<unknown>> = { [IPC.inbox]: async () => [{ id: 1 }] }
const bridgeOpts = (): PhoneAccessDeps['bridge'] => ({
  handlers, broadcaster: { send: () => undefined, addSink: () => () => undefined }, snapshot: () => ({ conn: {}, inbox: [] }), staticDir: join(dir, 'www'), devMode: false, port: ports.bridge,
  chat: { open: vi.fn(), close: vi.fn(), create: vi.fn(), clientGone: vi.fn(), pendingMethod: vi.fn() } as unknown as BridgeOpts['chat'], revokeGraceMs: 20
})
function make(over: Partial<PhoneAccessDeps> = {}): PhoneAccess {
  fs.mkdirSync(join(dir, 'www'), { recursive: true })
  fs.writeFileSync(join(dir, 'www', 'mobile.html'), '<!doctype html>')
  const mine = cli
  const exec: Exec = async (f, a) => {
    if (hold) await hold
    return mine.exec(f, a)
  }
  const c = createPhoneAccess({
    userData: dir,
    prefs: { get: () => ({ ...pref }), set: (p) => void Object.assign(pref, p) },
    devices,
    tailscale: createTailscale(exec, 'ts', 5000),
    hardwareId: async () => HW,
    way: {
      port: ports.door, funnel: createFunnel(exec, 'ts', 5000), status: createTailscale(exec, 'ts', 5000).status,
      reach: async (origin, o) => {
        const a = await fromOutside(origin, o!.probe!.path, o!.probe!.headers)
        return a.status === 200 && o!.probe!.ok(JSON.parse(a.body))
      }
    },
    isGuest: () => guestOfAnother(dir),
    changed: (s) => void told.push(s),
    bridge: bridgeOpts(),
    ...over
  })
  running.push(c)
  return c
}
/** The public address, once it was reached. */
async function opened(c: PhoneAccess): Promise<string> {
  let address = ''
  await vi.waitFor(async () => {
    const { door } = await c.status()
    expect(door?.state).toBe('open')
    address = door!.address!
  }, 4000)
  return address
}
const served = () => Object.keys(cli.funnel)
const record = () => (fs.existsSync(join(dir, RECORD)) ? JSON.parse(fs.readFileSync(join(dir, RECORD), 'utf8')).published : null)
const left = (funnelPort: number, down = false) => ({ dnsName: NAME, loginName: 'g@x', port: ports.door, funnelPort, ...(down ? { down } : {}) })
const leave = (...published: object[]) => fs.writeFileSync(join(dir, RECORD), JSON.stringify({ version: 1, published }))
const MARK = { dnsName: null, loginName: null, down: true, mac: macStamp(HW) }
const guest = (isGuest: boolean) => {
  const self = machineId(dir)
  writeHomeState(join(dir, 'homebase'), { homeId: randomUUID(), generation: 1, home: isGuest ? 'vps' : self, since: 1, peers: [{ id: 'vps', kind: 'vps', name: 'VPS', url: 'https://vps.example' }] })
}

/** A phone pairs with its key by the link it is given, and signs in there. */
async function phone(link: string): Promise<{ id: string; token: string; origin: string }> {
  const u = new URL(link)
  const key = newMacDeviceKey()
  const code = new URLSearchParams(u.hash.slice(1)).get('code')!
  const paired = await fromOutside(u.origin, '/api/auth/pair', {}, { code, name: 'iPhone', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey })
  expect(paired.status).toBe(200)
  const { deviceId } = JSON.parse(paired.body)
  return { id: deviceId, origin: u.origin, token: await signIn(deviceId, key.privateKey, u.origin, (p, b) => fromOutside(u.origin, p, {}, b)) }
}
async function signIn(deviceId: string, privateKey: string, origin: string, post: (p: string, b: unknown) => Promise<Answer>): Promise<string> {
  const { nonce } = JSON.parse((await post('/api/auth/challenge', { deviceId })).body)
  const r = await post('/api/auth/session', { deviceId, nonce, origin, sig: signWithMacKey(privateKey, signedText(origin, deviceId, nonce)) })
  expect(r.status).toBe(200)
  return JSON.parse(r.body).token
}

beforeEach(async () => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'phone-access-'))
  cli = new FakeTailscaleCli()
  devices = new DeviceStore(new StateFile(join(dir, 'mobile-devices.json')))
  pref = { mobileEnabled: false, mobilePublic: false }
  ports = { bridge: await freePort(), door: await freePort() }
  running = []
  told = []
  hold = null
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(async () => {
  for (const c of running) await c.stop({ unpublish: true })
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('from the switch to the phone', () => {
  it('a phone pairs at the public address, and what came over Tailscale goes on as it was', async () => {
    const c = make()
    await c.start()
    await c.setEnabled(true)
    const tailnet = (path: string, headers: object, body?: unknown) => ask(ports.bridge, path, { host: `${NAME}:19535`, ...OWNER, ...headers }, body)
    // A phone of before, with its token.
    const old = JSON.parse((await tailnet('/api/pair', {}, { code: (await c.pairStart()).code, name: 'old' })).body)
    await c.setPublic(true)
    const address = await opened(c)
    expect(address).toBe(`https://${NAME}`)
    const { url } = await c.pairStart()
    expect(url).toMatch(/^https:\/\/mac\.tail\.ts\.net\/pair#code=[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    const p = await phone(url)
    const inbox = (t: string) => ({ authorization: `Bearer ${t}` })
    expect((await fromOutside(address, '/api/rpc/inbox', inbox(p.token), { args: [] })).status).toBe(200)
    expect((await fromOutside(address, '/api/rpc/inbox', { ...inbox(old.token), ...OWNER }, { args: [] })).status).toBe(401)
    expect((await tailnet('/api/rpc/inbox', inbox(old.token), { args: [] })).status).toBe(200)
    expect((await tailnet('/api/rpc/inbox', inbox(p.token), { args: [] })).status).toBe(200)
    // Never the screens of this Mac.
    for (const m of ['mobileSetPublic', 'mobileDoorRetry', 'mobileAddressSeen']) expect((await fromOutside(address, `/api/rpc/${m}`, inbox(p.token), { args: [true] })).status).toBe(403)
    expect(await c.setPublic(false)).toMatchObject({ enabled: true, publicOn: false, door: { state: 'closed', address: null } })
    expect(served()).toEqual([])
    expect((await tailnet('/api/rpc/inbox', inbox(old.token), { args: [] })).status).toBe(200)
    expect(await c.devices()).toHaveLength(2)
  })

  it('tells the name of a phone that was paired with a key, and of no other', async () => {
    const paired = vi.fn()
    const c = make({ paired })
    await c.setEnabled(true)
    await ask(ports.bridge, '/api/pair', { host: `${NAME}:19535`, ...OWNER }, { code: (await c.pairStart()).code, name: 'old' })
    await c.setPublic(true)
    const address = await opened(c)
    await fromOutside(address, '/api/auth/pair', {}, { code: 'AAAA-AAAA', name: 'stranger', kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey })
    expect(paired).not.toHaveBeenCalled()
    await phone((await c.pairStart()).url)
    expect(paired).toHaveBeenCalledExactlyOnceWith('iPhone')
  })

  it('a phone with a key signs in at the address on the tailnet too, with its port in what it signs', async () => {
    const c = make()
    await c.setEnabled(true)
    const { url } = await c.status()
    const origin = new URL(url!).origin
    const key = newMacDeviceKey()
    const post = (p: string, b: unknown) => ask(ports.bridge, p, { host: new URL(origin).host, ...OWNER }, b)
    const { deviceId } = JSON.parse((await post('/api/auth/pair', { code: (await c.pairStart()).code, name: 'app', kind: 'phone', alg: 'ed25519', publicKey: key.publicKey })).body)
    const token = await signIn(deviceId, key.privateKey, origin, post)
    expect((await ask(ports.bridge, '/api/rpc/inbox', { ...OWNER, authorization: `Bearer ${token}` }, { args: [] })).status).toBe(200)
    // Still only for the owner's tailnet login.
    expect((await ask(ports.bridge, '/api/rpc/inbox', { 'tailscale-user-login': 'other@x', authorization: `Bearer ${token}` }, { args: [] })).status).toBe(403)
  })

  it('strangers hear an id that is no other of this machine, and another name nothing', async () => {
    const self = machineId(dir)
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    const address = await opened(c)
    const { id } = JSON.parse((await fromOutside(address, '/api/ping')).body)
    expect(id).toBe(bridgeId(dir))
    expect(id).not.toBe(self)
    expect((await fromOutside(address, '/api/ping', { host: 'evil.example' })).status).toBe(404)
  })

  it('this Mac gets another Tailscale name: the door is reached under that', async () => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    const { web, funnel } = cli
    Object.assign(cli, { name: 'renamed.tail.ts.net', web: {}, tcp: {}, funnel: {} })
    void [web, funnel]
    c.wake()
    await vi.waitFor(async () => expect((await c.status()).door?.address).toBe('https://renamed.tail.ts.net'), 4000)
    expect((await fromOutside('https://renamed.tail.ts.net', '/api/ping')).status).toBe(200)
  })

  it('open, it is looked at every five minutes', async () => {
    const c = make()
    await c.setEnabled(true)
    const timers = vi.spyOn(globalThis, 'setTimeout')
    await c.setPublic(true)
    await opened(c)
    // The other one is for the end of the ten minutes in which the address is new.
    expect(timers.mock.calls.map((x) => x[1]).filter((ms) => ms! >= 60_000 && ms! <= 9 * 60_000).at(-1)).toBe(5 * 60_000)
  })

  describe('its name changed after a phone was paired', () => {
    const rename = (name: string) => Object.assign(cli, { name, web: {}, tcp: {}, funnel: {} })
    async function renamed(): Promise<PhoneAccess> {
      const c = make()
      await c.setEnabled(true)
      await c.setPublic(true)
      await opened(c)
      rename('nobody.tail.ts.net')
      c.wake()
      await vi.waitFor(async () => expect((await c.status()).door?.address).toBe('https://nobody.tail.ts.net'), 4000)
      expect(await c.status()).not.toHaveProperty('addressChanged') // no phone knew the old one
      await phone((await c.pairStart()).url)
      expect(await c.status()).not.toHaveProperty('addressChanged')
      rename('renamed.tail.ts.net')
      c.wake()
      await vi.waitFor(async () => expect((await c.status()).door?.address).toBe('https://renamed.tail.ts.net'), 4000)
      expect(await c.status()).toMatchObject({ addressChanged: true })
      return c
    }
    const next = async (c: PhoneAccess): Promise<PhoneAccess> => {
      await c.stop({ unpublish: true })
      const n = make()
      await n.start()
      await opened(n)
      return n
    }

    it('it says so, also after a start, until a phone is paired at the new address', async () => {
      const c = await next(await renamed())
      expect(await c.status()).toMatchObject({ addressChanged: true })
      // A phone with a key that came over Tailscale does not know the new one.
      const origin = new URL((await c.status()).url!).origin
      const body = { code: (await c.pairStart()).code, name: 'app', kind: 'phone', alg: 'ed25519', publicKey: newMacDeviceKey().publicKey }
      expect((await ask(ports.bridge, '/api/auth/pair', { host: new URL(origin).host, ...OWNER }, body)).status).toBe(200)
      expect(await c.status()).toMatchObject({ addressChanged: true })
      await phone((await c.pairStart()).url)
      expect(told.at(-1)).not.toHaveProperty('addressChanged')
      expect(await (await next(c)).status()).not.toHaveProperty('addressChanged')
    })

    it('until the owner closes the note', async () => {
      const c = await renamed()
      await c.addressSeen()
      expect(told.at(-1)).not.toHaveProperty('addressChanged')
      expect(await (await next(c)).status()).not.toHaveProperty('addressChanged')
    })

    it('also when it changed while the switch was off; and no phone is left to be told of: nothing', async () => {
      const c = await renamed()
      await c.setPublic(false)
      expect(await c.status()).not.toHaveProperty('addressChanged')
      await c.setPublic(true)
      await opened(c)
      expect(await c.status()).toMatchObject({ addressChanged: true })
      for (const d of await c.devices()) await c.revoke(d.id)
      expect(told.at(-1)).not.toHaveProperty('addressChanged')
    })
  })

  describe('an address that was not there before: the phone may not find it yet', () => {
    const MINUTE = 60_000
    let ahead = 0
    beforeEach(() => {
      ahead = 0
      const real = Date.now
      vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead)
    })
    const on = async (): Promise<PhoneAccess> => {
      const c = make()
      await c.setEnabled(true)
      await c.setPublic(true)
      await opened(c)
      return c
    }
    const again = async (c: PhoneAccess): Promise<PhoneAccess> => {
      await c.stop({ unpublish: true })
      const n = make()
      await n.start()
      await opened(n)
      return n
    }

    it('for ten minutes from when it was first live, over a start too, and not anew with each start', async () => {
      const c = await on()
      expect(told.at(-1)).toMatchObject({ addressFresh: true })
      ahead = 9 * MINUTE
      const n = await again(c)
      expect(await n.status()).toMatchObject({ addressFresh: true })
      ahead = 10 * MINUTE
      expect(await n.status()).not.toHaveProperty('addressFresh')
      expect(await (await again(n)).status()).not.toHaveProperty('addressFresh')
    })

    it('when the ten minutes are over, the page is told', async () => {
      const timers = vi.spyOn(globalThis, 'setTimeout')
      await on()
      const over = timers.mock.calls.filter(([, ms]) => ms! > 9 * MINUTE && ms! <= 10 * MINUTE).at(-1)!
      ahead = 10 * MINUTE
      ;(over[0] as () => void)()
      expect(told.at(-1)).toMatchObject({ door: { state: 'open' } })
      expect(told.at(-1)).not.toHaveProperty('addressFresh')
    })

    it('another name is a new address, the same name on another port is not', async () => {
      const c = await on()
      ahead = 60 * MINUTE
      Object.assign(cli, { name: 'renamed.tail.ts.net', web: {}, tcp: {}, funnel: {} })
      c.wake()
      await vi.waitFor(async () => expect((await c.status()).door?.address).toBe('https://renamed.tail.ts.net'), 4000)
      expect(await c.status()).toMatchObject({ addressFresh: true })
      const r = new PhoneDoorRecord(dir, ports.door, async () => HW, null as never)
      ahead = 65 * MINUTE
      r.setLive('https://renamed.tail.ts.net:8443')
      const left = r.freshFor('https://renamed.tail.ts.net:8443')
      expect([left > 4 * MINUTE, left <= 5 * MINUTE]).toEqual([true, true])
    })

    it('switched off and on it is new again: while it was off nobody could find it', async () => {
      const c = await on()
      ahead = 60 * MINUTE
      await c.setPublic(false)
      await c.setPublic(true)
      await opened(c)
      expect(await c.status()).toMatchObject({ addressFresh: true })
    })

    it('a clock that was set back does not keep it new', async () => {
      const c = await on()
      ahead = -60 * MINUTE
      expect(await c.status()).not.toHaveProperty('addressFresh')
    })
  })

  it('another Nisso that answers at the address is not taken for this one', async () => {
    const other = http.createServer((_q, s) => void s.end(JSON.stringify({ nisso: true, id: randomUUID() }))).listen(0, '127.0.0.1')
    await new Promise((r) => other.once('listening', r))
    let asked = 0
    const c = make({
      way: {
        port: ports.door, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status,
        reach: async (_origin, o) => (asked++, reachable(`http://127.0.0.1:${(other.address() as net.AddressInfo).port}`, o))
      }
    })
    await c.setEnabled(true)
    await c.setPublic(true)
    await vi.waitFor(() => expect(asked).toBe(1))
    await new Promise((r) => setTimeout(r, 50))
    expect((await c.status()).door).toEqual({ state: 'opening', address: null, problem: null })
    other.close()
  })

  it('a socket that came in there ends with the switch; the code, the key and the address are in no log', async () => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    const address = await opened(c)
    const { url, code } = await c.pairStart()
    const p = await phone(url)
    const ws = new WebSocket(`ws://127.0.0.1:${ports.door}/api/events`, { headers: { host: new URL(address).host, ...XFF } })
    const closed = new Promise<number>((r) => ws.once('close', r))
    await new Promise((r) => ws.once('open', r))
    const ready = new Promise((r) => ws.once('message', r))
    ws.send(JSON.stringify({ type: 'hello', token: p.token }))
    await ready
    await c.setPublic(false)
    expect(await closed).toBe(1001)
    const log = fs.readFileSync(join(dir, 'mobile-auth-log.jsonl'), 'utf8') + JSON.stringify(vi.mocked(console.error).mock.calls)
    for (const secret of [code, p.token, NAME]) expect(log).not.toContain(secret)
    expect(cli.changes.flat().join(' ')).not.toContain(code)
  })
})

describe('at the start', () => {
  const ours = () => {
    cli.serve(10000, `http://127.0.0.1:${ports.door}`)
    cli.funnel[`${NAME}:10000`] = true
  }

  it('at the start with the switch off, what a crash left is taken back', async () => {
    for (const enabled of [false, true]) {
      cli = new FakeTailscaleCli()
      ours()
      // What else the owner serves, on the internet too.
      cli.serve(8443, 'http://127.0.0.1:3000')
      cli.funnel[`${NAME}:8443`] = true
      leave(left(10000))
      pref = { mobileEnabled: enabled, mobilePublic: false }
      const c = make()
      await c.start()
      expect(cli.funnel).toEqual({ [`${NAME}:8443`]: true })
      expect(cli.web[`${NAME}:8443`].Handlers['/'].Proxy).toBe('http://127.0.0.1:3000')
      expect(cli.changes.filter((x) => x[0] === 'funnel')).toEqual([['funnel', '--https=10000', 'off']])
      await c.stop({ unpublish: true })
    }
  })

  it('what is served on that port by something else now stays', async () => {
    cli.serve(10000, 'http://127.0.0.1:3000')
    cli.funnel[`${NAME}:10000`] = true
    leave(left(10000))
    await make().start()
    expect(cli.changes).toEqual([])
    expect(served()).toEqual([`${NAME}:10000`])
  })

  it('it cannot be taken back yet: that is said, and the retry does it', async () => {
    ours()
    leave(left(10000))
    cli.unreadable = true
    const c = make()
    await c.start()
    expect(await c.status()).toMatchObject({ publicOn: false, door: { state: 'closed' }, doorLeft: { code: 'unpublish', text: '⟦mobile.doorUnpublish⟧{}' } })
    cli.unreadable = false
    await c.doorRetry()
    await vi.waitFor(() => expect([served(), record()]).toEqual([[], null]))
    expect(await c.status()).not.toHaveProperty('doorLeft')
  })

  it('pressed on this Mac, it is open again after a quit, also when no phone was paired yet', async () => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    await c.stop({ unpublish: true })
    expect([served(), record()]).toEqual([[], [{ ...MARK, mac: expect.any(String), live: { name: NAME, since: expect.any(Number) }, port: ports.door }]])
    expect(pref).toEqual({ mobileEnabled: true, mobilePublic: true })
    const next = make()
    await next.start()
    await opened(next)
  })

  it('a phone that is paired finds it where it was, though another port would be the choice now', async () => {
    cli.serve(443, 'http://127.0.0.1:3000')
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    const address = await opened(c)
    expect(address).toBe(`https://${NAME}:8443`)
    await phone((await c.pairStart()).url)
    await c.stop({ unpublish: true })
    expect(served()).toEqual([])
    cli.web = {}
    cli.tcp = {}
    const next = make()
    await next.start()
    expect(await opened(next)).toBe(address)
  })

  it('the press cannot be kept: it is off, and later writes do not say otherwise', async () => {
    const r = new PhoneDoorRecord(dir, ports.door, async () => HW, { funnel: createLoopbackFunnel(), status: async () => ({ running: true }) })
    expect(() => r.setOnHere(true)).toThrow('⟦mobile.publicNotHere⟧') // not before it knows the Mac
    await r.knowsMac()
    fs.writeFileSync(join(dir, RECORD), '{')
    expect(() => r.setOnHere(true)).toThrow('⟦mobile.doorRecordBroken⟧')
    expect(r.isOnHere()).toBe(false)
    fs.rmSync(join(dir, RECORD))
    r.save([left(443, true)])
    expect(record()).toEqual([left(443, true)])
  })

  it.each([
    ['nothing of its own', () => undefined],
    ['only a port from when it was on once', () => leave(left(10000, true))],
    ['a file that cannot be read', () => fs.writeFileSync(join(dir, RECORD), '{')]
  ])("another machine's prefs came over, and here there is %s: it opens nothing and is off", async (_n, how) => {
    how()
    pref = { mobileEnabled: true, mobilePublic: true }
    const c = make()
    await c.start()
    expect(await c.status()).toMatchObject({ enabled: true, publicOn: false, door: { state: 'closed' } })
    expect(pref.mobilePublic).toBe(false)
    expect(cli.changes.filter((x) => x[0] === 'funnel')).toEqual([])
  })

  it('off in the prefs is off for good: prefs that come over later do not open it', async () => {
    leave({ ...MARK, port: ports.door })
    for (const on of [false, true]) {
      pref = { mobileEnabled: true, mobilePublic: on }
      const c = make()
      await c.start()
      expect((await c.status()).publicOn).toBe(false)
      await c.stop({ unpublish: true })
    }
    expect([record(), cli.changes.filter((x) => x[0] === 'funnel')]).toEqual([null, []])
  })

  it('neither the record nor the id goes along with a move', () => {
    for (const f of [RECORD, 'mobile-bridge-id', 'mobile-off', 'mobile-auth-log.jsonl']) expect(BRAIN_FILES).not.toContain(f)
  })
})

describe('what changes meanwhile', () => {
  it('this Mac becomes a guest of another home, and is the home again', async () => {
    guest(false)
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    const address = await opened(c)
    guest(true)
    c.homeChanged()
    expect((await fromOutside(address, '/')).status).not.toBe(200) // at once
    await vi.waitFor(() => expect(served()).toEqual([]))
    expect(told.at(-1)).toMatchObject({ publicOn: true })
    expect(told.at(-1)).not.toHaveProperty('door')
    guest(false)
    c.homeChanged()
    await opened(c)
  })

  it('a home that cannot be read counts as another one', () => {
    expect(guestOfAnother(dir)).toBe(false)
    guest(false)
    expect(guestOfAnother(dir)).toBe(false)
    guest(true)
    expect(guestOfAnother(dir)).toBe(true)
    fs.writeFileSync(join(dir, 'homebase', 'home.json'), '{')
    expect(guestOfAnother(dir)).toBe(true)
  })

  it('switched off while a move keeps the files: the next start does not open it', async () => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    const thaw = freezeStateFiles(BRAIN_FILES.map((f) => join(dir, f)))
    try {
      await c.setPublic(false)
      expect([served(), record()]).toEqual([[], null])
    } finally {
      thaw()
    }
    await c.stop({ unpublish: true })
    pref.mobilePublic = true // as the file still says
    const next = make()
    await next.start()
    expect((await next.status()).publicOn).toBe(false)
    expect(served()).toEqual([])
  })

  it('Funnel is not allowed: it says where, and the phone over Tailscale is not touched', async () => {
    cli.ports = null
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await vi.waitFor(async () => expect((await c.status()).door).toEqual({ state: 'failed', address: null, problem: { code: 'notAllowed', link: cli.link } }))
    expect(await c.status()).toMatchObject({ enabled: true, error: null, publicOn: true })
    expect((await c.pairStart()).url).toMatch(/#pair$/)
    cli.ports = '443,8443'
    await c.doorRetry()
    expect(await opened(c)).toBe(`https://${NAME}`)
  })

  it.each([1, 2, 3])('however fast and in whatever order it is pressed, it ends as it was pressed last (%i)', async (start) => {
    const c = make()
    let seed = start
    // mulberry32
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n)
    }
    let open = 0
    const pressed = { mobileEnabled: false, mobilePublic: false }
    for (let round = 0; round < 25; round++) {
      const presses: Promise<unknown>[] = []
      for (let i = 0; i < 6; i++) {
        const on = random(3) > 0
        const which = random(5)
        if (which < 2) {
          pressed.mobileEnabled = on
          presses.push(c.setEnabled(on))
        } else if (which < 4) {
          if (on && guestOfAnother(dir)) continue
          pressed.mobilePublic = on
          presses.push(c.setPublic(on))
        } else {
          guest(!on)
          c.homeChanged()
        }
        if (random(2)) await new Promise((r) => setTimeout(r, random(12)))
      }
      await Promise.all(presses)
      expect(pref, `round ${round}`).toEqual(pressed)
      const want = pref.mobileEnabled && pref.mobilePublic && !guestOfAnother(dir)
      await vi.waitFor(() => expect(served(), `round ${round}`).toHaveLength(want ? 1 : 0), 4000)
      const s = await c.status()
      expect([s.enabled, s.publicOn]).toEqual([pref.mobileEnabled, pref.mobilePublic])
      if (want) {
        open++
        await opened(c)
      }
      // It stays so.
      await new Promise((r) => setTimeout(r, 15))
      expect(served()).toHaveLength(want ? 1 : 0)
    }
    expect(open).toBeGreaterThan(3)
    expect(open).toBeLessThan(22)
  }, 60_000)
})

describe('its id', () => {
  it('is made once, for this bridge alone', () => {
    const id = bridgeId(dir)
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(bridgeId(dir)).toBe(id)
    expect(id).not.toBe(machineId(dir))
  })

  it('that cannot be read is not replaced: this run has another one, and says so', () => {
    const id = bridgeId(dir)
    const file = join(dir, 'mobile-bridge-id')
    fs.chmodSync(file, 0)
    expect(bridgeId(dir)).not.toBe(id)
    expect(console.error).toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(dir)
    fs.chmodSync(file, 0o600)
    expect(bridgeId(dir)).toBe(id)
  })

  it('of which nothing is left is made anew, and kept then', () => {
    fs.writeFileSync(join(dir, 'mobile-bridge-id'), 'x')
    const id = bridgeId(dir)
    expect(bridgeId(dir)).toBe(id)
    expect(console.error).toHaveBeenCalled()
  })
})

it('a run from the sources has its door on this machine alone', async () => {
  const c = make({
    way: {
      port: ports.door, funnel: createLoopbackFunnel(), status: async () => ({ installed: true, running: true, loginName: null, dnsName: '127.0.0.1' }),
      reach: reachable
    }
  })
  await c.setEnabled(true)
  await c.setPublic(true)
  expect(await opened(c)).toBe(`http://127.0.0.1:${ports.door}`)
  expect(served()).toEqual([])
})

it('the port of sharing: the phone takes another one before anything is there', async () => {
  fs.writeFileSync(join(dir, 'sharing-public-door.json'), JSON.stringify({ version: 1, published: [{ dnsName: NAME, loginName: 'g@x', port: 1, funnelPort: 443, down: true }] }))
  leave(left(443, true), { ...MARK, port: ports.door })
  pref = { mobileEnabled: true, mobilePublic: true }
  const c = make()
  await c.start()
  expect(await opened(c)).toBe(`https://${NAME}:8443`)
  expect(cli.changes.flat()).not.toContain('--https=443')
})

/** The app ends here, whatever it was doing: gives what a next one finds. The old one ends meanwhile, for its ports. */
async function killed(c: PhoneAccess, release: () => void): Promise<void> {
  const copy = fs.mkdtempSync(join(os.tmpdir(), 'phone-access-'))
  fs.cpSync(dir, copy, { recursive: true })
  const next = new FakeTailscaleCli()
  Object.assign(next, { web: structuredClone(cli.web), tcp: { ...cli.tcp }, funnel: { ...cli.funnel } })
  const then = { ...pref }
  hold = null
  release()
  await c.stop({ unpublish: true })
  fs.rmSync(dir, { recursive: true, force: true })
  dir = copy
  cli = next
  pref = then
  devices = new DeviceStore(new StateFile(join(dir, 'mobile-devices.json')))
}
function hang(): () => void {
  let release!: () => void
  hold = new Promise((r) => (release = r))
  return release
}
const TAILNET = `${NAME}:${APP_PORTS.tailscaleHttps}`

describe('what is pressed, and then the app ends', () => {
  it.each(['phone', 'public'] as const)('%s off: the next start opens nothing, and takes back what the last one did not get to', async (which) => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    const release = hang()
    void (which === 'phone' ? c.setEnabled(false) : c.setPublic(false))
    void c.stop({ unpublish: true })
    await new Promise((r) => setTimeout(r, 20))
    await killed(c, release)
    expect(served()).toEqual([`${NAME}:443`])
    expect(Object.keys(cli.web)).toContain(TAILNET)
    cli.serve(8443, 'http://127.0.0.1:3000') // the owner's
    const next = make()
    await next.start()
    expect(served()).toEqual([])
    expect(await next.status()).toMatchObject({ enabled: which === 'public', publicOn: which === 'phone', door: { state: 'closed' } })
    expect(Object.keys(cli.web).sort()).toEqual(which === 'public' ? [`${NAME}:8443`, TAILNET].sort() : [`${NAME}:8443`])
  })

  it('what could not be taken off the tailnet is tried again at the next start, until it is gone', async () => {
    const c = make()
    await c.setEnabled(true)
    const release = hang()
    void c.setEnabled(false)
    await new Promise((r) => setTimeout(r, 20))
    await killed(c, release)
    const exec = cli.exec
    const broken = make({ tailscale: createTailscale(async (f, a) => (a[0] === 'serve' ? Promise.reject(new Error('no')) : exec(f, a)), 'ts', 5000) })
    await broken.start()
    expect(await broken.status()).toMatchObject({ enabled: false, error: null })
    await broken.stop()
    expect(Object.keys(cli.web)).toEqual([TAILNET])
    const next = make()
    await next.start()
    expect(cli.web).toEqual({})
    const changes = cli.changes.length
    await make().start()
    expect(cli.changes).toHaveLength(changes) // no more than that
  })

  it.each(['the press', 'the next start'])('Tailscale does not run at %s: off the tailnet only counts once it was seen to run', async (when) => {
    const c = make()
    await c.setEnabled(true)
    const release = hang()
    if (when === 'the press') {
      cli.running = false
      hold = null
      release()
      await c.setEnabled(false)
    } else void c.setEnabled(false)
    await new Promise((r) => setTimeout(r, 20))
    await killed(c, release)
    cli.running = false
    const early = make()
    await early.start()
    await early.stop({ unpublish: true })
    cli.running = true
    expect(Object.keys(cli.web)).toEqual([TAILNET])
    const next = make()
    await next.start()
    expect(cli.web).toEqual({})
    expect(fs.existsSync(join(dir, 'mobile-off'))).toBe(false)
  })

  it('off, on, off in a row, and it ends before the last one is done: the next start takes it off the tailnet', async () => {
    const c = make()
    await c.setEnabled(true)
    const presses = [c.setEnabled(false), c.setEnabled(true)]
    const last = c.setEnabled(false)
    await presses[0]
    expect(fs.existsSync(join(dir, 'mobile-off'))).toBe(true)
    await presses[1]
    expect(Object.keys(cli.web)).toEqual([TAILNET])
    const release = hang()
    await killed(c, release)
    await last
    expect([Object.keys(cli.web), pref.mobileEnabled]).toEqual([[TAILNET], false])
    const next = make()
    await next.start()
    expect(cli.web).toEqual({})
    expect((await next.status()).enabled).toBe(false)
  })

  it('phone access off while a move keeps the prefs: the next start is off, and on again it is on', async () => {
    const file = join(dir, 'prefs.json')
    const load = () => new Prefs(new StateFile(file))
    const c = make({ prefs: load() })
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    const thaw = freezeStateFiles(BRAIN_FILES.map((f) => join(dir, f)))
    try {
      await c.setEnabled(false)
    } finally {
      thaw()
    }
    await c.stop({ unpublish: true })
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mobileEnabled).toBe(true) // the write was dropped
    const next = make({ prefs: load() })
    await next.start()
    expect(await next.status()).toMatchObject({ enabled: false, door: { state: 'closed' } })
    expect([served(), JSON.parse(fs.readFileSync(file, 'utf8')).mobileEnabled]).toEqual([[], false])
    // Off in another move, and on again after it, without a start in between.
    await next.setEnabled(true)
    const free = freezeStateFiles(BRAIN_FILES.map((f) => join(dir, f)))
    await next.setEnabled(false)
    free()
    await next.setEnabled(true)
    await opened(next)
    await next.stop({ unpublish: true })
    const last = make({ prefs: load() })
    await last.start()
    expect((await last.status()).enabled).toBe(true)
  })
})

describe('the whole data folder on another Mac', () => {
  const OTHER = '11111111-89AB-CDEF-0123-456789ABCDEF'
  async function copied(): Promise<void> {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    await killed(c, () => undefined)
  }

  it('opens nothing there unasked, and touches and says nothing of what the first one has; asked, it opens', async () => {
    await copied()
    const first = cli
    cli = new FakeTailscaleCli()
    cli.name = 'newmac.tail.ts.net'
    const c = make({ hardwareId: async () => OTHER })
    await c.start()
    const s = await c.status()
    expect(s).toMatchObject({ enabled: true, publicOn: false, door: { state: 'closed' } })
    expect(s).not.toHaveProperty('doorLeft')
    expect(pref.mobilePublic).toBe(false)
    expect(cli.changes.filter((x) => x[0] === 'funnel')).toEqual([])
    expect(Object.keys(first.funnel)).toEqual([`${NAME}:443`])
    await c.setPublic(true)
    expect(await opened(c)).toBe('https://newmac.tail.ts.net')
    await c.stop({ unpublish: true })
    const again = make({ hardwareId: async () => OTHER })
    await again.start()
    await opened(again)
  })

  it('a Mac that cannot be told: what a crash left is taken back, the switch stays as it is, and it opens once it can be told', async () => {
    await copied()
    let id: string | null = null
    const c = make({ hardwareId: async () => id })
    await c.start()
    expect(await c.status()).toMatchObject({ enabled: true, publicOn: true, publicUnchecked: true, door: { state: 'closed' } })
    await vi.waitFor(() => expect(served()).toEqual([]))
    expect([pref.mobilePublic, record()]).toEqual([true, [{ ...MARK, mac: expect.any(String), live: { name: NAME, since: expect.any(Number) }, port: expect.any(Number) }]])
    await expect(c.setPublic(true)).rejects.toThrow('⟦mobile.publicNotHere⟧')
    expect([served(), pref.mobilePublic]).toEqual([[], true])
    id = HW
    await opened(c)
    expect(await c.status()).not.toHaveProperty('publicUnchecked')
  })

  it('on another Mac that cannot be told at first: it never opens, and goes off once it is told', async () => {
    await copied()
    cli = new FakeTailscaleCli()
    cli.name = 'newmac.tail.ts.net'
    let id: string | null = null
    const c = make({ hardwareId: async () => id })
    await c.start()
    expect(pref.mobilePublic).toBe(true)
    id = OTHER
    await vi.waitFor(() => expect(pref.mobilePublic).toBe(false), 4000)
    expect(await c.status()).toMatchObject({ publicOn: false, publicWentOff: true })
    expect(cli.changes.filter((x) => x[0] === 'funnel')).toEqual([])
  })

  it('an address of the other one under another account is kept, and not shown', async () => {
    leave(left(10000), { ...MARK, port: ports.door })
    const r = new PhoneDoorRecord(dir, ports.door, async () => OTHER, { funnel: createLoopbackFunnel(), status: async () => ({ running: true }) })
    await r.knowsMac()
    expect(r.isOnHere()).toBe(false)
    r.setOnHere(false)
    expect(record()).toEqual([{ ...left(10000), hidden: true }])
  })

  it('the Mac is asked for its id only when it matters, and the file does not give it away', async () => {
    const hardwareId = vi.fn(async () => HW)
    const c = make({ hardwareId })
    await c.start()
    await c.setEnabled(true)
    for (let i = 0; i < 5; i++) await c.status()
    expect(hardwareId).not.toHaveBeenCalled()
    await c.setPublic(true)
    for (let i = 0; i < 5; i++) await c.status()
    expect(hardwareId).toHaveBeenCalledOnce()
    const text = fs.readFileSync(join(dir, RECORD), 'utf8')
    expect(text.toLowerCase()).not.toContain(HW.toLowerCase())
    expect(macStamp(HW)).not.toBe(macStamp(HW)) // another one each time
  })
})

describe('while the CLI hangs', () => {
  it.each(['phone', 'public'] as const)('%s off ends the sockets and the requests that came in there, at once', async (which) => {
    let done!: () => void
    handlers.slow = () => new Promise((r) => (done = () => r([])))
    const c = make({ bridge: { ...bridgeOpts(), handlers: { ...handlers, [IPC.inbox]: handlers.slow } } })
    await c.setEnabled(true)
    await c.setPublic(true)
    const address = await opened(c)
    const p = await phone((await c.pairStart()).url)
    const ws = new WebSocket(`ws://127.0.0.1:${ports.door}/api/events`, { headers: { host: new URL(address).host, ...XFF } })
    const closed = new Promise<number>((r) => ws.once('close', r))
    await new Promise((r) => ws.once('open', r))
    const ready = new Promise((r) => ws.once('message', r))
    ws.send(JSON.stringify({ type: 'hello', token: p.token }))
    await ready
    const request = fromOutside(address, '/api/rpc/inbox', { authorization: `Bearer ${p.token}` }, { args: [] })
    await vi.waitFor(() => expect(done).toBeDefined())
    const release = hang()
    try {
      const off = which === 'phone' ? c.setEnabled(false) : c.setPublic(false)
      expect(await closed).toBe(1001)
      expect(await request).toEqual({ status: 0, body: '' })
      expect(served()).toHaveLength(1) // still there: the listener says 404 to whoever comes
      expect((await ask(ports.door, '/api/ping', { host: new URL(address).host, ...XFF })).status).toBe(404)
      hold = null
      release()
      await off
      expect(served()).toEqual([])
    } finally {
      hold = null
      release()
      done()
      delete handlers.slow
    }
  })
})

describe('a record that cannot be read', () => {
  const damage = () => fs.writeFileSync(join(dir, RECORD), '{')
  const aside = () => fs.readdirSync(dir).filter((f) => f.startsWith(`${RECORD}.damaged-`))
  const ours = (port = 10000) => {
    cli.serve(port, `http://127.0.0.1:${ports.door}`)
    cli.funnel[`${NAME}:${port}`] = true
  }
  const owners = () => {
    cli.serve(8443, 'http://127.0.0.1:3000')
    cli.funnel[`${NAME}:8443`] = true
  }

  it('is said as that, not as an address that could not be taken down', async () => {
    damage()
    const c = make()
    await c.start()
    expect(await c.status()).toMatchObject({ publicOn: false, doorLeft: { code: 'recordBroken', text: '⟦mobile.doorRecordBroken⟧{}' } })
    expect(aside()).toEqual([])
  })

  it('switched on: what of ours is served is taken back, the file is kept aside, and it opens', async () => {
    damage()
    ours(443)
    owners()
    pref.mobileEnabled = true
    const c = make()
    await c.start()
    await c.setPublic(true)
    expect(await opened(c)).toBe(`https://${NAME}`)
    expect(served().sort()).toEqual([`${NAME}:443`, `${NAME}:8443`])
    expect(aside().map((f) => fs.readFileSync(join(dir, f), 'utf8'))).toEqual(['{'])
    expect(await c.status()).not.toHaveProperty('doorLeft')
    await c.stop({ unpublish: true })
    const next = make()
    await next.start()
    await opened(next)
  })

  it.each(['public off', 'phone off', 'retry'] as const)('%s: it is gone from the internet, and all is well again', async (how) => {
    const c = make()
    await c.setEnabled(true)
    await c.setPublic(true)
    await opened(c)
    owners()
    damage()
    if (how === 'public off') await c.setPublic(false)
    else if (how === 'phone off') await c.setEnabled(false)
    else await c.doorRetry()
    await vi.waitFor(() => expect(served().sort()).toEqual(how === 'retry' ? [`${NAME}:443`, `${NAME}:8443`] : [`${NAME}:8443`]))
    expect(aside()).toHaveLength(1)
    expect(await c.status()).not.toHaveProperty('doorLeft')
  })

  it('ours is there beside something else on the same port: nothing is touched, and that is said', async () => {
    damage()
    ours()
    cli.serve(10000, 'http://127.0.0.1:3000', '/other')
    const c = make()
    await c.start()
    await expect(c.setPublic(true)).rejects.toThrow('⟦mobile.doorUnpublish⟧')
    expect([aside(), cli.changes, pref.mobilePublic]).toEqual([[], [], false])
  })

  it.each(['public off', 'phone off', 'public on', 'retry'] as const)('%s while Tailscale does not run: what it serves is not known, so the file stays until it does', async (how) => {
    damage()
    ours()
    pref.mobileEnabled = true
    cli.running = false
    const c = make()
    await c.start()
    if (how === 'phone off') await c.setEnabled(false)
    else await expect(how === 'retry' ? c.doorRetry() : c.setPublic(how === 'public on')).rejects.toThrow('⟦mobile.doorRecordUnchecked⟧')
    expect(await c.status()).toMatchObject({ publicOn: false, doorLeft: { code: 'recordBroken' } })
    expect(aside()).toEqual([])
    cli.running = true // and what it had is there again
    expect(served()).toEqual([`${NAME}:10000`])
    await c.doorRetry()
    expect([served(), aside().length]).toEqual([[], 1])
    expect(await c.status()).not.toHaveProperty('doorLeft')
  })

  it('what is served cannot be told: the file stays, nothing opens, and that is said', async () => {
    damage()
    ours()
    pref.mobileEnabled = true
    const c = make()
    await c.start()
    cli.unreadable = true
    const changes = cli.changes.length
    for (const press of [() => c.setPublic(true), () => c.setPublic(false), () => c.doorRetry()]) await expect(press()).rejects.toThrow('⟦mobile.doorRecordUnchecked⟧')
    expect([aside(), cli.changes.length, pref.mobilePublic]).toEqual([[], changes, false])
    expect(await c.status()).toMatchObject({ publicOn: false, doorLeft: { code: 'recordBroken' } })
    cli.unreadable = false
    await c.doorRetry()
    expect([served(), aside().length]).toEqual([[], 1])
  })
})
