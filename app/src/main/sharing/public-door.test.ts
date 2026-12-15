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
import { PublicDoor } from './public-door'
import { PublishedStore } from './published'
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
