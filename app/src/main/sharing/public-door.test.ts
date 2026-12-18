// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareRules } from '../../shared/sharing'
import { FakeTailscaleCli } from '../mobile/fake-funnel'
import { createFunnel } from '../mobile/funnel'
import { createTailscale } from '../mobile/tailscale'
import type { GuestServer } from './guest-server'
import { GuestBook, GuestStore, type GuestShares } from './guests'
import { PublicDoor, type DoorServer } from './public-door'
import { PublishedStore, storedFunnelPorts } from './published'
import { reachable } from './reach'

const PORT = 23538
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 }
const file = () => join(dir, 'sharing-public-door.json')
const record = () => (fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf8')).published : [])

let dir: string
let cli: FakeTailscaleCli
let book: GuestBook
let door: PublicDoor
let there: boolean
let tries: number[]
let listens: string[]
let server: GuestServer

const fakeServer = (name = 'a') => ({
  openPublic: async (p: number) => (listens.push(`${name} open`), p), closePublic: async () => void listens.push(`${name} close`)
}) as unknown as GuestServer
function make(): PublicDoor {
  door = new PublicDoor({
    port: PORT, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status, book,
    reach: async () => (tries.push(Date.now()), there), published: new PublishedStore(dir, 'sharing-public-door.json'), changed: () => undefined
  })
  book.onChange(() => door.look())
  return door
}
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
/** Long enough for the CLI's answers, not for a look or a second try. */
const soon = () => pass(200)
const ask = (which: 'public' | 'tailnet' = 'public') => book.invite({ door: which, guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: RULES }] })
const key = 'A'.repeat(43)
async function guest(): Promise<string> {
  const { code } = ask()
  expect(book.joinWithKey(key, code, 'Mac')).not.toBeNull()
  return (await book.answer(book.requests()[0].id, true))!
}
const served = () => Object.keys(cli.funnel)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_800_000_000_000)
  dir = fs.mkdtempSync(join(os.tmpdir(), 'public-door-'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  cli = new FakeTailscaleCli()
  there = true
  tries = []
  listens = []
  const none = { list: () => [], get: () => null, create: async () => undefined, recover: async () => undefined } as unknown as GuestShares
  book = new GuestBook(new GuestStore(dir), none)
  await book.setOn(true)
  server = fakeServer()
  make()
})
afterEach(async () => {
  const down = door.down()
  await pass(1000)
  await down
  book.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('who needs it', () => {
  const now = () => Date.now()
  it.each<[string, () => unknown, (n: number) => number | null]>([
    ['nobody', () => undefined, () => null],
    ['an invite', () => ask(), (n) => n + DAY],
    ['an invite over Tailscale', () => ask('tailnet'), () => null],
    ['one who waits', () => book.joinWithKey(key, ask().code, 'Mac'), (n) => n + DAY],
    ['a guest', () => guest(), () => Infinity],
    ['a guest for a week', async () => book.setGuest(await guest(), { expiresAt: now() + 7 * DAY }), (n) => n + 7 * DAY],
    ['one whose time is up', async () => book.setGuest(await guest(), { expiresAt: now() }), () => null],
    ['a suspended one', async () => book.suspend(await guest()), () => null],
    ['a revoked one, to hear it', async () => book.revoke(await guest(), { deleteProfile: true }), (n) => n + 10 * MIN],
    ['one who was declined', async () => (book.joinWithKey(key, ask().code, 'Mac'), book.answer(book.requests()[0].id, false)), (n) => n + 10 * MIN]
  ])('%s', async (_n, how, until) => {
    const n = now()
    await how()
    expect(book.publicUntil()).toBe(until(n))
  })
})

describe('opening and closing', () => {
  it('nothing is touched while nobody needs it', async () => {
    door.up(server)
    await pass(5 * MIN)
    ask('tailnet')
    await soon()
    expect(door.view()).toEqual({ state: 'closed', address: null, problem: null })
    expect([cli.changes, listens, record()]).toEqual([[], [], []])
    expect(door.isUp()).toBe(false)
  })

  it('opens for an invite, and closes the moment that ends', async () => {
    door.up(server)
    await soon()
    ask()
    await soon()
    expect(door.view()).toEqual({ state: 'open', address: 'https://mac.tail.ts.net', problem: null })
    expect(listens).toEqual(['a open'])
    expect(record()).toEqual([{ dnsName: 'mac.tail.ts.net', loginName: 'g@x', port: PORT, funnelPort: 443 }])
    vi.setSystemTime(Date.now() + DAY - 2 * MIN) // not a look each minute of that day
    await pass(2 * MIN - 2000)
    expect(door.view().state).toBe('open')
    await pass(2000)
    expect(door.view().state).toBe('closed')
    expect([served(), record()]).toEqual([[], []])
    expect(listens).toEqual(['a open', 'a close'])
  })

  it('closes ten minutes after the last guest was revoked', async () => {
    const g = await guest()
    door.up(server)
    await soon()
    void book.revoke(g, { deleteProfile: true })
    await pass(9 * MIN)
    expect(door.view().state).toBe('open')
    await pass(MIN + 1000)
    expect(door.view().state).toBe('closed')
    expect(record()).toEqual([])
  })

  it('keeps its port as long as somebody has the address, through a quit, and while they are suspended', async () => {
    cli.serve(443, 'http://127.0.0.1:3000')
    const g = await guest()
    door.up(server)
    await soon()
    expect(door.view().address).toBe('https://mac.tail.ts.net:8443')
    void door.down()
    await soon()
    expect(served()).toEqual([])
    expect(record()).toMatchObject([{ funnelPort: 8443, down: true }])
    cli.web = {}
    cli.tcp = {} // 443 is free now
    make().up(server)
    await soon()
    expect(door.view().address).toBe('https://mac.tail.ts.net:8443')
    void book.suspend(g)
    await soon()
    expect(door.view().state).toBe('closed')
    void book.resume(g)
    await soon()
    expect(door.view().address).toBe('https://mac.tail.ts.net:8443')
  })

  it('after a crash, what is there is taken back though nobody needs it', async () => {
    const { id } = ask()
    door.up(server)
    await soon()
    cli.serve(10000, 'http://127.0.0.1:3000') // the owner's
    // The app is gone without a word.
    const after = new PublicDoor({
      port: PORT, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status, book,
      reach: async () => true, published: new PublishedStore(dir, 'sharing-public-door.json'), changed: () => undefined
    })
    book.cancelInvite(id)
    after.up(fakeServer('b'))
    await soon()
    expect(served()).toEqual([])
    expect(Object.keys(cli.web)).toEqual(['mac.tail.ts.net:10000'])
    expect(record()).toEqual([])
  })

  it('what cannot be taken back is said, and tried again', async () => {
    const { id } = ask()
    door.up(server)
    await soon()
    cli.unreadable = true
    book.cancelInvite(id)
    await soon()
    expect(door.view().state).toBe('closed')
    expect(door.left()?.code).toBe('unpublish')
    expect(listens.at(-1)).toBe('a close') // nothing answers there
    cli.unreadable = false
    await pass(MIN)
    expect(door.left()).toBeNull()
    expect(served()).toEqual([])
  })

  it('what else listens on our port never gets the address, also one from before a crash', async () => {
    await guest()
    door.up(server)
    await soon()
    // The app is gone without a word, and something else took the port.
    const taken = { openPublic: async () => Promise.reject(new Error('EADDRINUSE')), closePublic: async () => undefined } as unknown as GuestServer
    make().up(taken)
    await soon()
    expect(served()).toEqual([])
    expect(door.view()).toMatchObject({ state: 'failed', address: null, problem: { code: 'failed' } })
    expect(record()).toMatchObject([{ funnelPort: 443, down: true }])
  })

  it('a new server of the host gets its listener', async () => {
    ask()
    door.up(server)
    await soon()
    door.up(fakeServer('b'))
    await soon()
    expect(listens).toEqual(['a open', 'b open'])
    expect(door.view().state).toBe('open')
  })
})

describe('until it is reached', () => {
  it('tries every 5 s, after a minute every 15 s, and gives up after 15 minutes', async () => {
    there = false
    ask()
    door.up(server)
    await soon()
    expect(door.view()).toEqual({ state: 'opening', address: null, problem: null })
    await pass(MIN)
    const first = tries.length
    expect(first).toBeGreaterThanOrEqual(12)
    expect(first).toBeLessThanOrEqual(14)
    await pass(MIN)
    expect(tries.length - first).toBe(4)
    await pass(14 * MIN)
    expect(door.view()).toEqual({ state: 'failed', address: null, problem: { code: 'timeout' } })
    expect(served()).toHaveLength(1) // a guest may still come in: only we did not see it
    door.retry()
    await soon()
    expect(door.view().state).toBe('opening')
    there = true
    await pass(5000)
    expect(door.view().state).toBe('open')
  })

  it('after that it is still looked at each minute', async () => {
    there = false
    ask()
    door.up(server)
    await pass(16 * MIN)
    expect(door.view().state).toBe('failed')
    there = true
    await pass(MIN + 1000)
    expect(door.view().state).toBe('open')
  })

  it('an invite is made only then, and keeps it open', async () => {
    there = false
    door.up(server)
    await soon()
    const made = door.prepare((address) => ({ address, ...ask() }))
    await pass(2 * MIN)
    expect(book.invites()).toEqual([])
    there = true
    await pass(15_000)
    const m = (await made)!
    expect(m.address).toBe('https://mac.tail.ts.net')
    expect(m.expiresAt).toBeGreaterThan(1_800_000_000_000 + DAY + 2 * MIN - 1)
    await pass(MIN)
    expect(door.view().state).toBe('open')
    expect(await door.prepare((a) => a)).toBe('https://mac.tail.ts.net')
  })

  it.each([
    ['cancelled', () => door.cancel()],
    ['the app quits', () => void door.down()]
  ])('%s meanwhile: no invite stays, and it closes', async (_n, how) => {
    there = false
    door.up(server)
    const made = door.prepare(() => ask())
    await soon()
    how()
    expect(await made).toBeNull()
    await soon()
    there = true
    await pass(MIN)
    expect(book.invites()).toEqual([])
    expect(door.view().state).toBe('closed')
    expect([served(), record()]).toEqual([[], []])
  })
})

describe('what can be wrong', () => {
  it('Funnel is not allowed: it says where, and goes on by itself once it is', async () => {
    cli.ports = null
    door.up(server)
    const made = door.prepare(() => ask())
    await soon()
    expect(door.view()).toEqual({ state: 'failed', address: null, problem: { code: 'notAllowed', link: cli.link } })
    const asked = cli.changes.length
    await pass(MIN)
    expect(cli.changes).toHaveLength(asked) // the CLI would wait each time
    cli.ports = '8443'
    await pass(6000)
    expect(door.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net:8443' })
    expect(await made).not.toBeNull()
  })

  it('something else took its port: it says so, and neither moves nor touches that', async () => {
    await guest()
    door.up(server)
    await soon()
    void door.down()
    await soon()
    cli.serve(443, 'http://127.0.0.1:3000')
    const before = cli.changes.length
    make().up(server)
    await soon()
    expect(door.view()).toEqual({ state: 'failed', address: null, problem: { code: 'portTaken', ports: [443] } })
    expect(cli.changes).toHaveLength(before)
    cli.web = {}
    cli.tcp = {}
    await pass(MIN + 1000)
    expect(door.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net' })
  })

  it('someone switched it off: it is put back', async () => {
    ask()
    door.up(server)
    await soon()
    cli.web = {}
    cli.tcp = {}
    cli.funnel = {}
    await pass(MIN + 1000)
    expect(served()).toHaveLength(1)
    expect(door.view().state).toBe('open')
  })

  it.each([
    ['tailscaleOff', () => (cli.running = false), () => (cli.running = true)],
    ['noCerts', () => (cli.certs = false), () => (cli.certs = true)]
  ])('%s passes', async (code, on, off) => {
    on()
    ask()
    door.up(server)
    await soon()
    expect(door.view()).toMatchObject({ state: 'failed', problem: { code } })
    off()
    await pass(MIN + 1000)
    expect(door.view().state).toBe('open')
  })

  it('under another account it says what is left, until that is put away', async () => {
    await guest()
    door.up(server)
    await soon()
    const { web, tcp, funnel } = cli
    Object.assign(cli, { name: 'mac.other.ts.net', web: {}, tcp: {}, funnel: {} })
    await pass(MIN + 1000)
    expect(door.view().address).toBe('https://mac.other.ts.net')
    expect(door.left()?.code).toBe('otherAccount')
    void door.putAway()
    await soon()
    expect(door.left()).toBeNull()
    expect(record()).toHaveLength(2)
    void [web, tcp, funnel]
  })
})

describe('beside another door', () => {
  const PHONE = 23533
  const phones = () => new PublishedStore(dir, 'mobile-public-door.json')
  const guests = () => new PublishedStore(dir, 'sharing-public-door.json')
  const made: PublicDoor[] = []
  const at = (port: number, funnelPort: number, down = true) => ({ dnsName: 'mac.tail.ts.net', loginName: 'g@x', port, funnelPort, ...(down ? { down } : {}) })
  const leadsTo = (funnelPort: number) => cli.web[`mac.tail.ts.net:${funnelPort}`]?.Handlers['/'].Proxy
  function one(which: 'sharing' | 'phone'): PublicDoor {
    const isPhone = which === 'phone'
    const d = new PublicDoor({
      port: isPhone ? PHONE : PORT, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status,
      reach: async () => true, published: isPhone ? phones() : guests(), changed: () => undefined,
      book: { publicUntil: () => Infinity, hasPublic: () => true },
      choice: isPhone ? () => ({ avoid: storedFunnelPorts(guests()) }) : () => ({ avoid: storedFunnelPorts(phones()) })
    })
    made.push(d)
    return d
  }
  const listener: DoorServer = { openPublic: async (p) => p, closePublic: async () => undefined }
  afterEach(async () => {
    const all = made.splice(0).map((d) => d.down())
    await pass(1000)
    await Promise.all(all)
  })

  it('a closed door keeps its port from the other one', () => {
    guests().save([{ dnsName: 'a', loginName: 'b', port: 1, funnelPort: 443, down: true }])
    expect(storedFunnelPorts(guests())).toEqual([443])
  })

  it('stored ports: none without a file, without a port in it, or when it cannot be read', () => {
    expect(storedFunnelPorts(guests())).toEqual([])
    guests().save([{ dnsName: 'a', loginName: 'b', port: 1 }])
    expect(storedFunnelPorts(guests())).toEqual([])
    fs.writeFileSync(file(), '{')
    expect(storedFunnelPorts(guests())).toEqual([])
  })

  it.each([
    ['phone', 443, 8443],
    ['sharing', 443, 8443]
  ] as const)('%s does not take the port of the other door, which is closed', async (which, stored, gets) => {
    const other = which === 'phone' ? guests() : phones()
    other.save([at(1, stored)])
    one(which).up(listener)
    await soon()
    expect(served()).toEqual([`mac.tail.ts.net:${gets}`])
    expect(other.load()).toEqual([at(1, stored)])
  })

  it('both at the same time, with one free port: one has it, the other says that there is none', async () => {
    cli.serve(443, 'http://127.0.0.1:3000')
    cli.serve(8443, 'http://127.0.0.1:3001')
    const [sharing, phone] = [one('sharing'), one('phone')]
    sharing.up(listener)
    phone.up(listener)
    await soon()
    expect(sharing.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net:10000' })
    expect(phone.view()).toMatchObject({ state: 'failed', problem: { code: 'noFreePort', ports: [443, 8443, 10000], reserved: [10000] } })
    expect(phones().load()).toEqual([])
    expect([leadsTo(443), leadsTo(8443), leadsTo(10000)]).toEqual(['http://127.0.0.1:3000', 'http://127.0.0.1:3001', `http://127.0.0.1:${PORT}`])
  })

  it("sharing keeps its stored port, also when the phone's file names the same one", async () => {
    guests().save([at(PORT, 8443)])
    phones().save([at(PHONE, 8443)])
    const sharing = one('sharing')
    sharing.up(listener)
    await soon()
    expect(sharing.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net:8443' })
    const phone = one('phone')
    phone.up(listener)
    await soon()
    expect(phone.view()).toMatchObject({ state: 'failed', problem: { code: 'portTaken' } })
    void phone.down()
    await soon()
    expect(leadsTo(8443)).toBe(`http://127.0.0.1:${PORT}`)
  })

  it('whichever is switched on first has 443, and keeps it', async () => {
    for (const [first, second] of [['phone', 'sharing'], ['sharing', 'phone']] as const) {
      const [a, b] = [one(first), one(second)]
      a.up(listener)
      await soon()
      b.up(listener)
      await soon()
      expect([a.view().address, b.view().address]).toEqual(['https://mac.tail.ts.net', 'https://mac.tail.ts.net:8443'])
      void a.down()
      void b.down()
      await soon()
      const again = one(second)
      again.up(listener)
      await soon()
      expect(again.view().address).toBe('https://mac.tail.ts.net:8443')
      void again.down()
      await soon()
      fs.rmSync(file())
      phones().save([])
    }
  })

  it('a rhythm of its own only while all is well: each minute when something is wrong, at once on a wake', async () => {
    let asked = 0
    const status = createTailscale(cli.exec, 'ts', 50).status
    const d = new PublicDoor({
      port: PHONE, funnel: createFunnel(cli.exec, 'ts', 50), status: () => (asked++, status()), reach: async () => true, published: phones(), changed: () => undefined,
      book: { publicUntil: () => Infinity, hasPublic: () => true }, lookMs: 5 * MIN
    })
    made.push(d)
    d.up(listener)
    await soon()
    const from = (n: number) => asked - n
    let n = asked
    await pass(4 * MIN)
    expect([d.view().state, from(n)]).toEqual(['open', 0])
    await pass(MIN + 1000)
    expect(from(n)).toBe(1)
    cli.running = false
    d.wake()
    await soon()
    expect([d.view().problem?.code, from(n)]).toEqual(['tailscaleOff', 2])
    n = asked
    await pass(3 * MIN + 1000)
    expect(from(n)).toBe(3)
    cli.running = true
    await pass(MIN)
    expect(d.view().state).toBe('open')
    n = asked
    await pass(4 * MIN)
    expect(from(n)).toBe(0)
    // Not taken back: that is wrong too.
    cli.unreadable = true
    void d.down()
    await soon()
    n = asked
    await pass(2 * MIN + 1000)
    expect(from(n)).toBe(2)
    cli.unreadable = false
  })

  describe('one that yields', () => {
    const yielding = (over: Partial<ConstructorParameters<typeof PublicDoor>[0]> = {}) => {
      const d = new PublicDoor({
        port: PHONE, funnel: createFunnel(cli.exec, 'ts', 50), status: createTailscale(cli.exec, 'ts', 50).status, reach: async () => true, published: phones(),
        changed: () => undefined, book: { publicUntil: () => Infinity, hasPublic: () => true }, choice: () => ({ avoid: storedFunnelPorts(guests()) }), yields: true, ...over
      })
      made.push(d)
      return d
    }

    it("leaves a stored port that is also the other door's, before anything is published", async () => {
      guests().save([at(PORT, 8443)])
      phones().save([at(PHONE, 8443)])
      const phone = yielding()
      phone.up(listener)
      await soon()
      expect(phone.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net' })
      expect(cli.changes.every((c) => !c.includes('--https=8443'))).toBe(true)
      expect(phones().load()).toMatchObject([{ funnelPort: 443 }])
      expect(guests().load()).toEqual([at(PORT, 8443)])
    })

    it('takes its own back there first, when a crash left it', async () => {
      cli.serve(8443, `http://127.0.0.1:${PHONE}`)
      cli.funnel['mac.tail.ts.net:8443'] = true
      guests().save([at(PORT, 8443)])
      phones().save([at(PHONE, 8443, false)])
      yielding().up(listener)
      await soon()
      expect(served()).toEqual(['mac.tail.ts.net:443'])
    })

    it("does not touch the other door's when that is open there", async () => {
      guests().save([at(PORT, 8443)])
      phones().save([at(PHONE, 8443)])
      one('sharing').up(listener)
      await soon()
      yielding().up(listener)
      await soon()
      expect([leadsTo(8443), leadsTo(443)]).toEqual([`http://127.0.0.1:${PORT}`, `http://127.0.0.1:${PHONE}`])
    })

    it('also while it is open, once the two are the same', async () => {
      const phone = yielding()
      phone.up(listener)
      await soon()
      expect(phone.view().address).toBe('https://mac.tail.ts.net')
      guests().save([at(PORT, 443)])
      await pass(MIN + 1000)
      expect(phone.view()).toMatchObject({ state: 'open', address: 'https://mac.tail.ts.net:8443' })
      expect(served()).toEqual(['mac.tail.ts.net:8443'])
    })

    it('goes by its own name in the log, and has words of its own', async () => {
      const phone = yielding({ name: 'phone', says: { unpublish: () => 'U', otherAccount: (name) => `O ${name}` } })
      phone.up(listener)
      await soon()
      cli.unreadable = true
      void phone.down()
      await soon()
      expect(phone.left()).toEqual({ code: 'unpublish', text: 'U' })
      expect(vi.mocked(console.error).mock.calls.length).toBeGreaterThan(0)
      for (const [first] of vi.mocked(console.error).mock.calls) expect(first).toBe('The public door (phone):')
      cli.unreadable = false
      phones().save([{ ...at(PHONE, 10000, false), dnsName: 'mac.other.ts.net', loginName: 'h@y' }])
      await pass(MIN + 1000)
      expect(phone.left()).toEqual({ code: 'otherAccount', text: 'O h@y' })
    })
  })

  it("the other door's file cannot be read: what is served there stays", async () => {
    cli.serve(443, `http://127.0.0.1:${PORT}`)
    fs.writeFileSync(file(), '{')
    const phone = one('phone')
    phone.up(listener)
    await soon()
    expect(phone.view().address).toBe('https://mac.tail.ts.net:8443')
    void phone.down()
    await soon()
    expect(leadsTo(443)).toBe(`http://127.0.0.1:${PORT}`)
    expect(served()).toEqual([])
    expect(fs.readFileSync(file(), 'utf8')).toBe('{')
  })
})

describe('the echo', () => {
  it('only its own, from a 200', async () => {
    vi.useRealTimers()
    let how = (ping: string, res: http.ServerResponse): void => void res.end(JSON.stringify({ ping }))
    const s = http.createServer((q, r) => how(String(q.headers['x-nisso-ping']), r))
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`
    expect(await reachable(url)).toBe(true)
    how = (_p, r) => void r.end(JSON.stringify({ ping: 'x' }))
    expect(await reachable(url)).toBe(false)
    how = (p, r) => void r.writeHead(502).end(JSON.stringify({ ping: p }))
    expect(await reachable(url)).toBe(false)
    how = (p, r) => void r.writeHead(302, { location: url }).end(JSON.stringify({ ping: p }))
    expect(await reachable(url)).toBe(false)
    how = (p, r) => void r.end(`{"ping":"${p}","x":"${'y'.repeat(9000)}"}`)
    expect(await reachable(url)).toBe(false)
    expect(await reachable('https://mac.tail.ts.net', { lookup: async () => [] })).toBe(false)
    // Plain http behind it: no certificate, no proof.
    expect(await reachable(url.replace('http:', 'https:'))).toBe(false)
    s.closeAllConnections()
    await new Promise((r) => s.close(r))
    vi.useFakeTimers()
  })
})
